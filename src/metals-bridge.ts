#!/usr/bin/env bun
import { timingSafeEqual } from "node:crypto"
import { statSync } from "node:fs"
import { WorkspaceFileError, WorkspaceFiles } from "./workspace-files.js"

const headerSeparator = new Uint8Array([13, 10, 13, 10])
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

const exitOutputGraceMs = 1_000
const killGraceMs = 2_000
const stopTimeoutMs = 3_000
// POSIX process groups let the bridge signal descendants holding Metals' pipes
// open. Windows only supports signalling the direct child, so descendants may
// survive. Exit reporting and session accounting still apply.
const useProcessGroups = process.platform !== "win32"

export interface MetalsBridgeOptions {
  /**
   * Working directory for each spawned Metals process. Must be an existing
   * directory. The bridge does not restrict which files Metals can read. The
   * browser still sends its own `rootUri`.
   */
  workspace: string
  /** Allow authenticated clients to replace existing Scala files on save. Defaults to false. */
  writeFiles?: boolean
  hostname?: string
  port?: number
  path?: string
  /** Command already installed on the host. Defaults to `metals`. */
  command?: string
  args?: readonly string[]
  /**
   * Token of 16-128 characters from `[A-Za-z0-9_-]`, carried in the WebSocket
   * subprotocol. A random token is generated when omitted. Read it from the
   * returned `MetalsBridge.token`.
   */
  token?: string
  /** Exact browser origins to accept. Loopback HTTP origins are accepted by default. */
  allowedOrigins?: readonly string[]
  maxMessageBytes?: number
  /**
   * Maximum bytes waiting to be written to one Metals process. Also used as
   * the WebSocket outbound `backpressureLimit`. Defaults to twice `maxMessageBytes`.
   */
  maxPendingBytes?: number
  /** Maximum concurrent Metals processes owned by this bridge. Defaults to 4. */
  maxSessions?: number
  /**
   * Receives bridge errors and Metals stderr lines. Defaults to
   * `console.error`. The library never logs the endpoint URL or token.
   */
  log?: (message: string) => void
}

export interface MetalsBridge {
  hostname: string
  port: number
  path: string
  token: string
  url: string
  stop(): Promise<void>
}

type BridgeSession = {
  process: Bun.Subprocess<"pipe", "pipe", "pipe">
  writer: Bun.FileSink
  stdout: ReadableStreamDefaultReader<Uint8Array>
  stderr: ReadableStreamDefaultReader<Uint8Array>
  /** Set when the bridge stops forwarding. The process may still be running. */
  stopped: boolean
  /** Set once the direct child exits normally or by a signal. */
  exited: boolean
  /**
   * Set once the bridge is finished signalling this session. Its process group
   * was SIGKILLed or found empty. No signal or timer may follow, because the
   * group id can be reused by an unrelated process afterwards.
   */
  terminated: boolean
  killTimer?: ReturnType<typeof setTimeout>
  /** Releases ownership after the delayed process-group cleanup finishes. */
  onTerminationComplete?: () => void
  /** Settles after the exit is reported and the session slot is released. */
  done?: Promise<void>
  writes: Promise<void>
  pendingBytes: number
  resumeOutput?: () => void
}

type SocketData = {
  session?: BridgeSession
}

// Copy each body once into its final allocation. Fragmented output must not
// repeatedly copy the entire prefix of an LSP message.
async function* lspMessages(reader: ReadableStreamDefaultReader<Uint8Array>, limit: number) {
  const header = new Uint8Array(64 * 1024)
  let headerSize = 0
  let body: Uint8Array | undefined
  let bodySize = 0
  try {
    for (;;) {
      const result = await reader.read()
      if (result.done) {
        if (headerSize || body) throw new Error("Metals sent a truncated LSP message")
        return
      }
      let offset = 0
      while (offset < result.value.length) {
        if (!body) {
          if (headerSize === header.length) throw new Error("Metals exceeded the LSP header limit")
          header[headerSize++] = result.value[offset++] ?? 0
          if (
            headerSize < 4 ||
            !headerSeparator.every((byte, i) => header[headerSize - 4 + i] === byte)
          )
            continue
          const length = contentLength(textDecoder.decode(header.subarray(0, headerSize - 4)))
          if (!Number.isSafeInteger(length) || length > limit)
            throw new Error("Metals exceeded the bridge message limit")
          body = new Uint8Array(length)
          bodySize = 0
          headerSize = 0
        }
        const count = Math.min(body.length - bodySize, result.value.length - offset)
        body.set(result.value.subarray(offset, offset + count), bodySize)
        offset += count
        bodySize += count
        if (bodySize === body.length) {
          yield textDecoder.decode(body)
          body = undefined
        }
      }
    }
  } finally {
    reader.releaseLock()
  }
}

function contentLength(header: string) {
  const match = /(?:^|\r\n)Content-Length:\s*(\d+)\s*(?:\r\n|$)/i.exec(header)
  if (!match?.[1]) throw new Error("Metals sent an LSP message without Content-Length")
  return Number.parseInt(match[1], 10)
}

function isAllowedOrigin(origin: string | null, allowedOrigins?: readonly string[]) {
  if (!origin) return false
  if (allowedOrigins) return allowedOrigins.includes(origin)
  try {
    const url = new URL(origin)
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]")
    )
  } catch {
    return false
  }
}

function normalizedPath(path: string | undefined) {
  const value = path ?? "/metals"
  return value.startsWith("/") ? value : `/${value}`
}

function protocolFor(token: string) {
  return `codemirror-scala.metals.v1.${token}`
}

/**
 * Whether the offered `Sec-WebSocket-Protocol` list contains the expected
 * protocol. Equal-length candidates are compared in constant time so
 * response timing does not reveal how much of the token matched. Only the
 * length check short-circuits, and the token length is not secret.
 */
function offersProtocol(header: string | null, expected: Uint8Array) {
  let found = false
  for (const value of (header ?? "").split(",")) {
    const candidate = textEncoder.encode(value.trim())
    if (candidate.byteLength === expected.byteLength && timingSafeEqual(candidate, expected)) {
      found = true
    }
  }
  return found
}

function clearKillTimer(session: BridgeSession) {
  if (session.killTimer === undefined) return
  clearTimeout(session.killTimer)
  session.killTimer = undefined
}

/**
 * Signal the Metals process group on POSIX or the direct child on Windows.
 * A missing process is treated as already exited. Return whether the signal
 * reached a process.
 */
function signalSession(session: BridgeSession, signal: NodeJS.Signals) {
  if (useProcessGroups) {
    try {
      process.kill(-session.process.pid, signal)
      return true
    } catch {
      // ESRCH. Every process in the group has already exited.
    }
  }
  if (session.exited) return false
  try {
    session.process.kill(signal)
    return true
  } catch {
    // The child exited between the check and the signal.
    return false
  }
}

function groupAlive(session: BridgeSession) {
  try {
    process.kill(-session.process.pid, 0)
    return true
  } catch {
    return false
  }
}

/** Disarm the kill timer and release ownership. Idempotent. Nothing is signalled afterwards. */
function finishTermination(session: BridgeSession) {
  clearKillTimer(session)
  if (session.terminated) return
  session.terminated = true
  session.onTerminationComplete?.()
}

function killSession(session: BridgeSession) {
  if (session.terminated) return
  signalSession(session, "SIGKILL")
  finishTermination(session)
}

function terminate(session: BridgeSession) {
  if (session.terminated || session.killTimer !== undefined) return
  if (!signalSession(session, "SIGTERM")) {
    finishTermination(session)
    return
  }
  const timer = setTimeout(() => {
    session.killTimer = undefined
    killSession(session)
  }, killGraceMs)
  timer.unref()
  session.killTimer = timer
}

function endWriter(session: BridgeSession) {
  try {
    void Promise.resolve(session.writer.end()).catch(() => {})
  } catch {
    // The stream may already have closed after a Metals startup failure.
  }
}

function cancelReaders(session: BridgeSession) {
  for (const reader of [session.stdout, session.stderr]) {
    try {
      void reader.cancel().catch(() => {})
    } catch {
      // The reader was already released.
    }
  }
}

function closeProcess(session: BridgeSession | undefined) {
  if (!session || session.stopped) return
  session.stopped = true
  session.resumeOutput?.()
  endWriter(session)
  terminate(session)
}

function exitReason(child: Bun.Subprocess) {
  return child.signalCode
    ? `Metals exited with signal ${child.signalCode}`
    : `Metals exited with code ${child.exitCode}`
}

function checkWorkspace(workspace: string) {
  let stats: ReturnType<typeof statSync>
  try {
    stats = statSync(workspace)
  } catch {
    throw new Error(`Workspace does not exist: ${workspace}`)
  }
  if (!stats.isDirectory()) throw new Error(`Workspace is not a directory: ${workspace}`)
}

const maxStderrChunkLength = 16 * 1024

async function forwardStderr(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  log: (message: string) => void,
) {
  const decoder = new TextDecoder()
  let pending = ""

  const flush = (finished: boolean) => {
    for (;;) {
      const newline = pending.indexOf("\n")
      if (newline < 0) break
      const line = pending.slice(0, newline).replace(/\r$/, "")
      pending = pending.slice(newline + 1)
      if (line) log(line)
    }
    while (pending.length >= maxStderrChunkLength) {
      log(pending.slice(0, maxStderrChunkLength))
      pending = pending.slice(maxStderrChunkLength)
    }
    if (finished && pending) {
      log(pending)
      pending = ""
    }
  }

  try {
    for (;;) {
      const result = await reader.read()
      if (result.done) break
      for (let offset = 0; offset < result.value.byteLength; offset += maxStderrChunkLength) {
        pending += decoder.decode(result.value.subarray(offset, offset + maxStderrChunkLength), {
          stream: true,
        })
        flush(false)
      }
    }
    pending += decoder.decode()
    flush(true)
  } finally {
    reader.releaseLock()
  }
}

/** Start a loopback-only WebSocket-to-stdio bridge for an installed Metals server. */
export function startMetalsBridge(options: MetalsBridgeOptions): MetalsBridge {
  return createBridge(options).bridge
}

function createBridge(options: MetalsBridgeOptions) {
  const hostname = options.hostname ?? "127.0.0.1"
  if (hostname !== "127.0.0.1" && hostname !== "localhost" && hostname !== "::1") {
    throw new Error("The Metals bridge only binds to a loopback address")
  }

  const path = normalizedPath(options.path)
  const token = options.token ?? crypto.randomUUID().replaceAll("-", "")
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) {
    throw new Error("The bridge token must be 16-128 browser-safe characters")
  }
  const expectedProtocol = protocolFor(token)
  const expectedProtocolBytes = textEncoder.encode(expectedProtocol)
  const port = options.port ?? 0
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("The bridge port must be an integer between 0 and 65535")
  }
  const maxMessageBytes = options.maxMessageBytes ?? 8 * 1024 * 1024
  const maxPendingBytes = options.maxPendingBytes ?? 2 * maxMessageBytes
  const maxSessions = options.maxSessions ?? 4
  for (const [name, value] of Object.entries({ maxMessageBytes, maxPendingBytes, maxSessions })) {
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new Error(`${name} must be a positive safe integer`)
  }
  checkWorkspace(options.workspace)
  const log = options.log ?? ((message: string) => console.error(message))
  const files = new WorkspaceFiles(options.workspace, maxMessageBytes)
  // Shared across sessions so conflict checks and replacements cannot interleave.
  let fileOperations = Promise.resolve()
  // File failures receive an error response and leave the Metals connection open.
  const fileOperation = (
    socket: Bun.ServerWebSocket<SocketData>,
    session: BridgeSession,
    method: "scala/readFile" | "scala/writeFile",
    id: string | number,
    params: { uri?: unknown; text?: unknown; expectedText?: unknown } | undefined,
  ) => {
    const operation = fileOperations.then(async () => {
      let response: Record<string, unknown>
      try {
        if (method === "scala/writeFile" && !options.writeFiles)
          throw new WorkspaceFileError(
            "Disk saving is disabled; start the bridge with --write-files",
          )
        const result =
          method === "scala/readFile"
            ? await files.read(params?.uri)
            : await files.write(params?.uri, params?.text, params?.expectedText)
        response = { jsonrpc: "2.0", id, result }
      } catch (error) {
        // Only WorkspaceFileError messages are written for clients. Host paths
        // and operating-system error text stay in this log.
        const known = error instanceof WorkspaceFileError
        const message = known ? error.message : "File operation failed"
        const detail = known ? error.detail : error instanceof Error ? error.message : String(error)
        if (detail) log(`Metals bridge: ${method} rejected: ${message} (${detail})`)
        response = { jsonrpc: "2.0", id, error: { code: -32001, message } }
      }
      try {
        if (socket.send(JSON.stringify(response)) === 0 && !session.stopped)
          log(`Metals bridge: WebSocket dropped a ${method} response`)
      } catch {
        // The socket closed while the file operation ran.
      }
    })
    fileOperations = operation
    return operation
  }
  const sessions = new Set<BridgeSession>()
  // Exited sessions free capacity immediately. Descendants remain owned until
  // the delayed SIGKILL runs or `stop()` cleans them up.
  const ownedSessions = new Set<BridgeSession>()
  let stopPromise: Promise<void> | undefined

  const server = Bun.serve<SocketData>({
    hostname,
    port,
    fetch(request, bunServer) {
      const url = new URL(request.url)
      if (url.pathname !== path) return new Response("Not found", { status: 404 })
      if (!isAllowedOrigin(request.headers.get("origin"), options.allowedOrigins)) {
        return new Response("Origin not allowed", { status: 403 })
      }
      if (!offersProtocol(request.headers.get("sec-websocket-protocol"), expectedProtocolBytes))
        return new Response("Unauthorized", { status: 401 })

      if (stopPromise || sessions.size >= maxSessions)
        return new Response("Bridge at capacity", { status: 503 })
      const upgraded = bunServer.upgrade(request, {
        data: {},
        headers: { "Sec-WebSocket-Protocol": expectedProtocol },
      })
      return upgraded ? undefined : new Response("Upgrade failed", { status: 400 })
    },
    websocket: {
      maxPayloadLength: maxMessageBytes,
      backpressureLimit: maxPendingBytes,
      closeOnBackpressureLimit: true,
      drain(socket) {
        socket.data.session?.resumeOutput?.()
      },
      open(socket) {
        if (stopPromise || sessions.size >= maxSessions) {
          socket.close(1013, "Bridge at capacity")
          return
        }
        let child: Bun.Subprocess<"pipe", "pipe", "pipe">
        try {
          child = Bun.spawn([options.command ?? "metals", ...(options.args ?? [])], {
            cwd: options.workspace,
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
            detached: useProcessGroups,
          })
        } catch (error) {
          log(
            `Metals bridge: Failed to start Metals: ${error instanceof Error ? error.message : String(error)}`,
          )
          socket.close(1011, "Failed to start Metals")
          return
        }
        const session: BridgeSession = {
          process: child,
          writer: child.stdin,
          stdout: child.stdout.getReader(),
          stderr: child.stderr.getReader(),
          stopped: false,
          exited: false,
          terminated: false,
          writes: Promise.resolve(),
          pendingBytes: 0,
        }
        socket.data.session = session
        sessions.add(session)
        ownedSessions.add(session)
        session.onTerminationComplete = () => ownedSessions.delete(session)
        // Registered before any other reaction to `exited`, so the flag is set
        // before stdout's end-of-stream check below observes it.
        const exited = child.exited.then(() => {
          session.exited = true
        })

        const stdoutTask = (async () => {
          try {
            for await (const body of lspMessages(session.stdout, maxMessageBytes)) {
              if (session.stopped) break
              JSON.parse(body)
              const drained = new Promise<void>((resolve) => {
                session.resumeOutput = resolve
              })
              const sent = socket.send(body)
              if (sent === 0) throw new Error("WebSocket dropped an LSP message")
              if (sent === -1) {
                // Bun already queued this message. Never resend it. Register
                // the waiter before send so a synchronous drain cannot be lost.
                if (socket.getBufferedAmount() > 0) await drained
                // Leave Bun's writable callback before sending again. Resuming
                // directly in its microtask can strand the next buffered write.
                await Bun.sleep(0)
              }
              session.resumeOutput = undefined
              if (session.stopped) break
            }
          } catch (error) {
            if (!session.stopped) {
              log(`Metals bridge: ${error instanceof Error ? error.message : String(error)}`)
              socket.close(1011, "Metals bridge error")
              closeProcess(session)
            }
          } finally {
            if (!session.stopped && !session.exited) {
              // Stdout often reaches EOF before the exit is observed.
              await Promise.race([exited, Bun.sleep(100)])
              if (!session.stopped && !session.exited) {
                log("Metals bridge: Metals closed stdout unexpectedly")
                socket.close(1011, "Metals stdout closed")
                closeProcess(session)
              }
            }
          }
        })()

        const stderrTask = forwardStderr(session.stderr, log).catch((error) => {
          if (!session.stopped) {
            log(`Metals bridge stderr: ${error instanceof Error ? error.message : String(error)}`)
          }
        })

        session.done = exited.then(async () => {
          // Forward output Metals wrote before exiting, but a descendant that
          // inherited the pipes must not keep the session open.
          await Promise.race([
            Promise.allSettled([stdoutTask, stderrTask]),
            Bun.sleep(exitOutputGraceMs),
          ])
          const reportExit = !session.stopped
          session.stopped = true
          session.resumeOutput?.()
          endWriter(session)
          cancelReaders(session)
          if (reportExit) {
            if (child.exitCode === 0) {
              socket.close(1000, "Metals process exited")
            } else {
              const reason = exitReason(child)
              log(`Metals bridge: ${reason}`)
              socket.close(1011, reason)
            }
          }
          // Clean up descendants still in the Metals process group. An empty
          // group is never signalled again. Its id may be reused from now on.
          if (useProcessGroups && !session.terminated && groupAlive(session)) terminate(session)
          else finishTermination(session)
          sessions.delete(session)
        })
      },
      message(socket, message) {
        const session = socket.data.session
        if (!session || session.stopped) return
        const body = typeof message === "string" ? message : textDecoder.decode(message)
        const bytes = textEncoder.encode(body)
        if (bytes.byteLength > maxMessageBytes) {
          socket.close(1009, "Message too large")
          closeProcess(session)
          return
        }
        let parsed: {
          jsonrpc?: string
          id?: unknown
          method?: unknown
          params?: { uri?: unknown; text?: unknown; expectedText?: unknown }
        }
        try {
          parsed = JSON.parse(body)
          if (!parsed || typeof parsed !== "object" || parsed.jsonrpc !== "2.0") {
            throw new Error("Expected a JSON-RPC 2.0 object")
          }
        } catch (error) {
          log(`Metals bridge: ${error instanceof Error ? error.message : String(error)}`)
          socket.close(1003, "Invalid JSON-RPC message")
          closeProcess(session)
          return
        }
        const method = parsed.method
        const id = parsed.id
        const fileMethod = method === "scala/readFile" || method === "scala/writeFile"
        if (fileMethod && typeof id !== "string" && typeof id !== "number") {
          // Bridge file notifications and invalid ids cannot receive responses.
          // Ignore them while keeping the Metals session open.
          log(`Metals bridge: Ignored ${method} without a string or number id`)
          return
        }
        const header = `Content-Length: ${bytes.byteLength}\r\n\r\n`
        const size = header.length + bytes.byteLength
        if (session.pendingBytes + size > maxPendingBytes) {
          socket.close(1013, "Metals input queue full")
          closeProcess(session)
          return
        }
        session.pendingBytes += size
        session.writes = session.writes
          .then(async () => {
            if (session.stopped) return
            if (fileMethod) {
              await fileOperation(socket, session, method, id as string | number, parsed.params)
              return
            }
            await session.writer.write(header)
            await session.writer.write(bytes)
            await session.writer.flush()
          })
          .catch((error) => {
            if (!session.stopped) {
              log(`Metals bridge stdin: ${error instanceof Error ? error.message : String(error)}`)
              socket.close(1011, "Metals stdin closed")
              closeProcess(session)
            }
          })
          .finally(() => {
            session.pendingBytes -= size
          })
      },
      close(socket) {
        const session = socket.data.session
        closeProcess(session)
      },
    },
  })

  const boundPort = server.port
  if (boundPort === undefined) throw new Error("Bun did not report the Metals bridge port")
  const urlHost = hostname === "::1" ? "[::1]" : hostname
  const url = `ws://${urlHost}:${boundPort}${path}`

  const bridge: MetalsBridge = {
    hostname,
    port: boundPort,
    path,
    token,
    url,
    async stop() {
      if (!stopPromise) {
        // Include sessions whose group was already SIGKILLed but whose exit
        // has not been reported yet.
        const snapshot = [...new Set([...ownedSessions, ...sessions])]
        stopPromise = (async () => {
          for (const session of snapshot) closeProcess(session)
          // Stop listening immediately, then wait a bounded time for the
          // children we own. Bun's stop promise can outlive closed WebSockets.
          void server.stop(true).catch((error) => {
            log(`Metals bridge shutdown: ${error instanceof Error ? error.message : String(error)}`)
          })
          const settled = Promise.allSettled(snapshot.map((session) => session.done))
          let timer: ReturnType<typeof setTimeout> | undefined
          await Promise.race([
            settled,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, stopTimeoutMs)
            }),
          ])
          clearTimeout(timer)
          for (const session of snapshot) {
            // Do not leave a pending SIGKILL behind. The caller may exit now.
            killSession(session)
            cancelReaders(session)
            sessions.delete(session)
            ownedSessions.delete(session)
          }
        })()
      }
      await stopPromise
    },
  }
  return {
    bridge,
    /** SIGKILL every owned process group synchronously, for a process about to exit. */
    killNow() {
      for (const session of new Set([...ownedSessions, ...sessions])) {
        session.stopped = true
        killSession(session)
      }
    },
  }
}

const usage = `Usage: codemirror-scala-metals-bridge [options]

Bridge browser WebSocket connections to a host-installed Metals language server.
Prints the endpoint URL and token to stdout; logs go to stderr.

Options:
  --workspace <dir>    Working directory for Metals (default: current directory)
  --write-files       Allow saving existing Scala files inside the workspace
  --port <number>      Loopback port, 0 for an ephemeral port (default: 0)
  --hostname <host>    127.0.0.1, localhost or ::1 (default: 127.0.0.1)
  --command <path>     Metals executable (default: metals)
  --token <token>      16-128 characters from [A-Za-z0-9_-] (default: random)
  -h, --help           Show this help

Environment:
  METALS_BRIDGE_TOKEN  Token used when --token is omitted; keeps it out of ps output.

Options also accept the --name=value form.
`

const cliOptions = ["workspace", "port", "hostname", "command", "token"] as const
type CliOption = (typeof cliOptions)[number]

function parseCliArguments(argv: readonly string[]) {
  const values: Partial<Record<CliOption, string>> = {}
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index] ?? ""
    if (!argument.startsWith("-")) throw new Error(`Unexpected argument: ${argument}`)
    const equals = argument.indexOf("=")
    const name = (equals < 0 ? argument : argument.slice(0, equals)).replace(/^--/, "")
    if (!argument.startsWith("--") || !(cliOptions as readonly string[]).includes(name)) {
      throw new Error(`Unknown option: ${equals < 0 ? argument : argument.slice(0, equals)}`)
    }
    let value: string | undefined
    if (equals >= 0) value = argument.slice(equals + 1)
    else {
      value = argv[index + 1]
      if (value?.startsWith("-")) value = undefined
      else index++
    }
    if (!value) throw new Error(`Missing value for --${name}`)
    values[name as CliOption] = value
  }
  return values
}

function parsePort(value: string | undefined) {
  if (value === undefined) return 0
  if (!/^\d+$/.test(value)) throw new Error(`--port must be a decimal integer, got "${value}"`)
  const port = Number.parseInt(value, 10)
  if (port > 65535) throw new Error("--port must be between 0 and 65535")
  return port
}

function runCli() {
  // Check --help before anything else, so it works alongside invalid options.
  const argv = Bun.argv.slice(2)
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(usage)
    return
  }
  let created: ReturnType<typeof createBridge>
  try {
    const writeFiles = argv.includes("--write-files")
    const parsed = parseCliArguments(argv.filter((value) => value !== "--write-files"))
    const workspace = parsed.workspace ?? process.cwd()
    checkWorkspace(workspace)
    created = createBridge({
      workspace,
      writeFiles,
      hostname: parsed.hostname,
      port: parsePort(parsed.port),
      command: parsed.command,
      token: parsed.token ?? (process.env.METALS_BRIDGE_TOKEN || undefined),
    })
  } catch (error) {
    console.error(`metals-bridge: ${error instanceof Error ? error.message : String(error)}`)
    console.error("Run with --help for usage.")
    process.exit(1)
  }
  const { bridge, killNow } = created
  // Metals runs in its own process group, so it outlives this process unless
  // every way out of it stops the children first.
  process.on("exit", killNow)
  const crash = (error: unknown) => {
    killNow()
    try {
      console.error(
        `metals-bridge: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      )
    } catch {
      // stderr is gone. Exiting still matters.
    }
    process.exit(1)
  }
  process.on("uncaughtException", crash)
  process.on("unhandledRejection", crash)
  let stopping = false
  for (const [signal, number] of [
    ["SIGHUP", 1],
    ["SIGINT", 2],
    ["SIGTERM", 15],
  ] as const) {
    try {
      process.on(signal, () => {
        if (stopping) {
          // A second signal forces immediate child cleanup.
          killNow()
          process.exit(128 + number)
        }
        stopping = true
        void bridge.stop().then(() => process.exit(0))
      })
    } catch {
      // The platform does not deliver this signal.
    }
  }
  console.log(`Metals bridge listening at ${bridge.url}`)
  console.log(`Metals bridge token: ${bridge.token}`)
}

if (import.meta.main) runCli()
