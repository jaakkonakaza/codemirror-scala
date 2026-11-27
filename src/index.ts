import {
  continuedIndent,
  delimitedIndent,
  foldInside,
  foldNodeProp,
  foldService,
  getIndentation,
  type IndentContext,
  indentNodeProp,
  indentService,
  indentString,
  LanguageSupport,
  LRLanguage,
  syntaxTree,
  type TreeIndentContext,
} from "@codemirror/language"
import {
  countColumn,
  EditorSelection,
  EditorState,
  type Extension,
  type Line,
} from "@codemirror/state"
import type { SyntaxNode } from "@lezer/common"
import { styleTags, tags as t } from "@lezer/highlight"
import { scalaCompletionSource, scalaHardKeywords, scalaSoftKeywords } from "./completion.js"
import { parser } from "./generated/parser.js"

export { scalaCompletionSource, scalaHardKeywords, scalaSoftKeywords }

const triviaNodes = new Set([
  "LineComment",
  "BlockComment",
  "DocComment",
  "UsingDirective",
  "Shebang",
])

function previousLeaf(node: SyntaxNode) {
  let current: SyntaxNode | null = node
  do {
    while (current?.parent && !current.prevSibling) current = current.parent
    current = current?.prevSibling ?? null
    while (current?.lastChild) current = current.lastChild
  } while (current && triviaNodes.has(current.name))
  return current
}

function leafBefore(state: EditorState, pos: number) {
  let end = pos
  while (end > 0 && /\s/.test(state.doc.sliceString(end - 1, end))) end -= 1
  if (end === 0) return null
  let leaf: SyntaxNode = syntaxTree(state).resolveInner(end, -1)
  // Descend from the ancestor returned for a position after trailing whitespace.
  for (let child = leaf.childBefore(end); child; child = leaf.childBefore(end)) {
    // Interpolated string text shares the string node.
    if (leaf.name === "InterpolatedString" && child.to < end) break
    leaf = child
  }
  return leaf
}

function insideStringText(node: SyntaxNode, pos: number) {
  for (let current: SyntaxNode | null = node; current; current = current.parent) {
    if (current.name === "InterpolationBlock") return false
    if (current.name === "InterpolatedString") return current.from < pos && current.to > pos
  }
  return false
}

const blockOpeners = new Set([
  "Colon",
  "Assign",
  "FatArrow",
  "ContextArrow",
  "TypeLambdaArrow",
  "then",
  "do",
  "match",
  "try",
  "catch",
  "finally",
  "else",
  "yield",
  "with",
  "if",
  "while",
  "for",
])

const controlHeaderKeywords = new Set(["if", "while", "for"])

const continuationOperators = new Set([
  "Operator",
  "OperatorAssign",
  "Plus",
  "Minus",
  "Star",
  "Bang",
  "Tilde",
  "Pipe",
  "Ampersand",
  "LeftArrow",
  "LowerBound",
  "UpperBound",
])

/** `*`, `!` and `~` also end a vararg type, a splice and a postfix call. */
const ambiguousOperators = new Set(["Star", "Bang", "Tilde"])

function isContinuationOperator(node: SyntaxNode) {
  if (!continuationOperators.has(node.name)) return false
  if (ambiguousOperators.has(node.name)) {
    // Whitespace distinguishes a continuation operator such as `a *` from a splice such as `xs*`.
    const operand = previousLeaf(node)
    if (!operand || operand.to === node.from || operand.name === "Dot") return false
    if (node.name === "Star" && operand.name === "TypeName") return false
  }
  // Wildcards and symbolic imported names are complete declarations.
  for (let parent = node.parent; parent; parent = parent.parent)
    if (parent.name === "ImportDeclaration" || parent.name === "ExportDeclaration") return false
  return true
}

const delimiterGroups = new Set(["ParenthesizedExpression", "BracketGroup"])

function groupChainHead(group: SyntaxNode) {
  let leaf = previousLeaf(group)
  while (
    leaf?.parent &&
    delimiterGroups.has(leaf.parent.name) &&
    (leaf.name === "ParenR" || leaf.name === "BracketR")
  )
    leaf = previousLeaf(leaf.parent)
  return leaf
}

function isExtensionHeader(node: SyntaxNode | null, state: EditorState) {
  if (!node) return false
  if (node.name === "extension") return true
  return node.name === "Identifier" && state.doc.sliceString(node.from, node.to) === "extension"
}

function endMarkerOf(node: SyntaxNode) {
  let current: SyntaxNode | null = node
  for (let depth = 0; current && depth < 4; depth += 1, current = current.parent)
    if (current.name === "EndMarker") return current
  return null
}

function isBlockOpener(node: SyntaxNode, state: EditorState) {
  // Keywords in end markers close their block.
  if (endMarkerOf(node)) return false
  if (blockOpeners.has(node.name)) return true
  if (node.name === "ParenR" || node.name === "BracketR") {
    const group = node.parent
    if (group && delimiterGroups.has(group.name)) {
      const keyword = previousLeaf(group)
      if (node.name === "ParenR" && keyword && controlHeaderKeywords.has(keyword.name)) return true
      if (isExtensionHeader(groupChainHead(group), state)) return true
    }
  }
  return false
}

function isBlockRegion(node: SyntaxNode, state: EditorState) {
  const opener = previousLeaf(node)
  if (opener && isBlockOpener(opener, state)) return true
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.name === "ExtensionDefinition") return true
    if (parent.name === "IndentedRegion") break
  }
  return false
}

const indentedScopes = new Set([
  "IndentedRegion",
  "BracedBlock",
  "ParenthesizedExpression",
  "BracketGroup",
])

const closingDelimiters = new Set(["ParenR", "BracketR", "BraceR"])

function isClosedBefore(group: SyntaxNode, pos: number) {
  return group.to <= pos && closingDelimiters.has(group.lastChild?.name ?? "")
}

/**
 * The significant-indentation body enclosing `node`. Delimiter groups closed
 * before `pos` are transparent. A group still open at `pos` owns the indentation.
 */
function enclosingRegion(node: SyntaxNode | null, pos: number) {
  for (let parent = node?.parent ?? null; parent; parent = parent.parent) {
    if (parent.name === "IndentedRegion") return parent
    if (indentedScopes.has(parent.name) && !isClosedBefore(parent, pos)) return null
  }
  return null
}

const statementNodes = new Set(["TopStatement", "BlockStatement"])

function enclosingStatement(node: SyntaxNode) {
  for (let parent = node.parent; parent; parent = parent.parent)
    if (statementNodes.has(parent.name)) return parent
  return null
}

function statementStart(node: SyntaxNode) {
  return enclosingStatement(node)?.from ?? node.from
}

function startsLine(state: EditorState, pos: number) {
  const line = state.doc.lineAt(pos)
  return !/\S/.test(line.text.slice(0, pos - line.from))
}

function firstLeaf(node: SyntaxNode) {
  let leaf = node
  while (leaf.firstChild) leaf = leaf.firstChild
  return leaf
}

function lastCodeLeaf(node: SyntaxNode) {
  let leaf: SyntaxNode | null = node
  while (leaf.lastChild) leaf = leaf.lastChild
  if (triviaNodes.has(leaf.name)) leaf = previousLeaf(leaf)
  return leaf && leaf.from >= node.from && leaf !== node ? leaf : null
}

function firstStatement(region: SyntaxNode) {
  for (let child = region.firstChild; child; child = child.nextSibling) {
    if (child.name === "BlockStatement") return child
    const nested = child.getChild("BlockStatement")
    if (nested) return nested
  }
  return null
}

const caseStatements = new Set(["CaseDefinition", "EnumCaseDefinition"])

function isCaseStatement(statement: SyntaxNode) {
  return caseStatements.has(statement.firstChild?.name ?? "")
}

const definitionHeaderClosers = new Set(["Colon", "Assign", "with"])
const controlHeaderClosers = new Set(["then", "do", "yield"])

/**
 * Measure a continued header from its first line so its body keeps the
 * statement's indentation.
 * Inside a delimiter group still open at `pos`, and on a `.method:`
 * continuation line, the opener's own line is the base.
 */
function openerBase(context: IndentContext, opener: SyntaxNode, pos: number) {
  const { state } = context
  const own = context.lineIndent(opener.from)
  let statement: SyntaxNode | null = null
  for (let parent = opener.parent; parent; parent = parent.parent) {
    if (statementNodes.has(parent.name)) {
      statement = parent.parent?.name === "BlockStatement" ? parent.parent : parent
      break
    }
    if (parent.name === "IndentedRegion") break
    if (
      (indentedScopes.has(parent.name) || parent.name === "InterpolationBlock") &&
      !isClosedBefore(parent, pos)
    )
      return own
  }
  if (!statement) return own
  let start = statement.from
  const region = statement.parent?.parent
  if (region?.name === "IndentedRegion" && firstLeaf(statement).name !== "Dot") {
    // A region without an opener continues its enclosing statement.
    const before = previousLeaf(region)
    const outer = enclosingStatement(region)
    const kind = outer?.firstChild?.name
    if (
      before &&
      outer &&
      !isBlockOpener(before, state) &&
      ((definitionHeaderClosers.has(opener.name) &&
        !isContinuationOperator(before) &&
        (kind === "Definition" || kind === "ExtensionDefinition")) ||
        (controlHeaderClosers.has(opener.name) && kind === "ControlStatement"))
    )
      start = outer.from
  }
  return Math.min(own, context.lineIndent(start))
}

/**
 * Preserve the body width established by its first statement. Case clauses
 * can share their match expression's indentation. An empty body is one unit
 * deeper than its opener.
 */
function bodyIndent(context: IndentContext, region: SyntaxNode) {
  const { state } = context
  const opener = previousLeaf(region)
  const base = opener ? openerBase(context, opener, region.from) : context.lineIndent(region.from)
  const first = firstStatement(region)
  if (first && startsLine(state, first.from)) {
    const line = state.doc.lineAt(first.from)
    const actual = countColumn(line.text, state.tabSize, first.from - line.from)
    if (actual > base || (actual === base && isCaseStatement(first))) return actual
  }
  return base + context.unit
}

function expectsMore(leaf: SyntaxNode | null, state: EditorState) {
  if (!leaf) return false
  return leaf.name === "Comma" || isBlockOpener(leaf, state) || isContinuationOperator(leaf)
}

function closingDelimiterIndent(context: IndentContext, pos: number, last: SyntaxNode) {
  const { state } = context
  const line = state.doc.lineAt(pos)
  const match = /^[ \t]*[)\]}]/.exec(line.text.slice(pos - line.from))
  if (!match) return undefined
  const closing = syntaxTree(state).resolveInner(pos + match[0].length, -1)
  const group = closing.parent
  if (!group || !closingDelimiters.has(closing.name) || group.lastChild?.from !== closing.from)
    return undefined
  // Directly after the opening delimiter or a comma the new line is the group's content.
  const code = triviaNodes.has(last.name) ? previousLeaf(last) : last
  if (group.firstChild?.from === last.from || expectsMore(code, state) || group.from >= pos)
    return undefined
  return context.lineIndent(group.from)
}

/**
 * Indentation for a line break after `pos`. Significant-indentation bodies
 * open after a block opener. Trailing operators continue the expression. An
 * unfinished body keeps its indentation at the end of the document, where the
 * tree-based strategy no longer sees the region.
 */
const scalaNewlineIndentation = indentService.of((context, pos) => {
  const { state } = context
  if (context.simulatedBreak !== pos && state.doc.lineAt(pos).text.trim()) return undefined
  const last = leafBefore(state, pos)
  if (!last) return undefined
  if (last.from < pos && last.to > pos) return null
  if (insideStringText(last, pos)) return null
  const closing = closingDelimiterIndent(context, pos, last)
  if (closing !== undefined) return closing
  if (triviaNodes.has(last.name) && startsLine(state, last.from))
    return context.lineIndent(last.from)
  const code = triviaNodes.has(last.name) ? previousLeaf(last) : last
  if (!code) return undefined
  const marker = endMarkerOf(code)
  if (marker) return context.lineIndent(marker.from)
  if (isBlockOpener(code, state)) return openerBase(context, code, pos) + context.unit
  if (isContinuationOperator(code)) {
    // Inside an open group the operator continues an item at the group's indentation.
    for (let parent = code.parent; parent; parent = parent.parent) {
      if (parent.name === "IndentedRegion" || statementNodes.has(parent.name)) break
      if (delimiterGroups.has(parent.name) && !isClosedBefore(parent, pos)) return undefined
    }
    return context.lineIndent(code.from) + context.unit
  }
  let region = enclosingRegion(code, pos)
  // Indentation removed by hand on a blank line leaves the bodies deeper than it.
  const line = state.doc.lineAt(pos)
  const typed = line.text.slice(0, pos - line.from)
  if (typed && !typed.trim()) {
    const column = countColumn(typed, state.tabSize)
    while (region && bodyIndent(context, region) > column)
      region = enclosingRegion(region, region.from)
    if (!region) return undefined
  }
  if (region) {
    // A body that ends before trailing blanks or comments at the end of the document goes on.
    if (region.to >= pos || !/\S/.test(state.doc.sliceString(pos)))
      return bodyIndent(context, region)
    return undefined
  }
  // At the end of the document the tree sees no enclosing node. Keep the statement's indentation.
  if (pos < state.doc.length) return undefined
  for (let parent = code.parent; parent; parent = parent.parent)
    if (indentedScopes.has(parent.name) && !isClosedBefore(parent, pos)) return undefined
  return context.lineIndent(statementStart(code))
})

const identifierPart = "\\p{L}\\p{N}_$"
const dedentingKeywords = new RegExp(
  `^[ \\t]*(else|catch|finally|end|case)(?![${identifierPart}])`,
  "u",
)
const endMarkerLine = /^[ \t]*end[ \t]+(`[^`]*`|[^\s`]+)[ \t]*(?:\/[/*].*)?$/
const caseClauseStart = new RegExp(`^[ \\t]*case[ \\t]+([${identifierPart}]*)(.*)$`, "u")

const clauseOwners: Record<string, readonly string[]> = {
  else: ["if", "then"],
  catch: ["try"],
  finally: ["try", "catch"],
}

const endMarkerOwners: Record<string, readonly string[]> = {
  if: ["if", "then", "else"],
  for: ["for", "yield", "do"],
  while: ["while", "do"],
  try: ["try", "catch", "finally"],
  match: ["match"],
  given: ["given"],
  extension: ["extension"],
  val: ["val"],
  new: ["new"],
  this: ["this"],
}

function openerLineTokens(region: SyntaxNode, state: EditorState) {
  const line = state.doc.lineAt(region.from)
  const names: string[] = []
  syntaxTree(state).iterate({
    from: line.from,
    to: region.from,
    enter(node) {
      if (node.name === "IndentedRegion" && node.from >= line.from) return false
      if (node.name === "DefinitionName")
        names.push(`name:${state.doc.sliceString(node.from, node.to)}`)
      if (!node.node.firstChild) names.push(node.name)
      return undefined
    },
  })
  return names
}

function owningCaseClause(region: SyntaxNode, state: EditorState) {
  const arrow = previousLeaf(region)
  if (arrow?.name !== "FatArrow") return null
  let current: SyntaxNode | null = arrow.parent
  for (let depth = 0; current && depth < 3; depth += 1, current = current.parent)
    if (current.name === "CaseClause") return startsLine(state, current.from) ? current : null
  return null
}

/**
 * Indentation for a line starting with `else`, `catch`, `finally`, an end
 * marker or a `case` clause, which closes the bodies it sits in. The search
 * only walks outward from the line's own body, so a line already moved out
 * stays there. Returns undefined when the line is not such a line, and null
 * when it may be one but must not be moved. A wrong dedent changes what the
 * program means.
 */
function closingKeywordIndent(context: TreeIndentContext, region: SyntaxNode, text: string) {
  const { state } = context
  const match = dedentingKeywords.exec(text)
  if (!match) return undefined
  const keyword = match[1] ?? ""
  const start = context.pos + match[0].length - keyword.length
  if (syntaxTree(state).resolveInner(start, 1).name !== keyword) return undefined

  if (keyword === "case") {
    const clause = caseClauseStart.exec(text)
    if (!clause) return null
    const word = clause[1] ?? ""
    const rest = clause[2] ?? ""
    if (word === "class" || word === "object") return rest ? undefined : null
    // `case c` may still become `case class`.
    if (!rest && word && ("class".startsWith(word) || "object".startsWith(word))) return null
    if (!word && !rest) return null
    const first = firstStatement(region)
    // The first line of a body starts its own list of clauses.
    if (!first) return null
    if (first.from >= start) return bodyIndent(context, region)
    if (isCaseStatement(first)) return bodyIndent(context, region)
    // After other statements the clause ends the body of the nearest clause around it.
    for (
      let current: SyntaxNode | null = region;
      current;
      current = enclosingRegion(current, current.from)
    ) {
      const owner = owningCaseClause(current, state)
      if (owner) return context.lineIndent(owner.from)
    }
    return null
  }

  // A keyword on the body's first line continues the preceding statement.
  // `val x = if a then b` / `    else c`.
  const first = firstStatement(region)
  if (first && first.from >= start) return bodyIndent(context, region)
  let owners = clauseOwners[keyword]
  let name = ""
  if (keyword === "end") {
    const marker = endMarkerLine.exec(text)
    if (!marker) return undefined
    name = marker[1] ?? ""
    owners = endMarkerOwners[name]
  }
  for (
    let current: SyntaxNode | null = region;
    current;
    current = enclosingRegion(current, current.from)
  ) {
    const tokens = openerLineTokens(current, state)
    if (name && tokens.includes(`name:${name}`)) return context.lineIndent(current.from)
    if (owners?.some((owner) => tokens.includes(owner))) return context.lineIndent(current.from)
  }
  return undefined
}

function continuationLineIndent(context: TreeIndentContext, body: number) {
  const { state, pos } = context
  const line = state.doc.lineAt(pos)
  if (context.simulatedBreak === pos || pos !== line.from || !line.text.trim()) return null
  const current = context.lineIndent(pos)
  if (current <= body) return null
  const start = pos + (/^[ \t]*/.exec(line.text)?.[0].length ?? 0)
  const leaf = syntaxTree(state).resolveInner(start, 1)
  if (leaf.name === "Dot" || continuationOperators.has(leaf.name)) return current
  const statement = enclosingStatement(leaf)
  return statement && statement.from < line.from && statement.from > context.node.from
    ? current
    : null
}

function indentBody(context: TreeIndentContext) {
  const region = context.node
  const text = context.textAfterPos(context.pos)
  const closing = closingKeywordIndent(context, region, text)
  if (closing !== undefined) return closing
  const body = bodyIndent(context, region)
  // Comments left of the body may document the following member and stay visible.
  if (/^[ \t]*\/[/*]/.test(text)) {
    const code = lastCodeLeaf(region)
    if (code && code.to <= context.pos && context.lineIndent(context.pos) < body) return null
  }
  return continuationLineIndent(context, body) ?? body
}

const closingKeywordLine = /^[ \t]*(?:else|catch|finally|end[ \t]+(?:`[^`]*`|[^\s`]+))[ \t]*$/

/**
 * `else`, `catch`, `finally` and end markers are only known to be complete
 * once the line is left, so a line break typed after one re-indents it, and
 * the new line with it.
 */
const reindentClosingKeywordOnBreak = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !tr.isUserEvent("input") || tr.newSelection.ranges.length !== 1) return tr
  let keywordLine = -1
  let changes = 0
  tr.changes.iterChanges((fromA, toA, fromB, _toB, inserted) => {
    changes += 1
    if (fromA !== toA && /\S/.test(tr.startState.sliceDoc(fromA, toA))) return
    if (inserted.lines !== 2 || /\S/.test(inserted.toString())) return
    const line = tr.startState.doc.lineAt(fromA)
    if (closingKeywordLine.test(line.text.slice(0, fromA - line.from))) keywordLine = fromB
  })
  if (changes !== 1 || keywordLine < 0) return tr
  const state = tr.state
  if (!scalaLanguage.isActiveAt(state, keywordLine, -1)) return tr
  const line = state.doc.lineAt(keywordLine)
  const indent = getIndentation(state, line.from)
  const current = /^[ \t]*/.exec(line.text)?.[0] ?? ""
  if (indent == null || indentString(state, indent) === current) return tr
  const first = {
    from: line.from,
    to: line.from + current.length,
    insert: indentString(state, indent),
  }
  const moved = state.update({ changes: first }).state
  const next = moved.doc.line(moved.doc.lineAt(line.from).number + 1)
  const head = tr.newSelection.main.head + first.insert.length - current.length
  if (next.text.trim() || head !== next.to) return [tr, { changes: first, sequential: true }]
  const nextIndent = getIndentation(moved, next.from)
  if (nextIndent == null) return [tr, { changes: first, sequential: true }]
  const second = { from: next.from, to: next.to, insert: indentString(moved, nextIndent) }
  return [
    tr,
    { changes: first, sequential: true },
    {
      changes: second,
      selection: EditorSelection.cursor(next.from + second.insert.length),
      sequential: true,
    },
  ]
})

const parameterOwners = new Set([
  "DefDefinition",
  "ClassDefinition",
  "TraitDefinition",
  "EnumDefinition",
  "EnumCaseDefinition",
  "GivenDefinition",
  "ExtensionContent",
])

function isParameterClause(group: SyntaxNode) {
  if (group.parent?.name === "ExtensionContent") return true
  let head: SyntaxNode | null | undefined = groupChainHead(group)
  for (let depth = 0; head && depth < 3; depth += 1, head = head.parent)
    if (head.name === "DefinitionName") return parameterOwners.has(head.parent?.name ?? "")
  return false
}

/**
 * Lines inside parentheses or brackets are indented from the line that opened
 * the group, by one unit for arguments and two for parameters, and the closing
 * delimiter on its own line returns to that line. Layout inside a group is
 * free, so a line already indented further is left where it is.
 */
function groupIndent(closing: string) {
  return (context: TreeIndentContext) => {
    const { state, pos } = context
    if (context.textAfterPos(pos).trimStart().startsWith(closing)) {
      // A line break after a comma or an opener makes room before the delimiter.
      const more = context.simulatedBreak === pos && expectsMore(leafBefore(state, pos), state)
      if (!more) return context.baseIndent
    }
    const line = state.doc.lineAt(pos)
    if (context.simulatedBreak !== pos && pos === line.from && line.text.trim()) {
      const current = context.lineIndent(pos)
      if (current > context.baseIndent) return current
    }
    return context.baseIndent + context.unit * (isParameterClause(context.node) ? 2 : 1)
  }
}

/**
 * A header continued on deeper lines leaves its body outside any region in
 * the tree. The body still follows its opener.
 */
function indentStatements(context: TreeIndentContext) {
  const { state, pos } = context
  const line = state.doc.lineAt(pos)
  if (context.simulatedBreak !== pos && pos === line.from && line.text.trim()) {
    const last = leafBefore(state, pos)
    const code = last && triviaNodes.has(last.name) ? previousLeaf(last) : last
    if (code && isBlockOpener(code, state)) return openerBase(context, code, pos) + context.unit
  }
  return context.continue()
}

const bracedIndent = delimitedIndent({ closing: "}", align: false })

/** Statements in braces share the block's indentation. A line continuing one stays deeper. */
function blockIndent(context: TreeIndentContext) {
  const indent = bracedIndent(context)
  return indent == null ? indent : (continuationLineIndent(context, indent) ?? indent)
}

const continuedExpression = continuedIndent()

function indentExpression(context: TreeIndentContext) {
  const marker = context.node.getChild("EndMarker")
  if (marker && context.state.doc.lineAt(marker.from).from <= context.pos) return context.baseIndent
  return continuedExpression(context)
}

function literalIndent(context: TreeIndentContext) {
  const { node, pos } = context
  return pos > node.from && pos < node.to ? null : context.continue()
}

function trimmedEnd(state: EditorState, node: SyntaxNode) {
  let end = node.to
  while (end > node.from && /\s/.test(state.doc.sliceString(end - 1, end))) end -= 1
  return end
}

function foldComment(node: SyntaxNode, state: EditorState) {
  if (state.doc.lineAt(node.from).number === state.doc.lineAt(node.to).number) return null
  const opener = node.name === "DocComment" ? 3 : 2
  const end = state.sliceDoc(node.to - 2, node.to) === "*/" ? node.to - 2 : node.to
  return end > node.from + opener ? { from: node.from + opener, to: end } : null
}

const importNodes = new Set(["ImportDeclaration", "ExportDeclaration"])
const importLine = /^([ \t]*)(?:import|export)\b/

function importStartingLine(state: EditorState, line: Line) {
  const match = importLine.exec(line.text)
  if (!match) return null
  const start = line.from + (match[1]?.length ?? 0)
  for (
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(start, 1);
    node;
    node = node.parent
  )
    if (importNodes.has(node.name)) return node.from === start ? node : null
  return null
}

function importEndingLine(state: EditorState, line: Line, indent: string) {
  const end = line.from + line.text.trimEnd().length
  if (end === line.from) return null
  for (
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(end, -1);
    node;
    node = node.parent
  ) {
    if (!importNodes.has(node.name)) continue
    const startLine = state.doc.lineAt(node.from)
    if (startLine.from + indent.length !== node.from || !startLine.text.startsWith(indent))
      return null
    return trimmedEnd(state, node) === end ? node : null
  }
  return null
}

/**
 * A run of two or more import or export declarations on adjacent lines at the
 * same indentation folds from the end of its first line to the end of its last
 * declaration. Lines inside the run fold nothing of their own here, so a
 * multi-line brace import inside it keeps its own group fold.
 */
const importRunFolding = foldService.of((state, lineStart) => {
  const line = state.doc.lineAt(lineStart)
  const first = importStartingLine(state, line)
  if (!first) return null
  const indent = /^[ \t]*/.exec(line.text)?.[0] ?? ""
  if (line.number > 1 && importEndingLine(state, state.doc.line(line.number - 1), indent))
    return null
  let last = first
  for (;;) {
    const endLine = state.doc.lineAt(trimmedEnd(state, last)).number
    if (endLine >= state.doc.lines) break
    const next = state.doc.line(endLine + 1)
    if (!next.text.startsWith(indent) || /^[ \t]/.test(next.text.slice(indent.length))) break
    const declaration = importStartingLine(state, next)
    if (!declaration) break
    last = declaration
  }
  if (last === first) return null
  return { from: line.to, to: trimmedEnd(state, last) }
})

/**
 * A body folds up to its last statement, and through the comments after it
 * that are indented as part of the body. Comments further left belong to
 * whatever follows the body and stay visible.
 */
function foldBody(node: SyntaxNode, state: EditorState) {
  if (!isBlockRegion(node, state)) return null
  const code = lastCodeLeaf(node)
  if (!code) return null
  const openingLine = state.doc.lineAt(node.from)
  const first = firstStatement(node)
  const firstLine = state.doc.lineAt(first ? first.from : code.from)
  const column = (pos: number, line: Line) => countColumn(line.text, state.tabSize, pos - line.from)
  const bodyColumn = first ? column(first.from, firstLine) : 0
  let end = state.doc.lineAt(code.to).to
  let open = true
  syntaxTree(state).iterate({
    from: code.to,
    to: node.to,
    enter(comment) {
      if (!open || comment.from < code.to || !triviaNodes.has(comment.name)) return undefined
      const line = state.doc.lineAt(comment.from)
      if (line.from > end && column(comment.from, line) < bodyColumn) open = false
      else end = Math.max(end, state.doc.lineAt(comment.to).to)
      return false
    },
  })
  return state.doc.lineAt(end).number > openingLine.number
    ? { from: openingLine.to, to: end }
    : null
}

function foldString(node: SyntaxNode, state: EditorState) {
  const firstLine = state.doc.lineAt(node.from)
  return firstLine.to < node.to ? { from: firstLine.to, to: node.to } : null
}

const configuredParser = parser.configure({
  props: [
    indentNodeProp.add({
      BracedBlock: blockIndent,
      ParenthesizedExpression: groupIndent(")"),
      BracketGroup: groupIndent("]"),
      IndentedRegion: indentBody,
      StatementList: indentStatements,
      ExpressionContent: indentExpression,
      EndMarker: (context) => context.baseIndent,
      StringLiteral: literalIndent,
      InterpolatedString: literalIndent,
      InterpolationBlock: bracedIndent,
      BlockComment: literalIndent,
      DocComment: literalIndent,
    }),
    foldNodeProp.add({
      BracedBlock: foldInside,
      ParenthesizedExpression: foldInside,
      BracketGroup: foldInside,
      ImportGroup: foldInside,
      BlockComment: foldComment,
      DocComment: foldComment,
      IndentedRegion: foldBody,
      StringLiteral: foldString,
      InterpolatedString: foldString,
    }),
    styleTags({
      "abstract case catch class def do else enum export extends final finally for given if implicit import lazy match new object override package private protected return sealed super then this throw trait try type val var while with yield":
        t.keyword,
      "as derives end erased extension infix inline into opaque open tracked transparent using":
        t.modifier,
      "true false": t.bool,
      null: t.null,
      "ModifierKeyword/abstract ModifierKeyword/case ModifierKeyword/final ModifierKeyword/sealed ModifierKeyword/implicit ModifierKeyword/lazy ModifierKeyword/override AccessKeyword/private AccessKeyword/protected":
        t.modifier,
      "Annotation/QualifiedIdentifier/Identifier!": t.annotation,
      "ClassDefinition/DefinitionName! TraitDefinition/DefinitionName! ObjectDefinition/DefinitionName! EnumDefinition/DefinitionName! EnumCaseDefinition/DefinitionName!":
        t.definition(t.className),
      "DefDefinition/DefinitionName!": t.definition(t.function(t.variableName)),
      "TypeDefinition/DefinitionName!": t.definition(t.typeName),
      "DefinitionName!": t.definition(t.variableName),
      Identifier: t.variableName,
      CallName: t.function(t.variableName),
      ConstructorName: t.className,
      CapitalizedName: t.typeName,
      MemberName: t.propertyName,
      "ImportContent/LineItem/LineItemBase/Identifier PackageLine/LineItem/LineItemBase/Identifier ImportContent/LineItem/LineItemBase/Identifier/MemberName PackageLine/LineItem/LineItemBase/Identifier/MemberName":
        t.namespace,
      InfixName: t.operator,
      TypeName: t.typeName,
      BacktickIdentifier: t.variableName,
      IntegerLiteral: t.integer,
      FloatingPointLiteral: t.float,
      CharacterLiteral: t.character,
      StringLiteral: t.string,
      InterpolatedString: t.string,
      "InterpolationMark InterpolationBlock/BraceL InterpolationBlock/BraceR": t.special(t.string),
      InterpolationName: t.variableName,
      LineComment: t.lineComment,
      BlockComment: t.blockComment,
      DocComment: t.docComment,
      UsingDirective: t.meta,
      Shebang: t.meta,
      "FatArrow ContextArrow TypeLambdaArrow LeftArrow LowerBound UpperBound Operator OperatorAssign":
        t.operator,
      "Plus Minus Star Pipe Ampersand Bang Tilde Assign": t.operator,
      "ParenL ParenR": t.paren,
      "BracketL BracketR": t.squareBracket,
      "BraceL BraceR": t.brace,
      "Comma Dot Semicolon Colon": t.punctuation,
      At: t.annotation,
    }),
  ],
})

/** The Scala 3 LR language, usable where an `LRLanguage` is required directly. */
export const scalaLanguage = LRLanguage.define({
  name: "scala",
  parser: configuredParser,
  languageData: {
    closeBrackets: {
      brackets: ["(", "[", "{", '"', '"""'],
      stringPrefixes: ["s", "f", "raw"],
    },
    commentTokens: { line: "//", block: { open: "/*", close: "*/" } },
    // Wait for the next character to establish that the keyword is complete.
    // `reindentClosingKeywordOnBreak` handles a line break after the keyword.
    indentOnInput: /^\s*(?:[}\])]|(?:else|catch|finally)[^\p{L}\p{N}_$]|end\s+\S.*\s|case\s.*)$/u,
    wordChars: "$",
  },
})

export interface ScalaConfig {
  /** Include lightweight keyword completion. Disable this when Metals supplies completions. */
  localCompletion?: boolean
}

/** Complete CodeMirror language support for Scala 3. */
export function scala({ localCompletion = true }: ScalaConfig = {}) {
  const support: Extension[] = [
    scalaNewlineIndentation,
    reindentClosingKeywordOnBreak,
    importRunFolding,
  ]
  if (localCompletion) support.push(scalaLanguage.data.of({ autocomplete: scalaCompletionSource }))
  return new LanguageSupport(scalaLanguage, support)
}
