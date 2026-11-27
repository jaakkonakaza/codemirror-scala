import { cp, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type MetalsBridge, startMetalsBridge } from "../../dist/metals-bridge.js"
import { stopFixtureSbt } from "../real-metals-tools.js"

const playwright = Bun.which("playwright")
if (!playwright) throw new Error("Playwright is not installed")

const workspace = await mkdtemp(join(tmpdir(), "scala-browser-"))
await cp(`${import.meta.dir}/../fixtures/metals-workspace`, workspace, { recursive: true })
const token = "browseradapter0123456789abcdef012345"
const bridge = startMetalsBridge({
  workspace,
  writeFiles: true,
  command: process.execPath,
  args: ["run", `${import.meta.dir}/../fixtures/fake-metals.ts`, "--semantic-tokens"],
  token,
  allowedOrigins: ["http://127.0.0.1:5173"],
  log: () => {},
})

const exitingToken = "browserexiting0123456789abcdef0123"
const exitingBridge = startMetalsBridge({
  workspace,
  command: process.execPath,
  args: ["run", `${import.meta.dir}/../fixtures/fake-metals.ts`, "--exit-after-initialized", "9"],
  token: exitingToken,
  allowedOrigins: ["http://127.0.0.1:5173"],
  log: () => {},
})

const readOnlyToken = "browserreadonly0123456789abcdef012"
const readOnlyBridge = startMetalsBridge({
  workspace,
  command: process.execPath,
  args: ["run", `${import.meta.dir}/../fixtures/fake-metals.ts`],
  token: readOnlyToken,
  allowedOrigins: ["http://127.0.0.1:5173"],
  log: () => {},
})

let realBridge: MetalsBridge | undefined
let realWorkspace: string | undefined
const realCommand = process.env.CODEMIRROR_SCALA_REAL_METALS_COMMAND
if (realCommand) {
  realWorkspace = await realpath(await mkdtemp(join(tmpdir(), "scala-browser-real-")))
  await cp(`${import.meta.dir}/../fixtures/metals-workspace`, realWorkspace, { recursive: true })
  realBridge = startMetalsBridge({
    workspace: realWorkspace,
    writeFiles: true,
    command: realCommand,
    args: JSON.parse(process.env.CODEMIRROR_SCALA_REAL_METALS_ARGS ?? "[]") as string[],
    allowedOrigins: ["http://127.0.0.1:5173"],
    log: () => {},
  })
}

const child = Bun.spawn([playwright, "test", ...Bun.argv.slice(2)], {
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
  env: {
    ...process.env,
    CODEMIRROR_SCALA_REAL_BROWSER_URL: realBridge?.url ?? "",
    CODEMIRROR_SCALA_REAL_BROWSER_TOKEN: realBridge?.token ?? "",
    CODEMIRROR_SCALA_REAL_BROWSER_WORKSPACE: realWorkspace ?? "",
    CODEMIRROR_SCALA_BROWSER_BRIDGE_URL: bridge.url,
    CODEMIRROR_SCALA_BROWSER_BRIDGE_TOKEN: token,
    CODEMIRROR_SCALA_BROWSER_WORKSPACE: workspace,
    CODEMIRROR_SCALA_BROWSER_EXITING_BRIDGE_URL: exitingBridge.url,
    CODEMIRROR_SCALA_BROWSER_EXITING_BRIDGE_TOKEN: exitingToken,
    CODEMIRROR_SCALA_BROWSER_READONLY_BRIDGE_URL: readOnlyBridge.url,
    CODEMIRROR_SCALA_BROWSER_READONLY_BRIDGE_TOKEN: readOnlyToken,
  },
})

const exitCode = await child.exited
if (realWorkspace) await stopFixtureSbt(realWorkspace)
await Promise.all([bridge.stop(), exitingBridge.stop(), readOnlyBridge.stop(), realBridge?.stop()])
await rm(workspace, { recursive: true, force: true })
if (realWorkspace)
  await rm(realWorkspace, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 })
process.exit(exitCode)
