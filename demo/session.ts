import type { IncomingMessage, ServerResponse } from "node:http"
import type { Plugin } from "vite"

export interface PlaygroundSession {
  endpoint: string
  token: string
  rootUri: string
  documentUri: string
  /** Whether the bridge was started with disk saving enabled. */
  writeFiles?: boolean
}

export function sessionPlugin(
  getSession: () => Promise<PlaygroundSession | undefined> | PlaygroundSession | undefined,
  previewOnly = false,
): Plugin {
  const middleware = async (
    request: IncomingMessage,
    response: ServerResponse,
    next: () => void,
  ) => {
    let pathname: string
    try {
      pathname = decodeURIComponent(new URL(request.url ?? "/", "http://localhost").pathname)
    } catch {
      response.statusCode = 400
      response.end()
      return
    }
    // Vite exposes /@fs/ and ?raw aliases. Filesystems can ignore case.
    // Windows also ignores trailing dots and spaces in file names.
    if (pathname.toLowerCase().includes(".lsp-session")) {
      response.statusCode = 403
      response.end()
      return
    }
    if (pathname !== "/__scala_session") return next()
    response.setHeader("Cache-Control", "no-store")
    if (request.method !== "GET" || request.headers["sec-fetch-site"] !== "same-origin") {
      response.statusCode = 403
      response.end()
      return
    }
    try {
      const session = await getSession()
      response.statusCode = session ? 200 : 204
      response.setHeader("Content-Type", "application/json")
      response.end(session ? JSON.stringify(session) : undefined)
    } catch {
      response.statusCode = 204
      response.end()
    }
  }
  return {
    name: "scala-playground-session",
    configureServer: previewOnly
      ? undefined
      : (server) => {
          server.middlewares.use(middleware)
        },
    configurePreviewServer: (server) => {
      server.middlewares.use(middleware)
    },
  }
}
