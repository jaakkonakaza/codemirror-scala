import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { Text } from "@codemirror/state"
import { type MetalsBridge, startMetalsBridge } from "../../dist/metals-bridge.js"
import { decodeSemanticTokens, semanticTokenCapabilities } from "../../dist/semantic.js"
import { stopFixtureSbt } from "../real-metals-tools.js"

const metals = process.env.CODEMIRROR_SCALA_REAL_METALS_COMMAND ?? Bun.which("metals")
const metalsArgs = JSON.parse(process.env.CODEMIRROR_SCALA_REAL_METALS_ARGS ?? "[]") as string[]
const run = metals ? describe : describe.skip

type RpcMessage = {
  jsonrpc: "2.0"
  id?: number | string
  method?: string
  params?: unknown
  result?: unknown
  error?: unknown
}

run("real Metals through the Bun bridge", () => {
  let bridge: MetalsBridge
  let socket: WebSocket
  let workspace: string
  let nextId = 1
  const logs: string[] = []
  const diagnostics: { uri: string; diagnostics: { severity?: number; message: string }[] }[] = []
  const pending = new Map<number, (message: RpcMessage) => void>()

  beforeAll(async () => {
    const fixture = `${import.meta.dir}/../fixtures/metals-workspace`
    workspace = await realpath(await mkdtemp(join(tmpdir(), "codemirror-scala-metals-")))
    await mkdir(join(workspace, "project"), { recursive: true })
    await mkdir(join(workspace, "src/main/scala"), { recursive: true })
    await Promise.all([
      Bun.write(join(workspace, "build.sbt"), Bun.file(join(fixture, "build.sbt"))),
      Bun.write(
        join(workspace, "project/build.properties"),
        Bun.file(join(fixture, "project/build.properties")),
      ),
      Bun.write(
        join(workspace, "src/main/scala/Main.scala"),
        Bun.file(join(fixture, "src/main/scala/Main.scala")),
      ),
    ])
    const token = "realmetals0123456789abcdef0123456789"
    bridge = startMetalsBridge({
      workspace,
      writeFiles: true,
      command: metals ?? "metals",
      args: metalsArgs,
      token,
      allowedOrigins: ["http://localhost:5173"],
      log: (line) => logs.push(line),
    })

    const BunWebSocket = WebSocket as unknown as {
      new (url: string, options: Bun.WebSocketOptions): WebSocket
    }
    socket = new BunWebSocket(bridge.url, {
      protocols: [`codemirror-scala.metals.v1.${token}`],
      headers: { Origin: "http://localhost:5173" },
    })
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as RpcMessage
      if (message.method === "textDocument/publishDiagnostics")
        diagnostics.push(message.params as (typeof diagnostics)[number])
      if (message.method && message.id !== undefined) {
        const configurationItems =
          (message.params as { items?: unknown[] } | undefined)?.items ?? []
        const actions = (message.params as { actions?: { title: string }[] } | undefined)?.actions
        const result =
          message.method === "workspace/configuration"
            ? configurationItems.map(() => ({
                defaultBspToBuildTool: process.env.CODEMIRROR_SCALA_REAL_BUILD_SERVER === "sbt",
              }))
            : message.method === "window/showMessageRequest"
              ? (actions?.find((action) => /import|yes|connect/i.test(action.title)) ??
                actions?.[0] ??
                null)
              : null
        socket.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }))
        return
      }
      if (typeof message.id === "number") {
        pending.get(message.id)?.(message)
        pending.delete(message.id)
      }
    })
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true })
      socket.addEventListener("error", () => reject(new Error("Metals WebSocket failed")), {
        once: true,
      })
    })
  })

  afterAll(async () => {
    if (workspace) await stopFixtureSbt(workspace)
    if (socket?.readyState === WebSocket.OPEN)
      await request("workspace/executeCommand", {
        command: "build-disconnect-and-shutdown",
        arguments: [],
      }).catch(() => {})
    socket?.close()
    await bridge?.stop()
    if (workspace)
      await rm(workspace, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 })
  }, 60_000)

  function request(method: string, params: unknown) {
    const id = nextId++
    const response = new Promise<RpcMessage>((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`Timed out waiting for ${method}`))
      }, 45_000)
      pending.set(id, (message) => {
        clearTimeout(timeout)
        resolve(message)
      })
    })
    socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }))
    return response
  }

  test("loads, saves, and receives real compiler diagnostics alongside hover and completion", async () => {
    const rootUri = pathToFileURL(workspace).href
    const response = await request("initialize", {
      processId: null,
      clientInfo: { name: "codemirror-lang-scala-test", version: "0.1.0" },
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: "metals-workspace" }],
      capabilities: {
        workspace: {
          configuration: true,
          workspaceFolders: true,
          // Metals 1.6.9 fails build-import with an UnsupportedOperationException
          // from LanguageClient.refreshSemanticTokens when this is true.
          semanticTokens: { refreshSupport: false },
        },
        textDocument: {
          completion: { completionItem: { snippetSupport: true } },
          hover: { contentFormat: ["markdown", "plaintext"] },

          semanticTokens: semanticTokenCapabilities,
        },
      },
    })

    expect(response.error).toBeUndefined()
    const result = response.result as { capabilities?: Record<string, unknown> }
    expect(result.capabilities?.hoverProvider).toBeTruthy()
    expect(result.capabilities?.completionProvider).toBeTruthy()

    const semanticProvider = result.capabilities?.semanticTokensProvider as
      | { full?: unknown; legend?: { tokenTypes?: string[]; tokenModifiers?: string[] } }
      | undefined
    expect(semanticProvider?.full).toBeTruthy()
    const legend = {
      tokenTypes: semanticProvider?.legend?.tokenTypes ?? [],
      tokenModifiers: semanticProvider?.legend?.tokenModifiers ?? [],
    }
    expect(legend.tokenTypes).toContain("enumMember")
    expect(legend.tokenModifiers).toContain("definition")

    socket.send(JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }))
    const imported = await request("workspace/executeCommand", {
      command: "build-import",
      arguments: [],
    })
    expect(imported.error).toBeUndefined()
    const readyDeadline = Date.now() + 120_000
    let targets: unknown
    do {
      const listed = await request("workspace/executeCommand", {
        command: "list-build-targets",
        arguments: [],
      })
      expect(listed.error).toBeUndefined()
      targets = listed.result
      if (Array.isArray(targets) && targets.length > 0) break
      await Bun.sleep(500)
    } while (Date.now() < readyDeadline)
    expect(Array.isArray(targets) && targets.length > 0).toBe(true)

    const documentPath = join(workspace, "src/main/scala/Main.scala")
    const documentUri = pathToFileURL(documentPath).href
    const text = await Bun.file(documentPath).text()
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "textDocument/didOpen",
        params: {
          textDocument: { uri: documentUri, languageId: "scala", version: 1, text },
        },
      }),
    )

    const hover = await request("textDocument/hover", {
      textDocument: { uri: documentUri },
      position: { line: 0, character: 6 },
    })
    expect(hover.error).toBeUndefined()
    // An empty hover object passes a non-null check.
    expect(JSON.stringify(hover.result)).toContain("enum Greeting")

    const completion = await request("textDocument/completion", {
      textDocument: { uri: documentUri },
      position: { line: 4, character: 16 },
      context: { triggerKind: 1 },
    })
    expect(completion.error).toBeUndefined()
    // Member names from Greeting distinguish semantic completion from an empty result.
    const completionResult = completion.result as
      | { items?: { label: string }[] }
      | { label: string }[]
    const labels = (
      Array.isArray(completionResult) ? completionResult : (completionResult?.items ?? [])
    ).map((item) => item.label)
    expect(labels.some((label) => label.startsWith("Hello"))).toBe(true)
    expect(labels.some((label) => label.startsWith("Goodbye"))).toBe(true)

    let spans: ReturnType<typeof decodeSemanticTokens> = []
    const semanticDeadline = Date.now() + 60_000
    do {
      const tokens = await request("textDocument/semanticTokens/full", {
        textDocument: { uri: documentUri },
      })
      expect(tokens.error).toBeUndefined()
      const data = (tokens.result as { data?: number[] } | null)?.data ?? []
      expect(data.length % 5).toBe(0)
      spans = decodeSemanticTokens(Text.of(text.split("\n")), data, legend)
      if (spans.length > 0) break
      await Bun.sleep(500)
    } while (Date.now() < semanticDeadline)
    const classified = spans.map((span) => text.slice(span.from, span.to))
    expect(classified).toContain("Greeting")
    expect(classified).toContain("Hello")
    expect(classified).toContain("message")

    const loaded = await request("scala/readFile", { uri: documentUri })
    expect(loaded.result).toEqual({ text })
    const invalid = `${text}\nval bridgeFailure: Int = "wrong"\n`
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "textDocument/didChange",
        params: {
          textDocument: { uri: documentUri, version: 2 },
          contentChanges: [{ text: invalid }],
        },
      }),
    )
    const saved = await request("scala/writeFile", {
      uri: documentUri,
      text: invalid,
      expectedText: text,
    })
    expect(saved.error).toBeUndefined()
    expect(await Bun.file(documentPath).text()).toBe(invalid)
    diagnostics.length = 0
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "textDocument/didSave",
        params: {
          textDocument: { uri: documentUri },
        },
      }),
    )
    const deadline = Date.now() + 60_000
    while (
      !diagnostics.some(
        (report) =>
          report.uri === documentUri && report.diagnostics.some((item) => item.severity === 1),
      ) &&
      Date.now() < deadline
    )
      await Bun.sleep(100)
    if (!diagnostics.some((report) => report.diagnostics.some((item) => item.severity === 1)))
      throw new Error(
        `No compiler errors received. Diagnostics: ${JSON.stringify(diagnostics)}\nMetals log:\n${logs.slice(-40).join("\n")}`,
      )
    expect(
      diagnostics.some(
        (report) =>
          report.uri === documentUri && report.diagnostics.some((item) => item.severity === 1),
      ),
    ).toBe(true)

    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "textDocument/didClose",
        params: { textDocument: { uri: documentUri } },
      }),
    )
    await request("shutdown", null)
    socket.send(JSON.stringify({ jsonrpc: "2.0", method: "exit", params: null }))
  }, 180_000)
})
