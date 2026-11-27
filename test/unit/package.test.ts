import { describe, expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const packageRoot = resolve(import.meta.dir, "../..")
const packageJson = JSON.parse(readFileSync(resolve(packageRoot, "package.json"), "utf8"))

describe("published package contract", () => {
  test("declares Bun as the bridge runtime", () => {
    expect(packageJson.engines).toEqual({ bun: ">=1.2" })
  })

  test("exposes the bridge CLI as an executable Bun script", () => {
    expect(packageJson.bin).toEqual({ "codemirror-scala-metals-bridge": "dist/metals-bridge.js" })
    const script = readFileSync(
      resolve(packageRoot, packageJson.bin["codemirror-scala-metals-bridge"]),
      "utf8",
    )
    expect(script.startsWith("#!/usr/bin/env bun\n")).toBe(true)
  })

  test.each([".", "./lsp", "./semantic", "./metals-bridge"])(
    "provides ESM and type artifacts for %s",
    (subpath) => {
      const entry = packageJson.exports[subpath]
      expect(entry).toBeDefined()
      expect(entry.require).toBeUndefined()
      for (const target of [entry.types, entry.import])
        expect(existsSync(resolve(packageRoot, target))).toBe(true)
    },
  )

  test("loads all ESM entries in Node, and rejects CommonJS exports", () => {
    const result = Bun.spawnSync(
      [
        "node",
        "--input-type=module",
        "-e",
        `
      import assert from 'node:assert/strict';
      import {createRequire} from 'node:module';
      import {scala} from 'codemirror-lang-scala';
      import * as lsp from 'codemirror-lang-scala/lsp';
      import * as semantic from 'codemirror-lang-scala/semantic';
      import {startMetalsBridge} from 'codemirror-lang-scala/metals-bridge';
      for (const value of [scala, lsp.connectScalaLsp, startMetalsBridge, semantic.scalaSemanticHighlighting, semantic.decodeSemanticTokens])
        assert.equal(typeof value, 'function');
      // One module instance: effects dispatched through either entry are the same StateEffect type.
      for (const name of ['refreshScalaSemanticTokens', 'scalaSemanticHighlighting', 'semanticTokenCapabilities', 'decodeSemanticTokens'])
        assert.equal(lsp[name], semantic[name], name);
      const require = createRequire(import.meta.url);
      for (const name of ['codemirror-lang-scala', 'codemirror-lang-scala/lsp', 'codemirror-lang-scala/semantic', 'codemirror-lang-scala/metals-bridge']) {
        assert.throws(() => require(name), {code: 'ERR_PACKAGE_PATH_NOT_EXPORTED'});
      }
    `,
      ],
      { cwd: packageRoot },
    )
    expect(result.stderr.toString()).toBe("")
    expect(result.exitCode).toBe(0)
  })

  test("the semantic entry does not load the optional language-server peer", () => {
    const entry = readFileSync(resolve(packageRoot, "dist/semantic.js"), "utf8")
    const imports = [...entry.matchAll(/^import\s+[^;\n]*?\sfrom\s*["']([^"']+)["']/gm)].map(
      (match) => match[1],
    )
    expect(imports.sort()).toEqual([
      "@codemirror/language",
      "@codemirror/state",
      "@codemirror/view",
      "@lezer/highlight",
    ])
    // Shared effects must have the same identity through both entry points.
    const lsp = readFileSync(resolve(packageRoot, "dist/lsp.js"), "utf8")
    expect(lsp).toMatch(/from ["']\.\/semantic\.js["']/)
  })

  test("packs every exported, bin, and types target and rebuilds before packing", () => {
    expect(packageJson.scripts.prepack).toBe("bun run build")
    expect(packageJson.scripts.prepare).toBeUndefined()
    const targets = [
      packageJson.main,
      packageJson.module,
      packageJson.types,
      ...Object.values<string>(packageJson.bin),
      ...Object.values<Record<string, string>>(packageJson.exports).flatMap((entry) =>
        Object.values(entry),
      ),
      "CHANGELOG.md",
      "README.md",
      "patches/README.md",
      "patches/@lezer%2Fcommon@1.5.7.patch",
    ].map((target) => target.replace(/^\.\//, ""))
    const files: string[] = packageJson.files
    const shipped = (target: string) =>
      files.some((entry) => target === entry || target.startsWith(`${entry}/`))
    for (const target of targets) {
      expect(shipped(target), target).toBe(true)
      expect(existsSync(resolve(packageRoot, target)), target).toBe(true)
    }
  })
})

test("ESM consumers typecheck with NodeNext resolution", () => {
  const fixture = mkdtempSync(join(tmpdir(), "scala-type-consumer-"))
  try {
    // Exclude Bun's ambient types for this Node consumer.
    mkdirSync(join(fixture, "node_modules"))
    symlinkSync(packageRoot, join(fixture, "node_modules/codemirror-lang-scala"))
    symlinkSync(resolve(packageRoot, "node_modules/@types"), join(fixture, "node_modules/@types"))
    writeFileSync(
      join(fixture, "consumer.mts"),
      `import {scala} from "codemirror-lang-scala";
      import {connectScalaLsp} from "codemirror-lang-scala/lsp";
      import {scalaSemanticHighlighting, refreshScalaSemanticTokens} from "codemirror-lang-scala/semantic";
      import {startMetalsBridge} from "codemirror-lang-scala/metals-bridge";
      scala(); void connectScalaLsp; void startMetalsBridge;
      void scalaSemanticHighlighting; refreshScalaSemanticTokens.of(null);`,
    )
    const result = Bun.spawnSync(
      [
        resolve(packageRoot, "node_modules/.bin/tsc"),
        "--noEmit",
        "--module",
        "NodeNext",
        "--moduleResolution",
        "NodeNext",
        "--target",
        "ES2022",
        "--strict",
        "--types",
        "node",
        "consumer.mts",
      ],
      { cwd: fixture },
    )
    expect(result.stdout.toString() + result.stderr.toString()).toBe("")
    expect(result.exitCode).toBe(0)
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})
