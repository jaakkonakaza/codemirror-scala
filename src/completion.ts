import {
  type Completion,
  type CompletionContext,
  type CompletionResult,
  snippetCompletion,
} from "@codemirror/autocomplete"
import { syntaxTree } from "@codemirror/language"
import type { SyntaxNode, Tree } from "@lezer/common"

export const scalaHardKeywords = [
  "abstract",
  "case",
  "catch",
  "class",
  "def",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "final",
  "finally",
  "for",
  "given",
  "if",
  "implicit",
  "import",
  "lazy",
  "match",
  "new",
  "null",
  "object",
  "override",
  "package",
  "private",
  "protected",
  "return",
  "sealed",
  "super",
  "then",
  "this",
  "throw",
  "trait",
  "try",
  "true",
  "type",
  "val",
  "var",
  "while",
  "with",
  "yield",
] as const

export const scalaSoftKeywords = [
  "as",
  "derives",
  "end",
  "erased",
  "extension",
  "infix",
  "inline",
  "into",
  "opaque",
  "open",
  "tracked",
  "transparent",
  "using",
] as const

const snippetCompletions: readonly Completion[] = [
  // biome-ignore lint/suspicious/noTemplateCurlyInString: CodeMirror snippet fields
  snippetCompletion("def ${name}(${args}): ${Result} = ${???}", {
    label: "def …",
    type: "keyword",
    detail: "method definition",
  }),
  // biome-ignore lint/suspicious/noTemplateCurlyInString: CodeMirror snippet fields
  snippetCompletion("given ${name}: ${Type} = ${???}", {
    label: "given …",
    type: "keyword",
    detail: "contextual instance",
  }),
  // biome-ignore lint/suspicious/noTemplateCurlyInString: CodeMirror snippet fields
  snippetCompletion("extension (${value}: ${Type})\n\tdef ${method} = ${???}", {
    label: "extension …",
    type: "keyword",
    detail: "extension method",
  }),
]

const keywordCompletions: readonly Completion[] = [
  ...snippetCompletions,
  ...scalaHardKeywords.map((label) => ({ label, type: "keyword" })),
  ...scalaSoftKeywords.map((label) => ({ label, type: "keyword", detail: "soft keyword" })),
]

const literalNodes = new Set([
  "LineComment",
  "BlockComment",
  "DocComment",
  "UsingDirective",
  "Shebang",
  "StringLiteral",
  "CharacterLiteral",
  "InterpolatedString",
  "Interpolation",
  "BacktickIdentifier",
  "MemberName",
])

const namingKeywords = new Set([
  "def",
  "val",
  "var",
  "class",
  "trait",
  "object",
  "enum",
  "type",
  "given",
  "package",
])

function precedingToken(context: CompletionContext, tree: Tree, pos: number): SyntaxNode | null {
  for (;;) {
    while (pos > 0 && /\s/.test(context.state.sliceDoc(pos - 1, pos))) pos -= 1
    if (!pos) return null
    let node = tree.resolveInner(pos, -1)
    for (let child = node.childBefore(pos); child; child = node.childBefore(pos)) node = child
    if (!["LineComment", "BlockComment", "DocComment"].includes(node.name)) return node
    pos = node.from
  }
}

/** Recovery has no BacktickIdentifier node until its closing backtick is typed. */
function insideUnfinishedBacktick(context: CompletionContext, tree: Tree) {
  const start = context.state.doc.lineAt(context.pos).from
  const text = context.state.sliceDoc(start, context.pos)
  let quoted = false
  for (let index = 0; index < text.length; index++) {
    if (text[index] !== "`") continue
    let escapes = 0
    while (index - escapes > 0 && text[index - escapes - 1] === "\\") escapes++
    if (escapes % 2) continue
    let literal = false
    for (
      let node: SyntaxNode | null = tree.resolveInner(start + index, 1);
      node;
      node = node.parent
    ) {
      if (node.name === "InterpolationBlock") break
      if (literalNodes.has(node.name) && node.name !== "BacktickIdentifier") literal = true
    }
    if (!literal) quoted = !quoted
  }
  return quoted
}

/** Local Scala keyword completion. Semantic completions belong to the optional Metals adapter. */
export function scalaCompletionSource(context: CompletionContext): CompletionResult | null {
  const tree = syntaxTree(context.state)
  for (let node: SyntaxNode | null = tree.resolveInner(context.pos, -1); node; node = node.parent) {
    if (node.name === "InterpolationBlock" && context.pos > node.from && context.pos < node.to)
      break
    if (literalNodes.has(node.name)) return null
    if (node.name === "DefinitionName" && node.parent?.name !== "EndMarker") return null
  }
  const word = context.matchBefore(/[\p{L}\p{N}_$]*$/u)
  if (!word || (word.from === word.to && !context.explicit)) return null
  if (insideUnfinishedBacktick(context, tree)) return null
  const before = word.from > 0 ? context.state.sliceDoc(word.from - 1, word.from) : ""
  if (before === "." || before === "`" || before === "@") return null
  const preceding = precedingToken(context, tree, word.from)?.name ?? ""
  if (preceding === "Dot" || preceding === "At" || namingKeywords.has(preceding)) return null

  return {
    from: word.from,
    options: keywordCompletions,
    validFor: /^[\p{L}\p{N}_$]*$/u,
  }
}
