import { afterAll, afterEach, beforeAll, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { connectScalaLsp, type ScalaLspCloseEvent } from "../../dist/lsp.js"
import { type MetalsBridge, startMetalsBridge } from "../../dist/metals-bridge.js"

const packageRoot = resolve(import.meta.dir, "../..")
const fakeMetals = join(import.meta.dir, "../fixtures/fake-metals.ts")
const origin = "http://localhost:5173"

let bridge: MetalsBridge | undefined

// Bun runs test files in one process, so the replaced global must be restored.
const NativeWebSocket = globalThis.WebSocket

afterAll(() => {
  globalThis.WebSocket = NativeWebSocket
})

beforeAll(() => {
  // The bridge requires a browser Origin header, which Bun's WebSocket only
  // sends when asked. The adapter constructs `new WebSocket(url, protocols)`.
  class OriginWebSocket extends NativeWebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, {
        protocols: protocols === undefined ? [] : [protocols].flat(),
        headers: { Origin: origin },
      } as unknown as string[])
    }
  }
  globalThis.WebSocket = OriginWebSocket as typeof WebSocket
})

afterEach(async () => {
  await bridge?.stop()
  bridge = undefined
})

function startBridge(
  args: string[],
  documentUri = "file:///tmp/project/A.scala",
  workspace = packageRoot,
) {
  bridge = startMetalsBridge({
    workspace,
    command: process.execPath,
    args: [fakeMetals, ...args],
    allowedOrigins: [origin],
    log: () => {},
  })
  return connectScalaLsp({
    serverUri: bridge.url as `ws://${string}`,
    token: bridge.token,
    rootUri: "file:///tmp/project",
    documentUri,
  })
}

function nextClose(session: ReturnType<typeof connectScalaLsp>) {
  return new Promise<ScalaLspCloseEvent | "timeout">((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), 3000)
    session.onClose((event) => {
      clearTimeout(timer)
      resolve(event)
    })
  })
}

test("notifies onClose when Metals exits after initialization", async () => {
  const session = startBridge(["--exit-after-initialized", "9"])
  const closed = nextClose(session)
  await session.client.initializePromise
  expect(await closed).toEqual({ code: 1011, reason: "Metals exited with code 9" })

  const late = await nextClose(session)
  expect(late).toEqual({ code: 1011, reason: "Metals exited with code 9" })
  session.close()
})

test("does not notify onClose when the caller closes the session", async () => {
  const session = startBridge([])
  const events: ScalaLspCloseEvent[] = []
  session.onClose((event) => events.push(event))
  await session.client.initializePromise
  session.close()
  await Bun.sleep(200)
  expect(events).toEqual([])
})

test("onClose returns an unsubscribe function", async () => {
  const session = startBridge(["--exit-after-initialized", "4"])
  const events: ScalaLspCloseEvent[] = []
  const unsubscribe = session.onClose((event) => events.push(event))
  unsubscribe()
  const closed = nextClose(session)
  await session.client.initializePromise
  expect(await closed).toMatchObject({ reason: "Metals exited with code 4" })
  expect(events).toEqual([])
  session.close()
})

test("loads a workspace document through the authenticated adapter connection", async () => {
  // Package managers can hard-link fixtures. The bridge rejects hard links.
  // Private copies match the regular files found in editor workspaces.
  const directory = await mkdtemp(join(tmpdir(), "scala-lsp-load-"))
  const path = join(directory, "Main.scala")
  await writeFile(
    path,
    await readFile(join(packageRoot, "test/fixtures/metals-workspace/src/main/scala/Main.scala")),
  )
  const session = startBridge([], pathToFileURL(path).href, directory)
  try {
    expect(await session.loadDocument()).toContain("enum Greeting")
  } finally {
    session.close()
    await bridge?.stop()
    bridge = undefined
    await rm(directory, { recursive: true, force: true })
  }
})

test("closing a session rejects an outstanding build import immediately", async () => {
  const session = startBridge(["--delay-command"])
  await session.client.initializePromise
  const result = session.importBuild().catch((error: Error) => error.message)
  await Bun.sleep(20)
  session.close()
  expect(await result).toBe("Scala LSP session is closed")
})

test("build import waits for the compiler targets advertised by Metals", async () => {
  const session = startBridge(["--slow-build-targets"])
  try {
    await session.client.initializePromise
    const started = Date.now()
    await session.importBuild()
    expect(Date.now() - started).toBeGreaterThanOrEqual(500)
  } finally {
    session.close()
  }
})

test("rejects invalid idle-save delays before opening a connection", () => {
  for (const saveOnIdle of [-1, Number.NaN, Number.POSITIVE_INFINITY])
    expect(() =>
      connectScalaLsp({
        serverUri: "ws://localhost:5037/metals",
        rootUri: "file:///tmp/project",
        documentUri: "file:///tmp/project/Main.scala",
        saveOnIdle,
      }),
    ).toThrow("saveOnIdle")
})
