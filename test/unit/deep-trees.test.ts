import { expect, test } from "bun:test"
import { createRequire } from "node:module"
import * as esm from "@lezer/common"
import { highlightTree, tagHighlighter, tags } from "@lezer/highlight"
import { scalaLanguage } from "../../dist/index.js"

const cjs = createRequire(import.meta.url)("@lezer/common") as typeof esm

for (const [format, common] of [
  ["ESM", esm],
  ["CommonJS", cjs],
] as const) {
  test(`${format}: deep flattening preserves reuse, context hashes, lookahead and leaf ranges`, () => {
    const { NodeType, NodeSet, NodeProp, Tree } = common
    const leaf = NodeType.define({ id: 2, name: "Leaf" })
    const set = new NodeSet([
      NodeType.define({ id: 0, name: "Root", top: true }),
      NodeType.define({ id: 1, name: "Branch" }),
      leaf,
    ])
    const hash = 0x12345 // The context hash exceeds both the node ID range and Uint16 capacity.
    const inside = [0, 4, 5, -1, 2, 6, 7, 4, hash, 0, 0, -3, 42, 0, 0, -4]
    for (let depth = 0; depth < 2600; depth++) inside.push(1, 2, 8, inside.length + 4)
    const tree = Tree.build({
      buffer: [2, 0, 1, 4, ...inside],
      nodeSet: set,
      topID: 0,
      length: 8,
      maxBufferLength: 0,
      reused: [new Tree(leaf, [], [], 1)],
    })
    const leaves: number[][] = []
    tree.iterate({
      enter(node) {
        expect(node.type).toBeDefined()
        if (node.name === "Leaf") leaves.push([node.from, node.to])
      },
    })
    expect(leaves).toEqual([
      [0, 1],
      [4, 5],
      [6, 7],
    ])
    const first = tree.children[0] as esm.Tree
    expect(first.prop(NodeProp.contextHash)).toBe(hash)
    expect(first.prop(NodeProp.lookAhead)).toBe(41)
  })
}

function nodes(tree: esm.Tree) {
  const result: Array<[string, number, number]> = []
  const cursor = tree.cursor()
  do {
    result.push([cursor.name, cursor.from, cursor.to])
  } while (cursor.next())
  return result
}

test("deep Scala highlighting keeps real token ranges and later code", () => {
  const source = `${"{".repeat(1600)}\nval deep = 123\n${"}".repeat(1600)}\nval after = 456\n`
  const tree = scalaLanguage.parser.parse(source)
  const numbers: string[] = []
  highlightTree(
    tree,
    tagHighlighter([{ tag: tags.number, class: "number" }]),
    (from, to, classes) => {
      if (classes === "number") numbers.push(source.slice(from, to))
    },
  )
  expect(numbers).toEqual(["123", "456"])
  for (const [name, from, to] of nodes(tree)) {
    expect(name).not.toBe("⚠")
    expect(from).toBeGreaterThanOrEqual(0)
    expect(to).toBeLessThanOrEqual(source.length)
    expect(to).toBeGreaterThanOrEqual(from)
  }
})

test("edits inside and outside deep delimiters reparse exactly like a fresh tree", () => {
  let source = `${"{".repeat(1600)}\nval deep = 123\n${"}".repeat(1600)}\nval after = 456\n`
  let tree = scalaLanguage.parser.parse(source)
  for (const [before, after] of [
    ["123", "12345"],
    ["456", "7890"],
    ["val deep", "val renamed"],
  ] as const) {
    const from = source.indexOf(before)
    const next = source.slice(0, from) + after + source.slice(from + before.length)
    const fragments = esm.TreeFragment.applyChanges(esm.TreeFragment.addTree(tree), [
      { fromA: from, toA: from + before.length, fromB: from, toB: from + after.length },
    ])
    tree = scalaLanguage.parser.parse(next, fragments)
    expect(nodes(tree)).toEqual(nodes(scalaLanguage.parser.parse(next)))
    expect(() => highlightTree(tree, tagHighlighter([]), () => {})).not.toThrow()
    source = next
  }
})
