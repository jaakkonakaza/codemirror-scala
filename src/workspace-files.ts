import { constants, realpathSync } from "node:fs"
import { access, lstat, open, realpath, rename, unlink } from "node:fs/promises"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * An error whose `message` is safe to return to the WebSocket client. It never
 * contains a host path or raw operating-system error text. `detail` carries
 * that information for the server-side log only.
 */
export class WorkspaceFileError extends Error {
  constructor(
    message: string,
    readonly detail?: string,
  ) {
    super(message)
    this.name = "WorkspaceFileError"
  }
}

const invalidUri = "Expected a local file URI without a query or fragment"
const outsideWorkspace = "File is outside the bridge workspace"
const notLoadable = "Only existing non-symlink Scala files are supported"
const notSingleFile = "Expected a regular file with one link"
const tooLarge = "File exceeds the bridge message limit"
const conflict = "File changed on disk; reload before saving"
const notUtf8 = "File is not valid UTF-8; only UTF-8 Scala files can be loaded or saved"
const readOnly = "File is read-only; the bridge does not replace files it cannot write"
const ownerChange = "Saving would change the file's owner or group; the bridge does not replace it"

const utf8Bom = new Uint8Array([0xef, 0xbb, 0xbf])
// Reject invalid UTF-8 bytes. `ignoreBOM` keeps
// every U+FEFF in the output because the leading BOM is handled on the bytes.
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

function describeError(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

/** `target` relative to `root` when it is strictly inside it, by path text alone. */
function insidePath(root: string, target: string) {
  const inside = relative(root, target)
  if (!inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside))
    return undefined
  return inside
}

type DiskFile = {
  bytes: Buffer
  mode: number
  uid: number
  gid: number
}

function decode(bytes: Uint8Array) {
  const bom = utf8Bom.every((byte, index) => bytes[index] === byte)
  try {
    return { bom, text: strictUtf8.decode(bom ? bytes.subarray(utf8Bom.length) : bytes) }
  } catch {
    throw new WorkspaceFileError(notUtf8)
  }
}

/** File operations for the authenticated bridge, serialized by its input queue. */
export class WorkspaceFiles {
  /** Canonical workspace directory. Every file operation happens below it. */
  private root: string
  /** The workspace as configured, which may reach `root` through symlinks. */
  private alias: string

  constructor(
    workspace: string,
    private limit: number,
  ) {
    this.alias = resolve(workspace)
    // Resolved once. URIs may name files through either spelling of the root.
    this.root = realpathSync.native(this.alias)
  }

  /**
   * Map a client URI to a canonical path below the workspace root. The
   * workspace boundary is decided from the path text alone, before any
   * filesystem call, and symlinks below the root are never followed, so no
   * call here can observe anything outside the workspace.
   */
  private async path(uri: unknown) {
    if (typeof uri !== "string") throw new WorkspaceFileError("A file URI is required")
    let requested: string
    try {
      const url = new URL(uri)
      if (
        url.protocol !== "file:" ||
        uri.includes("?") ||
        uri.includes("#") ||
        (url.host && url.host !== "localhost")
      )
        throw new Error("Not a plain local file URI")
      requested = fileURLToPath(url)
    } catch (error) {
      throw new WorkspaceFileError(invalidUri, describeError(error))
    }
    const lexical = resolve(requested)
    // The configured spelling first. It is the one whose remainder is unambiguous.
    const inside = insidePath(this.alias, lexical) ?? insidePath(this.root, lexical)
    if (inside === undefined)
      throw new WorkspaceFileError(outsideWorkspace, `requested ${JSON.stringify(lexical)}`)
    if (!requested.endsWith(".scala") || (process.platform === "win32" && inside.includes(":")))
      throw new WorkspaceFileError(notLoadable, `requested ${JSON.stringify(lexical)}`)

    const parts = inside.split(sep)
    let current = this.root
    for (const [index, part] of parts.entries()) {
      current = resolve(current, part)
      const last = index === parts.length - 1
      let stats: Awaited<ReturnType<typeof lstat>>
      try {
        stats = await lstat(current)
      } catch (error) {
        throw new WorkspaceFileError(notLoadable, describeError(error))
      }
      if (stats.isSymbolicLink()) {
        throw new WorkspaceFileError(
          last ? notLoadable : outsideWorkspace,
          `symlink at ${JSON.stringify(current)}`,
        )
      }
      if (!last) {
        if (!stats.isDirectory())
          throw new WorkspaceFileError(notLoadable, `not a directory: ${JSON.stringify(current)}`)
      } else if (!stats.isFile() || stats.nlink !== 1) {
        throw new WorkspaceFileError(notSingleFile, `checked ${JSON.stringify(current)}`)
      }
    }
    // Every component was a real directory entry, so this stays inside the
    // workspace. Reject case variants, short names and reparse points whose
    // spelling differs from the entry on disk.
    let actual: string
    try {
      actual = await realpath(current)
    } catch (error) {
      throw new WorkspaceFileError(notLoadable, describeError(error))
    }
    if (actual !== current)
      throw new WorkspaceFileError(
        notLoadable,
        `${JSON.stringify(current)} is ${JSON.stringify(actual)} on disk`,
      )
    return current
  }

  private async disk(path: string): Promise<DiskFile> {
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const stats = await file.stat()
      if (!stats.isFile() || stats.size > this.limit) throw new WorkspaceFileError(tooLarge)
      return { bytes: await file.readFile(), mode: stats.mode, uid: stats.uid, gid: stats.gid }
    } finally {
      await file.close()
    }
  }

  /**
   * Load a UTF-8 Scala file. A leading UTF-8 byte order mark is not part of
   * the returned text. `write` keeps it on disk. Files that are not valid
   * UTF-8 are rejected, so they can never be saved back with bytes replaced.
   */
  async read(uri: unknown) {
    try {
      const { text } = decode((await this.disk(await this.path(uri))).bytes)
      if (Buffer.byteLength(JSON.stringify({ text })) + 256 > this.limit)
        throw new WorkspaceFileError(tooLarge)
      return { text }
    } catch (error) {
      if (error instanceof WorkspaceFileError) throw error
      throw new WorkspaceFileError(
        "Could not load the file; see the bridge log for details",
        describeError(error),
      )
    }
  }

  async write(uri: unknown, text: unknown, expectedText: unknown) {
    try {
      return await this.replace(uri, text, expectedText)
    } catch (error) {
      if (error instanceof WorkspaceFileError) throw error
      throw new WorkspaceFileError(
        "Could not save the file; see the bridge log for details",
        describeError(error),
      )
    }
  }

  private async replace(uri: unknown, text: unknown, expectedText: unknown) {
    if (typeof text !== "string" || typeof expectedText !== "string")
      throw new WorkspaceFileError("Save requires text and the previously loaded text")
    const encoded = new TextEncoder().encode(text)
    // Reject lone surrogates before encoding can replace them with U+FFFD.
    if (strictUtf8.decode(encoded) !== text)
      throw new WorkspaceFileError("Text to save is not well-formed Unicode")
    const path = await this.path(uri)
    const before = await this.disk(path)
    const current = decode(before.bytes)
    if (current.text !== expectedText) throw new WorkspaceFileError(conflict)
    // Renaming over a file needs only directory permission. Honour the file's own.
    try {
      await access(path, constants.W_OK)
    } catch (error) {
      throw new WorkspaceFileError(readOnly, describeError(error))
    }
    // Keep the byte order mark the file has, unless the client sends its own.
    const keepBom = current.bom && !text.startsWith("\uFEFF")
    const mode = before.mode & 0o777
    const temporary = resolve(dirname(path), `.codemirror-save-${crypto.randomUUID()}`)
    try {
      const file = await open(temporary, "wx", mode)
      try {
        await file.writeFile(keepBom ? Buffer.concat([utf8Bom, encoded]) : encoded)
        if (process.platform !== "win32") {
          const created = await file.stat()
          if (created.uid !== before.uid || created.gid !== before.gid) {
            try {
              await file.chown(before.uid, before.gid)
            } catch (error) {
              throw new WorkspaceFileError(ownerChange, describeError(error))
            }
          }
        }
        // Creation permissions are filtered by umask. Restore the original
        // file's exact permission bits before replacing it.
        await file.chmod(mode)
        await file.sync()
      } finally {
        await file.close()
      }
      // Recheck after preparing the replacement, including workspace/symlink
      // boundaries, against the exact bytes read above.
      if ((await this.path(uri)) !== path) throw new WorkspaceFileError(conflict)
      if (!(await this.disk(path)).bytes.equals(before.bytes))
        throw new WorkspaceFileError(conflict)
      await rename(temporary, path)
    } finally {
      await unlink(temporary).catch(() => {})
    }
    return null
  }
}
