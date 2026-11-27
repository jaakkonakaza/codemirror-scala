import type { Extension } from "@codemirror/state"
import { type EditorView, ViewPlugin } from "@codemirror/view"
import {
  LanguageServerClient,
  type LanguageServerPlugin,
  languageServerWithClient,
  WebSocketTransport,
} from "@marimo-team/codemirror-languageserver"
import { languageServerPlugins, safeLspDocumentation } from "./documentation.js"
import {
  refreshScalaSemanticTokens,
  scalaSemanticHighlighting,
  semanticTokenCapabilities,
} from "./semantic.js"

export type {
  DocumentationElement,
  DocumentationNode,
  SafeLspDocumentationOptions,
} from "./documentation.js"
export {
  documentationMarkdownToHtml,
  parseDocumentationMarkdown,
  renderDocumentationMarkdown,
  safeDocumentationUrl,
  safeLspDocumentation,
} from "./documentation.js"
export type { SemanticHighlightingOptions, SemanticLegend, SemanticSpan } from "./semantic.js"
export {
  decodeSemanticTokens,
  refreshScalaSemanticTokens,
  scalaSemanticHighlighting,
  semanticTokenCapabilities,
} from "./semantic.js"

const protocolPrefix = "codemirror-scala.metals.v1"

export interface ScalaLspOptions {
  /** WebSocket endpoint exposed by a compatible LSP bridge. */
  serverUri: `ws://${string}` | `wss://${string}`
  /** Browser-safe token printed by the bundled Metals bridge. */
  token?: string
  /** Absolute workspace URI, for example `file:///home/me/project`. */
  rootUri: string
  /** URI Metals should use for this editor buffer. */
  documentUri: string
  workspaceName?: string
  /** Metals user settings returned for workspace/configuration requests. */
  serverSettings?: Record<string, unknown>
  timeout?: number
  diagnosticsEnabled?: boolean
  hoverEnabled?: boolean
  /**
   * Format hover, completion, and signature-help Markdown with
   * `renderDocumentationMarkdown`. Defaults to true. False keeps plain
   * text. Server HTML is never interpreted and compiler diagnostics are
   * always plain text, whatever this is set to.
   */
  formatDocumentation?: boolean
  completionEnabled?: boolean
  definitionEnabled?: boolean
  renameEnabled?: boolean
  codeActionsEnabled?: boolean
  signatureHelpEnabled?: boolean
  /** Refine syntax colors using Metals semantic tokens. Defaults to true. */
  semanticHighlighting?: boolean
  /**
   * Milliseconds of typing inactivity after which the buffer is reported as
   * saved. On-disk compilation needs saveToDisk or host-provided persistence. Defaults to 1000. `false`
   * disables it, leaving saves to `ScalaLspSession.save`.
   */
  saveOnIdle?: number | false
  /** Persist saves through the bundled bridge. Requires its writeFiles option. */
  saveToDisk?: boolean
  /** Receives idle-save failures, including external file conflicts. */
  onSaveError?: (error: Error) => void
}

/** Describes a connection that dropped after it opened. */
export interface ScalaLspCloseEvent {
  /** WebSocket close code, when the browser reported one. 1011 when Metals failed. */
  code?: number
  /** Close reason sent by the bridge or a transport error. */
  reason: string
}

export interface ScalaLspSession {
  client: LanguageServerClient
  extension: Extension
  /** Dispose the session. `onClose` listeners are not called for a caller-initiated close. */
  close(): void
  /** Save now. Persist first when saveToDisk is enabled, then notify Metals. */
  save(view: EditorView): Promise<void>
  /** Load the configured file from the bridge and establish its save conflict baseline. */
  loadDocument(): Promise<string>
  /** Ask Metals to import the workspace build before requesting compiler diagnostics. */
  importBuild(): Promise<void>
  /**
   * Observe the connection dropping after it opened, for example when Metals
   * exits or the bridge stops. Each listener is called at most once. A
   * listener added after the drop is called on the next microtask. A failed
   * connection attempt rejects `client.initializePromise`. Returns a
   * function that removes the listener.
   */
  onClose(listener: (event: ScalaLspCloseEvent) => void): () => void
}

function saveWhenIdle(
  delay: number,
  save: (view: EditorView) => Promise<void>,
  onError: (error: Error) => void,
  closed: () => boolean,
): Extension {
  return ViewPlugin.fromClass(
    class {
      timer?: ReturnType<typeof setTimeout>
      update(update: import("@codemirror/view").ViewUpdate) {
        if (!update.docChanged) return
        clearTimeout(this.timer)
        this.timer = setTimeout(() => {
          this.timer = undefined
          if (closed()) return
          void save(update.view).catch((error) => {
            if (!closed()) onError(error instanceof Error ? error : new Error(String(error)))
          })
        }, delay)
      }
      destroy() {
        clearTimeout(this.timer)
      }
    },
  )
}

/** Identifies an error response received from the bridge. */
class BridgeResponseError extends Error {}
class BridgeTimeoutError extends Error {}

function websocketProtocol(token?: string) {
  return token ? `${protocolPrefix}.${token}` : protocolPrefix
}

/**
 * Connect a CodeMirror editor to Metals over WebSocket.
 *
 * The companion bridge translates JSON WebSocket frames to LSP's
 * `Content-Length` framing. Call `close` when the final editor using this
 * session is destroyed. Use `onClose` to learn that Metals or the bridge went
 * away after initialization, for example to restore local completion.
 */
export function connectScalaLsp(options: ScalaLspOptions): ScalaLspSession {
  const semanticEnabled = options.semanticHighlighting !== false
  const idleDelay = options.saveOnIdle ?? 1000
  if (idleDelay !== false && (!Number.isFinite(idleDelay) || idleDelay < 0))
    throw new Error("saveOnIdle must be a nonnegative finite number or false")
  const fileRequests = new Set<(error: Error) => void>()
  const listeners = new Set<(event: ScalaLspCloseEvent) => void>()
  let socketClose: { code: number; reason: string } | undefined
  let closeEvent: ScalaLspCloseEvent | undefined
  let closedByCaller = false
  let dropped = false
  const semanticLifecycle = new AbortController()
  const semanticViews = new Set<EditorView>()

  class ObservedTransport extends WebSocketTransport {
    override async connect() {
      await super.connect()
      // The transport reports a drop only as an Error. Its socket is private,
      // so read it defensively to recover the bridge's close code and reason.
      const socket = (this as unknown as { socket?: unknown }).socket
      if (socket instanceof EventTarget) {
        socket.addEventListener("close", (event) => {
          const { code, reason } = event as CloseEvent
          socketClose = { code, reason }
        })
      }
    }
  }

  const transport = new ObservedTransport(options.serverUri, websocketProtocol(options.token))
  transport.onClose((error) => {
    dropped = true
    semanticLifecycle.abort()
    for (const cancel of [...fileRequests]) cancel(error)
    // The transport's own close handler runs before the socket listener
    // above, so wait a task for the close code and reason to be recorded.
    setTimeout(() => {
      if (closedByCaller || closeEvent) return
      closeEvent = socketClose
        ? { code: socketClose.code, reason: socketClose.reason || error.message }
        : { reason: error.message }
      const event = closeEvent
      for (const listener of [...listeners]) {
        listeners.delete(listener)
        try {
          listener(event)
        } catch (listenerError) {
          console.error("Scala LSP close listener failed", listenerError)
        }
      }
    }, 0)
  })
  const workspaceFolders = [
    {
      uri: options.rootUri,
      name: options.workspaceName ?? "workspace",
    },
  ]
  const client = new LanguageServerClient({
    rootUri: options.rootUri,
    workspaceFolders,
    transport,
    timeout: options.timeout,
    capabilities: (defaults) => ({
      ...defaults,
      textDocument: {
        ...defaults.textDocument,
        ...(semanticEnabled ? { semanticTokens: semanticTokenCapabilities } : {}),
      },
      workspace: {
        ...defaults.workspace,
        configuration: true,
        workspaceFolders: true,
        // Advertising `semanticTokens.refreshSupport` breaks Metals build import.
        // Metals 1.6.9 calls an unimplemented lsp4j method when compilation
        // finishes inside `build-import`. Refresh tokens after diagnostics,
        // saves and build import to avoid that failure.
      },
    }),
    getWorkspaceConfiguration: ({ items }) =>
      items.map(({ section }) =>
        section === "metals"
          ? (options.serverSettings ?? {})
          : section
            ? null
            : { metals: options.serverSettings ?? {} },
      ),
  })

  const languageServer = languageServerWithClient({
    client,
    documentUri: options.documentUri,
    languageId: "scala",
    diagnosticsEnabled: options.diagnosticsEnabled ?? true,
    hoverEnabled: options.hoverEnabled ?? true,
    // `safeLspDocumentation` formats server text without an HTML parser.
    allowHTMLContent: false,
    completionEnabled: options.completionEnabled ?? true,
    definitionEnabled: options.definitionEnabled ?? true,
    renameEnabled: options.renameEnabled ?? true,
    codeActionsEnabled: options.codeActionsEnabled ?? true,
    signatureHelpEnabled: options.signatureHelpEnabled ?? true,
    useSnippetOnCompletion: true,
    clientSideFiltering: true,
  })
  const bridgeRequest = async (
    method: string,
    params: unknown,
    timeout = options.timeout ?? 10000,
  ): Promise<unknown> => {
    await client.initializePromise
    if (closedByCaller || dropped) throw new Error("Scala LSP session is closed")
    return new Promise((resolve, reject) => {
      const id = `scala-file-${crypto.randomUUID()}`
      let settled = false
      const finish = (error?: Error, result?: unknown, cancelRemote = false) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fileRequests.delete(cancel)
        unsubscribe()
        // Cancel remote work after a timeout so abandoned imports and token
        // requests release server resources.
        // Bridge-owned disk operations have separate uncertain-write recovery.
        if (cancelRemote && !method.startsWith("scala/")) {
          try {
            transport.send({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id } })
          } catch {}
        }
        if (error) reject(error)
        else resolve(result)
      }
      const cancel = (error: Error) => finish(error, undefined, !dropped)
      const unsubscribe = transport.onMessage((message) => {
        if (!("id" in message) || message.id !== id) return
        if ("error" in message) finish(new BridgeResponseError(message.error.message))
        else if ("result" in message) finish(undefined, message.result)
      })
      const timer = setTimeout(
        () => finish(new BridgeTimeoutError(`Timed out waiting for ${method}`), undefined, true),
        timeout,
      )
      fileRequests.add(cancel)
      try {
        transport.send({ jsonrpc: "2.0", id, method, params })
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }
  let diskText: string | undefined
  // Text of a write whose outcome is unknown because no response arrived.
  let unconfirmedText: string | undefined
  let savingView: EditorView | undefined
  let savingPlugin: LanguageServerPlugin | undefined
  let persistenceError: unknown
  let persisted = false
  let saves = Promise.resolve()
  const sessionPlugin = (view: EditorView) => {
    if (closedByCaller || dropped) throw new Error("Scala LSP session is closed")
    // A destroyed editor, or one this session's extension was removed from,
    // no longer belongs to the session.
    if (!semanticViews.has(view))
      throw new Error("Editor does not belong to this Scala LSP session")
    // Look only at this session's own plugin. Other language servers may be
    // attached to the same editor, before or after it.
    const plugin = languageServerPlugins(view, languageServer).find(
      (candidate) => candidate.client === client && candidate.documentUri === options.documentUri,
    )
    if (!plugin) throw new Error("Editor does not belong to this Scala LSP session")
    return plugin
  }
  const readDisk = async () => {
    const result = (await bridgeRequest("scala/readFile", { uri: options.documentUri })) as {
      text?: unknown
    }
    if (typeof result?.text !== "string") throw new Error("Bridge returned invalid file contents")
    return result.text
  }
  const loadDocument = async () => {
    // The bridge handles a session's requests in order, so this read also
    // settles any earlier write that never reported back.
    diskText = await readDisk()
    unconfirmedText = undefined
    return diskText
  }
  const persist = async (view: EditorView) => {
    if (sessionPlugin(view) !== savingPlugin)
      throw new Error("Editor changed its Scala LSP session while saving")
    if (diskText === undefined) throw new Error("Load the document before saving to disk")
    if (unconfirmedText !== undefined) {
      // A timed-out write may have reached disk. Read it back before
      // checking for an external edit.
      if ((await readDisk()) === unconfirmedText) diskText = unconfirmedText
      unconfirmedText = undefined
      if (sessionPlugin(view) !== savingPlugin)
        throw new Error("Editor changed its Scala LSP session while saving")
    }
    const text = view.state.doc.toString()
    try {
      await bridgeRequest("scala/writeFile", {
        uri: options.documentUri,
        text,
        expectedText: diskText,
      })
    } catch (error) {
      if (!(error instanceof BridgeResponseError)) unconfirmedText = text
      throw error
    }
    diskText = text
    persisted = true
  }
  // The plugin applies willSaveWaitUntil edits before this notification. Persist
  // at that boundary, then notify Metals only after the disk write succeeds.
  const notifySaved = client.textDocumentDidSave.bind(client)
  client.textDocumentDidSave = async (params) => {
    try {
      if (options.saveToDisk && savingView) await persist(savingView)
      await notifySaved(params)
    } catch (error) {
      persistenceError = error
      throw error
    }
  }
  const save = (view: EditorView): Promise<void> => {
    const operation = saves.then(async () => {
      if (closedByCaller || dropped) throw new Error("Scala LSP session is closed")
      await client.initializePromise
      const plugin = sessionPlugin(view)
      savingView = view
      savingPlugin = plugin
      persisted = false
      persistenceError = undefined
      try {
        await plugin.documentDidSave()
        if (persistenceError) throw persistenceError
        if (sessionPlugin(view) !== plugin)
          throw new Error("Editor changed its Scala LSP session while saving")
        // Servers without didSave support still allow an explicit disk save.
        if (options.saveToDisk && !persisted) await persist(view)
        refreshSemanticTokens()
      } finally {
        savingView = undefined
        savingPlugin = undefined
      }
    })
    saves = operation.catch(() => {})
    return operation
  }
  const onSaveError =
    options.onSaveError ?? ((error: Error) => console.error("Scala LSP save failed", error))
  const documented = safeLspDocumentation(languageServer, {
    format: options.formatDocumentation ?? true,
  })
  const extension: Extension =
    idleDelay === false
      ? documented
      : [documented, saveWhenIdle(idleDelay, save, onSaveError, () => closedByCaller)]

  const semantic = !semanticEnabled
    ? []
    : scalaSemanticHighlighting({
        documentUri: options.documentUri,
        ready: client.initializePromise,
        signal: semanticLifecycle.signal,
        request: (method, params) => bridgeRequest(method, params, options.timeout ?? 10000),
        legend: () => {
          const provider = client.capabilities?.semanticTokensProvider
          return provider && typeof provider === "object" && provider.full
            ? provider.legend
            : undefined
        },
      })
  const refreshSemanticTokens = () => {
    if (!semanticEnabled || closedByCaller || dropped) return
    for (const view of [...semanticViews])
      view.dispatch({ effects: refreshScalaSemanticTokens.of(null) })
  }
  if (semanticEnabled) {
    client.onRequest("workspace/semanticTokens/refresh", () => {
      refreshSemanticTokens()
      return null
    })
    // A diagnostics publish marks the end of a compilation, after which
    // classifications of symbols from other files can change.
    client.onNotification((notification) => {
      if (notification.method === "textDocument/publishDiagnostics")
        queueMicrotask(refreshSemanticTokens)
    })
  }
  // `workspace.workspaceFolders` is advertised, so the request must be answered.
  client.onRequest("workspace/workspaceFolders", () => workspaceFolders)

  return {
    client,
    extension: [
      extension,
      semantic,
      ViewPlugin.fromClass(
        class {
          constructor(readonly view: EditorView) {
            semanticViews.add(view)
          }
          destroy() {
            semanticViews.delete(this.view)
          }
        },
      ),
    ],
    save,
    loadDocument,
    importBuild: async () => {
      await bridgeRequest(
        "workspace/executeCommand",
        { command: "build-import", arguments: [] },
        options.timeout ?? 180000,
      )
      // Metals can acknowledge an import before the compiler connection is ready.
      if (client.capabilities?.executeCommandProvider?.commands.includes("list-build-targets")) {
        const deadline = Date.now() + (options.timeout ?? 180000)
        const noTargets = () => new Error("Metals imported no build targets")
        while (true) {
          const remaining = deadline - Date.now()
          if (remaining <= 0) throw noTargets()
          const targets = await bridgeRequest(
            "workspace/executeCommand",
            { command: "list-build-targets", arguments: [] },
            remaining,
          ).catch((error) => {
            // Running out of time while polling means no targets appeared.
            throw error instanceof BridgeTimeoutError ? noTargets() : error
          })
          if (Array.isArray(targets) && targets.length > 0) break
          await new Promise((resolve) =>
            setTimeout(resolve, Math.max(0, Math.min(500, deadline - Date.now()))),
          )
        }
      }
      // Newly imported targets change what the presentation compiler resolves.
      refreshSemanticTokens()
    },
    close: () => {
      closedByCaller = true
      semanticLifecycle.abort()
      listeners.clear()
      for (const cancel of [...fileRequests]) cancel(new Error("Scala LSP session is closed"))
      client.close()
    },
    onClose(listener) {
      if (closedByCaller) return () => {}
      if (closeEvent) {
        const event = closeEvent
        let active = true
        queueMicrotask(() => {
          if (!active) return
          try {
            listener(event)
          } catch (listenerError) {
            console.error("Scala LSP close listener failed", listenerError)
          }
        })
        return () => {
          active = false
        }
      }
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
