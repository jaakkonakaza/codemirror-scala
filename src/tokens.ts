import { type SyntaxNode, Tree, type TreeBuffer } from "@lezer/common"
import { ContextTracker, ExternalTokenizer, type InputStream } from "@lezer/lr"
import * as terms from "./generated/parser.terms.js"
import {
  _case,
  _catch,
  _do,
  _else,
  _extends,
  _false,
  _finally,
  _for,
  _if,
  _new,
  _null,
  _private,
  _protected,
  _super,
  _this,
  _true,
  _try,
  _while,
  _with,
  _yield,
  Assign,
  BacktickIdentifier,
  BlockComment,
  BracedBlock,
  BraceL,
  BraceR,
  BracketGroup,
  BracketL,
  BracketR,
  CharacterLiteral,
  Colon,
  Comma,
  ContextArrow,
  DocComment,
  Dot,
  dedent,
  dedentSeparator,
  def as defKeyword,
  derives,
  EnumBracedBody,
  endMarkerKeyword,
  eof,
  extension,
  FatArrow,
  Identifier,
  ImportGroup,
  InterpolationBlock,
  InterpolationMark,
  InterpolationName,
  indent,
  LeftArrow,
  LineComment,
  LowerBound,
  match,
  newline as newlineToken,
  OperatorAssign,
  ParenL,
  ParenR,
  ParenthesizedExpression,
  preIndent,
  Semicolon,
  Shebang,
  StringLiteral,
  singleStringContent,
  singleStringEnd,
  singleStringStart,
  statementBreak,
  TypeLambdaArrow,
  then,
  tripleStringContent,
  tripleStringEnd,
  tripleStringStart,
  typeIdentifier,
  type as typeKeyword,
  UpperBound,
  UsingDirective,
} from "./generated/parser.terms.js"

const LF = 10
const CR = 13
const SPACE = 32
const TAB = 9
const SLASH = 47
const STAR = 42
const HASH = 35
const DOUBLE_QUOTE = 34
const SINGLE_QUOTE = 39
const BACKSLASH = 92
const DOLLAR = 36
const BRACE_L = 123
const BRACE_R = 125
const BRACKET_L = 91
const BRACKET_R = 93
const PAREN_R = 41
const BACKTICK = 96

function isNewline(character: number) {
  return character === LF || character === CR
}

type ReadableInputStream = InputStream & { read(from: number, to: number): string }

function nextCode(input: InputStream) {
  return input.next as number
}

function advanceNewline(input: InputStream) {
  if (input.next === CR) {
    input.advance()
    if (nextCode(input) === LF) input.advance()
  } else if (input.next === LF) {
    input.advance()
  }
}

/**
 * Open delimiters as a persistent stack. Each node carries the hash of the
 * whole stack and the number of open braces, so pushing, popping, hashing and
 * brace lookup are constant-time regardless of nesting depth.
 */
type DelimiterStack = {
  readonly term: number
  readonly parent: DelimiterStack | null
  readonly braces: number
  /** Indentation of the line where this delimiter was opened. */
  readonly openIndent: number
  /** Position of the delimiter. Not hashed, as it never affects tokens. */
  readonly openPos: number
  /** Type-position state of the enclosing level, restored when it closes. */
  readonly outerTypeState: number
  /** Number of open delimiters up to and including this one. */
  readonly depth: number
  /**
   * The first code line in a brace establishes its indentation, which is
   * the block's own indentation as in scalac, or `unknownIndent` before that
   * line is reached.
   */
  readonly base: number
  readonly hash: number
}

type LayoutContext = {
  readonly parent: LayoutContext | null
  readonly indent: number
  readonly delimiters: DelimiterStack | null
  /** Category of the last significant token. See `kindOf`. */
  readonly lastKind: number
  readonly pendingExtension: boolean
  readonly afterDedent: boolean
  /** Type-position state of the current delimiter level. See `typeModeNone`. */
  readonly typeState: number
  /**
   * A region of `case` clauses at the indentation of their `match` or
   * `catch`. It ends at the first line there that does not start with `case`.
   */
  readonly caseRegion: boolean
  /** Start of the `indent` token that opened this region. Not hashed. */
  readonly openPos: number
  readonly hash: number
}

/** The indentation of a block whose first code line has not been seen yet. */
const unknownIndent = -1

function mixHash(hash: number, value: number) {
  const mixed = Math.imul(hash ^ value, 0x9e3779b1)
  return (mixed ^ (mixed >>> 15)) | 0
}

function pushDelimiter(
  stack: DelimiterStack | null,
  term: number,
  openIndent: number,
  openPos: number,
  outerTypeState: number,
  base = unknownIndent,
): DelimiterStack {
  return {
    term,
    parent: stack,
    braces: (stack?.braces ?? 0) + (term === BraceL ? 1 : 0),
    openIndent,
    openPos,
    outerTypeState,
    depth: (stack?.depth ?? 0) + 1,
    base,
    hash: mixHash(
      mixHash(mixHash(mixHash(stack?.hash ?? 0x2545f491, term), openIndent), outerTypeState),
      base,
    ),
  }
}

// The last line measured per parse input, with the extent known to contain
// no line break, so many delimiters on one long line cost linear time.
const measuredLine = new WeakMap<InputStream, { start: number; to: number; indent: number }>()

function lineIndentation(input: InputStream) {
  const cached = measuredLine.get(input)
  let offset = -1
  const stop = cached && cached.to <= input.pos && cached.start <= input.pos ? cached.to : -1
  while (input.pos + offset >= stop) {
    const character = input.peek(offset)
    if (character < 0 || isNewline(character)) break
    offset -= 1
  }
  if (cached && input.pos + offset < stop) {
    cached.to = input.pos
    return cached.indent
  }
  const start = input.pos + offset + 1
  let column = 0
  for (offset += 1; ; offset += 1) {
    const character = input.peek(offset)
    if (character === SPACE) column += 1
    else if (character === TAB) column += 8 - (column % 8)
    else break
  }
  measuredLine.set(input, { start, to: input.pos, indent: column })
  return column
}

// Every field read by the layout tokenizers contributes to the hash. Lezer's
// strict context check relies on it to avoid reusing nodes across layouts.
function context(
  parent: LayoutContext | null,
  indent: number,
  delimiters: DelimiterStack | null,
  lastKind: number,
  pendingExtension: boolean,
  afterDedent: boolean,
  typeState = 0,
  caseRegion = false,
  openPos = -1,
): LayoutContext {
  let hash = mixHash(parent ? parent.hash : 0x3c6ef372, indent)
  hash = mixHash(hash, delimiters ? delimiters.hash : 0x1b873593)
  hash = mixHash(
    hash,
    lastKind | (pendingExtension ? 8 : 0) | (afterDedent ? 16 : 0) | (caseRegion ? 32 : 0),
  )
  hash = mixHash(hash, typeState)
  return {
    parent,
    indent,
    delimiters,
    lastKind,
    pendingExtension,
    afterDedent,
    typeState,
    caseRegion,
    openPos,
    hash,
  }
}

function derive(
  current: LayoutContext,
  changes: {
    indent?: number
    delimiters?: DelimiterStack | null
    lastKind?: number
    pendingExtension?: boolean
    afterDedent?: boolean
    typeState?: number
  },
) {
  return context(
    current.parent,
    changes.indent ?? current.indent,
    changes.delimiters === undefined ? current.delimiters : changes.delimiters,
    changes.lastKind ?? current.lastKind,
    changes.pendingExtension ?? current.pendingExtension,
    changes.afterDedent ?? current.afterDedent,
    changes.typeState ?? current.typeState,
    current.caseRegion,
    current.openPos,
  )
}

/**
 * A brace opened inside this indentation region establishes its own base.
 */
function braceLevel(current: LayoutContext) {
  const top = current.delimiters
  if (!top || top.term !== BraceL) return null
  return top.depth > (current.parent?.delimiters?.depth ?? 0) ? top : null
}

/**
 * The column above which a line is indented relative to the current block.
 * Infinite before the first code line of the document, whose indentation
 * becomes the top-level base. Zero in a brace whose base is not known yet.
 */
function indentThreshold(current: LayoutContext) {
  const brace = braceLevel(current)
  if (brace) return Math.max(brace.base, 0)
  return current.indent < 0 ? Number.POSITIVE_INFINITY : current.indent
}

function siblingIndent(current: LayoutContext) {
  const brace = braceLevel(current)
  return brace ? brace.base : current.indent
}

// Type positions. Identifiers in a clear type position become `TypeName`
// tokens. Everything ambiguous stays an `Identifier`. The state of each
// delimiter level packs a mode, two flags and the category of the previous
// token, and is reset at statement separators, so statement boundaries keep
// identical contexts.
const typeModeMask = 7
/** Not a type position. */
const typeModeNone = 0
/** Inside brackets, or a group inside a type. Every name is a type. */
const typeModeGroup = 1
/** After `:`. Ends at `,`, `=`, a keyword or the line end. `=>` continues a function type. */
const typeModeColon = 2
/** After `:` in a `case` pattern, where `=>` ends the type. */
const typeModeCaseColon = 3
/** A parenthesis directly after `:`, as in `(A, B) => C` or a colon lambda `: (a, b) =>`. */
const typeModeColonGroup = 4
/** After `new`, a bound, or `type T =`. Ends at `,`, `=`, a keyword or the line end. */
const typeModeSingle = 5
/** After `extends`, `with` or `derives`, where commas separate parents. */
const typeModeParents = 6
/** A parenthesis inside a type, as in `(A, B) => C`. `name:` there binds a name. */
const typeModeParenGroup = 7
const typeFlagCase = 8
const typeFlagDefinition = 16
const typePreviousMask = 96
const typePreviousColon = 32
const typePreviousName = 64
const typePreviousAccess = 96
// Preserve the argument role of a call followed by a colon through any
// annotations on its colon lambda.
const typePreviousCall = 128
const typeFlagColonLambda = 256
/** The previous token can be the left operand of an alphabetic infix method. */
const typeFlagOperand = 512
/** A `package` clause, whose names are never calls. */
const typeFlagHeader = 1024
/** The type position was opened by `new`. An operator or a body ends it. */
const typeFlagNew = 2048
/** Nothing has been shifted yet in this brace block or indented region. */
const typeFlagBlockStart = 4096
/**
 * The previous token is the first name of a block. A colon after it is a
 * self-type or a Scala 2 lambda parameter such as `{ x: Int => ... }`. Its `=>`
 * ends the type like the one of a `case` pattern.
 */
const typeFlagFirstName = 8192
const typeStickyFlags =
  typeFlagCase | typeFlagDefinition | typeFlagColonLambda | typeFlagHeader | typeFlagNew

function isGroupTypeMode(mode: number) {
  return mode === typeModeGroup || mode === typeModeColonGroup || mode === typeModeParenGroup
}

function openedTypeState(state: number, term: number) {
  const mode = state & typeModeMask
  const previous = state & typePreviousMask
  if (term === BraceL) return typeModeNone | typeFlagBlockStart
  if (term === BracketL) return previous === typePreviousAccess ? typeModeNone : typeModeGroup
  if (mode === typeModeNone) return typeModeNone
  if (isGroupTypeMode(mode)) return typeModeParenGroup
  if (previous === typePreviousName) return typeModeNone
  if (previous === typePreviousColon && mode === typeModeColon) return typeModeColonGroup
  return typeModeParenGroup
}

const typeKeepingTerms = new Set([_this, _super, _true, _false, _null])
const operandTerms = new Set([
  terms.IntegerLiteral,
  terms.FloatingPointLiteral,
  CharacterLiteral,
  StringLiteral,
  singleStringEnd,
  tripleStringEnd,
  terms.Underscore,
  _this,
  _true,
  _false,
  _null,
])
const expressionOperatorTerms = new Set([
  terms.Operator,
  OperatorAssign,
  LeftArrow,
  terms.Plus,
  terms.Minus,
  terms.Star,
  terms.Bang,
  terms.Tilde,
  terms.Pipe,
  terms.Ampersand,
  terms.QuestionMark,
  terms.InfixName,
])
const nameTerms = new Set([
  Identifier,
  BacktickIdentifier,
  typeIdentifier,
  terms.CallName,
  terms.ConstructorName,
  terms.MemberName,
  terms.CapitalizedName,
  terms.InfixName,
])

function shiftedTypeState(state: number, term: number, afterDot: boolean, plainName = false) {
  const mode = state & typeModeMask
  const flags = state & typeStickyFlags
  const group = isGroupTypeMode(mode)
  const isName = nameTerms.has(term)
  const previous =
    (isName
      ? typePreviousName |
        (term === terms.CallName || term === terms.ConstructorName ? typePreviousCall : 0)
      : term === _private || term === _protected
        ? typePreviousAccess
        : term === Colon
          ? typePreviousColon
          : 0) |
    ((isName || plainName) && state & typeFlagBlockStart ? typeFlagFirstName : 0) |
    ((isName && term !== terms.InfixName) || plainName || operandTerms.has(term)
      ? typeFlagOperand
      : 0)
  const next = (nextMode: number, nextFlags = flags) =>
    nextMode | (nextMode === typeModeNone ? nextFlags & ~typeFlagNew : nextFlags) | previous
  if (group) return next(mode)
  if (flags & typeFlagNew && expressionOperatorTerms.has(term)) return next(typeModeNone)
  switch (term) {
    case Colon:
      if (state & typePreviousCall) return next(typeModeNone, flags | typeFlagColonLambda)
      if (mode === typeModeParents || mode === typeModeSingle) return next(typeModeNone)
      return next(
        flags & typeFlagCase || state & typeFlagFirstName ? typeModeCaseColon : typeModeColon,
      )
    case Comma:
      return next(mode === typeModeParents && !(flags & typeFlagNew) ? mode : typeModeNone)
    case Assign:
      if (flags & typeFlagDefinition) return next(typeModeSingle, flags & ~typeFlagDefinition)
      return next(typeModeNone)
    case FatArrow:
    case ContextArrow:
      return next(
        (mode === typeModeColon || mode === typeModeSingle) && !(flags & typeFlagColonLambda)
          ? mode
          : typeModeNone,
        flags & ~(typeFlagCase | typeFlagColonLambda),
      )
    case OperatorAssign:
    case LeftArrow:
      return next(typeModeNone)
    case UpperBound:
    case LowerBound:
      return next(typeModeSingle)
    case _new:
      return next(typeModeSingle, flags | typeFlagNew)
    case terms._package:
      return next(typeModeNone, flags | typeFlagHeader)
    case _extends:
    case _with:
    case derives:
      return next(typeModeParents)
    case _case:
      return next(typeModeNone, flags | typeFlagCase)
    case typeKeyword:
      return afterDot ? next(mode) : next(typeModeNone, flags | typeFlagDefinition)
  }
  if (typeKeepingTerms.has(term)) return next(mode)
  if (hardKeywordTerms.has(term)) return next(typeModeNone)
  return next(mode)
}

/**
 * Type state after a delimiter group closes. Constructor arguments end the
 * single type position opened by `new`, so `new Foo(1).bar` styles `bar` as a
 * member. Other groups keep the surrounding mode.
 */
function closedTypeState(outer: number, group: string, operand = true) {
  const mode = outer & typeModeMask
  let state =
    outer &
    ~(
      typePreviousMask |
      typePreviousCall |
      typeFlagOperand |
      typeFlagBlockStart |
      typeFlagFirstName
    )
  if (group === "BracketGroup") state |= outer & typePreviousCall
  // Arguments end the type after `new` or a bound, and so does the body of
  // an anonymous class such as `new Foo(1).bar` or `new Foo { ... }.bar`.
  if (
    (group === "ParenthesizedExpression" && mode === typeModeSingle) ||
    (group === "BracedBlock" && outer & typeFlagNew)
  )
    state = (state & ~(typeModeMask | typeFlagNew)) | typeModeNone
  if (group === "BracedBlock") return state
  return state | typePreviousName | (operand ? typeFlagOperand : 0)
}

// Internal delimiter marker, distinct from generated token terms.
const controlParen = -1
const controlKeywords = new Set([_if, _while, _for])

// Token categories keep contexts equal at statement boundaries so incremental
// parses can reuse statement lists.
const kindOther = 0
const kindOpener = 1
const kindControl = 2
const kindDot = 3
/** `match` or `catch`, which also open a block of `case` clauses at their own indentation. */
const kindCases = 4

const topContext = context(null, unknownIndent, null, kindOther, false, false)

const reservedWords = [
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
]

const termTable = terms as unknown as Record<string, number | undefined>
const hardKeywordTerms = new Set(
  reservedWords
    .map((word) => termTable[`_${word}`] ?? termTable[word])
    .filter((term): term is number => term !== undefined),
)

// Soft keywords never become type names, so their keyword readings survive.
const nonTypeWords = new Set([
  ...reservedWords,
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
  "forSome",
])

const blockOpeningTerms = new Set([
  Colon,
  Assign,
  FatArrow,
  ContextArrow,
  TypeLambdaArrow,
  then,
  _do,
  _try,
  _finally,
  _else,
  _yield,
  _with,
])

function kindOf(term: number) {
  if (term === match || term === _catch) return kindCases
  if (controlKeywords.has(term)) return kindControl
  if (blockOpeningTerms.has(term)) return kindOpener
  return term === Dot ? kindDot : kindOther
}

// The grammar's plain `identifier` token has no exported term. It is the
// one word-like token that is neither a node nor a keyword.
const exportedTerms = new Set(Object.values(termTable))

function isPlainIdentifier(term: number, text: string) {
  if (exportedTerms.has(term)) return false
  const first = text.charCodeAt(0)
  return isLetter(first) || first === 95 || first === DOLLAR
}

const triviaTerms = new Set([
  indent,
  preIndent,
  dedent,
  BlockComment,
  DocComment,
  LineComment,
  UsingDirective,
  Shebang,
])

function insideBraces(current: LayoutContext) {
  return (current.delimiters?.braces ?? 0) > 0
}

function layoutIsSuppressed(current: LayoutContext) {
  const innermost = current.delimiters?.term
  return innermost === ParenL || innermost === controlParen || innermost === BracketL
}

function canOpenIndentedRegion(current: LayoutContext) {
  if (layoutIsSuppressed(current)) return false
  if (!insideBraces(current)) return true
  return (
    current.pendingExtension ||
    current.lastKind === kindOpener ||
    current.lastKind === kindControl ||
    current.lastKind === kindCases
  )
}

function countIndent(text: string) {
  let column = 0
  for (const character of text) {
    column = character === "\t" ? column + (8 - (column % 8)) : column + 1
  }
  return column
}

function nextCodeAfterIndent(input: InputStream) {
  let offset = 0
  while (input.peek(offset) === SPACE || input.peek(offset) === TAB) offset += 1
  return { offset, next: input.peek(offset) }
}

function wordAt(input: InputStream, offset: number) {
  let word = ""
  for (let index = offset; ; index += 1) {
    const character = input.peek(index)
    const asciiLetter =
      (character >= 65 && character <= 90) || (character >= 97 && character <= 122)
    if (!asciiLetter) break
    word += String.fromCharCode(character)
  }
  return word
}

// Keywords that continue the statement whose indented block closed.
// `then`, `do` and `yield` can never start a statement of their own.
const attachedClauseWords = new Set(["else", "catch", "finally", "then", "do", "yield"])

function startsAttachedClause(input: InputStream, offset: number) {
  const word = wordAt(input, offset)
  if (isIdentifierPart(input.peek(offset + word.length))) return false
  if (word === "end") return isEndMarkerLine(input, offset)
  return attachedClauseWords.has(word)
}

function startsCaseClause(input: InputStream, offset: number) {
  if (wordAt(input, offset) !== "case" || isIdentifierPart(input.peek(offset + 4))) return false
  const next = wordAt(input, skipSpaces(input, offset + 4))
  return next !== "class" && next !== "object"
}

function isHorizontalSpace(character: number) {
  return character === SPACE || character === TAB || character === 12
}

const endMarkerNameStop = new Set([40, 41, 91, 93, 123, 125, 46, 44, 59, 34, 39])

/**
 * An end marker contains `end` and one name followed by whitespace or a
 * comment. Other uses of `end` remain identifiers.
 */
function isEndMarkerLine(input: InputStream, offset: number) {
  if (wordAt(input, offset) !== "end") return false
  let index = offset + 3
  if (!isHorizontalSpace(input.peek(index))) return false
  while (isHorizontalSpace(input.peek(index))) index += 1
  const start = index
  if (input.peek(index) === BACKTICK) {
    index += 1
    while (input.peek(index) !== BACKTICK) {
      const character = input.peek(index)
      if (character < 0 || isNewline(character)) return false
      index += 1
    }
    index += 1
  } else {
    for (;;) {
      const character = input.peek(index)
      if (character < 0 || isNewline(character) || isHorizontalSpace(character)) break
      if (endMarkerNameStop.has(character) || character === BACKTICK) return false
      if (
        character === SLASH &&
        (input.peek(index + 1) === SLASH || input.peek(index + 1) === STAR)
      )
        break
      index += 1
    }
    if (index === start) return false
  }
  while (isHorizontalSpace(input.peek(index))) index += 1
  const next = input.peek(index)
  if (next < 0 || isNewline(next)) return true
  if (next === SLASH && input.peek(index + 1) === SLASH) return true
  const commentEnd = commentOnlyLineEnd(input, index)
  return commentEnd >= 0
}

function afterLineIndentation(input: InputStream) {
  for (let offset = -1; ; offset -= 1) {
    const character = input.peek(offset)
    if (character < 0 || isNewline(character)) return true
    if (!isHorizontalSpace(character)) return false
  }
}

function lineClosesCurrentBrace(input: InputStream, startOffset: number) {
  let nestedBraces = 0
  let quote = 0
  let escaped = false
  for (let offset = startOffset; ; offset += 1) {
    const character = input.peek(offset)
    if (character < 0 || isNewline(character)) return false
    if (quote) {
      if (escaped) {
        escaped = false
      } else if (character === BACKSLASH && quote === DOUBLE_QUOTE) {
        escaped = true
      } else if (character === quote) {
        quote = 0
      }
      continue
    }
    if (character === DOUBLE_QUOTE || character === SINGLE_QUOTE) {
      quote = character
      continue
    }
    if (character === SLASH && input.peek(offset + 1) === SLASH) return false
    if (character === SLASH && input.peek(offset + 1) === STAR) {
      let commentDepth = 1
      offset += 2
      while (commentDepth > 0) {
        const commentCharacter = input.peek(offset)
        if (commentCharacter < 0 || isNewline(commentCharacter)) return false
        if (commentCharacter === SLASH && input.peek(offset + 1) === STAR) {
          commentDepth += 1
          offset += 2
        } else if (commentCharacter === STAR && input.peek(offset + 1) === SLASH) {
          commentDepth -= 1
          offset += 2
        } else {
          offset += 1
        }
      }
      offset -= 1
      continue
    }
    if (character === BRACE_L) {
      nestedBraces += 1
    } else if (character === BRACE_R) {
      if (nestedBraces === 0) return true
      nestedBraces -= 1
    }
  }
}

/**
 * When a block or doc comment starts at `offset` and nothing but whitespace
 * follows it on the line where it ends, return the offset of that line end.
 * Such lines, like `//` lines, do not take part in indentation.
 */
function commentOnlyLineEnd(input: InputStream, offset: number) {
  if (input.peek(offset) !== SLASH || input.peek(offset + 1) !== STAR) return -1
  let depth = 1
  offset += 2
  while (depth > 0) {
    const character = input.peek(offset)
    if (character < 0) return offset
    if (character === SLASH && input.peek(offset + 1) === STAR) {
      depth += 1
      offset += 2
    } else if (character === STAR && input.peek(offset + 1) === SLASH) {
      depth -= 1
      offset += 2
    } else {
      offset += 1
    }
  }
  while (input.peek(offset) === SPACE || input.peek(offset) === TAB) offset += 1
  const next = input.peek(offset)
  return next < 0 || isNewline(next) ? offset : -1
}

// InputStream belongs to one parse. Cache only the trivia interval, independent
// of the layout stack, so GLR branches and subsequent newlines share the scan.
const triviaLookahead = new WeakMap<
  InputStream,
  { from: number; to: number; lineStart: number; depth: number | null }
>()

/**
 * When only blank and comment lines separate `startOffset` from the next code
 * line, that line's indentation and the offset of its first token.
 */
function indentationAfterTriviaLines(input: InputStream, startOffset: number) {
  const start = input.pos + startOffset
  const cached = triviaLookahead.get(input)
  if (cached && start >= cached.from && start < cached.to) {
    // From the code line itself no line is crossed any more.
    if (cached.depth === null || start >= cached.lineStart) return null
    return { depth: cached.depth, offset: cached.to - input.pos }
  }
  let offset = startOffset
  let column = 0
  let crossedLine = false
  let lineStart = start

  for (;;) {
    const character = input.peek(offset)
    if (character < 0) {
      triviaLookahead.set(input, { from: start, to: input.pos + offset, lineStart, depth: null })
      return null
    }
    if (character === SPACE) {
      column += 1
      offset += 1
      continue
    }
    if (character === TAB) {
      column += 8 - (column % 8)
      offset += 1
      continue
    }
    if (isNewline(character)) {
      crossedLine = true
      if (character === CR && input.peek(offset + 1) === LF) offset += 1
      offset += 1
      column = 0
      lineStart = input.pos + offset
      continue
    }
    if (
      (character === SLASH && input.peek(offset + 1) === SLASH) ||
      (character === HASH && input.peek(offset + 1) === 33)
    ) {
      crossedLine = true
      while (input.peek(offset) >= 0 && !isNewline(input.peek(offset))) offset += 1
      continue
    }
    const commentEnd = commentOnlyLineEnd(input, offset)
    if (commentEnd >= 0) {
      crossedLine = true
      offset = commentEnd
      continue
    }
    const depth = crossedLine ? column : null
    triviaLookahead.set(input, { from: start, to: input.pos + offset, lineStart, depth })
    return depth === null ? null : { depth, offset }
  }
}

/**
 * After a newline, consume the next line's indentation when that line is a
 * code line at the current block's own indentation. The following statement
 * starts exactly where the
 * separator ends, which is where incremental parsing can reuse statement
 * lists. Lines that change indentation keep their tokens at the line start.
 */
function skipSiblingIndentation(input: InputStream, current: LayoutContext) {
  let offset = 0
  let column = 0
  for (;;) {
    const character = input.peek(offset)
    if (character === SPACE) column += 1
    else if (character === TAB) column += 8 - (column % 8)
    else break
    offset += 1
  }
  const next = input.peek(offset)
  // Read before any early return. The tracker derives a brace's indentation
  // from these characters, so they must count as this token's lookahead.
  const after = input.peek(offset + 1)
  if (offset === 0 || column !== siblingIndent(current)) return
  if (next < 0 || isNewline(next) || next === BRACE_R || next === PAREN_R || next === BRACKET_R)
    return
  if (next === SLASH && (after === SLASH || after === STAR)) return
  if (next === HASH && after === 33) return
  if (!braceLevel(current) && current.caseRegion && !startsCaseClause(input, offset)) return
  input.advance(offset)
}

// Words that begin a statement and can never begin a parameter or argument.
const definitionStarters = new Set([
  "def",
  "class",
  "trait",
  "object",
  "enum",
  "type",
  "given",
  "import",
  "export",
  "package",
])

// Modifiers may also start a class parameter, so they
// count only when the word after them is a definition starter.
const modifierWords = new Set([
  "private",
  "protected",
  "override",
  "final",
  "sealed",
  "abstract",
  "implicit",
  "lazy",
  "inline",
  "opaque",
  "transparent",
  "open",
  "infix",
])

function skipSpaces(input: InputStream, index: number) {
  while (isHorizontalSpace(input.peek(index))) index += 1
  return index
}

function skipQualifier(input: InputStream, index: number) {
  if (input.peek(index) !== BRACKET_L) return index
  for (let at = index + 1; ; at += 1) {
    const character = input.peek(at)
    if (character < 0 || isNewline(character)) return index
    if (character === BRACKET_R) return at + 1
  }
}

/**
 * Recover an unclosed group when a definition or end marker starts at or
 * left of its opening indentation. Definitions within valid group contents
 * are indented further. Parameter modifiers remain within the group, so
 * `class C(\nval x: Int)` stays one definition.
 */
function closesUnfinishedGroup(input: InputStream, current: LayoutContext) {
  const group = current.delimiters
  if (!group) return false
  let offset = input.next === CR && input.peek(1) === LF ? 2 : 1
  let column = 0
  for (;;) {
    const character = input.peek(offset)
    if (character === SPACE) column += 1
    else if (character === TAB) column += 8 - (column % 8)
    else break
    offset += 1
  }
  if (column > group.openIndent) return false
  return startsDefinition(input, offset)
}

/**
 * Whether a definition, an `extension` or an end marker starts at `offset`.
 * Such a line left of an open group or brace shows it was never closed.
 */
function startsDefinition(input: InputStream, offset: number) {
  let word = wordAt(input, offset)
  if (word === "end") return isEndMarkerLine(input, offset)
  if (word === "extension") {
    const index = skipSpaces(input, offset + 9)
    return input.peek(index) === 40 || input.peek(index) === BRACKET_L
  }
  for (let modifiers = 0; modifiers < 8; modifiers += 1) {
    const after = offset + word.length
    if (isIdentifierPart(input.peek(after))) return false
    if (word === "case") {
      const next = wordAt(input, skipSpaces(input, after))
      return next === "class" || next === "object"
    }
    if (!modifierWords.has(word)) return definitionStarters.has(word)
    offset = skipSpaces(input, skipQualifier(input, after))
    word = wordAt(input, offset)
  }
  return false
}

export const layout = new ExternalTokenizer(
  (input, stack) => {
    if (input.next < 0) {
      // Only offer eof where it is valid, so open regions close through dedent.
      if (stack.canShift(eof)) input.acceptToken(eof)
      return
    }

    if (!isNewline(input.next)) return

    const current = stack.context as LayoutContext
    if (canOpenIndentedRegion(current) && stack.canShift(indent)) {
      let newlineLength = 1
      if (input.next === CR && input.peek(1) === LF) newlineLength = 2
      const threshold = indentThreshold(current)
      // A code line opens a region when it is indented further than the
      // current block, or holds a `case` clause at the indentation of its
      // `match` or `catch`. A line that closes the enclosing brace never does.
      const opensRegion = (depth: number, offset: number) =>
        (depth > threshold ||
          (depth === threshold &&
            current.lastKind === kindCases &&
            startsCaseClause(input, offset))) &&
        input.peek(offset) !== BRACE_R &&
        !(insideBraces(current) && lineClosesCurrentBrace(input, offset))

      let offset = newlineLength
      while (input.peek(offset) === SPACE || input.peek(offset) === TAB) offset += 1
      const next = input.peek(offset)
      const lineComment =
        (next === SLASH && input.peek(offset + 1) === SLASH) ||
        commentOnlyLineEnd(input, offset) >= 0
      const shebang = next === HASH && input.peek(offset + 1) === 33
      if (next >= 0 && !isNewline(next) && !lineComment && !shebang) {
        const whitespace = (input as ReadableInputStream).read(
          input.pos + newlineLength,
          input.pos + offset,
        )
        if (opensRegion(countIndent(whitespace), offset)) {
          input.advance(offset)
          input.acceptToken(indent)
          return
        }
      }

      if (stack.canShift(preIndent)) {
        const later = indentationAfterTriviaLines(input, newlineLength)
        if (later !== null && opensRegion(later.depth, later.offset)) {
          advanceNewline(input)
          input.acceptToken(preIndent)
          return
        }
      }
    }

    if (layoutIsSuppressed(current) && closesUnfinishedGroup(input, current)) {
      advanceNewline(input)
      input.acceptToken(statementBreak)
      return
    }
    advanceNewline(input)
    if (!layoutIsSuppressed(current)) skipSiblingIndentation(input, current)
    input.acceptToken(newlineToken)
  },
  { contextual: true },
)

export const indentation = new ExternalTokenizer(
  (input, stack) => {
    const current = stack.context as LayoutContext
    if (layoutIsSuppressed(current)) return

    if (input.next < 0) {
      if (current.parent) input.acceptToken(dedent)
      return
    }

    const previous = input.peek(-1)
    if (!isNewline(previous)) {
      // A newline may already have consumed this line's indentation.
      if (
        isHorizontalSpace(previous) &&
        stack.canShift(endMarkerKeyword) &&
        afterLineIndentation(input) &&
        isEndMarkerLine(input, 0)
      )
        input.acceptToken(endMarkerKeyword, 3)
      return
    }

    const { offset, next } = nextCodeAfterIndent(input)
    if (next < 0 || isNewline(next)) return
    if (next === SLASH && input.peek(offset + 1) === SLASH) return
    if (next === HASH && input.peek(offset + 1) === 33) return
    if (commentOnlyLineEnd(input, offset) >= 0) return

    for (let index = 0; index < offset; index += 1) input.advance()
    const depth = countIndent((input as ReadableInputStream).read(input.pos - offset, input.pos))

    // Inside a brace opened in this region, lines follow the brace's own
    // indentation, and the region cannot close before the brace does,
    // unless a definition left of the region shows the brace was never closed.
    const closesRegion =
      current.parent !== null &&
      (braceLevel(current)
        ? depth < current.indent && startsDefinition(input, 0)
        : depth < current.indent ||
          (depth === current.indent && current.caseRegion && !startsCaseClause(input, 0)) ||
          // A closing brace ends every region opened inside its block,
          // however far the brace itself is indented.
          (next === BRACE_R && current.delimiters?.term === BraceL))
    if (closesRegion) {
      input.acceptToken(dedent, -offset)
    } else if (
      current.afterDedent &&
      stack.canShift(dedentSeparator) &&
      !startsAttachedClause(input, 0)
    ) {
      // Include the indentation so the next statement starts where the
      // separator ends, as it does after an ordinary newline.
      input.acceptToken(dedentSeparator)
    } else if (offset === 0 && stack.canShift(endMarkerKeyword) && isEndMarkerLine(input, 0)) {
      input.acceptToken(endMarkerKeyword, 3)
    }
  },
  { contextual: true },
)

const groupTerms = new Set([
  ParenthesizedExpression,
  BracketGroup,
  BracedBlock,
  EnumBracedBody,
  ImportGroup,
  InterpolationBlock,
])

const reusableGroups = new Set(["ParenthesizedExpression", "BracketGroup", "BracedBlock"])

function reusedGroup(tree: Tree | TreeBuffer) {
  if (!(tree instanceof Tree)) return null
  let node: SyntaxNode = tree.topNode
  for (;;) {
    if (reusableGroups.has(node.name)) return node.name
    const child = node.firstChild
    if (!child || child.from !== node.from || child.to !== node.to) return null
    node = child
  }
}

function separatedTypeState(state: number) {
  const mode = state & typeModeMask
  return (isGroupTypeMode(mode) ? mode : typeModeNone) | (state & typeFlagBlockStart)
}

/**
 * The column of the line that continues at `from`, where `prefix` is the
 * indentation already consumed, when that line holds code that belongs to the
 * enclosing block. `unknownIndent` for blank, comment and closing lines.
 */
function codeLineColumn(input: ReadableInputStream, prefix: string, from: number) {
  let column = countIndent(prefix)
  for (let at = from; ; at += 64) {
    const text = input.read(at, at + 64)
    for (let index = 0; index < text.length; index += 1) {
      const character = text.charCodeAt(index)
      if (character === SPACE) column += 1
      else if (character === TAB) column += 8 - (column % 8)
      else {
        const after =
          text.charCodeAt(index + 1) || input.read(at + index + 1, at + index + 2).charCodeAt(0)
        if (isNewline(character) || character === BRACE_R) return unknownIndent
        if (character === SLASH && (after === SLASH || after === STAR)) return unknownIndent
        if (character === HASH && after === 33) return unknownIndent
        return column
      }
    }
    if (text.length < 64) return unknownIndent
  }
}

function withBraceBase(current: LayoutContext, input: InputStream, tokenEnd: number) {
  const brace = braceLevel(current)
  if (!brace || brace.base !== unknownIndent) return current
  const readable = input as ReadableInputStream
  const token = readable.read(input.pos, tokenEnd)
  const prefix = token.slice(Math.max(token.lastIndexOf("\n"), token.lastIndexOf("\r")) + 1)
  const base = codeLineColumn(readable, prefix, tokenEnd)
  if (base === unknownIndent) return current
  return derive(current, {
    delimiters: pushDelimiter(
      brace.parent,
      brace.term,
      brace.openIndent,
      brace.openPos,
      brace.outerTypeState,
      base,
    ),
  })
}

function closedRegion(current: LayoutContext, afterDedent: boolean) {
  const parent = current.parent ?? current
  return context(
    parent.parent,
    parent.indent,
    parent.delimiters,
    parent.lastKind,
    parent.pendingExtension,
    afterDedent,
    parent.typeState,
    parent.caseRegion,
    parent.openPos,
  )
}

export const trackLayout = new ContextTracker<LayoutContext>({
  start: topContext,
  shift(current, term, stack, input) {
    if (triviaTerms.has(term) && term !== indent && term !== dedent) return current
    if (term === indent) {
      const token = (input as ReadableInputStream).read(input.pos, stack.pos)
      const whitespace = token.slice(Math.max(token.lastIndexOf("\n"), token.lastIndexOf("\r")) + 1)
      const column = countIndent(whitespace)
      const continuesType =
        (current.typeState & typeModeMask) === typeModeSingle &&
        !(current.typeState & typeFlagNew) &&
        current.lastKind === kindOpener
      return context(
        current,
        column,
        current.delimiters,
        kindOther,
        false,
        false,
        (continuesType ? typeModeSingle : typeModeNone) | typeFlagBlockStart,
        current.lastKind === kindCases && column <= indentThreshold(current),
        input.pos,
      )
    }
    if (term === dedent) return closedRegion(current, true)

    // The first code line sets top-level indentation. A later line further
    // left lowers that base.
    if (
      current.indent !== 0 &&
      !current.parent &&
      !current.delimiters &&
      term !== newlineToken &&
      term !== eof
    ) {
      const text = (input as ReadableInputStream).read(input.pos, stack.pos)
      if (!/^[ \t\f]*$/.test(text)) {
        const column = lineIndentation(input)
        if (current.indent === unknownIndent || column < current.indent)
          current = derive(current, { indent: column })
      }
    }

    // Separators end the statement. Nothing before them affects later layout.
    if (term === dedentSeparator || term === newlineToken || term === Semicolon) {
      const next = derive(current, {
        lastKind: kindOther,
        pendingExtension: false,
        afterDedent: false,
        typeState: separatedTypeState(current.typeState),
      })
      return term === Semicolon ? next : withBraceBase(next, input, stack.pos)
    }

    if (term === ParenL || term === BracketL || term === BraceL) {
      return derive(current, {
        delimiters: pushDelimiter(
          current.delimiters,
          term === ParenL && current.lastKind === kindControl ? controlParen : term,
          term === BraceL ? 0 : lineIndentation(input),
          input.pos,
          current.typeState,
        ),
        lastKind: kindOther,
        afterDedent: false,
        typeState: openedTypeState(current.typeState, term),
      })
    }
    if (term === ParenR || term === BracketR || term === BraceR) {
      const outer = current.delimiters?.outerTypeState ?? 0
      const control = term === ParenR && current.delimiters?.term === controlParen
      return derive(current, {
        delimiters: current.delimiters?.parent ?? null,
        lastKind: control ? kindOpener : kindOther,
        afterDedent: false,
        typeState: closedTypeState(
          outer,
          term === BraceR
            ? "BracedBlock"
            : term === ParenR
              ? "ParenthesizedExpression"
              : "BracketGroup",
          !control,
        ),
      })
    }
    const shiftedText = (input as ReadableInputStream).read(input.pos, stack.pos)
    if (/^[ \t\f]+$/.test(shiftedText)) return current
    return derive(current, {
      lastKind: kindOf(term),
      pendingExtension:
        term === extension
          ? current.lastKind !== kindDot
          : term === defKeyword
            ? false
            : current.pendingExtension,
      afterDedent: false,
      typeState: shiftedTypeState(
        current.typeState,
        term,
        current.lastKind === kindDot,
        isPlainIdentifier(term, shiftedText),
      ),
    })
  },
  reduce(current, term, _stack, input) {
    if (term === terms.DefinitionName || term === terms.BoundName) {
      return derive(current, { typeState: current.typeState & ~typePreviousCall })
    }
    // Error recovery can reduce a region before its dedent. Unwind its
    // context and nested regions to restore layout for later lines.
    if (term === terms.IndentedRegion || term === terms.EnumIndentedBody) {
      let next = current
      while (next.parent && next.openPos >= input.pos) next = closedRegion(next, false)
      return next
    }
    // Likewise for a group whose closing delimiter is missing. Its delimiter
    // is then still the innermost one. Drop it with the group.
    if (!groupTerms.has(term) || current.delimiters?.openPos !== input.pos) return current
    return derive(current, {
      delimiters: current.delimiters.parent,
      lastKind: kindOther,
      afterDedent: false,
      typeState: current.delimiters.outerTypeState & ~(typePreviousMask | typePreviousCall),
    })
  },
  // A reused node leaves the context as Lezer found it. Strict reuse matches
  // that context against the one recorded at the node's end, so only the
  // closing parenthesis of a control header needs recomputing. Its kind
  // depends on the token before the group, which lies outside the node.
  reuse(current, node) {
    const group = reusedGroup(node)
    if (!group) return current
    return derive(current, {
      lastKind:
        current.lastKind === kindOpener && group === "ParenthesizedExpression"
          ? kindOther
          : current.lastKind,
      typeState: closedTypeState(current.typeState, group),
    })
  },
  hash(current) {
    return current.hash
  },
  strict: true,
})

function scanNestedComment(input: InputStream, target: number) {
  if (input.next !== SLASH || input.peek(1) !== STAR) return false
  const isDoc = input.peek(2) === STAR && input.peek(3) !== SLASH
  if ((target === DocComment) !== isDoc) return false

  input.advance(2)
  let depth = 1
  while (input.next >= 0 && depth > 0) {
    if (input.next === SLASH && input.peek(1) === STAR) {
      input.advance(2)
      depth += 1
    } else if (nextCode(input) === STAR && input.peek(1) === SLASH) {
      input.advance(2)
      depth -= 1
    } else {
      input.advance()
    }
  }
  input.acceptToken(target)
  return true
}

export const comments = new ExternalTokenizer((input, stack) => {
  if (stack.canShift(DocComment) && scanNestedComment(input, DocComment)) return
  if (stack.canShift(BlockComment)) scanNestedComment(input, BlockComment)
})

function isIdentifierPart(character: number) {
  return (
    (character >= 48 && character <= 57) ||
    (character >= 65 && character <= 90) ||
    (character >= 97 && character <= 122) ||
    character === 95 ||
    character === DOLLAR ||
    character >= 0x80
  )
}

function hasInterpolatorPrefix(input: InputStream) {
  const previous = input.peek(-1)
  return previous === BACKTICK || isIdentifierPart(previous)
}

function consumeNestedComment(input: InputStream) {
  input.advance(2)
  let depth = 1
  while (input.next >= 0 && depth > 0) {
    if (input.next === SLASH && input.peek(1) === STAR) {
      input.advance(2)
      depth += 1
    } else if (input.next === STAR && input.peek(1) === SLASH) {
      input.advance(2)
      depth -= 1
    } else {
      input.advance()
    }
  }
}

// `'{` and `'[` open quotes unless the next character closes a character
// literal. Scalac treats `'{'` and `'['` as ordinary character literals.
function startsQuote(input: InputStream) {
  const next = input.peek(1)
  return (next === BRACE_L || next === BRACKET_L) && input.peek(2) !== SINGLE_QUOTE
}

function consumeCharacterLiteral(input: InputStream) {
  if (input.next !== SINGLE_QUOTE) return false
  const next = input.peek(1)
  if (next < 0 || isNewline(next) || startsQuote(input)) return false

  input.advance()
  if (nextCode(input) === BACKSLASH) {
    input.advance()
    if (nextCode(input) === 117) {
      while (nextCode(input) === 117) input.advance()
      for (let index = 0; index < 4 && input.next >= 0; index += 1) input.advance()
    } else if (input.next >= 0) {
      input.advance()
    }
  } else {
    input.advance()
  }

  if (input.next !== SINGLE_QUOTE) return false
  input.advance()
  return true
}

// Only failed scans are memoized, scoped to this immutable parse input. An
// unfinished outer string may contain many unfinished nested strings. Keep
// their failure endpoints so recovering later lines does not rescan the suffix.
const failedStrings = new WeakMap<InputStream, Map<number, number>>()
// Complete strings, so the strings nested in an interpolation are scanned once
// even though the parser later tokenizes each of them again.
const completeStrings = new WeakMap<InputStream, Map<number, number>>()

// Interpolations nested deeper than this stay one `StringLiteral` token, so
// pathological nesting cannot build a tree deeper than Lezer handles well.
const maxSplitInterpolationDepth = 32
const deepStrings = new WeakMap<InputStream, Set<number>>()
let scannedDepth = 0

function memo(cache: WeakMap<InputStream, Map<number, number>>, input: InputStream) {
  let map = cache.get(input)
  if (!map) {
    map = new Map()
    cache.set(input, map)
  }
  return map
}

type StringFrame = {
  kind: "string"
  start: number
  triple: boolean
  interpolated: boolean
  /** An interpolation inside this string continued onto another line. */
  crossedLine: boolean
}
type ScanFrame = StringFrame | { kind: "interpolation"; depth: number; owner: StringFrame }

function consumeStringLiteral(input: InputStream) {
  const failures = memo(failedStrings, input)
  const successes = memo(completeStrings, input)
  const frames: ScanFrame[] = []
  scannedDepth = 0

  const fail = (end: number) => {
    for (const frame of frames) {
      if (frame.kind === "string") failures.set(frame.start, end)
    }
    return false
  }
  const openString = () => {
    const start = input.pos
    const knownEnd = failures.get(start)
    if (knownEnd !== undefined) {
      // Preserve Lezer's lookahead dependency when reusing a failed scan.
      input.peek(knownEnd - input.pos - 1)
      return knownEnd
    }
    const completeEnd = successes.get(start)
    if (completeEnd !== undefined && frames.length) {
      input.advance(completeEnd - start)
      return null
    }
    const triple = input.peek(1) === DOUBLE_QUOTE && input.peek(2) === DOUBLE_QUOTE
    frames.push({
      kind: "string",
      start,
      triple,
      interpolated: hasInterpolatorPrefix(input),
      crossedLine: false,
    })
    input.advance(triple ? 3 : 1)
    return null
  }

  if (openString() !== null) return false
  while (frames.length) {
    const frame = frames[frames.length - 1]
    if (!frame) break
    if (frame.kind === "string") {
      if (input.next < 0 || (!frame.triple && isNewline(input.next))) {
        // A one-line string whose interpolation ran onto later lines and then
        // stopped at a line end is unfinished. Recover at its first line.
        if (!frame.triple && frame.crossedLine) return fail(input.pos)
        frames.pop()
        continue
      }
      if (!frame.triple && input.next === BACKSLASH) {
        input.advance()
        // A backslash cannot continue a one-line string onto the next line.
        if (input.next >= 0 && !isNewline(input.next)) input.advance()
        continue
      }
      if (frame.interpolated && input.next === DOLLAR) {
        if (input.peek(1) === DOLLAR) {
          input.advance(2)
          continue
        }
        if (input.peek(1) === BRACE_L) {
          input.advance(2)
          frames.push({ kind: "interpolation", depth: 1, owner: frame })
          scannedDepth = Math.max(scannedDepth, frames.length >> 1)
          continue
        }
      }
      if (
        input.next === DOUBLE_QUOTE &&
        (!frame.triple || (input.peek(1) === DOUBLE_QUOTE && input.peek(2) === DOUBLE_QUOTE))
      ) {
        input.advance(frame.triple ? 3 : 1)
        if (frame.triple) while (input.next === DOUBLE_QUOTE) input.advance()
        frames.pop()
        successes.set(frame.start, input.pos)
        continue
      }
    } else {
      if (input.next < 0) return fail(input.pos)
      if (input.next === DOUBLE_QUOTE) {
        const knownEnd = openString()
        if (knownEnd !== null) return fail(knownEnd)
        continue
      }
      if (input.next === SINGLE_QUOTE && consumeCharacterLiteral(input)) continue
      if (input.next === SLASH && input.peek(1) === STAR) {
        consumeNestedComment(input)
        continue
      }
      if (input.next === SLASH && input.peek(1) === SLASH) {
        while (input.next >= 0 && !isNewline(input.next)) input.advance()
        continue
      }
      if (isNewline(input.next)) frame.owner.crossedLine = true
      if (input.next === BRACE_L) frame.depth++
      if (input.next === BRACE_R && --frame.depth === 0) frames.pop()
    }
    input.advance()
  }
  return true
}

function scanString(input: InputStream) {
  if (input.next !== DOUBLE_QUOTE) return false
  const start = input.pos
  const single = input.peek(1) !== DOUBLE_QUOTE || input.peek(2) !== DOUBLE_QUOTE
  const prefixed = hasInterpolatorPrefix(input)
  const knownEnd = completeStrings.get(input)?.get(start)
  let complete: boolean
  if (knownEnd !== undefined) {
    // Preserve Lezer's lookahead dependency when reusing a complete scan.
    input.peek(knownEnd - start - 1)
    complete = true
  } else {
    complete = consumeStringLiteral(input)
    if (complete && scannedDepth > maxSplitInterpolationDepth) {
      let deep = deepStrings.get(input)
      if (!deep) {
        deep = new Set()
        deepStrings.set(input, deep)
      }
      deep.add(start)
    }
  }
  const end = knownEnd ?? input.pos
  if (complete) {
    if (prefixed && !deepStrings.get(input)?.has(start)) {
      input.acceptTokenTo(single ? singleStringStart : tripleStringStart, start + (single ? 1 : 3))
    } else {
      input.acceptTokenTo(StringLiteral, end)
    }
    return true
  }
  const failureEnd = failedStrings.get(input)?.get(start) ?? input.pos
  if (single) {
    // Bound recovery scanning to this line to avoid repeatedly scanning the suffix.
    for (let from = start; from < failureEnd; from += 256) {
      const text = (input as ReadableInputStream).read(from, Math.min(from + 256, failureEnd))
      const newline = text.search(/[\r\n]/)
      if (newline >= 0) {
        input.acceptTokenTo(StringLiteral, from + newline)
        return true
      }
    }
  }
  input.acceptTokenTo(StringLiteral, failureEnd)
  return true
}

function startsInterpolationName(character: number) {
  return isLetter(character) || character === 95
}

/**
 * One piece of an interpolated string that `scanString` has already found
 * complete. A run of text, the `$` of an interpolation, or the closing quotes.
 */
function scanStringPart(input: InputStream, triple: boolean) {
  const start = input.pos
  for (;;) {
    const next = input.next
    if (next < 0 || (!triple && isNewline(next))) {
      // Unreachable for a complete string. Close it without consuming text.
      if (input.pos === start) input.acceptToken(triple ? tripleStringEnd : singleStringEnd)
      break
    }
    if (next === DOLLAR) {
      const after = input.peek(1)
      if (after === DOLLAR) {
        input.advance(2)
        continue
      }
      if (after === BRACE_L || startsInterpolationName(after)) {
        if (input.pos === start) {
          input.advance()
          input.acceptToken(InterpolationMark)
          return
        }
        break
      }
    }
    if (!triple && next === BACKSLASH) {
      input.advance()
      if (nextCode(input) >= 0 && !isNewline(nextCode(input))) input.advance()
      continue
    }
    if (
      next === DOUBLE_QUOTE &&
      (!triple || (input.peek(1) === DOUBLE_QUOTE && input.peek(2) === DOUBLE_QUOTE))
    ) {
      if (input.pos === start) {
        input.advance(triple ? 3 : 1)
        if (triple) while (nextCode(input) === DOUBLE_QUOTE) input.advance()
        input.acceptToken(triple ? tripleStringEnd : singleStringEnd)
        return
      }
      break
    }
    input.advance()
  }
  if (input.pos > start) input.acceptToken(triple ? tripleStringContent : singleStringContent)
}

function scanInterpolationName(input: InputStream) {
  if (!startsInterpolationName(input.next)) return
  let length = 1
  for (;;) {
    const character = input.peek(length)
    if (!(isLetter(character) || (character >= 48 && character <= 57) || character === 95)) break
    length += 1
  }
  input.acceptToken(InterpolationName, length)
}

/** Classify the complete symbolic token, never a higher-priority prefix. */
export function specializeOperator(value: string) {
  switch (value) {
    case "=>":
      return FatArrow
    case "?=>":
      return ContextArrow
    case "=>>":
      return TypeLambdaArrow
    case "<-":
      return LeftArrow
    case ">:":
      return LowerBound
    case "<:":
      return UpperBound
    case "<=":
    case ">=":
    case "!=":
      return -1
    default:
      // An assignment operator ends in `=` and does not
      // start with one, so `==` and `=:=` are ordinary operators.
      return value.endsWith("=") && !value.startsWith("=") ? OperatorAssign : -1
  }
}

function scanCharacter(input: InputStream) {
  if (input.next !== SINGLE_QUOTE) return false
  const next = input.peek(1)
  if (next < 0 || isNewline(next) || startsQuote(input)) return false

  if (!consumeCharacterLiteral(input)) return false
  input.acceptToken(CharacterLiteral)
  return true
}

export const strings = new ExternalTokenizer((input, stack) => {
  if (stack.canShift(StringLiteral) && scanString(input)) return
  if (stack.canShift(CharacterLiteral)) scanCharacter(input)
})

export const stringParts = new ExternalTokenizer((input, stack) => {
  if (stack.canShift(InterpolationName)) scanInterpolationName(input)
  else scanStringPart(input, stack.canShift(tripleStringContent))
})

function isLetter(character: number) {
  return (
    (character >= 65 && character <= 90) ||
    (character >= 97 && character <= 122) ||
    (character >= 0xa1 && character <= 0xab) ||
    (character >= 0xad && character <= 0xb0) ||
    (character >= 0xb2 && character <= 0xd6) ||
    (character >= 0xd8 && character <= 0xf6) ||
    (character >= 0xf8 && character <= 0x218f) ||
    (character >= 0x2400 && character <= 0x259f) ||
    (character >= 0x2c00 && character <= 0xffff)
  )
}

function isNameCharacter(character: number) {
  return (
    isLetter(character) ||
    (character >= 48 && character <= 57) ||
    character === 95 ||
    character === DOLLAR
  )
}

const asciiOperatorCharacters = new Set(Array.from("!#%&*+-/:<=>?@\\^|~", (c) => c.charCodeAt(0)))

function isOperatorCharacter(character: number) {
  return (
    asciiOperatorCharacters.has(character) ||
    character === 0xac ||
    character === 0xb1 ||
    character === 0xd7 ||
    character === 0xf7 ||
    (character >= 0x2190 && character <= 0x23ff) ||
    (character >= 0x25a0 && character <= 0x2bff)
  )
}

function identifierLength(input: InputStream) {
  const first = input.next
  let length = 1
  if (first === DOLLAR || first === 95) {
    if (!isNameCharacter(input.peek(1))) return 0
  } else if (!isLetter(first)) {
    return 0
  }
  while (isNameCharacter(input.peek(length))) length += 1
  if (input.peek(length - 1) === 95 && isOperatorCharacter(input.peek(length))) {
    while (isOperatorCharacter(input.peek(length))) length += 1
  }
  return length
}

/**
 * After `:`, whether the rest of the line ends with `=>` at the colon's own
 * level, as in the colon lambdas `xs.map: x =>` and `xs.map: (a, b) =>`. A
 * group closing below that level, as in `(x: Int) =>`, means the colon was a type
 * annotation inside it. `depthBelow` is 1 inside a group opened after `:`.
 */
function endsWithColonLambda(
  input: InputStream,
  depthBelow: number,
  allowBody = false,
  limit = 2000,
) {
  let depth = 0
  let arrowDepth: number | null = null
  for (let offset = 0; offset < limit; ) {
    const character = input.peek(offset)
    if (character < 0 || isNewline(character)) return arrowDepth === -depthBelow
    if (isHorizontalSpace(character)) {
      offset += 1
      continue
    }
    if (character === SLASH && input.peek(offset + 1) === SLASH) return arrowDepth === -depthBelow
    if (character === SLASH && input.peek(offset + 1) === STAR) {
      if (!allowBody) return false
      offset = skipCallTrivia(input, offset, limit)
      if (offset < 0) return false
      continue
    }
    if (character === DOUBLE_QUOTE || character === SINGLE_QUOTE || character === BACKTICK) {
      offset += 1
      while (offset < limit && input.peek(offset) !== character) {
        const inner = input.peek(offset)
        if (inner < 0 || isNewline(inner)) return false
        offset += inner === BACKSLASH ? 2 : 1
      }
      if (offset >= limit) return false
      offset += 1
      arrowDepth = null
      continue
    }
    if (character === 40 || character === BRACKET_L || character === BRACE_L) depth += 1
    else if (character === PAREN_R || character === BRACKET_R || character === BRACE_R) {
      depth -= 1
      if (depth < -depthBelow) return false
    }
    if (isOperatorCharacter(character)) {
      let end = offset
      while (end < limit && isOperatorCharacter(input.peek(end))) end += 1
      const isArrow =
        (end - offset === 2 && character === 61 && input.peek(offset + 1) === 62) ||
        (end - offset === 3 &&
          character === 63 &&
          input.peek(offset + 1) === 61 &&
          input.peek(offset + 2) === 62)
      if (allowBody && isArrow && depth === -depthBelow) return true
      // `val f: A => B = x =>`. The colon is a type annotation, and the
      // lambda at the end of the line belongs to the right-hand side.
      if (end - offset === 1 && character === 61 && depth === -depthBelow) return false
      arrowDepth = isArrow ? depth : null
      offset = end
      continue
    }
    arrowDepth = null
    offset += 1
  }
  return false
}

function arrowEnd(input: InputStream, offset: number) {
  let end = offset
  while (isOperatorCharacter(input.peek(end))) end += 1
  const first = input.peek(offset)
  const arrow =
    (end - offset === 2 && first === 61 && input.peek(offset + 1) === 62) ||
    (end - offset === 3 &&
      first === 63 &&
      input.peek(offset + 1) === 61 &&
      input.peek(offset + 2) === 62)
  return arrow ? end : -1
}

/**
 * Whether the text at `offset` is a single parameter name and an arrow, as
 * in the colon lambda `xs.map: x =>`. Types conventionally start with a
 * capital, so `self: Foo =>` and `{ x: Int => ... }` are type annotations.
 * Return the offset after the arrow, or -1.
 */
function lambdaParameterEnd(input: InputStream, offset: number, limit: number) {
  const first = input.peek(offset)
  if (!(first === 95 || isLetter(first)) || (first >= 65 && first <= 90)) return -1
  let end = offset + 1
  while (end < limit && isNameCharacter(input.peek(end))) end += 1
  end = skipCallTrivia(input, end, limit)
  return end < 0 ? -1 : arrowEnd(input, end)
}

/**
 * In a type position after `:`, whether the name of `length` at the stream
 * position is the parameter of a colon lambda whose header ends the line.
 * `xs.foldLeft(0): acc =>`.
 */
function isColonLambdaParameter(input: InputStream, length: number) {
  let before = -1
  while (before > -25 && isHorizontalSpace(input.peek(before))) before -= 1
  if (input.peek(before) !== 58 || isOperatorCharacter(input.peek(before - 1))) return false
  const limit = length + 512
  let end = lambdaParameterEnd(input, 0, limit)
  if (end < 0) return false
  end = skipCallTrivia(input, end, limit)
  if (end < 0) return false
  const next = input.peek(end)
  return next < 0 || isNewline(next) || (next === SLASH && input.peek(end + 1) === SLASH)
}

function bindsName(input: InputStream, length: number) {
  let offset = length
  while (isHorizontalSpace(input.peek(offset))) offset += 1
  return input.peek(offset) === 58 && !isOperatorCharacter(input.peek(offset + 1))
}

/**
 * Names in clear type positions established by `shiftedTypeState` become `TypeName`
 * tokens. Keywords, soft keywords and colon-lambda parameters are left to the
 * ordinary identifier token.
 */
export const typeNames = new ExternalTokenizer(
  (input, stack) => {
    const mode = (stack.context as LayoutContext).typeState & typeModeMask
    if (mode === typeModeNone || !stack.canShift(typeIdentifier)) return
    if (input.peek(-1) === 64) return
    const length = identifierLength(input)
    if (!length) return
    const word = (input as ReadableInputStream).read(input.pos, input.pos + length)
    if (nonTypeWords.has(word)) return
    // Names bound inside a parenthesized type keep their binding role.
    if ((mode === typeModeParenGroup || mode === typeModeColonGroup) && bindsName(input, length))
      return
    if (mode === typeModeColon && isColonLambdaParameter(input, length)) return
    if (mode === typeModeColonGroup && endsWithColonLambda(input, 1)) return
    input.acceptToken(typeIdentifier, length)
  },
  { contextual: true },
)

function skipCallTrivia(input: InputStream, start: number, limit: number) {
  let offset = start
  while (offset < limit) {
    while (offset < limit && isHorizontalSpace(input.peek(offset))) offset++
    if (offset >= limit) return -1
    if (input.peek(offset) !== SLASH || input.peek(offset + 1) !== STAR) return offset
    offset += 2
    let depth = 1
    while (depth && offset < limit && input.peek(offset) >= 0) {
      if (input.peek(offset) === SLASH && input.peek(offset + 1) === STAR) {
        depth++
        offset += 2
      } else if (input.peek(offset) === STAR && input.peek(offset + 1) === SLASH) {
        depth--
        offset += 2
      } else offset++
    }
    if (depth) return -1
  }
  return -1
}

/** Conservative lexical roles for expression names. Definition/type rules take precedence. */
export const expressionNames = new ExternalTokenizer(
  (input, stack) => {
    if (!stack.canShift(terms.CallName)) return
    const length = identifierLength(input)
    if (!length) return
    const word = (input as ReadableInputStream).read(input.pos, input.pos + length)
    if (nonTypeWords.has(word)) return
    const current = stack.context as LayoutContext
    const typeState = current.typeState
    if ((typeState & typeModeMask) !== typeModeNone) return
    let before = -1
    while (before > -25 && isHorizontalSpace(input.peek(before))) before--
    const limit = length + 512
    let after = skipCallTrivia(input, length, limit)
    const member = current.lastKind === kindDot || input.peek(before) === 46
    if (after >= 0 && input.peek(after) === 91) {
      let depth = 0
      for (let offset = after; offset < limit; offset++) {
        const ch = input.peek(offset)
        if (ch < 0 || isNewline(ch)) break
        if (ch === SLASH && input.peek(offset + 1) === STAR) {
          const end = skipCallTrivia(input, offset, limit)
          if (end < 0) break
          offset = end - 1
          continue
        }
        if (ch === DOUBLE_QUOTE || ch === SINGLE_QUOTE || ch === BACKTICK) {
          const quote = ch
          offset++
          while (offset < limit && input.peek(offset) !== quote) {
            const inner = input.peek(offset)
            if (inner < 0 || isNewline(inner)) break
            offset += inner === BACKSLASH ? 2 : 1
          }
          continue
        }
        if (ch === 91) depth++
        if (ch === 93 && --depth === 0) {
          after = offset + 1
          after = skipCallTrivia(input, after, limit)
          break
        }
      }
    }
    const next = after < 0 ? -1 : input.peek(after)
    const capitalized = /^[A-Z]/.test(word)
    // A colon after the name makes it a call only when a lambda or an
    // indented argument follows, as in `xs.map: x =>`.
    // In a `case` pattern the colon is a type test, and a capitalized name
    // after it is a type, as in `case e: Exception =>` or `self: Foo =>`.
    let colonCall = false
    if (
      next === 58 &&
      !isOperatorCharacter(input.peek(after + 1)) &&
      !(typeState & typeFlagCase) &&
      (member || !layoutIsSuppressed(current))
    ) {
      const tail = skipCallTrivia(input, after + 1, limit)
      const start = tail < 0 ? -1 : input.peek(tail)
      if (tail < 0) colonCall = false
      else if (isNewline(start)) colonCall = member
      else if (start === 40) colonCall = endsWithColonLambda(input, 0, true, limit)
      else colonCall = lambdaParameterEnd(input, tail, limit) >= 0
    }
    const call = !(typeState & typeFlagHeader) && (next === 40 || next === 123 || colonCall)
    let term = call
      ? capitalized
        ? terms.ConstructorName
        : terms.CallName
      : capitalized
        ? terms.CapitalizedName
        : member
          ? terms.MemberName
          : 0
    if (
      !term &&
      typeState & typeFlagOperand &&
      before < -1 &&
      !isNewline(input.peek(before)) &&
      after > length
    ) {
      // For alphabetic infix methods such as `xs zip ys`, the tracker knows
      // whether an operand precedes the name, so the argument `f` of
      // `xs map f filter g` and the `b` of `if (a) b else c` stay plain.
      let rightOperand = (next >= 48 && next <= 57) || next === 40 || next === 34
      if (!rightOperand && (isLetter(next) || next === 95 || next === BACKTICK)) {
        let end = after
        while (end < after + 16 && isNameCharacter(input.peek(end))) end += 1
        const operand = (input as ReadableInputStream).read(input.pos + after, input.pos + end)
        rightOperand = !hardKeywords.has(operand) || operandKeywords.has(operand)
      }
      if (rightOperand) term = terms.InfixName
    }
    if (term) input.acceptToken(term, length)
  },
  { contextual: true },
)

const hardKeywords = new Set(reservedWords)
const operandKeywords = new Set(["this", "super", "true", "false", "null", "new"])

// An operator directly followed by a comment, as in `a +// note` or a block
// comment right after `x:`. The grammar's operator token would take the
// comment's opening characters, so this splits the run where the comment
// starts and emits the token the grammar would have produced before it.
const singleOperatorTerms = new Map<number, number>([
  [58, Colon],
  [61, Assign],
  [64, terms.At],
  [35, terms.Hash],
  [63, terms.QuestionMark],
  [42, terms.Star],
  [43, terms.Plus],
  [45, terms.Minus],
  [33, terms.Bang],
  [126, terms.Tilde],
  [124, terms.Pipe],
  [38, terms.Ampersand],
])

export const operatorsBeforeComments = new ExternalTokenizer((input) => {
  if (!isOperatorCharacter(input.next)) return
  let length = 0
  for (;;) {
    const character = input.peek(length)
    if (!isOperatorCharacter(character)) return
    if (character === SLASH) {
      const after = input.peek(length + 1)
      if (after === SLASH || after === STAR) break
    }
    length += 1
  }
  if (length === 0) return
  input.acceptToken(
    length === 1 ? (singleOperatorTerms.get(input.next) ?? terms.Operator) : terms.Operator,
    length,
  )
})
