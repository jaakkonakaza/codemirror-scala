import { HighlightStyle, syntaxHighlighting } from "@codemirror/language"
import { EditorState } from "@codemirror/state"
import { EditorView } from "@codemirror/view"
import { tags } from "@lezer/highlight"
import { scala, scalaLanguage } from "../../src/index.js"
import { refreshScalaSemanticTokens, scalaSemanticHighlighting } from "../../src/semantic.js"

export function createFixture(scoped = false, definition = false) {
  const host = document.createElement("div")
  host.id = "semantic-fixture"
  document.body.append(host)
  const pending: ((value: unknown) => void)[] = []
  const failures: ((error: Error) => void)[] = []
  let paints = 0
  const controller = new AbortController()
  const view = new EditorView({
    parent: host,
    state: EditorState.create({
      doc: definition ? "val foo = 1" : "foo()",
      extensions: [
        scala(),
        syntaxHighlighting(
          HighlightStyle.define(
            [
              { tag: tags.function(tags.variableName), color: "red" },
              { tag: tags.variableName, color: "green" },
              { tag: tags.typeName, color: "blue" },
              { tag: tags.definition(tags.variableName), color: "orange" },
              { tag: tags.constant(tags.variableName), color: "purple" },
              { tag: tags.standard(tags.typeName), color: "teal" },
            ],
            scoped ? { scope: scalaLanguage } : undefined,
          ),
        ),
        // Only semantic "type" tokens resolve this tag here, so this counts
        // how often semantic decorations are resolved against the highlighters.
        syntaxHighlighting({
          style(styleTags) {
            if (styleTags[0] === tags.typeName) paints++
            return null
          },
        }),
        scalaSemanticHighlighting({
          documentUri: "file:///Demo.scala",
          signal: controller.signal,
          legend: () => ({
            tokenTypes: ["variable", "type"],
            tokenModifiers: [
              "declaration",
              "definition",
              "deprecated",
              "readonly",
              "defaultLibrary",
            ],
          }),
          request: () =>
            new Promise((resolve, reject) => {
              pending.push(resolve)
              failures.push(reject)
            }),
        }),
      ],
    }),
  })
  return {
    pending,
    respond(type: number, modifiers = 0) {
      failures.shift()
      pending.shift()?.({ data: [0, definition ? 4 : 0, 3, type, modifiers] })
    },
    /** Settle the outstanding request with a raw result, such as `null`. */
    respondWith(result: unknown) {
      failures.shift()
      pending.shift()?.(result)
    },
    reject() {
      pending.shift()
      failures.shift()?.(new Error("semantic tokens failed"))
    },
    /** Type at the end of the document, away from the classified token. */
    type(count: number) {
      for (let i = 0; i < count; i++)
        view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } })
    },
    /** Insert before the token so its decoration has to move with the text. */
    prepend() {
      view.dispatch({ changes: { from: 0, insert: "  " } })
    },
    paints() {
      return paints
    },
    edit() {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "bar()" } })
    },
    append() {
      view.dispatch({ changes: { from: view.state.doc.length, insert: "\n// edit elsewhere" } })
    },
    refresh() {
      view.dispatch({ effects: refreshScalaSemanticTokens.of(null) })
    },
    abort() {
      controller.abort()
    },
    destroy() {
      view.destroy()
      host.remove()
    },
  }
}
