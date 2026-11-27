import { describe, expect, test } from "bun:test"
import { foldable, getIndentation } from "@codemirror/language"
import { EditorState } from "@codemirror/state"
import {
  scala,
  scalaCompletionSource,
  scalaHardKeywords,
  scalaLanguage,
  scalaSoftKeywords,
} from "../../dist/index.js"

function parse(source: string) {
  const tree = scalaLanguage.parser.parse(source)
  const errors: Array<{ from: number; to: number }> = []
  const cursor = tree.cursor()
  do {
    if (cursor.type.isError) errors.push({ from: cursor.from, to: cursor.to })
  } while (cursor.next())
  return { tree, errors }
}

describe("Scala 3 parser", () => {
  test.each([
    ["definitions", "opaque type UserId = Long\ninline def id[A](value: A): A = value\n"],
    ["significant indentation", "enum Color:\n  case Red, Green, Blue\n"],
    [
      "contextual abstractions",
      "given Ordering[Int] with\n  def compare(a: Int, b: Int) = a - b\n",
    ],
    ["extension methods", 'extension (name: String)\n  def greeting = s"Hello, $name"\n'],
    ["nested comments", "val answer = /* outer /* inner */ done */ 42\n"],
    ["modifier chains", "implicit final sealed class Point\n"],
    ["symbolic definition names", "type ::[+A] = List[A]\ndef a_-> = ???\n"],
    ["quotes and splices", "inline def power(x: Double) = $" + "{ powerCode('x) }\n"],
    ["braced syntax", 'object Main {\n  def main(args: Array[String]) = println("hello")\n}\n'],
  ])("parses %s without recovery nodes", (_name, source) => {
    expect(parse(source).errors).toEqual([])
  })

  test("produces useful definition and case-clause nodes", () => {
    const { tree } = parse("enum Color:\n  case Red\n")
    expect(tree.toString()).toContain("EnumDefinition")
    expect(tree.toString()).toContain("EnumCaseDefinition")
    expect(parse("x match\n  case Red => 1\n").tree.toString()).toContain("CaseClause")
  })

  test("indents significant blocks and aligns their closing markers", () => {
    const block = EditorState.create({ doc: "enum Color:\n\n", extensions: [scala()] })
    expect(getIndentation(block, block.doc.line(2).from)).toBe(2)

    const endMarker = EditorState.create({
      doc: "def answer =\n  42\nend answer",
      extensions: [scala()],
    })
    expect(getIndentation(endMarker, endMarker.doc.line(3).from)).toBe(0)
  })

  test("keeps continuations indented without confusing strings or nested blocks", () => {
    const continuation = EditorState.create({
      doc: "val result = source\n  .map(transform)",
      extensions: [scala()],
    })
    expect(getIndentation(continuation, continuation.doc.line(2).from)).toBe(2)

    const nestedElse = EditorState.create({
      doc: "if outer then\n  if inner then\n    work()\nelse\n  fallback()",
      extensions: [scala()],
    })
    expect(getIndentation(nestedElse, nestedElse.doc.line(4).from)).toBe(0)

    const namedEnd = EditorState.create({
      doc: "class Outer:\n  def answer =\n    42\nend Outer",
      extensions: [scala()],
    })
    expect(getIndentation(namedEnd, namedEnd.doc.line(4).from)).toBe(0)

    const url = EditorState.create({
      doc: 'val endpoint = "http://"\n\n',
      extensions: [scala()],
    })
    expect(getIndentation(url, url.doc.line(2).from)).toBe(0)
  })

  test("folds significant-indentation regions", () => {
    const state = EditorState.create({
      doc: "enum Color:\n  case Red\n  case Blue\nval count = 2\n",
      extensions: [scala()],
    })
    const opening = state.doc.line(1)
    expect(foldable(state, opening.from, opening.to)).toEqual({
      from: opening.to,
      to: state.doc.line(3).to,
    })
  })

  test("does not fold expression continuations as blocks", () => {
    const state = EditorState.create({
      doc: "val result = source\n  .map(transform)\n",
      extensions: [scala()],
    })
    const opening = state.doc.line(1)
    expect(foldable(state, opening.from, opening.to)).toBeNull()
  })

  test("exports the Scala 3 keyword sets and completion source", () => {
    expect(scalaHardKeywords).toContain("given")
    expect(scalaSoftKeywords).toContain("extension")
    expect(typeof scalaCompletionSource).toBe("function")
  })
})
