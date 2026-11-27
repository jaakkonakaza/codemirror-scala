import { expect, test } from "bun:test"
import { ChangeSet, Text } from "@codemirror/state"
import { tags } from "@lezer/highlight"
import { decodeSemanticTokens } from "../../dist/lsp.js"
import { mapSemanticSpans } from "../../src/semantic.js"

const legend = {
  tokenTypes: ["variable", "type", "method", "parameter", "unknownToServer"],
  tokenModifiers: ["declaration", "definition", "readonly", "deprecated", "defaultLibrary"],
}
const doc = Text.of(["val 😀x = List(1)", "", "  old(x)"])

test("modifiers refine the highlight tag", () => {
  const [value, list, old, argument] = decodeSemanticTokens(
    doc,
    // x: variable+readonly+definition, List: type+defaultLibrary, old: method+deprecated, x: parameter+readonly
    [0, 6, 1, 0, 0b00110, 0, 4, 4, 1, 0b10000, 2, 2, 3, 2, 0b01000, 0, 4, 1, 3, 0b00100],
    legend,
  )
  expect(value).toEqual({
    from: 6,
    to: 7,
    tag: tags.definition(tags.constant(tags.variableName)),
    deprecated: false,
  })
  expect(list?.tag).toBe(tags.standard(tags.typeName))
  expect(old).toMatchObject({ tag: tags.function(tags.propertyName), deprecated: true })
  expect(doc.sliceString(old?.from ?? 0, old?.to)).toBe("old")

  expect(argument?.tag).toBe(tags.variableName)
})

test("malformed, unknown, and out-of-range tokens are skipped", () => {
  expect(decodeSemanticTokens(doc, [0, 0, 3, 4, 0], legend)).toEqual([])
  expect(decodeSemanticTokens(doc, [0, 0, 3, 9, 0], legend)).toEqual([])
  expect(decodeSemanticTokens(doc, [0, 0, 99, 0, 0, 9, 0, 1, 0, 0, 0, 0, 0, 0, 0], legend)).toEqual(
    [],
  )
  expect(decodeSemanticTokens(doc, [0, 0, 3, 0], legend)).toEqual([])
  expect(decodeSemanticTokens(doc, [0, 0, 3, 0, -1], legend)).toEqual([])
  expect(decodeSemanticTokens(doc, [0, 0, 3, 0, 0], legend, -1)).toEqual([])

  expect(
    decodeSemanticTokens(doc, [0, 0, 3, 0, 0, 0, 1, 3, 1, 0], legend).map((s) => s.from),
  ).toEqual([0])

  expect(decodeSemanticTokens(doc, [3, 2, 3, 2, 0], legend, 1).map((s) => [s.from, s.to])).toEqual([
    [21, 24],
  ])
})

test("edits drop touched spans and move the others", () => {
  const spans = decodeSemanticTokens(doc, [0, 0, 3, 0, 0, 0, 6, 1, 0, 0, 2, 2, 3, 2, 0], legend)
  expect(spans.map((s) => [s.from, s.to])).toEqual([
    [0, 3],
    [6, 7],
    [21, 24],
  ])
  // Insertion at the end of a token invalidates its semantic range.
  const mapped = mapSemanticSpans(spans, ChangeSet.of([{ from: 7, insert: "yz" }], doc.length))
  expect(mapped.map((s) => [s.from, s.to])).toEqual([
    [0, 3],
    [23, 26],
  ])
})
