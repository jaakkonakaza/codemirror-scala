import { CompletionContext } from "@codemirror/autocomplete"
import { forEachDiagnostic } from "@codemirror/lint"
import { StateEffect } from "@codemirror/state"
import { EditorView } from "@codemirror/view"
import {
  getLanguageServerPlugin,
  LanguageServerClient,
  languageServerWithClient,
  signatureHelpTooltipField,
  WebSocketTransport,
} from "@marimo-team/codemirror-languageserver"
import {
  connectScalaLsp,
  documentationMarkdownToHtml,
  type ScalaLspOptions,
  safeLspDocumentation,
} from "../../src/lsp.js"

/** Untrusted server payloads surrounded by Markdown formatting. */
export const hostileDocumentation = [
  "```scala",
  "def greet(name: String): String",
  "```",
  "Returns a **greeting** for `name`, see [the guide](https://docs.example.org/guide) or [this](javascript:window.__pwned=1).",
  "",
  "- first",
  "- second",
  "",
  '<meta http-equiv="refresh" content="0;url=https://evil.example/phish">',
  "",
  '<form action="javascript:window.__pwned=1"><button id="b">More</button></form>',
  "",
  '<form><button formaction="javascript:window.__pwned=1">More</button></form>',
  "",
  '<svg><a id="s"><animate attributeName="href" values="javascript:window.__pwned=1" /><text y="20">click</text></a></svg>',
  "",
  '<link rel="stylesheet" href="https://evil.example/x.css">',
  "",
  '<div style="position:fixed;inset:0;background:red;z-index:99999">overlay</div>',
  "",
  '<img src="https://evil.example/x.png" onerror="window.__pwned=1"> ![pixel](https://evil.example/pixel.png)',
  "",
  "<script>window.__pwned=1</script>",
].join("\n")

export const compilerMessage =
  "constructor <init> in class Secret cannot be accessed as a member of <none>\n" +
  "did you mean __init__ or *x*?\n\n" +
  "    where:    A is a type variable with constraint <: Ordered[A]\n" +
  '<meta http-equiv="refresh" content="0;url=https://evil.example/diagnostic">'

const forbidden =
  "meta, form, button, svg, link, img, script, style, iframe, input, base, object, embed, [style], [onerror], [onclick], [formaction], [action], [src]"

/** In-memory JSON-RPC peer, with real transport and editor plugin lifecycle. */
export async function createLspReviewFixture() {
  const sockets: MockWebSocket[] = []
  const NativeWebSocket = globalThis.WebSocket
  class MockWebSocket extends EventTarget {
    static OPEN = 1
    readyState = 0
    sent: { id?: string | number; method?: string; params?: unknown }[] = []
    heldSaves: (string | number)[] = []
    disk = "foo()"
    /** Number of upcoming disk writes to perform without ever answering. */
    loseWrites = 0
    holdSaves = true
    constructor() {
      super()
      sockets.push(this)
      queueMicrotask(() => {
        this.readyState = 1
        this.dispatchEvent(new Event("open"))
      })
    }
    receive(message: unknown) {
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }))
    }
    send(frame: string) {
      const message = JSON.parse(frame)
      this.sent.push(message)
      if (message.id === undefined || message.method === undefined) return
      if (message.method === "textDocument/willSaveWaitUntil" && this.holdSaves) {
        this.heldSaves.push(message.id)
        return
      }
      if (message.method === "scala/writeFile") {
        const { text, expectedText } = message.params as { text: string; expectedText: string }
        if (expectedText !== this.disk) {
          const error = { code: -32001, message: "File changed on disk; reload before saving" }
          queueMicrotask(() => this.receive({ jsonrpc: "2.0", id: message.id, error }))
          return
        }
        this.disk = text
        if (this.loseWrites > 0) {
          this.loseWrites--
          return
        }
      }
      const documentation = { kind: "markdown", value: hostileDocumentation }
      const result =
        message.method === "initialize"
          ? {
              capabilities: {
                textDocumentSync: {
                  openClose: true,
                  change: 1,
                  save: true,
                  willSaveWaitUntil: true,
                },
                hoverProvider: true,
                completionProvider: { resolveProvider: false },
                signatureHelpProvider: { triggerCharacters: ["("] },
                semanticTokensProvider: {
                  full: true,
                  legend: { tokenTypes: ["variable"], tokenModifiers: [] },
                },
              },
            }
          : message.method === "textDocument/semanticTokens/full"
            ? { data: [0, 0, 3, 0, 0] }
            : message.method === "scala/readFile"
              ? { text: this.disk }
              : message.method === "textDocument/hover"
                ? { contents: documentation }
                : message.method === "textDocument/completion"
                  ? [{ label: "foo", documentation }]
                  : message.method === "textDocument/signatureHelp"
                    ? {
                        activeSignature: 0,
                        activeParameter: 0,
                        signatures: [
                          {
                            label: "greet(name: String)",
                            documentation,
                            parameters: [{ label: "name: String", documentation }],
                          },
                        ],
                      }
                    : null
      queueMicrotask(() => this.receive({ jsonrpc: "2.0", id: message.id, result }))
    }
    close() {
      if (this.readyState === 3) return
      this.readyState = 3
      this.dispatchEvent(new CloseEvent("close", { code: 1006, reason: "fixture drop" }))
    }
  }
  const connect = (overrides: Partial<ScalaLspOptions> = {}) => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket
    try {
      const created = connectScalaLsp({ ...options, ...overrides })
      const opened = sockets.at(-1)
      if (!opened) throw new Error("Fixture socket was not created")
      extras.push(created)
      return { session: created, socket: opened }
    } finally {
      globalThis.WebSocket = NativeWebSocket
    }
  }
  const extras: ReturnType<typeof connectScalaLsp>[] = []
  globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket
  const options = {
    serverUri: "ws://localhost/metals" as const,
    rootUri: "file:///workspace",
    documentUri: "file:///workspace/A.scala",
    saveOnIdle: false as const,
    saveToDisk: true,
    timeout: 1000,
  }
  const session = connectScalaLsp(options)
  const other = connectScalaLsp({ ...options, documentUri: "file:///workspace/B.scala" })
  globalThis.WebSocket = NativeWebSocket
  await Promise.all([session.client.initializePromise, other.client.initializePromise])
  const hosts: HTMLElement[] = []
  const views: EditorView[] = []
  const createView = (extension: typeof session.extension) => {
    const parent = document.createElement("div")
    document.body.append(parent)
    hosts.push(parent)
    const view = new EditorView({ doc: "foo()", parent, extensions: extension })
    views.push(view)
    return view
  }
  const settle = (milliseconds = 0) => new Promise((resolve) => setTimeout(resolve, milliseconds))
  const outcome = (operation: Promise<unknown>) =>
    operation.then(
      () => "saved",
      (error: Error) => error.message,
    )
  /** Render hover, completion, and signature-help documentation the way the editor shows it. */
  const renderDocumentation = async (view: EditorView) => {
    const plugin = getLanguageServerPlugin(view)
    if (!plugin) throw new Error("No language server plugin")
    const stage = document.createElement("div")
    stage.className = "documentation-stage"
    document.body.append(stage)
    hosts.push(stage)
    const roots: Record<string, Element[]> = {}
    const hover = await plugin.requestHoverTooltip(view, { line: 0, character: 1 })
    if (!hover) throw new Error("No hover tooltip")
    const hoverDom = hover.create(view).dom
    // CodeMirror can request the same tooltip DOM more than once.
    hover.create(view)
    stage.append(hoverDom)
    roots.hover = [hoverDom]
    const completions = await plugin.requestCompletion(
      new CompletionContext(view.state, 3, true),
      { line: 0, character: 3 },
      { triggerKind: 1, triggerCharacter: undefined },
    )
    const completion = completions?.options[0]
    const info = typeof completion?.info === "function" ? await completion.info(completion) : null
    if (!(info instanceof Element)) throw new Error("No completion documentation")
    stage.append(info)
    roots.completion = [info]
    await plugin.showSignatureHelpTooltip(view, 4)
    const signature = view.state.field(signatureHelpTooltipField)
    if (!signature) throw new Error("No signature help")
    const signatureDom = signature.create(view).dom
    stage.append(signatureDom)
    roots.signature = [...signatureDom.querySelectorAll(".cm-signature-docs, .cm-parameter-docs")]
    return Object.fromEntries(
      Object.entries(roots).map(([name, elements]) => [
        name,
        elements.map((root) => ({
          text: root.textContent ?? "",
          forbidden: root.querySelectorAll(forbidden).length,
          fixed: [...root.querySelectorAll("*")].filter(
            (element) => getComputedStyle(element).position === "fixed",
          ).length,
          elements: root.querySelectorAll("*").length,
          code: root.querySelector("pre > code.language-scala")?.textContent ?? null,
          strong: root.querySelector("strong")?.textContent ?? null,
          items: root.querySelectorAll("ul > li").length,
          links: [...root.querySelectorAll("a")].map((link) => [
            link.getAttribute("href"),
            link.getAttribute("rel"),
            link.getAttribute("target"),
          ]),
        })),
      ]),
    )
  }
  const first = createView(session.extension)

  createView(session.extension)
  const foreign = createView(other.extension)
  const socket = sockets[0]
  if (!socket) throw new Error("Fixture socket was not created")
  const clients: LanguageServerClient[] = []
  let detachedSave: Promise<string> | undefined
  return {
    semanticRequests() {
      return socket.sent.filter((message) => message.method === "textDocument/semanticTokens/full")
        .length
    },
    refresh() {
      socket.receive({ jsonrpc: "2.0", id: "refresh", method: "workspace/semanticTokens/refresh" })
    },
    destroyFirst() {
      first.destroy()
    },
    async saveForeign() {
      await session.loadDocument()
      try {
        await session.save(foreign)
        return "saved"
      } catch (error) {
        return (error as Error).message
      }
    },
    diskWrites() {
      return socket.sent.filter((message) => message.method === "scala/writeFile").length
    },
    async startDetachedSave() {
      await session.loadDocument()
      detachedSave = session.save(first).then(
        () => "saved",
        (error: Error) => error.message,
      )
    },
    pendingSaves() {
      return socket.heldSaves.length
    },
    async finishDetachedSave() {
      first.destroy()
      for (const id of socket.heldSaves.splice(0))
        socket.receive({ jsonrpc: "2.0", id, result: [] })
      return detachedSave
    },
    async finishReconfiguredSave() {
      first.dispatch({ effects: StateEffect.reconfigure.of([]) })
      first.dispatch({ effects: StateEffect.reconfigure.of(session.extension) })
      for (const id of socket.heldSaves.splice(0))
        socket.receive({ jsonrpc: "2.0", id, result: [] })
      return detachedSave
    },
    async closeAndSave() {
      session.close()
      try {
        await session.save(first)
        return "saved"
      } catch (error) {
        return (error as Error).message
      }
    },
    async dropAndRead() {
      socket.close()
      const started = Date.now()
      try {
        await session.loadDocument()
        return { error: "read", elapsed: Date.now() - started }
      } catch (error) {
        return { error: (error as Error).message, elapsed: Date.now() - started }
      }
    },
    /** Formatted documentation from `connectScalaLsp` with its defaults. */
    documentation() {
      return renderDocumentation(first)
    },
    /** The same server text with `formatDocumentation: false`. */
    async plainDocumentation() {
      const plain = connect({ formatDocumentation: false })
      await plain.session.client.initializePromise
      const view = createView(plain.session.extension)
      await settle(20)
      return renderDocumentation(view)
    },
    /** A host that calls `languageServerWithClient` itself with `allowHTMLContent: true`. */
    async hostDocumentation() {
      globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket
      const client = new LanguageServerClient({
        rootUri: "file:///workspace",
        workspaceFolders: [{ uri: "file:///workspace", name: "workspace" }],
        transport: new WebSocketTransport("ws://localhost/metals"),
      })
      globalThis.WebSocket = NativeWebSocket
      clients.push(client)
      await client.initializePromise
      const languageServer = languageServerWithClient({
        client,
        documentUri: "file:///workspace/C.scala",
        languageId: "scala",
        allowHTMLContent: true,
      })
      const view = createView(safeLspDocumentation(languageServer))
      await settle(20)
      return renderDocumentation(view)
    },
    markdownToHtml() {
      return documentationMarkdownToHtml(hostileDocumentation)
    },
    pwned() {
      return (window as unknown as { __pwned?: unknown }).__pwned ?? null
    },
    /** Publish a compiler diagnostic and render its message as the lint tooltip does. */
    async diagnostic() {
      await settle(20)
      socket.receive({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: {
          uri: options.documentUri,
          diagnostics: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
              severity: 1,
              message: compilerMessage,
            },
          ],
        },
      })
      await settle(20)
      const rendered: { text: string; elements: string[]; whiteSpace: string }[] = []
      forEachDiagnostic(first.state, (diagnostic) => {
        const dom = diagnostic.renderMessage?.(first)
        if (!(dom instanceof HTMLElement)) return
        const stage = first.dom.appendChild(document.createElement("div"))
        stage.className = "cm-diagnostic"
        stage.append(dom)
        const body = dom.firstElementChild as HTMLElement
        rendered.push({
          text: body.textContent ?? "",
          elements: [...body.querySelectorAll("*")].map((element) => element.tagName),
          whiteSpace: getComputedStyle(body).whiteSpace,
        })
      })
      return rendered
    },
    /** A disk write that lands but is never acknowledged, followed by an ordinary save. */
    async saveAfterLostWrite(externalEdit = false) {
      socket.holdSaves = false
      await session.loadDocument()
      first.dispatch({ changes: { from: first.state.doc.length, insert: " // one" } })
      socket.loseWrites = 1
      const lost = await outcome(session.save(first))
      if (externalEdit) socket.disk = "changed elsewhere"
      first.dispatch({ changes: { from: first.state.doc.length, insert: " // two" } })
      const next = await outcome(session.save(first))
      return { lost, next, disk: socket.disk, editor: first.state.doc.toString() }
    },
    /** Another language server attached to the same editor after this session's. */
    async saveBesideAnotherServer() {
      socket.holdSaves = false
      await session.loadDocument()
      // Two completion sources cannot share an editor, so the later server has none.
      const later = connect({ documentUri: "file:///workspace/D.scala", completionEnabled: false })
      await later.session.client.initializePromise
      const view = createView([session.extension, later.session.extension])
      await settle(20)
      view.dispatch({ changes: { from: view.state.doc.length, insert: " // shared" } })
      const result = await outcome(session.save(view))
      return {
        result,
        disk: socket.disk,
        latestIsOther: getLanguageServerPlugin(view)?.client === later.session.client,
      }
    },
    /** Pending idle saves stay silent when the caller closes the session. */
    async idleSaveAroundClose(closeWhileSaving: boolean) {
      const errors: string[] = []
      const idle = connect({ saveOnIdle: 30, onSaveError: (error) => errors.push(error.message) })
      await idle.session.client.initializePromise
      await idle.session.loadDocument()
      const view = createView(idle.session.extension)
      await settle(20)
      view.dispatch({ changes: { from: view.state.doc.length, insert: " // idle" } })
      if (closeWhileSaving) {
        // The held willSaveWaitUntil keeps the idle save pending during close.
        for (let attempt = 0; attempt < 100 && !idle.socket.heldSaves.length; attempt++)
          await settle(10)
        if (!idle.socket.heldSaves.length) throw new Error("Idle save did not start")
      }
      idle.session.close()
      await settle(250)
      const explicit = await outcome(idle.session.save(view))
      return {
        errors,
        explicit,
        writes: idle.socket.sent.filter((m) => m.method === "scala/writeFile").length,
      }
    },
    /** A failing idle save on an open session is still reported. */
    async idleSaveFailure() {
      const errors: string[] = []
      const idle = connect({ saveOnIdle: 30, onSaveError: (error) => errors.push(error.message) })
      idle.socket.holdSaves = false
      await idle.session.client.initializePromise
      const view = createView(idle.session.extension)
      await settle(20)
      view.dispatch({ changes: { from: view.state.doc.length, insert: " // idle" } })
      await settle(250)
      return errors
    },
    /** Compiler diagnostics trigger semantic-token refreshes. */
    publishDiagnostics() {
      socket.receive({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: { uri: options.documentUri, diagnostics: [] },
      })
    },
    async disabledSemanticRequests() {
      const disabled = connect({ semanticHighlighting: false })
      await disabled.session.client.initializePromise
      createView(disabled.session.extension)
      disabled.socket.receive({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: { uri: options.documentUri, diagnostics: [] },
      })
      await settle(600)
      return disabled.socket.sent.filter((m) => m.method?.includes("semanticTokens")).length
    },
    destroy() {
      for (const view of views) view.destroy()
      for (const extra of extras) extra.close()
      for (const client of clients) client.close()
      session.close()
      other.close()
      for (const host of hosts) host.remove()
    },
  }
}
