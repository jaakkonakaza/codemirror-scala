import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { constants as osConstants, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { type MetalsBridge, startMetalsBridge } from "../../dist/metals-bridge.js"

const packageRoot = resolve(import.meta.dir, "../..")
const fixtures = join(import.meta.dir, "../fixtures")
const cli = join(packageRoot, "dist/metals-bridge.js")
const nodePath = Bun.which("node")
// Shell-script launchers, process groups, and POSIX signals do not exist on Windows.
const posix = process.platform !== "win32"
const posixTest = test.skipIf(!posix)

let bridge: MetalsBridge | undefined

afterEach(async () => {
  await bridge?.stop()
  bridge = undefined
})

describe("Metals bridge boundary", () => {
  test("rejects non-loopback bindings", () => {
    expect(() => startMetalsBridge({ workspace: tmpdir(), hostname: "0.0.0.0" })).toThrow(
      "only binds to a loopback address",
    )
  })

  test("requires a browser Origin before WebSocket upgrade", async () => {
    bridge = startMetalsBridge({ workspace: tmpdir(), log: () => {} })
    const response = await fetch(bridge.url.replace("ws://", "http://"))
    expect(response.status).toBe(403)
  })

  test("uses an unguessable token and an ephemeral port by default", () => {
    bridge = startMetalsBridge({ workspace: tmpdir(), log: () => {} })
    expect(bridge.hostname).toBe("127.0.0.1")
    expect(bridge.port).toBeGreaterThan(0)
    expect(bridge.token.length).toBeGreaterThanOrEqual(16)
  })

  test("translates WebSocket JSON frames to LSP stdio framing", async () => {
    const token = "0123456789abcdef0123456789abcdef"
    bridge = startMetalsBridge({
      workspace: packageRoot,
      command: process.execPath,
      args: ["run", `${fixtures}/fake-metals.ts`],
      token,
      allowedOrigins: ["http://localhost:5173"],
      log: () => {},
    })

    const BunWebSocket = WebSocket as unknown as {
      new (url: string, options: Bun.WebSocketOptions): WebSocket
    }
    const socket = new BunWebSocket(bridge.url, {
      protocols: [`codemirror-scala.metals.v1.${token}`],
      headers: { Origin: "http://localhost:5173" },
    })
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true })
      socket.addEventListener("error", () => reject(new Error("WebSocket failed to open")), {
        once: true,
      })
    })

    const response = new Promise<Record<string, unknown>>((resolve, reject) => {
      socket.addEventListener(
        "message",
        (event) => resolve(JSON.parse(String(event.data)) as Record<string, unknown>),
        { once: true },
      )
      socket.addEventListener("error", () => reject(new Error("WebSocket response failed")), {
        once: true,
      })
    })
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "initialize", params: {} }))

    expect(await response).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: {
        capabilities: {
          textDocumentSync: { openClose: true, change: 1, save: { includeText: true } },
          hoverProvider: true,
          completionProvider: { triggerCharacters: ["."] },
        },
      },
    })
    socket.close()
  })

  test("closes the WebSocket when Metals exits immediately", async () => {
    const token = "immediateexit0123456789abcdef012345"
    const logs: string[] = []
    bridge = startMetalsBridge({
      workspace: packageRoot,
      command: process.execPath,
      args: ["run", `${fixtures}/exit-immediately.ts`],
      token,
      allowedOrigins: ["http://localhost:5173"],
      log: (message) => logs.push(message),
    })

    const BunWebSocket = WebSocket as unknown as {
      new (url: string, options: Bun.WebSocketOptions): WebSocket
    }
    const socket = new BunWebSocket(bridge.url, {
      protocols: [`codemirror-scala.metals.v1.${token}`],
      headers: { Origin: "http://localhost:5173" },
    })
    const closed = new Promise<CloseEvent>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("WebSocket remained open")), 2_000)
      socket.addEventListener(
        "close",
        (event) => {
          clearTimeout(timeout)
          resolve(event)
        },
        { once: true },
      )
    })

    const event = await closed
    expect(event.code).toBe(1011)
    expect(event.reason).toContain("exited with code 17")
    expect(logs).toContain("fixture exited immediately")
  })

  test("closes only the connection when Metals cannot be started", async () => {
    const token = "missingcommand0123456789abcdef0123"
    const logs: string[] = []
    bridge = startMetalsBridge({
      workspace: packageRoot,
      command: "/definitely/missing/metals",
      token,
      allowedOrigins: ["http://localhost:5173"],
      log: (message) => logs.push(message),
    })

    const BunWebSocket = WebSocket as unknown as {
      new (url: string, options: Bun.WebSocketOptions): WebSocket
    }
    const socket = new BunWebSocket(bridge.url, {
      protocols: [`codemirror-scala.metals.v1.${token}`],
      headers: { Origin: "http://localhost:5173" },
    })
    const event = await new Promise<CloseEvent>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("WebSocket remained open")), 2_000)
      socket.addEventListener(
        "close",
        (closeEvent) => {
          clearTimeout(timeout)
          resolve(closeEvent)
        },
        { once: true },
      )
    })

    expect(event.code).toBe(1011)
    expect(event.reason).toContain("start Metals")
    expect(logs.some((message) => message.includes("Failed to start Metals"))).toBe(true)
  })

  test("streams stderr incrementally without retaining unbounded lines", async () => {
    const token = "stderrstream0123456789abcdef01234567"
    const logs: string[] = []
    let receivedFirstLine: (() => void) | undefined
    const firstLine = new Promise<void>((resolve) => {
      receivedFirstLine = resolve
    })
    bridge = startMetalsBridge({
      workspace: packageRoot,
      command: process.execPath,
      args: ["run", `${fixtures}/stderr-metals.ts`],
      token,
      allowedOrigins: ["http://localhost:5173"],
      log: (message) => {
        logs.push(message)
        if (message === "first stderr line") receivedFirstLine?.()
      },
    })

    const BunWebSocket = WebSocket as unknown as {
      new (url: string, options: Bun.WebSocketOptions): WebSocket
    }
    const socket = new BunWebSocket(bridge.url, {
      protocols: [`codemirror-scala.metals.v1.${token}`],
      headers: { Origin: "http://localhost:5173" },
    })
    const closed = new Promise<void>((resolve) => {
      socket.addEventListener("close", () => resolve(), { once: true })
    })

    await firstLine
    expect(socket.readyState).toBe(WebSocket.OPEN)
    await closed

    const stderrChunks = logs.filter(
      (message) => message === "first stderr line" || /^x+$/.test(message),
    )
    expect(stderrChunks.some((message) => message === "first stderr line")).toBe(true)
    expect(stderrChunks.filter((message) => /^x+$/.test(message)).join("").length).toBe(100_000)
    expect(Math.max(...stderrChunks.map((message) => message.length))).toBeLessThanOrEqual(
      16 * 1024,
    )
  })
})

async function connect() {
  if (!bridge) throw new Error("Bridge not started")
  const Socket = WebSocket as unknown as {
    new (url: string, options: Bun.WebSocketOptions): WebSocket
  }
  const socket = new Socket(bridge.url, {
    protocols: [`codemirror-scala.metals.v1.${bridge.token}`],
    headers: { Origin: "http://localhost:5173" },
  })
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true })
    socket.addEventListener("error", () => reject(new Error("Connection failed")), { once: true })
  })
  return socket
}

function closed(socket: WebSocket) {
  return new Promise<CloseEvent>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Socket did not close")), 3000)
    socket.addEventListener(
      "close",
      (event) => {
        clearTimeout(timer)
        resolve(event)
      },
      { once: true },
    )
  })
}

test.each([NaN, -1, 65536, 1.5])("rejects invalid port %s", (port) => {
  expect(() => startMetalsBridge({ workspace: packageRoot, port, log: () => {} })).toThrow(
    "port must be an integer",
  )
})

test.each([
  ["/wrong", "http://localhost:5173", "wrong", 404],
  ["/metals", "https://example.com", "wrong", 403],
  ["/metals", "http://localhost:5173", "wrong", 401],
] as const)("rejects HTTP boundary %s %s", async (path, origin, token, status) => {
  bridge = startMetalsBridge({ workspace: packageRoot, log: () => {} })
  const response = await fetch(`http://127.0.0.1:${bridge.port}${path}`, {
    headers: { origin, "sec-websocket-protocol": token },
  })
  expect(response.status).toBe(status)
})

test("rejects near-miss tokens and accepts the exact one among several protocols", async () => {
  const token = "nearMissToken0123456789"
  bridge = startMetalsBridge({ workspace: packageRoot, token, log: () => {} })
  const status = async (protocol: string) =>
    (
      await fetch(`http://127.0.0.1:${bridge?.port}/metals`, {
        headers: { origin: "http://localhost:5173", "sec-websocket-protocol": protocol },
      })
    ).status
  const exact = `codemirror-scala.metals.v1.${token}`
  for (const nearMiss of [
    `${exact.slice(0, -1)}8`,
    exact.slice(0, -1),
    `${exact}0`,
    `X${exact.slice(1)}`,
    exact.toUpperCase(),
    `codemirror-scala.metals.v1.${token.slice(0, 8)}, codemirror-scala.metals.v1.`,
  ]) {
    expect(await status(nearMiss)).toBe(401)
  }
  // An authenticated fetch still needs a WebSocket upgrade.
  expect(await status(`other, ${exact} ,more`)).toBe(400)
})

test.each(['{"method":"initialize"}', "[]", "broken"])(
  "rejects invalid JSON-RPC frame %s",
  async (message) => {
    bridge = startMetalsBridge({
      workspace: packageRoot,
      command: process.execPath,
      args: [`${fixtures}/fake-metals.ts`],
      log: () => {},
    })
    const socket = await connect()
    const done = closed(socket)
    socket.send(message)
    expect((await done).code).toBe(1003)
  },
)

test("enforces message limits before accepting oversized frames", async () => {
  bridge = startMetalsBridge({
    workspace: packageRoot,
    command: process.execPath,
    args: [`${fixtures}/fake-metals.ts`],
    maxMessageBytes: 128,
    log: () => {},
  })
  const socket = await connect()
  const done = closed(socket)
  socket.send(JSON.stringify({ jsonrpc: "2.0", method: "large", params: "x".repeat(512) }))
  // Bun may terminate oversized frames before it can send a close frame.
  expect([1009, 1006]).toContain((await done).code)
})

test("bounds the stdin queue when a child stops reading", async () => {
  bridge = startMetalsBridge({
    workspace: packageRoot,
    command: process.execPath,
    args: ["-e", "setInterval(() => {}, 1000)"],
    maxPendingBytes: 128,
    log: () => {},
  })
  const socket = await connect()
  const done = closed(socket)
  socket.send(JSON.stringify({ jsonrpc: "2.0", method: "large", params: "x".repeat(512) }))
  expect((await done).code).toBe(1013)
})

test("limits concurrent Metals sessions", async () => {
  bridge = startMetalsBridge({
    workspace: packageRoot,
    command: process.execPath,
    args: [`${fixtures}/fake-metals.ts`],
    maxSessions: 1,
    log: () => {},
  })
  const socket = await connect()
  const response = await fetch(bridge.url.replace("ws://", "http://"), {
    headers: {
      origin: "http://localhost:5173",
      "sec-websocket-protocol": `codemirror-scala.metals.v1.${bridge.token}`,
    },
  })
  expect(response.status).toBe(503)
  socket.close()
})

test("handles a child exit while a large stdin flush is pending", async () => {
  bridge = startMetalsBridge({
    workspace: packageRoot,
    command: process.execPath,
    args: ["-e", "setTimeout(() => process.exit(17), 100)"],
    log: () => {},
  })
  const socket = await connect()
  const done = closed(socket)
  socket.send(
    JSON.stringify({ jsonrpc: "2.0", method: "large", params: "x".repeat(4 * 1024 * 1024) }),
  )
  expect((await done).code).toBe(1011)
  await bridge.stop()
})

test("serializes queued requests without corrupting LSP frames", async () => {
  bridge = startMetalsBridge({
    workspace: packageRoot,
    command: process.execPath,
    args: [`${fixtures}/fake-metals.ts`],
    log: () => {},
  })
  const socket = await connect()
  const ids: number[] = []
  const done = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Missing responses")), 3000)
    socket.addEventListener("message", (event) => {
      ids.push(JSON.parse(String(event.data)).id)
      if (ids.length === 20) {
        clearTimeout(timer)
        resolve()
      }
    })
  })
  for (let id = 0; id < 20; id++)
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "initialize",
        params: { text: "x".repeat(8192) },
      }),
    )
  await done
  expect(ids).toEqual(Array.from({ length: 20 }, (_, i) => i))
  socket.close()
})

test("reads split headers and UTF-8 bodies, and multiple coalesced frames", async () => {
  bridge = startMetalsBridge({
    workspace: packageRoot,
    command: process.execPath,
    args: [`${fixtures}/fragmented-metals.ts`],
    maxMessageBytes: 128,
    log: () => {},
  })
  const Socket = WebSocket as unknown as {
    new (url: string, options: Bun.WebSocketOptions): WebSocket
  }
  const socket = new Socket(bridge.url, {
    protocols: [`codemirror-scala.metals.v1.${bridge.token}`],
    headers: { Origin: "http://localhost:5173" },
  })
  const received: unknown[] = []
  const done = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Missing fragmented messages")), 3000)
    socket.addEventListener("message", (event) => {
      received.push(JSON.parse(String(event.data)))
      if (received.length === 10) {
        clearTimeout(timer)
        resolve()
      }
    })
  })
  await done
  expect(received).toEqual(
    Array.from({ length: 10 }, (_, id) => ({ jsonrpc: "2.0", id, result: "日本語" })),
  )
  socket.close()
})

posixTest.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)(
  "CLI %s stops its Metals child",
  async (signal) => {
    const directory = await mkdtemp(join(tmpdir(), "scala-bridge-signal-"))
    const pidFile = join(directory, "child.pid")
    const launcher = join(directory, "metals")
    await writeFile(
      launcher,
      `#!/bin/sh\nexec '${process.execPath}' '${join(fixtures, "bridge-child.ts")}' '${pidFile}'\n`,
      { mode: 0o700 },
    )
    const child = Bun.spawn(
      [process.execPath, cli, "--command", launcher, "--token", "signaltest0123456789"],
      { stdout: "pipe", stderr: "pipe" },
    )
    const reader = child.stdout.getReader()
    let socket: WebSocket | undefined
    let metalsPid: number | undefined
    try {
      let output = ""
      while (!output.includes("Metals bridge token:")) {
        const result = await reader.read()
        if (result.done) throw new Error("CLI exited before listening")
        output += new TextDecoder().decode(result.value)
      }
      const url = /ws:\/\/[^\s]+/.exec(output)?.[0]
      if (!url) throw new Error("CLI did not report its URL")
      const Socket = WebSocket as unknown as {
        new (url: string, options: Bun.WebSocketOptions): WebSocket
      }
      socket = new Socket(url, {
        protocols: ["codemirror-scala.metals.v1.signaltest0123456789"],
        headers: { Origin: "http://localhost:5173" },
      })
      const deadline = Date.now() + 3000
      while (!existsSync(pidFile)) {
        if (Date.now() > deadline) throw new Error("Metals child did not start")
        await Bun.sleep(10)
      }
      metalsPid = Number(await readFile(pidFile, "utf8"))
      child.kill(signal)
      expect(await child.exited).toBe(0)
      const pid = metalsPid
      expect(() => process.kill(pid, 0)).toThrow()
      expect(await new Response(child.stderr).text()).toBe("")
    } finally {
      socket?.close()
      reader.releaseLock()
      if (child.exitCode === null) child.kill()
      if (metalsPid) {
        try {
          process.kill(metalsPid)
        } catch {}
      }
      await child.exited
      await rm(directory, { recursive: true, force: true })
    }
  },
  10000,
)

test("CLI rejects nonnumeric and missing port values", async () => {
  for (const args of [["--port", "wat"], ["--port"], ["--port", "--token", "0123456789abcdef"]]) {
    const result = Bun.spawnSync([process.execPath, cli, ...args])
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout.toString()).not.toContain("listening")
  }
})

test.skipIf(!nodePath)(
  "pauses a slow WebSocket reader and delivers every LSP message once after drain",
  async () => {
    bridge = startMetalsBridge({
      workspace: packageRoot,
      command: process.execPath,
      args: [`${fixtures}/flood-metals.ts`],
      maxMessageBytes: 128 * 1024,
      maxPendingBytes: 2 * 1024 * 1024,
      log: () => {},
    })
    // Node's socket.pause() stops TCP reads.
    // Bun can buffer reads internally, preventing server backpressure.
    const client = Bun.spawn(
      [
        nodePath ?? "node",
        `${fixtures}/slow-websocket-reader.mjs`,
        String(bridge.port),
        bridge.token,
      ],
      { stdout: "pipe", stderr: "pipe" },
    )
    const reader = client.stdout.getReader()
    try {
      const first = await reader.read()
      expect(new TextDecoder().decode(first.value)).toContain("paused")
      const exitCode = await client.exited
      expect(await new Response(client.stderr).text()).toBe("")
      expect(exitCode).toBe(0)
    } finally {
      reader.releaseLock()
      if (client.exitCode === null) client.kill()
      await client.exited
    }
  },
  15000,
)

async function readCliEndpoint(child: Bun.Subprocess<"ignore", "pipe", "pipe">) {
  const reader = child.stdout.getReader()
  let output = ""
  try {
    while (!output.includes("Metals bridge token:")) {
      const result = await reader.read()
      if (result.done) throw new Error(`CLI exited before listening: ${output}`)
      output += new TextDecoder().decode(result.value)
    }
  } finally {
    reader.releaseLock()
  }
  const url = /ws:\/\/\S+/.exec(output)?.[0]
  const token = /Metals bridge token: (\S+)/.exec(output)?.[1]
  if (!url || !token) throw new Error(`CLI did not report its endpoint: ${output}`)
  return { url, token, output }
}

async function readRest(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  let output = ""
  for (let result = await reader.read(); !result.done; result = await reader.read())
    output += new TextDecoder().decode(result.value)
  return output
}

function cliSocket(url: string, token: string) {
  const Socket = WebSocket as unknown as {
    new (url: string, options: Bun.WebSocketOptions): WebSocket
  }
  return new Socket(url, {
    protocols: [`codemirror-scala.metals.v1.${token}`],
    headers: { Origin: "http://localhost:5173" },
  })
}

function processAlive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const termIgnoringMetals = join(fixtures, "term-ignoring-metals.sh")

/** Resolves with the fixture's pid once it reports that SIGTERM is ignored. */
function fixtureReady(socket: WebSocket) {
  return new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Fixture did not report readiness")), 3000)
    socket.addEventListener("message", function listener(event) {
      const message = JSON.parse(String(event.data))
      if (message.method !== "fixture/ready") return
      clearTimeout(timer)
      socket.removeEventListener("message", listener)
      resolve(message.params.pid)
    })
  })
}

async function waitUntil(condition: () => boolean | Promise<boolean>, timeout = 5000) {
  const deadline = Date.now() + timeout
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("Condition was not reached")
    await Bun.sleep(10)
  }
}

/**
 * Records every process-group signal the in-process bridge sends and every
 * pending SIGKILL grace timer with a 2000 ms delay.
 */
function observeTermination() {
  const realKill = process.kill
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  const signals: Array<[pid: number, signal: string | number | undefined]> = []
  const armed = new Set<unknown>()
  process.kill = ((pid: number, signal?: string | number) => {
    if (pid < 0) signals.push([pid, signal])
    return realKill.call(process, pid, signal)
  }) as typeof process.kill
  globalThis.setTimeout = ((callback: () => void, delay?: number) => {
    if (delay !== 2000) return realSetTimeout(callback, delay)
    const handle = realSetTimeout(() => {
      armed.delete(handle)
      callback()
    }, delay)
    armed.add(handle)
    return handle
  }) as typeof setTimeout
  globalThis.clearTimeout = ((handle?: Parameters<typeof clearTimeout>[0]) => {
    armed.delete(handle)
    realClearTimeout(handle)
  }) as typeof clearTimeout
  return {
    signals,
    armed,
    restore() {
      process.kill = realKill
      globalThis.setTimeout = realSetTimeout
      globalThis.clearTimeout = realClearTimeout
    },
  }
}

describe("Metals child lifecycle", () => {
  posixTest(
    "sends no signal and arms no timer for a session after its SIGKILL",
    async () => {
      const observed = observeTermination()
      try {
        bridge = startMetalsBridge({
          workspace: packageRoot,
          command: "/bin/sh",
          args: [termIgnoringMetals],
          maxSessions: 1,
          log: () => {},
        })
        const url = bridge.url.replace("ws://", "http://")
        const headers = {
          origin: "http://localhost:5173",
          "sec-websocket-protocol": `codemirror-scala.metals.v1.${bridge.token}`,
        }
        const socket = await connect()
        const pid = await fixtureReady(socket)
        // The group ignores SIGTERM. The session exits after the grace timer sends SIGKILL.
        socket.close()

        await waitUntil(async () => (await fetch(url, { headers })).status !== 503, 8000)
        const forGroup = observed.signals.filter(([target]) => target === -pid)
        expect(forGroup.map(([, signal]) => signal)).toEqual(["SIGTERM", "SIGKILL"])
        expect(observed.armed.size).toBe(0)
        expect(processAlive(pid)).toBe(false)
        await bridge.stop()
        expect(observed.signals.filter(([target]) => target === -pid)).toHaveLength(2)
        expect(observed.armed.size).toBe(0)
      } finally {
        observed.restore()
      }
    },
    15000,
  )

  posixTest("stop() leaves no kill timer armed for descendants of an exited Metals", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scala-bridge-armed-"))
    const observed = observeTermination()
    let pid: number | undefined
    try {
      bridge = startMetalsBridge({
        workspace: directory,
        command: "/bin/sh",
        args: ["-c", '(trap "" TERM; exec sleep 30) & echo $! > child.pid; exit 3'],
        log: () => {},
      })
      const socket = await connect()
      expect((await closed(socket)).reason).toBe("Metals exited with code 3")
      pid = Number(await readFile(join(directory, "child.pid"), "utf8"))
      // The descendant ignored SIGTERM, so its grace timer is pending.
      expect(observed.armed.size).toBe(1)
      await bridge.stop()
      expect(observed.armed.size).toBe(0)
      expect(observed.signals.at(-1)?.[1]).toBe("SIGKILL")
      const descendant = pid
      await waitUntil(() => !processAlive(descendant), 1000)
    } finally {
      observed.restore()
      if (pid && processAlive(pid)) process.kill(pid, "SIGKILL")
      await rm(directory, { recursive: true, force: true })
    }
  })

  posixTest("stop() kills descendants of sessions that already freed their capacity", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scala-bridge-finished-group-"))
    let pid: number | undefined
    try {
      bridge = startMetalsBridge({
        workspace: directory,
        command: "/bin/sh",
        args: ["-c", '(trap "" TERM; exec sleep 30) & echo $! > child.pid; exit 3'],
        log: () => {},
      })
      const socket = await connect()
      expect((await closed(socket)).reason).toBe("Metals exited with code 3")
      pid = Number(await readFile(join(directory, "child.pid"), "utf8"))
      // The parent released the session while this descendant still ignores SIGTERM.
      // stop() must retain ownership of the descendant until it exits.
      expect(processAlive(pid)).toBe(true)
      await bridge.stop()
      const deadline = Date.now() + 1000
      while (processAlive(pid) && Date.now() < deadline) await Bun.sleep(10)
      expect(processAlive(pid)).toBe(false)
    } finally {
      if (pid && processAlive(pid)) process.kill(pid, "SIGKILL")
      await rm(directory, { recursive: true, force: true })
    }
  })

  posixTest(
    "reports exit and frees the session when a descendant keeps stdout open",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "scala-bridge-orphan-"))
      const pidFile = join(directory, "descendant.pid")
      try {
        bridge = startMetalsBridge({
          workspace: packageRoot,
          command: "/bin/sh",
          args: ["-c", `sleep 30 & echo $! > '${pidFile}'; exit 3`],
          maxSessions: 1,
          log: () => {},
        })
        const socket = await connect()
        const event = await closed(socket)
        expect(event.code).toBe(1011)
        expect(event.reason).toBe("Metals exited with code 3")

        // The slot is released even though `sleep 30` still held the pipes.
        const next = await connect()
        const nextClosed = closed(next)
        expect((await nextClosed).reason).toBe("Metals exited with code 3")

        const started = performance.now()
        await bridge.stop()
        expect(performance.now() - started).toBeLessThan(3500)
        const pid = Number(await readFile(pidFile, "utf8"))
        const deadline = Date.now() + 3000
        while (processAlive(pid) && Date.now() < deadline) await Bun.sleep(20)
        expect(processAlive(pid)).toBe(false)
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    },
    10000,
  )

  posixTest("names the signal when Metals is killed", async () => {
    const logs: string[] = []
    bridge = startMetalsBridge({
      workspace: packageRoot,
      command: "/bin/sh",
      args: ["-c", "kill -KILL $$"],
      log: (message) => logs.push(message),
    })
    const socket = await connect()
    const event = await closed(socket)
    expect(event.code).toBe(1011)
    expect(event.reason).toBe("Metals exited with signal SIGKILL")
    expect(logs.some((message) => message.includes("stdout closed"))).toBe(false)
  })

  posixTest(
    "stop() resolves promptly when the process group ignores SIGTERM",
    async () => {
      const observed = observeTermination()
      try {
        bridge = startMetalsBridge({
          workspace: packageRoot,
          command: "/bin/sh",
          args: [termIgnoringMetals],
          log: () => {},
        })
        // The fixture reports readiness only after it ignores SIGTERM.
        const pid = await fixtureReady(await connect())
        const started = performance.now()
        await bridge.stop()
        expect(performance.now() - started).toBeLessThan(4000)

        expect(
          observed.signals.filter(([target]) => target === -pid).map(([, signal]) => signal),
        ).toEqual(["SIGTERM", "SIGKILL"])
        expect(observed.armed.size).toBe(0)
        await waitUntil(() => !processAlive(pid), 1000)
      } finally {
        observed.restore()
      }
    },
    10000,
  )

  /** Start the CLI with a SIGTERM-ignoring Metals and wait until that Metals is ready. */
  async function cliWithStubbornMetals(token: string, bunArgs: string[] = []) {
    const directory = await mkdtemp(join(tmpdir(), "scala-bridge-cli-life-"))
    const launcher = join(directory, "metals")
    await writeFile(launcher, `#!/bin/sh\nexec /bin/sh '${termIgnoringMetals}'\n`, { mode: 0o700 })
    const child = Bun.spawn(
      [process.execPath, ...bunArgs, cli, "--command", launcher, "--token", token],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    )
    const cleanup = async (pid?: number) => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      await child.exited
      if (pid && processAlive(pid)) {
        try {
          process.kill(-pid, "SIGKILL")
        } catch {}
      }
      await rm(directory, { recursive: true, force: true })
    }
    try {
      const endpoint = await readCliEndpoint(child)
      const socket = cliSocket(endpoint.url, endpoint.token)
      const pid = await fixtureReady(socket)
      return { child, socket, pid, cleanup: () => cleanup(pid) }
    } catch (error) {
      await cleanup()
      throw error
    }
  }

  posixTest(
    "CLI kills its process groups at once on a second signal during stop()",
    async () => {
      const { child, socket, pid, cleanup } = await cliWithStubbornMetals("secondsignal01234567")
      try {
        const socketClosed = closed(socket)
        child.kill("SIGINT")
        // stop() closes every socket first, so this proves the CLI is inside it.
        await socketClosed
        expect(processAlive(pid)).toBe(true)
        child.kill("SIGINT")
        expect(await child.exited).toBe(130)
        expect(child.signalCode).toBeNull()
        await waitUntil(() => !processAlive(pid), 1000)
      } finally {
        await cleanup()
      }
    },
    10000,
  )

  posixTest.each([
    ["SIGUSR1", "fixture uncaught exception"],
    ["SIGUSR2", "fixture unhandled rejection"],
  ] as const)(
    "CLI kills its children before exiting on a crash (%s: %s)",
    async (trigger, message) => {
      const { child, pid, cleanup } = await cliWithStubbornMetals("crashtest0123456789a", [
        "--preload",
        join(fixtures, "cli-fault-injection.ts"),
      ])
      try {
        // Bun maps SIGBUS and SIGSYS names to Linux signal numbers on every platform.
        child.kill(osConstants.signals[trigger])
        expect(await child.exited).toBe(1)
        expect(await new Response(child.stderr).text()).toContain(message)
        await waitUntil(() => !processAlive(pid), 1000)
      } finally {
        await cleanup()
      }
    },
    10000,
  )

  posixTest(
    "CLI SIGTERM exits while a Metals descendant holds stdout",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "scala-bridge-cli-orphan-"))
      const launcher = join(directory, "metals")
      await writeFile(launcher, "#!/bin/sh\nsleep 40 &\nexec sleep 41\n", { mode: 0o700 })
      const child = Bun.spawn(
        [process.execPath, cli, "--command", launcher, "--token", "hangtest0123456789ab"],
        { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
      )
      let socket: WebSocket | undefined
      try {
        const { url, token } = await readCliEndpoint(child)
        socket = cliSocket(url, token)
        await new Promise((resolve) => socket?.addEventListener("open", resolve, { once: true }))
        await Bun.sleep(200)
        child.kill("SIGTERM")
        const result = await Promise.race([child.exited, Bun.sleep(5000).then(() => "timeout")])
        expect(result).toBe(0)
      } finally {
        socket?.close()
        if (child.exitCode === null) child.kill("SIGKILL")
        await child.exited
        await rm(directory, { recursive: true, force: true })
      }
    },
    10000,
  )
})

describe("Metals bridge CLI", () => {
  function runCli(args: string[], env: Record<string, string | undefined> = {}) {
    const result = Bun.spawnSync([process.execPath, cli, ...args], {
      env: { ...process.env, METALS_BRIDGE_TOKEN: undefined, ...env },
      timeout: 5000,
    })
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    }
  }

  test.each([[["--help"]], [["-h"]], [["--port", "0", "--help"]], [["--prot", "-h"]]])(
    "prints usage for %p",
    (args: string[]) => {
      const result = runCli(args)
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain("Usage:")
      expect(result.stdout).toContain("--workspace")
      expect(result.stdout).toContain("METALS_BRIDGE_TOKEN")
      expect(result.stderr).toBe("")
    },
  )

  test.each([
    [["--prot", "80"], "Unknown option: --prot"],
    [["--prot=80"], "Unknown option: --prot"],
    [["extra"], "Unexpected argument: extra"],
    [["--port", "0x50"], "--port must be a decimal integer"],
    [["--port=0x50"], "--port must be a decimal integer"],
    [["--port", " 1e3"], "--port must be a decimal integer"],
    [["--port", "1e3"], "--port must be a decimal integer"],
    [["--port", "70000"], "--port must be between 0 and 65535"],
    [["--port"], "Missing value for --port"],
    [["--port="], "Missing value for --port"],
    [["--workspace", "/definitely/missing/workspace"], "Workspace does not exist"],
    [["--workspace", join(fixtures, "fake-metals.ts")], "Workspace is not a directory"],
    [["--token", "short"], "16-128 browser-safe characters"],
  ])("rejects %p", (args, message) => {
    const result = runCli(args)
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(message)
    expect(result.stdout).toBe("")
  })

  test("accepts --flag=value forms and METALS_BRIDGE_TOKEN", async () => {
    const child = Bun.spawn(
      [process.execPath, cli, "--port=0", `--workspace=${packageRoot}`, "--hostname=127.0.0.1"],
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, METALS_BRIDGE_TOKEN: "environmenttoken0123" },
      },
    )
    try {
      const { url, token } = await readCliEndpoint(child)
      expect(url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/metals$/)
      expect(token).toBe("environmenttoken0123")
    } finally {
      child.kill("SIGTERM")
      // Bun terminates Windows processes without running a SIGTERM handler.
      expect(await child.exited).toBe(posix ? 0 : 143)
    }
  })

  posixTest(
    "writes Metals stderr and bridge errors to stderr, keeping stdout parsable",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "scala-bridge-stderr-"))
      const launcher = join(directory, "metals")
      await writeFile(
        launcher,
        `#!/bin/sh\nexec '${process.execPath}' '${join(fixtures, "exit-immediately.ts")}'\n`,
        { mode: 0o700 },
      )
      const child = Bun.spawn(
        [process.execPath, cli, "--command", launcher, "--token", "stderrtest0123456789"],
        { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
      )
      try {
        const { url, token, output } = await readCliEndpoint(child)
        expect(output.trim().split("\n")).toEqual([
          `Metals bridge listening at ${url}`,
          `Metals bridge token: ${token}`,
        ])
        const socket = cliSocket(url, token)
        expect((await closed(socket)).reason).toBe("Metals exited with code 17")
      } finally {
        child.kill("SIGTERM")
        await child.exited
        await rm(directory, { recursive: true, force: true })
      }
      const stdout = await readRest(child.stdout)
      const stderr = await new Response(child.stderr).text()
      expect(stdout).toBe("")
      expect(stderr).toContain("fixture exited immediately")
      expect(stderr).toContain("Metals exited with code 17")
    },
  )
})

test("the library never logs the endpoint token", () => {
  const logs: string[] = []
  bridge = startMetalsBridge({
    workspace: packageRoot,
    token: "callersecret01234567",
    log: (message) => logs.push(message),
  })
  expect(logs.join("\n")).not.toContain("callersecret01234567")
})

test("rejects a missing workspace at startup", () => {
  expect(() =>
    startMetalsBridge({ workspace: "/definitely/missing/workspace", log: () => {} }),
  ).toThrow("Workspace does not exist")
})

describe("demo dev server bridge options", () => {
  const devScript = join(packageRoot, "demo/dev.ts")
  function runDev(args: string[]) {
    const result = Bun.spawnSync([process.execPath, devScript, ...args], {
      cwd: packageRoot,
      timeout: 10000,
    })
    return { exitCode: result.exitCode, stderr: result.stderr.toString() }
  }

  test.each([[["--workspace"]], [["--workspace", "--bridge-port", "0"]]])(
    "rejects %p without a workspace value",
    (args: string[]) => {
      const result = runDev(args)
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain("Missing value for --workspace")
    },
  )

  test("defaults the bridge to port 5037 and explains a busy port", () => {
    let blocker: ReturnType<typeof Bun.serve> | undefined
    try {
      blocker = Bun.serve({ hostname: "127.0.0.1", port: 5037, fetch: () => new Response("busy") })
    } catch {}
    try {
      const result = runDev(["--workspace", packageRoot])
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain("Metals bridge port 5037 is busy")
      expect(result.stderr).toContain("--bridge-port")
    } finally {
      blocker?.stop(true)
    }
  })
})
