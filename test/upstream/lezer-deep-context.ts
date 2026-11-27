// Reproduce with bun test/upstream/lezer-deep-context.ts.
// Tree construction throws with @lezer/common 1.5.2.
import { NodeSet, NodeType, Tree } from "@lezer/common"
import { highlightTree, tagHighlighter } from "@lezer/highlight"

const nodeSet = new NodeSet([
  NodeType.define({ id: 0, name: "Document", top: true }),
  NodeType.define({ id: 1, name: "Block" }),
  NodeType.define({ id: 2, name: "Token" }),
  NodeType.define({ id: 3, name: "Reused" }),
])
const depth = 3000
const buffer: number[] = []
const starts: number[] = []
for (let level = 0; level < depth; level++) {
  starts.push(buffer.length)
  buffer.push(2, level * 8, level * 8 + 1, 4)
}
for (let level = depth - 1; level >= 0; level--) {
  const end = depth * 16 - level * 8
  buffer.push(100003, end, end, -3) // Strict ContextTracker context-change record.
  buffer.push(depth * 16 + 100, end, end, -4) // Lookahead record.
  buffer.push(0, end - 2, end - 1, -1) // Reused tree record.
  buffer.push(2, end - 1, end, 4)
  buffer.push(1, level * 8, end, buffer.length - (starts[level] ?? 0) + 4)
}
buffer.push(0, 0, depth * 16, buffer.length + 4)
const tree = Tree.build({
  buffer,
  nodeSet,
  topID: 0,
  reused: [new Tree(nodeSet.types[3] ?? NodeType.none, [], [], 1)],
})
let reusedCount = 0
tree.iterate({
  enter: (node) => {
    if (!node.type) throw new Error("Invalid node type")
    if (node.name === "Reused") reusedCount++
  },
})
if (reusedCount !== depth) throw new Error(`Expected ${depth} reused nodes, got ${reusedCount}`)
highlightTree(tree, tagHighlighter([]), () => {})
console.log("Deep strict-context tree highlights without invalid node ids")
