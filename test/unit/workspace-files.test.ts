import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { WorkspaceFiles } from "../../src/workspace-files.js"

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "scala-files-"))
  directories.push(directory)
  const path = join(directory, "Main.scala")
  await writeFile(path, "val answer = 42\n")
  return {
    directory,
    path,
    uri: pathToFileURL(path).href,
    files: new WorkspaceFiles(directory, 4096),
  }
}

test.each([0o640, 0o666])(
  "loads and atomically saves a Scala file, preserving mode %i",
  async (mode) => {
    const { files, path, uri } = await fixture()
    await chmod(path, mode)
    // Windows exposes the read-only flag for file permissions.
    const originalMode = (await lstat(path)).mode & 0o777
    const { text } = await files.read(uri)
    await files.write(uri, "val answer = 43\n", text)
    expect(await readFile(path, "utf8")).toBe("val answer = 43\n")
    expect((await lstat(path)).mode & 0o777).toBe(originalMode)
  },
)

test("rejects stale saves without overwriting external changes", async () => {
  const { files, path, uri } = await fixture()
  const { text } = await files.read(uri)
  await writeFile(path, "val external = true\n")
  await expect(files.write(uri, "val browser = true\n", text)).rejects.toThrow("changed on disk")
  expect(await readFile(path, "utf8")).toBe("val external = true\n")
})

test("rejects files outside the configured workspace", async () => {
  const local = await fixture()
  const outside = await fixture()
  await expect(local.files.read(outside.uri)).rejects.toThrow("outside")
  await expect(local.files.write(outside.uri, "bad", "val answer = 42\n")).rejects.toThrow(
    "outside",
  )
})

test.skipIf(process.platform === "win32")(
  "rejects symlink files and symlink directory escapes",
  async () => {
    const local = await fixture()
    const outside = await fixture()
    const link = join(local.directory, "Alias.scala")
    await symlink(local.path, link)
    await expect(local.files.read(pathToFileURL(link).href)).rejects.toThrow("non-symlink")
    const escapeDirectory = join(local.directory, "escape")
    await symlink(outside.directory, escapeDirectory)
    await expect(
      local.files.read(pathToFileURL(join(escapeDirectory, "Main.scala")).href),
    ).rejects.toThrow("outside")
  },
)

test("rejects missing files, non-Scala files, queries, remote hosts, and oversized reads", async () => {
  const { files, directory, path, uri } = await fixture()
  await expect(files.read(`${uri}?query`)).rejects.toThrow("local file URI")
  await expect(files.read("file://remote/Main.scala")).rejects.toThrow("local file URI")
  await expect(files.read(pathToFileURL(join(directory, "Missing.scala")).href)).rejects.toThrow()
  const other = join(directory, "build.sbt")
  await writeFile(other, 'scalaVersion := "3.8.2"')
  await expect(files.read(pathToFileURL(other).href)).rejects.toThrow("Scala files")
  await writeFile(path, "x".repeat(4097))
  await expect(files.read(uri)).rejects.toThrow("message limit")
})

const posixTest = test.skipIf(process.platform === "win32")
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("Expected the file operation to be rejected")
    },
    (error: Error & { detail?: string }) => error,
  )

test("refuses to load or save a file that is not valid UTF-8", async () => {
  const { files, path, uri } = await fixture()
  // Latin-1 éä becomes two U+FFFD characters under lossy UTF-8 decoding.
  const latin1 = Buffer.from([0x2f, 0x2f, 0x20, 0xe9, 0xe4, 0x0a])
  await writeFile(path, latin1)
  await expect(files.read(uri)).rejects.toThrow("not valid UTF-8")
  await expect(files.write(uri, "// replaced\n", "// \uFFFD\uFFFD\n")).rejects.toThrow(
    "not valid UTF-8",
  )
  expect((await readFile(path)).equals(latin1)).toBe(true)
})

test("refuses to save text that is not well-formed Unicode", async () => {
  const { files, path, uri } = await fixture()
  await expect(files.write(uri, "val broken = '\uD800'\n", "val answer = 42\n")).rejects.toThrow(
    "well-formed",
  )
  expect(await readFile(path, "utf8")).toBe("val answer = 42\n")
})

test("keeps a UTF-8 byte order mark across load and save", async () => {
  const { files, path, uri } = await fixture()
  const bom = Buffer.from([0xef, 0xbb, 0xbf])
  await writeFile(path, Buffer.concat([bom, Buffer.from("val answer = 42\n")]))
  const { text } = await files.read(uri)
  expect(text).toBe("val answer = 42\n")
  await files.write(uri, "val answer = 43\n", text)
  expect(
    (await readFile(path)).equals(Buffer.concat([bom, Buffer.from("val answer = 43\n")])),
  ).toBe(true)

  await writeFile(path, Buffer.concat([bom, Buffer.from("val external = true\n")]))
  await expect(files.write(uri, "val answer = 44\n", "val answer = 43\n")).rejects.toThrow(
    "changed on disk",
  )

  await files.write(uri, "\uFEFFval answer = 45\n", "val external = true\n")
  expect(
    (await readFile(path)).equals(Buffer.concat([bom, Buffer.from("val answer = 45\n")])),
  ).toBe(true)
})

test("does not add a byte order mark to a file without one", async () => {
  const { files, path, uri } = await fixture()
  await files.write(uri, "val answer = 43\n", "val answer = 42\n")
  expect((await readFile(path)).equals(Buffer.from("val answer = 43\n"))).toBe(true)
})

test("does not reveal whether paths outside the workspace exist", async () => {
  const local = await fixture()
  const outside = await fixture()
  const existing = await failure(local.files.read(outside.uri))
  const existingOther = await failure(
    local.files.read(pathToFileURL(join(outside.directory, "notes.txt")).href),
  )
  const missing = await failure(
    local.files.read(pathToFileURL(join(outside.directory, "Missing.scala")).href),
  )
  const missingDirectory = await failure(
    local.files.read(pathToFileURL(join(outside.directory, "nowhere", "Main.scala")).href),
  )
  for (const error of [existing, existingOther, missing, missingDirectory]) {
    expect(error.message).toBe("File is outside the bridge workspace")
  }
  const saved = await failure(
    local.files.write(
      pathToFileURL(join(outside.directory, "Missing.scala")).href,
      "bad",
      "val answer = 42\n",
    ),
  )
  expect(saved.message).toBe(existing.message)
})

test("client-facing errors carry no host path or system error text", async () => {
  const { files, directory } = await fixture()
  const missing = await failure(files.read(pathToFileURL(join(directory, "Missing.scala")).href))
  const nested = await failure(
    files.read(pathToFileURL(join(directory, "Main.scala", "Nested.scala")).href),
  )
  for (const error of [missing, nested]) {
    expect(error.message).toBe("Only existing non-symlink Scala files are supported")
    expect(error.message).not.toContain(basename(directory))

    expect(error.detail).toMatch(/ENOENT|ENOTDIR|no such file|not a directory/i)
  }
})

posixTest("does not look through a workspace symlink at what lies outside", async () => {
  const local = await fixture()
  const outside = await fixture()
  const escapeLink = join(local.directory, "escape")
  await symlink(outside.directory, escapeLink)
  const existing = await failure(
    local.files.read(pathToFileURL(join(escapeLink, "Main.scala")).href),
  )
  const missing = await failure(
    local.files.read(pathToFileURL(join(escapeLink, "Missing.scala")).href),
  )
  expect(existing.message).toBe("File is outside the bridge workspace")
  expect(missing.message).toBe(existing.message)
  expect(missing.detail).toBe(existing.detail)
})

posixTest("accepts both spellings of a workspace configured through a symlink", async () => {
  const real = await fixture()
  const canonical = await realpath(real.directory)
  const parent = await mkdtemp(join(tmpdir(), "scala-files-link-"))
  directories.push(parent)
  await mkdir(join(parent, "deep"))
  const alias = join(parent, "deep", "project")
  await symlink(canonical, alias)
  const files = new WorkspaceFiles(alias, 4096)
  const aliasUri = pathToFileURL(join(alias, "Main.scala")).href
  const canonicalUri = pathToFileURL(join(canonical, "Main.scala")).href
  expect(await files.read(aliasUri)).toEqual({ text: "val answer = 42\n" })
  expect(await files.read(canonicalUri)).toEqual({ text: "val answer = 42\n" })
  await files.write(aliasUri, "val answer = 43\n", "val answer = 42\n")
  await files.write(canonicalUri, "val answer = 44\n", "val answer = 43\n")
  expect(await readFile(join(canonical, "Main.scala"), "utf8")).toBe("val answer = 44\n")

  const outside = await fixture()
  await writeFile(join(parent, "deep", "Main.scala"), "val beside = 1\n")
  await mkdir(`${canonical}-sibling`)
  directories.push(`${canonical}-sibling`)
  await writeFile(join(`${canonical}-sibling`, "Main.scala"), "val sibling = 1\n")
  await symlink(join(canonical, "Main.scala"), join(canonical, "Alias.scala"))
  await symlink(outside.directory, join(canonical, "escape"))
  await mkdir(join(canonical, "sub"))
  await symlink(join(canonical, "sub"), join(canonical, "inner"))
  await writeFile(join(canonical, "sub", "Inner.scala"), "val inner = 1\n")
  await writeFile(join(canonical, "Linked.scala"), "val linked = 1\n")
  await link(join(canonical, "Linked.scala"), join(canonical, "Second.scala"))
  const read = (path: string) => failure(files.read(pathToFileURL(path).href))
  expect((await read(outside.path)).message).toContain("outside")
  expect((await read(join(parent, "deep", "Main.scala"))).message).toContain("outside")
  expect((await read(join(`${canonical}-sibling`, "Main.scala"))).message).toContain("outside")
  expect((await read(join(`${alias}-sibling`, "Main.scala"))).message).toContain("outside")
  for (const root of [alias, canonical]) {
    expect((await read(join(root, "Alias.scala"))).message).toContain("non-symlink")
    expect((await read(join(root, "escape", "Main.scala"))).message).toContain("outside")
    expect((await read(join(root, "inner", "Inner.scala"))).message).toContain("outside")
    expect((await read(join(root, "Linked.scala"))).message).toContain("one link")
    expect((await read(join(root, "build.sbt"))).message).toContain("Scala files")
    expect((await read(join(root, "..", basename(root), "..", "Main.scala"))).message).toContain(
      "outside",
    )
    // Only where the filesystem ignores case can a case variant name the file.
    if (existsSync(join(root, "MAIN.scala")))
      expect((await read(join(root, "MAIN.scala"))).message).toContain("non-symlink")
    if (existsSync(join(dirname(root), basename(root).toUpperCase(), "Main.scala")))
      expect(
        (await read(join(dirname(root), basename(root).toUpperCase(), "Main.scala"))).message,
      ).toContain("outside")
  }
})

// These hard-link checks require a POSIX filesystem.
posixTest("rejects files with more than one hard link", async () => {
  const { files, directory, path, uri } = await fixture()
  const second = join(directory, "Second.scala")
  await link(path, second)
  expect((await lstat(path)).nlink).toBe(2)
  for (const target of [uri, pathToFileURL(second).href]) {
    await expect(files.read(target)).rejects.toThrow("regular file with one link")
    await expect(files.write(target, "val leaked = 1\n", "val answer = 42\n")).rejects.toThrow(
      "regular file with one link",
    )
  }
  expect(await readFile(second, "utf8")).toBe("val answer = 42\n")
})

// The superuser can write any file, so there is no read-only case to reject.
test.skipIf(process.getuid?.() === 0)("does not replace a read-only file", async () => {
  const { files, directory, path, uri } = await fixture()
  await chmod(path, 0o444)
  const mode = (await lstat(path)).mode & 0o777
  await expect(files.write(uri, "val answer = 43\n", "val answer = 42\n")).rejects.toThrow(
    "read-only",
  )
  expect(await readFile(path, "utf8")).toBe("val answer = 42\n")
  expect((await lstat(path)).mode & 0o777).toBe(mode)
  expect(await readdir(directory)).toEqual(["Main.scala"])

  expect(await files.read(uri)).toEqual({ text: "val answer = 42\n" })
  await chmod(path, 0o644)
})

posixTest("keeps the owner, group, and permission bits of a replaced file", async () => {
  const { files, path, uri } = await fixture()
  await chmod(path, 0o604)
  const before = await lstat(path)
  await files.write(uri, "val answer = 43\n", "val answer = 42\n")
  const after = await lstat(path)
  expect([after.uid, after.gid, after.mode & 0o7777]).toEqual([before.uid, before.gid, 0o604])
  expect(after.nlink).toBe(1)
})

async function connection(workspace: string, writeFiles: boolean, logs: string[] = []) {
  const { startMetalsBridge } = await import("../../dist/metals-bridge.js")
  const bridge = startMetalsBridge({
    workspace,
    writeFiles,
    command: process.execPath,
    args: [join(import.meta.dir, "../fixtures/fake-metals.ts")],
    log: (message: string) => logs.push(message),
  })
  const socket = new WebSocket(bridge.url, {
    protocols: [`codemirror-scala.metals.v1.${bridge.token}`],
    headers: { Origin: "http://localhost:5173" },
  } as unknown as string[])
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true })
    socket.addEventListener("error", () => reject(new Error("Connection failed")), { once: true })
  })
  let id = 0
  const request = (method: string, params: unknown) =>
    new Promise<{ result?: unknown; error?: { code?: number; message: string } }>(
      (resolve, reject) => {
        const requestId = ++id
        const timeout = setTimeout(() => {
          socket.removeEventListener("message", listener)
          reject(new Error("Request timed out"))
        }, 3000)
        const listener = (event: MessageEvent) => {
          const message = JSON.parse(String(event.data))
          if (message.id !== requestId) return
          clearTimeout(timeout)
          socket.removeEventListener("message", listener)
          resolve(message)
        }
        socket.addEventListener("message", listener)
        socket.send(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }))
      },
    )
  return {
    request,
    socket,
    close: async () => {
      socket.close()
      await bridge.stop()
    },
  }
}

test("authenticated bridge reads files but rejects saves without writeFiles", async () => {
  const { directory, uri, path } = await fixture()
  const client = await connection(directory, false)
  try {
    expect((await client.request("scala/readFile", { uri })).result).toEqual({
      text: "val answer = 42\n",
    })
    expect(
      (
        await client.request("scala/writeFile", {
          uri,
          text: "bad",
          expectedText: "val answer = 42\n",
        })
      ).error?.message,
    ).toContain("disabled")
    expect(await readFile(path, "utf8")).toBe("val answer = 42\n")
  } finally {
    await client.close()
  }
})

test("bridge serializes concurrent saves and reports a conflict to the stale writer", async () => {
  const { directory, uri, path } = await fixture()
  const first = await connection(directory, true)
  try {
    const responses = await Promise.all([
      first.request("scala/writeFile", {
        uri,
        text: "val winner = 1\n",
        expectedText: "val answer = 42\n",
      }),
      first.request("scala/writeFile", {
        uri,
        text: "val loser = 2\n",
        expectedText: "val answer = 42\n",
      }),
    ])
    expect(responses.filter((response) => !response.error)).toHaveLength(1)
    expect(responses.find((response) => response.error)?.error?.message).toContain(
      "changed on disk",
    )
    expect(await readFile(path, "utf8")).toMatch(/val (winner|loser)/)
  } finally {
    await first.close()
  }
})

test("bridge ignores file requests without a usable id and keeps the session", async () => {
  const { directory, uri } = await fixture()
  const logs: string[] = []
  const client = await connection(directory, true, logs)
  const received: Array<{ id?: unknown }> = []
  client.socket.addEventListener("message", (event) =>
    received.push(JSON.parse(String(event.data))),
  )
  try {
    const params = { uri, text: "val bad = 0\n", expectedText: "val answer = 42\n" }
    for (const invalid of [
      { jsonrpc: "2.0", method: "scala/readFile", params },
      { jsonrpc: "2.0", method: "scala/writeFile", params },
      { jsonrpc: "2.0", id: null, method: "scala/readFile", params },
      { jsonrpc: "2.0", id: { nested: 1 }, method: "scala/writeFile", params },
      { jsonrpc: "2.0", id: [1], method: "scala/readFile", params },
      { jsonrpc: "2.0", id: true, method: "scala/writeFile", params },
    ])
      client.socket.send(JSON.stringify(invalid))
    // Frames are handled in order, so these answers arrive after the bridge
    // has dealt with every invalid request above.
    expect((await client.request("scala/readFile", { uri })).result).toEqual({
      text: "val answer = 42\n",
    })

    expect((await client.request("initialize", {})).result).toBeDefined()
    expect(client.socket.readyState).toBe(WebSocket.OPEN)
    expect(received.map((message) => message.id)).toEqual([1, 2])
    expect(
      logs.filter((message) => message.includes("without a string or number id")),
    ).toHaveLength(6)
    expect(logs.some((message) => message.includes("stdin"))).toBe(false)
  } finally {
    await client.close()
  }
})

test("bridge answers file requests with string ids", async () => {
  const { directory, uri } = await fixture()
  const client = await connection(directory, false)
  try {
    const answer = new Promise<Record<string, unknown>>((resolve) => {
      client.socket.addEventListener(
        "message",
        (event) => resolve(JSON.parse(String(event.data))),
        {
          once: true,
        },
      )
    })
    client.socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "scala-file-1",
        method: "scala/readFile",
        params: { uri },
      }),
    )
    expect(await answer).toEqual({
      jsonrpc: "2.0",
      id: "scala-file-1",
      result: { text: "val answer = 42\n" },
    })
  } finally {
    await client.close()
  }
})

test("bridge keeps host paths and system errors out of responses and in its log", async () => {
  const { directory } = await fixture()
  const outside = await fixture()
  const logs: string[] = []
  const client = await connection(directory, true, logs)
  try {
    const existing = await client.request("scala/readFile", { uri: outside.uri })
    const missing = await client.request("scala/readFile", {
      uri: pathToFileURL(join(outside.directory, "Missing.scala")).href,
    })
    const missingInside = await client.request("scala/readFile", {
      uri: pathToFileURL(join(directory, "Missing.scala")).href,
    })
    const missingSave = await client.request("scala/writeFile", {
      uri: pathToFileURL(join(outside.directory, "Missing.scala")).href,
      text: "bad",
      expectedText: "",
    })
    expect(existing.error).toEqual({
      code: -32001,
      message: "File is outside the bridge workspace",
    })
    expect(missing.error).toEqual(existing.error)
    expect(missingSave.error).toEqual(existing.error)
    expect(missingInside.error).toEqual({
      code: -32001,
      message: "Only existing non-symlink Scala files are supported",
    })
    const responses = JSON.stringify([existing, missing, missingInside, missingSave])
    expect(responses).not.toContain(basename(directory))
    expect(responses).not.toContain(basename(outside.directory))
    expect(responses).not.toMatch(/ENOENT|no such file/i)
    expect(logs.some((message) => message.includes(basename(outside.directory)))).toBe(true)
    expect(logs.some((message) => /scala\/readFile rejected: .*ENOENT/.test(message))).toBe(true)
  } finally {
    await client.close()
  }
})
