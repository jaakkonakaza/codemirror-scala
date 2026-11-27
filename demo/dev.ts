import { realpath } from "node:fs/promises"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { createServer } from "vite"
import { type MetalsBridge, startMetalsBridge } from "../src/metals-bridge.js"
import { type PlaygroundSession, sessionPlugin } from "./session.js"
import config from "./vite.config.js"

/** Matches the playground's default endpoint field and the README example. */
const defaultBridgePort = 5037

function argument(name: string) {
  const index = Bun.argv.indexOf(name)
  if (index < 0) return undefined
  const value = Bun.argv[index + 1]
  if (!value || value.startsWith("--")) fail(`Missing value for ${name}`)
  return value
}

function fail(message: string): never {
  console.error(`dev: ${message}`)
  process.exit(1)
}

const workspaceValue = argument("--workspace")
const workspace = workspaceValue
  ? await realpath(workspaceValue).catch(() => fail(`Workspace does not exist: ${workspaceValue}`))
  : undefined
const documentValue = argument("--document")
const bridgePortValue = argument("--bridge-port")
if (bridgePortValue !== undefined && !/^\d+$/.test(bridgePortValue)) {
  fail(`--bridge-port must be a decimal integer, got "${bridgePortValue}"`)
}
const bridgePort = bridgePortValue === undefined ? defaultBridgePort : Number(bridgePortValue)

const writeFiles = Bun.argv.includes("--write-files")

let bridge: MetalsBridge | undefined
if (workspace) {
  try {
    bridge = startMetalsBridge({
      workspace,
      port: bridgePort,
      writeFiles,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const busy = (error as { code?: string }).code === "EADDRINUSE" || /in use/i.test(message)
    fail(
      busy
        ? `Metals bridge port ${bridgePort} is busy; pass --bridge-port <port> (0 for any free port)`
        : `Could not start the Metals bridge: ${message}`,
    )
  }
  console.log(`Metals bridge listening at ${bridge.url}`)
  console.log(`Metals bridge token: ${bridge.token}`)
}
let session: PlaygroundSession | undefined
if (workspace && bridge) {
  const files = [...new Bun.Glob("**/*.scala").scanSync({ cwd: workspace })]
    .filter((path) => !/(^|\/)(target|node_modules|\.[^/]+)(\/|$)/.test(path))
    .sort()
  const document = documentValue
    ? resolve(workspace, documentValue)
    : files[0]
      ? resolve(workspace, files[0])
      : undefined
  session = document
    ? {
        endpoint: bridge.url,
        token: bridge.token,
        rootUri: pathToFileURL(workspace).href,
        documentUri: pathToFileURL(document).href,
        writeFiles,
      }
    : undefined
}
const server = await createServer({
  ...config,
  plugins: [...(config.plugins ?? []), sessionPlugin(() => session)],
})
await server.listen()
server.printUrls()

async function stop() {
  await Promise.all([server.close(), bridge?.stop()])
  process.exit(0)
}

process.once("SIGINT", stop)
process.once("SIGTERM", stop)
