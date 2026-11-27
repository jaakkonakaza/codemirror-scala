import { afterEach, beforeEach, expect, test } from "bun:test"
import { connectScalaLsp, type ScalaLspOptions } from "../../dist/lsp.js"

type Wire = {
  jsonrpc?: "2.0"
  id?: string | number
  method?: string
  params?: unknown
  error?: { code: number }
}
type InitializeParams = {
  capabilities: {
    textDocument?: { semanticTokens?: unknown }
    workspace?: { semanticTokens?: unknown; workspaceFolders?: unknown; configuration?: unknown }
  }
}

const NativeWebSocket = globalThis.WebSocket
let sockets: MockWebSocket[] = []
let targetDelay = 0

/** In-memory JSON-RPC peer standing in for the bridge and Metals. */
class MockWebSocket extends EventTarget {
  static OPEN = 1
  readyState = 0
  sent: Wire[] = []
  constructor() {
    super()
    sockets.push(this)
    queueMicrotask(() => {
      this.readyState = 1
      this.dispatchEvent(new Event("open"))
    })
  }
  receive(message: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }))
  }
  send(frame: string) {
    const message = JSON.parse(frame) as Wire
    this.sent.push(message)
    if (message.id === undefined || message.method === undefined) return
    const command = (message.params as { command?: string } | undefined)?.command
    const result =
      message.method === "initialize"
        ? {
            capabilities: {
              textDocumentSync: 1,
              executeCommandProvider: { commands: ["build-import", "list-build-targets"] },
              semanticTokensProvider: {
                full: true,
                legend: { tokenTypes: ["variable"], tokenModifiers: [] },
              },
            },
          }
        : command === "list-build-targets"
          ? []
          : null
    const respond = () => this.receive({ jsonrpc: "2.0", id: message.id, result })
    if (command === "list-build-targets" && targetDelay) setTimeout(respond, targetDelay)
    else queueMicrotask(respond)
  }
  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    this.dispatchEvent(new CloseEvent("close", { code: 1000, reason: "" }))
  }
}

const sessions: ReturnType<typeof connectScalaLsp>[] = []
function connect(options: Partial<ScalaLspOptions> = {}) {
  const session = connectScalaLsp({
    serverUri: "ws://localhost/metals",
    rootUri: "file:///workspace",
    documentUri: "file:///workspace/A.scala",
    workspaceName: "demo",
    ...options,
  })
  sessions.push(session)
  const socket = sockets.at(-1)
  if (!socket) throw new Error("No socket was opened")
  return { session, socket }
}
const initializeParams = (socket: MockWebSocket) =>
  socket.sent.find((message) => message.method === "initialize")?.params as InitializeParams
async function response(socket: MockWebSocket, id: string) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const found = socket.sent.find((message) => message.id === id && message.method === undefined)
    if (found) return found as Wire & { result?: unknown }
    await Bun.sleep(5)
  }
  throw new Error(`No response to ${id}`)
}

beforeEach(() => {
  sockets = []
  targetDelay = 0
  globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket
})
afterEach(() => {
  for (const session of sessions.splice(0)) session.close()
  globalThis.WebSocket = NativeWebSocket
})

test("semantic highlighting advertises token support but never refresh support", async () => {
  const { session, socket } = connect()
  await session.client.initializePromise
  const { capabilities } = initializeParams(socket)
  expect(capabilities.textDocument?.semanticTokens).toBeDefined()
  // Advertising refreshSupport makes Metals 1.6.9 fail build-import.
  expect(capabilities.workspace?.semanticTokens).toBeUndefined()
  socket.receive({ jsonrpc: "2.0", id: "r1", method: "workspace/semanticTokens/refresh" })
  expect((await response(socket, "r1")).error).toBeUndefined()
})

test("semanticHighlighting: false advertises nothing and rejects refresh requests", async () => {
  const { session, socket } = connect({ semanticHighlighting: false })
  await session.client.initializePromise
  const { capabilities } = initializeParams(socket)
  expect(capabilities.textDocument?.semanticTokens).toBeUndefined()
  expect(capabilities.workspace?.semanticTokens).toBeUndefined()
  expect(capabilities.workspace?.configuration).toBe(true)
  socket.receive({ jsonrpc: "2.0", id: "r1", method: "workspace/semanticTokens/refresh" })
  expect((await response(socket, "r1")).error?.code).toBe(-32601)
})

test("answers workspace/workspaceFolders, which the adapter advertises", async () => {
  const { session, socket } = connect()
  await session.client.initializePromise
  expect(initializeParams(socket).capabilities.workspace?.workspaceFolders).toBe(true)
  socket.receive({ jsonrpc: "2.0", id: "w1", method: "workspace/workspaceFolders" })
  const answer = await response(socket, "w1")
  expect(answer.error).toBeUndefined()
  expect(answer.result).toEqual([{ uri: "file:///workspace", name: "demo" }])
})

test("build import reports missing targets when its deadline passes while polling", async () => {
  // Slower than the time left after the last poll, so the final request cannot finish.
  targetDelay = 40
  const { session } = connect({ timeout: 620 })
  const started = Date.now()
  await expect(session.importBuild()).rejects.toThrow("Metals imported no build targets")
  expect(Date.now() - started).toBeLessThan(1500)
})

test("target polling that is never answered also reports missing targets", async () => {
  targetDelay = 5000
  const { session, socket } = connect({ timeout: 150 })
  await session.client.initializePromise
  // The timeout expires during target polling after build-import responds.
  await expect(session.importBuild()).rejects.toThrow("Metals imported no build targets")
  const target = socket.sent.find(
    (message) => (message.params as { command?: string })?.command === "list-build-targets",
  )
  expect(target).toBeDefined()
  expect(socket.sent.filter((message) => message.method === "$/cancelRequest")).toEqual([
    { jsonrpc: "2.0", method: "$/cancelRequest", params: { id: target?.id } },
  ])
})

test("closing a session cancels an unfinished build request exactly once", async () => {
  targetDelay = 5000
  const { session, socket } = connect({ timeout: 10000 })
  await session.client.initializePromise
  const pending = session.importBuild()
  const outcome = pending.then(
    () => undefined,
    (error: Error) => error,
  )
  for (
    let attempt = 0;
    attempt < 50 &&
    !socket.sent.some(
      (message) => (message.params as { command?: string })?.command === "list-build-targets",
    );
    attempt++
  )
    await Bun.sleep(5)
  const target = socket.sent.find(
    (message) => (message.params as { command?: string })?.command === "list-build-targets",
  )
  expect(target).toBeDefined()
  session.close()
  session.close()
  expect((await outcome)?.message).toBe("Scala LSP session is closed")
  expect(socket.sent.filter((message) => message.method === "$/cancelRequest")).toEqual([
    { jsonrpc: "2.0", method: "$/cancelRequest", params: { id: target?.id } },
  ])
})
