import { describe, expect, test } from "bun:test"
import { CompletionContext, nextSnippetField } from "@codemirror/autocomplete"
import { indentUnit } from "@codemirror/language"
import { EditorState, type Transaction } from "@codemirror/state"
import type { EditorView } from "@codemirror/view"
import { scala, scalaCompletionSource, scalaSoftKeywords } from "../../dist/index.js"

describe("Scala keyword completion", () => {
  test("offers each keyword once while retaining the richer snippets", () => {
    const state = EditorState.create({ doc: "d" })
    const result = scalaCompletionSource(new CompletionContext(state, state.doc.length, true))
    expect(result).not.toBeNull()
    if (!result) throw new Error("Expected explicit keyword completion")

    const labels = result.options.map(({ label }) => label)
    expect(new Set(labels).size).toBe(labels.length)
    expect(result.options.find(({ label }) => label === "def")?.apply).toBeUndefined()
    expect(result.options.find(({ label }) => label === "def …")?.apply).toBeFunction()
  })

  test("includes current Scala 3 soft modifiers", () => {
    expect(scalaSoftKeywords).toContain("erased")
    expect(scalaSoftKeywords).toContain("into")
    expect(scalaSoftKeywords).toContain("tracked")
  })
})

test("extension snippets use the configured indentation and selectable fields", () => {
  let state = EditorState.create({ doc: "    ex", extensions: [indentUnit.of("    ")] })
  const result = scalaCompletionSource(new CompletionContext(state, state.doc.length, true))
  const completion = result?.options.find((option) => option.label === "extension …")
  if (!completion || typeof completion.apply !== "function") throw new Error("Snippet missing")
  const editor = {
    get state() {
      return state
    },
    dispatch(transaction: Transaction) {
      state = transaction.state
    },
  }
  completion.apply(editor as EditorView, completion, 4, 6)
  expect(state.doc.toString()).toBe("    extension (value: Type)\n        def method = ???")
  expect(state.sliceDoc(state.selection.main.from, state.selection.main.to)).toBe("value")
  expect(nextSnippetField(editor as EditorView)).toBe(true)
  expect(state.sliceDoc(state.selection.main.from, state.selection.main.to)).toBe("Type")
})

test("offers no keywords where a definition or an annotation is being named", () => {
  const complete = (source: string, explicit = true) => {
    const pos = source.indexOf("|")
    const state = EditorState.create({ doc: source.replace("|", ""), extensions: [scala()] })
    return scalaCompletionSource(new CompletionContext(state, pos, explicit))
  }
  for (const source of [
    "def de|",
    "val va|",
    "var va|",
    "class cl|",
    "trait tr|",
    "object ob|",
    "enum en|",
    "type ty|",
    "given gi|",
    "package pa|",
    "case class cl|",
    "val x| = 1",
    "def /* name */ de|",
    "@ma|",
    "@ ma|",
  ]) {
    expect(complete(source)).toBeNull()
    expect(complete(source, false)).toBeNull()
  }

  for (const source of ["val x = ne|", "private de|", "case cl|", "end ma|", "def f = ma|", "va|"])
    expect(complete(source)).not.toBeNull()
})
