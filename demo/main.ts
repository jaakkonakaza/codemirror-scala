import { indentWithTab } from "@codemirror/commands"
import { lintGutter } from "@codemirror/lint"
import { Compartment, EditorState, type Extension } from "@codemirror/state"
import { EditorView, keymap } from "@codemirror/view"
import { githubDarkInit, githubLightInit } from "@uiw/codemirror-theme-github"
import { basicSetup } from "codemirror"
import { scala } from "../src/index.js"
import { connectScalaLsp, type ScalaLspSession } from "../src/lsp.js"
import "./style.css"

const sample = `// Scala 3 syntax, parsed locally by Lezer
enum Planet(val mass: Double):
  case Mercury extends Planet(3.303e23)
  case Earth   extends Planet(5.976e24)

trait Show[-A]:
  extension (value: A) def show: String

given Show[Planet] with
  extension (planet: Planet)
    def show = s"🪐 \${planet.toString}"

def orbit[P <: Planet](planet: P)(using Show[P]) =
  val message = planet.show
  message match
    case text if text.nonEmpty => text
    case _                     => "unknown"
`

const scastieUrl = "https://scastie.scala-lang.org/"

const status = document.querySelector<HTMLElement>(".status")
const statusTitle = document.querySelector<HTMLElement>("#status-title")
const statusDetail = document.querySelector<HTMLElement>("#status-detail")
const documentName = document.querySelector<HTMLElement>("#document-name")
const cursorPosition = document.querySelector<HTMLElement>("#cursor-position")
const formError = document.querySelector<HTMLElement>("#form-error")
const connectButton = document.querySelector<HTMLButtonElement>("#connect")
const saveButton = document.querySelector<HTMLButtonElement>("#save")
const importButton = document.querySelector<HTMLButtonElement>("#import-build")
let importingBuild = false
const disconnectButton = document.querySelector<HTMLButtonElement>("#disconnect")
const writeFilesInput = document.querySelector<HTMLInputElement>("#write-files")
const editorParent = document.querySelector<HTMLElement>("#editor")
if (!editorParent) throw new Error("Editor mount is missing")

// Transparent editor backgrounds expose the page palette from CSS.
const darkScheme = window.matchMedia("(prefers-color-scheme: dark)")
const themeSettings = { background: "transparent", gutterBackground: "transparent" }
const lightTheme = githubLightInit({ settings: { ...themeSettings, lineHighlight: "#00000008" } })
const darkTheme = githubDarkInit({ settings: { ...themeSettings, lineHighlight: "#ffffff0a" } })
const editorTheme = () => (darkScheme.matches ? darkTheme : lightTheme)

const scalaConfig = new Compartment()
const lspConfig = new Compartment()
const themeConfig = new Compartment()
/**
 * A fresh state has an empty undo history. Loading a workspace file must not
 * be an undoable step back to the previous buffer, which would then autosave
 * over the newly loaded file.
 */
function editorState(doc: string, language: Extension, lsp: Extension) {
  return EditorState.create({
    doc,
    extensions: [
      basicSetup,
      EditorView.contentAttributes.of({ "aria-label": "Scala source code" }),
      EditorView.updateListener.of((update) => {
        if (!update.selectionSet && !update.docChanged) return
        const position = update.state.selection.main.head
        const line = update.state.doc.lineAt(position)
        if (cursorPosition)
          cursorPosition.textContent = `Ln ${line.number}, Col ${position - line.from + 1}`
      }),
      keymap.of([
        {
          key: "Mod-s",
          run: () => {
            void saveNow()
            return true
          },
        },
        indentWithTab,
      ]),

      lintGutter(),
      themeConfig.of(editorTheme()),
      scalaConfig.of(language),
      lspConfig.of(lsp),
    ],
  })
}
const view = new EditorView({ state: editorState(sample, scala(), []), parent: editorParent })
darkScheme.addEventListener("change", () => {
  view.dispatch({ effects: themeConfig.reconfigure(editorTheme()) })
})

type StatusState = "ok" | "busy" | "error"

function setStatus(title: string, detail: string, state: StatusState) {
  if (statusTitle) statusTitle.textContent = title
  if (statusDetail) statusDetail.textContent = detail
  if (status) {
    status.hidden = false
    status.dataset.state = state
  }
}

type FieldId = "endpoint" | "root-uri" | "document-uri"

function fieldValue(id: FieldId | "token") {
  return document.querySelector<HTMLInputElement>(`#${id}`)?.value.trim() ?? ""
}

function showFormError(field: FieldId, message: string) {
  if (formError) {
    formError.textContent = message
    formError.hidden = false
  }
  const input = document.querySelector<HTMLInputElement>(`#${field}`)
  if (input) {
    input.setAttribute("aria-invalid", "true")
    input.setAttribute("aria-describedby", "form-error")
    input.focus()
  }
}

function clearFormError() {
  if (formError) {
    formError.hidden = true
    formError.textContent = ""
  }
  for (const input of document.querySelectorAll<HTMLInputElement>("[aria-invalid]")) {
    input.removeAttribute("aria-invalid")
    input.removeAttribute("aria-describedby")
  }
}

function setConnecting(connecting: boolean) {
  if (!connectButton) return
  connectButton.disabled = connecting
  connectButton.textContent = connecting ? "Connecting…" : "Connect Metals"
}

function fileUri(value: string) {
  try {
    const uri = new URL(value)
    return uri.protocol === "file:" ? uri : null
  } catch {
    return null
  }
}

function connectionDetails() {
  const serverUri = fieldValue("endpoint")
  const token = fieldValue("token")
  const rootValue = fieldValue("root-uri")
  const documentValue = fieldValue("document-uri")
  const rootUri = fileUri(rootValue)
  const documentUri = fileUri(documentValue)

  if (!serverUri || !/^wss?:\/\//.test(serverUri)) {
    return {
      ok: false,
      field: "endpoint",
      error: "Use a ws:// or wss:// bridge endpoint.",
    } as const
  }
  if (!rootUri) {
    return {
      ok: false,
      field: "root-uri",
      error: "Workspace must be an absolute file:// URI.",
    } as const
  }
  if (!documentUri) {
    return {
      ok: false,
      field: "document-uri",
      error: "Document must be an absolute file:// URI.",
    } as const
  }
  if (/[?#]/.test(rootValue)) {
    return {
      ok: false,
      field: "root-uri",
      error: "File URIs cannot contain a query (?) or fragment (#).",
    } as const
  }
  if (/[?#]/.test(documentValue)) {
    return {
      ok: false,
      field: "document-uri",
      error: "File URIs cannot contain a query (?) or fragment (#).",
    } as const
  }
  const rootDirectory = rootUri.pathname.replace(/\/+$/, "")
  if (!rootDirectory) {
    return {
      ok: false,
      field: "root-uri",
      error: "Choose a workspace directory below the filesystem root.",
    } as const
  }
  const rootPath = `${rootDirectory}/`
  if (
    rootUri.host !== documentUri.host ||
    !documentUri.pathname.startsWith(rootPath) ||
    !documentUri.pathname.endsWith(".scala")
  ) {
    return {
      ok: false,
      field: "document-uri",
      error: "Choose a .scala document inside the workspace.",
    } as const
  }

  return {
    ok: true,
    serverUri: serverUri as `ws://${string}` | `wss://${string}`,
    token: token || undefined,
    rootUri: rootUri.href.replace(/\/+$/, ""),
    documentUri: documentUri.href,
  } as const
}

let lspSession: ScalaLspSession | undefined
/** Whether the active session persists saves through a bridge started with --write-files. */
let savesToDisk = false
let connectionAttempt = 0

function dropSession(session: ScalaLspSession, title: string, detail: string, state: StatusState) {
  if (lspSession !== session) return
  session.close()
  lspSession = undefined
  savesToDisk = false
  view.dispatch({
    effects: [scalaConfig.reconfigure(scala()), lspConfig.reconfigure([])],
  })
  setConnecting(false)
  if (saveButton) saveButton.hidden = true
  if (importButton) importButton.hidden = true
  if (disconnectButton) disconnectButton.hidden = true
  setStatus(title, detail, state)
}

const form = document.querySelector<HTMLFormElement>("#metals-form")
form?.addEventListener("submit", async (event) => {
  event.preventDefault()
  clearFormError()
  const details = connectionDetails()
  if (!details.ok) {
    showFormError(details.field, details.error)
    return
  }

  const attempt = ++connectionAttempt
  lspSession?.close()
  setConnecting(true)
  // Read-only bridges accept save notifications but reject disk writes.
  const writable = writeFilesInput?.checked ?? false
  const session = connectScalaLsp({
    ...details,
    saveToDisk: writable,
    serverSettings: {
      defaultBspToBuildTool:
        document.querySelector<HTMLSelectElement>("#build-server")?.value === "sbt",
    },
    onSaveError: (error) => {
      if (lspSession === session) setStatus("Save failed", error.message, "error")
    },
  })
  session.client.onRequest(
    "window/showMessageRequest",
    (params: { actions?: { title: string }[] }) =>
      importingBuild
        ? (params.actions?.find((action) =>
            /^(import( build)?|connect|yes)$/i.test(action.title),
          ) ?? null)
        : null,
  )
  lspSession = session
  savesToDisk = writable

  session.onClose((event) =>
    dropSession(
      session,
      "Metals disconnected",
      `${event.reason}. Local completion restored.`,
      "error",
    ),
  )
  // Detach the previous document before loading so it cannot autosave into
  // either the previous file or the newly selected one.
  view.dispatch({ effects: [scalaConfig.reconfigure(scala()), lspConfig.reconfigure([])] })
  setStatus("Loading Scala file", "Reading the selected workspace file", "busy")
  try {
    const text = await session.loadDocument()
    if (attempt !== connectionAttempt || lspSession !== session) return
    view.setState(editorState(text, scala({ localCompletion: false }), session.extension))
    if (cursorPosition) cursorPosition.textContent = "Ln 1, Col 1"
  } catch (error) {
    // The adapter reports remote closure on the next task so it can include
    // the socket's close reason. Let that listener handle a drop during loading.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    if (attempt !== connectionAttempt || lspSession !== session) return
    dropSession(
      session,
      "Metals unavailable",
      error instanceof Error ? error.message : String(error),
      "error",
    )
    return
  }
  if (documentName) {
    const fileName = new URL(details.documentUri).pathname.split("/").at(-1)
    if (fileName) documentName.textContent = decodeURIComponent(fileName)
  }
  setConnecting(true)
  if (saveButton) saveButton.hidden = true
  if (importButton) importButton.hidden = true
  if (disconnectButton) disconnectButton.hidden = true
  setStatus("Connecting to Metals", "Semantic completion replaces local keywords", "busy")
  void session.client.initializePromise.then(
    () => {
      if (attempt !== connectionAttempt || lspSession !== session) return
      setConnecting(false)

      if (saveButton) saveButton.hidden = !writable
      if (importButton) importButton.hidden = false
      if (disconnectButton) disconnectButton.hidden = false
      setStatus(
        "Metals connected",
        writable
          ? "File loaded; edits save to disk after one second"
          : "File loaded; edits are not written to disk (bridge needs --write-files)",
        "ok",
      )
    },
    (error) =>
      dropSession(
        session,
        "Metals unavailable",
        error instanceof Error ? error.message : String(error),
        "error",
      ),
  )
})

async function saveNow() {
  const session = lspSession
  if (!session) return
  try {
    await session.save(view)
    if (lspSession !== session) return
    if (savesToDisk) setStatus("File saved", "Changes written to the workspace", "ok")
    else setStatus("Metals notified", "Edits are not written to disk", "ok")
  } catch (error) {
    if (lspSession === session)
      setStatus("Save failed", error instanceof Error ? error.message : String(error), "error")
  }
}

saveButton?.addEventListener("click", () => void saveNow())

importButton?.addEventListener("click", async () => {
  const session = lspSession
  if (!session || importingBuild) return
  importingBuild = true
  if (importButton) importButton.disabled = true
  setStatus("Importing build", "Metals is preparing compiler targets", "busy")
  try {
    await session.importBuild()
    if (lspSession === session)
      setStatus("Build imported", "Compiler diagnostics enabled for imported targets", "ok")
  } catch (error) {
    if (lspSession === session)
      setStatus(
        "Build import failed",
        error instanceof Error ? error.message : String(error),
        "error",
      )
  } finally {
    importingBuild = false
    if (importButton) importButton.disabled = false
  }
})

disconnectButton?.addEventListener("click", () => {
  if (!lspSession) return
  connectionAttempt += 1
  dropSession(lspSession, "Metals disconnected", "Local completion restored", "ok")
  connectButton?.focus()
})

document.querySelector<HTMLButtonElement>("#scastie")?.addEventListener("click", async () => {
  // Chrome rejects clipboard writes after window.open moves focus.
  // Writing first preserves the click activation needed to open the popup.
  let copied = false
  try {
    await navigator.clipboard.writeText(view.state.doc.toString())
    copied = true
  } catch {
    // Scastie supports manual paste when clipboard permission is denied.
  }

  const scastieWindow = window.open("about:blank", "_blank")
  if (scastieWindow) {
    scastieWindow.opener = null
    scastieWindow.location.replace(scastieUrl)
  }

  if (scastieWindow && copied) {
    setStatus("Scastie opened", "Source copied to the clipboard", "ok")
  } else if (scastieWindow) {
    setStatus("Scastie opened", "Clipboard unavailable; copy the editor manually", "ok")
    view.focus()
  } else if (copied) {
    setStatus("Popup blocked", "Source copied; open Scastie in a new tab", "error")
  } else {
    setStatus(
      "Scastie unavailable",
      "Allow popups or open Scastie and copy the editor manually",
      "error",
    )
    view.focus()
  }
})

window.addEventListener("pagehide", () => {
  connectionAttempt += 1
  lspSession?.close()
})

// Launch settings are never baked into the production bundle or put in URLs.
// Apply them only to untouched fields, preserving any values the user entered.
void (async () => {
  if (import.meta.env.VITE_STATIC_DEMO === "true") return
  const ids = ["endpoint", "token", "root-uri", "document-uri"] as const
  const initial = ids.map((id) => fieldValue(id))
  const writeFilesInitial = writeFilesInput?.checked
  try {
    const response = await fetch("/__scala_session", { cache: "no-store" })
    if (!response.ok || response.status === 204) return
    const settings = (await response.json()) as {
      endpoint?: unknown
      token?: unknown
      rootUri?: unknown
      documentUri?: unknown
      writeFiles?: unknown
    }
    const values = [settings.endpoint, settings.token, settings.rootUri, settings.documentUri]
    ids.forEach((id, index) => {
      const value = values[index]
      const input = document.querySelector<HTMLInputElement>(`#${id}`)
      if (input && typeof value === "string" && fieldValue(id) === initial[index])
        input.value = value
    })
    if (writeFilesInput && writeFilesInitial === writeFilesInput.checked)
      writeFilesInput.checked = settings.writeFiles === true
  } catch {}
})()
