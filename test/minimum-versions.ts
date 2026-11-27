/**
 * Test the built package against its declared minimum dependencies in an isolated installation.
 * Requires network access. Run with `bun run test:min-deps`.
 */
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const root = resolve(import.meta.dir, "..")
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
  dependencies: Record<string, string>
  peerDependencies: Record<string, string>
  patchedDependencies?: Record<string, string>
}
const minimum = (range: string) => {
  const match = /^\^?(\d+\.\d+\.\d+)$/.exec(range)
  if (!match?.[1])
    throw new Error(`Expected an exact version or caret range with a full version, got "${range}"`)
  return match[1]
}
const pinned: Record<string, string> = {}
for (const [name, range] of Object.entries(manifest.dependencies)) pinned[name] = minimum(range)
pinned["@codemirror/view"] = minimum(manifest.peerDependencies["@codemirror/view"] ?? "")

// These files need only the pinned packages plus @codemirror/commands.
const tests = [
  "completion.test.ts",
  "deep-trees.test.ts",
  "editor-regressions.test.ts",
  "highlighting.test.ts",
  "parser-regressions.test.ts",
  "parser-review.test.ts",
  "parser.test.ts",
  "review-regressions.test.ts",
]

const directory = await mkdtemp(join(tmpdir(), "scala-minimum-versions-"))
let exitCode = 1
try {
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify({
      name: "minimum-versions",
      private: true,
      type: "module",
      dependencies: { ...pinned, "@codemirror/commands": "6.0.0" },
      overrides: pinned,
      patchedDependencies: manifest.patchedDependencies,
    }),
  )
  for (const patch of Object.values(manifest.patchedDependencies ?? {})) {
    await mkdir(join(directory, "patches"), { recursive: true })
    await cp(join(root, patch), join(directory, patch))
  }
  await cp(join(root, "dist"), join(directory, "dist"), { recursive: true })
  await cp(join(root, "src"), join(directory, "src"), { recursive: true })
  await mkdir(join(directory, "test/unit"), { recursive: true })
  for (const file of tests) {
    const source = await readFile(join(root, "test/unit", file), "utf8")
    // The semantic entry isolates these tests from the optional language-server peer.
    await writeFile(
      join(directory, "test/unit", file),
      source.replaceAll("../../dist/lsp.js", "../../dist/semantic.js"),
    )
  }
  const run = (command: string[]) =>
    Bun.spawn(command, { cwd: directory, stdout: "inherit", stderr: "inherit" }).exited
  if ((await run([process.execPath, "install", "--ignore-scripts"])) !== 0)
    throw new Error("Could not install the minimum dependency versions")
  for (const [name, version] of Object.entries(pinned)) {
    const installed = JSON.parse(
      await readFile(join(directory, "node_modules", name, "package.json"), "utf8"),
    ) as { version: string }
    if (installed.version !== version)
      throw new Error(`${name} resolved to ${installed.version}, expected ${version}`)
  }
  console.log(`Testing against ${JSON.stringify(pinned)}`)
  exitCode = await run([process.execPath, "test", "test/unit"])
} finally {
  await rm(directory, { recursive: true, force: true })
}
process.exit(exitCode)
