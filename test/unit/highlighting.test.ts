import { expect, test } from "bun:test"
import { EditorState } from "@codemirror/state"
import { highlightTree, tagHighlighter, tags } from "@lezer/highlight"
import { scalaLanguage } from "../../dist/index.js"
import { decodeSemanticTokens } from "../../dist/lsp.js"

const colors = tagHighlighter([
  { tag: tags.function(tags.variableName), class: "call" },
  { tag: tags.className, class: "constructor" },
  { tag: tags.typeName, class: "type" },
  { tag: tags.propertyName, class: "property" },
  { tag: tags.operator, class: "operator" },
  { tag: tags.definition(tags.variableName), class: "binding" },
  { tag: tags.variableName, class: "variable" },
  { tag: tags.annotation, class: "annotation" },
  { tag: tags.comment, class: "comment" },
  { tag: tags.string, class: "string" },
])
function spans(source: string) {
  const result: [string, string][] = []
  const tree = scalaLanguage.parser.parse(source)
  tree.iterate({
    enter(node) {
      expect(node.type.isError).toBe(false)
    },
  })
  highlightTree(tree, colors, (from, to, color) => result.push([source.slice(from, to), color]))
  return result
}

test("sunflower calls, constructor references, properties and infix methods have distinct roles", () => {
  const result = spans(
    "val seeds = (1 to 320).map: i =>\n  Circle(Pos(cos(i)), fillWith(color), None)\nPicture(seeds :+ canvas.backdrop).setViewport(canvas.viewport)\n",
  )
  for (const name of ["cos", "fillWith", "map", "setViewport"])
    expect(result).toContainEqual([name, "call"])
  for (const name of ["Circle", "Pos", "Picture"])
    expect(result).toContainEqual([name, "constructor"])
  for (const name of ["backdrop", "viewport"]) expect(result).toContainEqual([name, "property"])
  expect(result).toContainEqual(["None", "type"])
  expect(result).toContainEqual(["to", "operator"])
  expect(result).toContainEqual([":+", "operator"])
  expect(result).toContainEqual(["seeds", "binding"])
  expect(result).toContainEqual(["i", "variable"])
})

test("generic and block calls preserve definition, annotation, comment and string roles", () => {
  const result = spans(
    '@main def run[A](x: A) =\n  transform[A](x)\n  xs.foreach { item => println(item) }\n  // Picture(foo)\n  val text = "canvas.viewport"\n',
  )
  expect(result).toContainEqual(["main", "annotation"])
  expect(result).toContainEqual(["transform", "call"])
  expect(result).toContainEqual(["foreach", "call"])
  expect(result).toContainEqual(["// Picture(foo)", "comment"])
  expect(result).toContainEqual(['"canvas.viewport"', "string"])
})

test("member type ascriptions and names starting a new statement are not calls or infix methods", () => {
  const result = spans("val a = canvas.backdrop: Picture\nvalue\nnext other\n")
  expect(result).toContainEqual(["backdrop", "property"])
  expect(result).toContainEqual(["next", "variable"])
})

test("semantic decoding maps wrapper lines and UTF-16 columns without leaking generated tokens", () => {
  const doc = EditorState.create({ doc: "val x = foo(😀)\ncanvas.viewport" }).doc
  const legend = { tokenTypes: ["variable", "method"], tokenModifiers: ["readonly", "deprecated"] }
  const result = decodeSemanticTokens(
    doc,
    [0, 0, 4, 0, 0, 3, 4, 1, 0, 1, 0, 4, 3, 1, 2, 1, 7, 8, 1, 0, 1, 0, 2, 0, 0],
    legend,
    3,
  )
  expect(result.map((span) => [doc.sliceString(span.from, span.to), span.deprecated])).toEqual([
    ["x", false],
    ["foo", true],
    ["viewport", false],
  ])
})

test("invalid, unknown, overlapping and out-of-line semantic tokens cannot corrupt decorations", () => {
  const doc = EditorState.create({ doc: "abcdef" }).doc
  const legend = { tokenTypes: ["method"], tokenModifiers: [] }
  for (const data of [[0], [0, 0, -1, 0, 0], [0, 0, 1.5, 0, 0]])
    expect(decodeSemanticTokens(doc, data, legend)).toEqual([])
  expect(
    decodeSemanticTokens(doc, [0, 0, 3, 0, 0, 0, 1, 3, 0, 0, 0, 3, 5, 0, 0], legend),
  ).toHaveLength(1)
  expect(decodeSemanticTokens(doc, [0, 0, 2, 99, 0], legend)).toEqual([])
  for (const type of ["constructor", "toString", "__proto__", "customToken"])
    expect(
      decodeSemanticTokens(doc, [0, 0, 2, 0, 0], { tokenTypes: [type], tokenModifiers: [] }),
    ).toEqual([])
})

test("semantic declaration and definition modifiers preserve definition highlight tags", () => {
  const doc = EditorState.create({ doc: "foo" }).doc
  const legend = {
    tokenTypes: ["variable", "method", "class"],
    tokenModifiers: ["declaration", "definition"],
  }
  for (const modifier of [1, 2, 3]) {
    for (const [type, tag] of [
      [0, tags.variableName],
      [1, tags.function(tags.propertyName)],
      [2, tags.className],
    ] as const) {
      const result = decodeSemanticTokens(doc, [0, 0, 3, type, modifier], legend)
      expect(result[0]?.tag).toBe(tags.definition(tag))
    }
  }
})

test("every segment of a package or import path is a namespace", () => {
  const namespaces = tagHighlighter([
    { tag: tags.namespace, class: "namespace" },
    { tag: tags.typeName, class: "type" },
    { tag: tags.variableName, class: "variable" },
  ])
  const source =
    "package a.b.c\nimport scala.collection.mutable\nimport x.y.Z\nexport r.s.t\nval scala = 1\n"
  const tree = scalaLanguage.parser.parse(source)
  const result: [string, string][] = []
  highlightTree(tree, namespaces, (from, to, color) => result.push([source.slice(from, to), color]))
  for (const name of ["a", "b", "c", "collection", "mutable", "x", "y", "r", "s", "t"])
    expect(result).toContainEqual([name, "namespace"])
  expect(result.filter(([name]) => name === "scala")).toEqual([
    ["scala", "namespace"],
    ["scala", "variable"],
  ])
  expect(result).toContainEqual(["Z", "type"])
})
