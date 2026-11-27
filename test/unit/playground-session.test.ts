import { expect, test } from "bun:test"
import type { IncomingMessage, ServerResponse } from "node:http"
import { sessionPlugin } from "../../demo/session.js"

type Middleware = (
  request: IncomingMessage,
  response: ServerResponse,
  next: () => void,
) => Promise<void>
async function request(site: string | undefined, session = true, url = "/__scala_session") {
  let middleware: Middleware | undefined
  const plugin = sessionPlugin(() =>
    session
      ? {
          endpoint: "ws://localhost:5037/metals",
          token: "private-token",
          rootUri: "file:///project",
          documentUri: "file:///project/Main.scala",
        }
      : undefined,
  )
  const hook = plugin.configurePreviewServer
  if (typeof hook !== "function") throw new Error("Missing preview hook")
  hook.call(
    {} as never,
    {
      middlewares: {
        use: (value: Middleware) => {
          middleware = value
        },
      },
    } as never,
  )
  if (!middleware) throw new Error("Missing middleware")
  let body: string | undefined
  const headers: Record<string, string> = {}
  const response = {
    statusCode: 0,
    setHeader: (name: string, value: string) => {
      headers[name] = value
    },
    end: (value?: string) => {
      body = value
    },
  }
  await middleware(
    {
      url,
      method: "GET",
      headers: { "sec-fetch-site": site },
    } as IncomingMessage,
    response as unknown as ServerResponse,
    () => {},
  )
  return { status: response.statusCode, headers, body }
}

test("launch settings are available only to same-origin browser requests and never cached", async () => {
  const allowed = await request("same-origin")
  expect(allowed.status).toBe(200)
  expect(allowed.headers["Cache-Control"]).toBe("no-store")
  expect(JSON.parse(allowed.body ?? "{}").documentUri).toBe("file:///project/Main.scala")
  for (const site of [undefined, "none", "same-site", "cross-site"]) {
    const rejected = await request(site)
    expect(rejected.status).toBe(403)
    expect(rejected.body).toBeUndefined()
  }
})

test("a playground without a bridge returns an empty response without a failed fetch", async () => {
  const result = await request("same-origin", false)
  expect(result.status).toBe(204)
  expect(result.body).toBeUndefined()
})

test("the launch-settings file cannot be downloaded directly", async () => {
  for (const url of [
    "/.lsp-session.json",
    "/.lsp-session.json?x=1",
    "/%2Elsp-session.json",
    "/@fs/project/demo/.lsp-session.json",
    // Case-insensitive filesystems resolve these spellings to the same file.
    "/.LSP-SESSION.JSON",
    "/.Lsp-session.json",
    "/.lsp-session.JSON?raw",
    "/.lsp-session.json?import&raw",
    "/@fs/project/demo/.LSP-session.json",
    "/%2ELSP-SESSION.JSON",
    // Windows ignores trailing dots and spaces.
    "/.lsp-session.json.",
    "/.lsp-session.json%20",
  ]) {
    const result = await request("same-origin", true, url)
    expect(result.status).toBe(403)
    expect(result.body).toBeUndefined()
  }
})

test("unrelated requests pass through to the dev server", async () => {
  let middleware: Middleware | undefined
  const hook = sessionPlugin(() => undefined).configurePreviewServer
  if (typeof hook !== "function") throw new Error("Missing preview hook")
  hook.call(
    {} as never,
    {
      middlewares: {
        use: (value: Middleware) => {
          middleware = value
        },
      },
    } as never,
  )
  for (const url of ["/", "/main.ts", "/session.json", "/@fs/project/src/lsp.ts?raw"]) {
    let passed = false
    const response = { statusCode: 0, setHeader() {}, end() {} }
    await middleware?.(
      { url, method: "GET", headers: {} } as IncomingMessage,
      response as unknown as ServerResponse,
      () => {
        passed = true
      },
    )
    expect(passed).toBe(true)
    expect(response.statusCode).toBe(0)
  }
})
