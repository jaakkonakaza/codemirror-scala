import { highlightingFor, syntaxTree } from "@codemirror/language"
import {
  type ChangeDesc,
  type Extension,
  Prec,
  RangeSet,
  RangeValue,
  StateEffect,
  type Text,
} from "@codemirror/state"
import {
  Decoration,
  type DecorationSet,
  type EditorView,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view"
import { type Tag, tags } from "@lezer/highlight"

export const semanticTokenCapabilities = {
  dynamicRegistration: false,
  requests: { full: true, range: false },
  tokenTypes: [
    "namespace",
    "type",
    "class",
    "enum",
    "interface",
    "struct",
    "typeParameter",
    "parameter",
    "variable",
    "property",
    "enumMember",
    "function",
    "method",
    "keyword",
    "modifier",
    "comment",
    "string",
    "number",
    "operator",
    "decorator",
  ],
  tokenModifiers: ["declaration", "definition", "readonly", "deprecated", "defaultLibrary"],
  formats: ["relative" as const],
  overlappingTokenSupport: false,
  multilineTokenSupport: false,
  serverCancelSupport: false,
  augmentsSyntaxTokens: true,
}

export interface SemanticLegend {
  tokenTypes: string[]
  tokenModifiers: string[]
}
export const refreshScalaSemanticTokens = StateEffect.define<null>()
export interface SemanticSpan {
  from: number
  to: number
  tag: Tag
  deprecated: boolean
}

/** Preserve semantic colors on untouched tokens while an updated result is pending. */
export function mapSemanticSpans(spans: SemanticSpan[], changes: ChangeDesc): SemanticSpan[] {
  return spans.flatMap((span) => {
    if (changes.touchesRange(span.from, span.to)) return []
    return [{ ...span, from: changes.mapPos(span.from, 1), to: changes.mapPos(span.to, -1) }]
  })
}

class SemanticToken extends RangeValue {
  constructor(
    readonly tag: Tag,
    readonly deprecated: boolean,
  ) {
    super()
  }
}

function mapUntouched<T extends RangeValue>(set: RangeSet<T>, changes: ChangeDesc): RangeSet<T> {
  let kept = set
  changes.iterChangedRanges((fromA, toA) => {
    kept = kept.update({
      filterFrom: fromA,
      filterTo: toA,
      filter: (from, to) => to < fromA || from > toA,
    })
  })
  return kept.map(changes)
}

const tokenTags: Record<string, Tag> = {
  namespace: tags.namespace,
  type: tags.typeName,
  class: tags.className,
  enum: tags.typeName,
  interface: tags.typeName,
  struct: tags.typeName,
  typeParameter: tags.typeName,
  parameter: tags.variableName,
  variable: tags.variableName,
  property: tags.propertyName,
  enumMember: tags.constant(tags.variableName),
  function: tags.function(tags.variableName),
  method: tags.function(tags.propertyName),
  keyword: tags.keyword,
  modifier: tags.modifier,
  comment: tags.comment,
  string: tags.string,
  number: tags.number,
  operator: tags.operator,
  decorator: tags.annotation,
}

/** Decode LSP's UTF-16 delta tuples, excluding any host wrapper lines. */
export function decodeSemanticTokens(
  doc: Text,
  data: number[],
  legend: SemanticLegend,
  lineOffset = 0,
): SemanticSpan[] {
  const spans: SemanticSpan[] = []
  if (!Number.isSafeInteger(lineOffset) || lineOffset < 0) return spans
  if (data.length % 5 || data.some((value) => !Number.isSafeInteger(value) || value < 0))
    return spans
  let line = 0,
    character = 0,
    previousEnd = -1
  for (let i = 0; i < data.length; i += 5) {
    const deltaLine = data[i] ?? 0,
      deltaStart = data[i + 1] ?? 0,
      length = data[i + 2] ?? 0
    line += deltaLine
    character = deltaLine ? deltaStart : character + deltaStart
    const editorLine = line - lineOffset
    if (editorLine < 0 || editorLine >= doc.lines || !length) continue
    const sourceLine = doc.line(editorLine + 1)
    if (character + length > sourceLine.length) continue
    const type = legend.tokenTypes[data[i + 3] ?? 0]
    let tag = type && Object.hasOwn(tokenTags, type) ? tokenTags[type] : undefined
    if (!tag) continue
    const bits = data[i + 4] ?? 0
    const has = (name: string) => {
      const bit = legend.tokenModifiers.indexOf(name)
      return bit >= 0 && bit < 31 && Boolean(bits & (1 << bit))
    }
    if (has("readonly") && type === "variable") tag = tags.constant(tag)
    if (has("defaultLibrary")) tag = tags.standard(tag)
    if (has("declaration") || has("definition")) tag = tags.definition(tag)
    const from = sourceLine.from + character,
      to = from + length
    if (from < previousEnd) continue
    spans.push({ from, to, tag, deprecated: has("deprecated") })
    previousEnd = to
  }
  return spans
}

export interface SemanticHighlightingOptions {
  documentUri: string
  request: (method: string, params: unknown) => Promise<unknown>
  legend: () => SemanticLegend | undefined
  ready?: Promise<unknown>
  /** Number of generated source lines preceding the editor buffer. */
  lineOffset?: number
  signal?: AbortSignal
  /** Quiet time after an edit or refresh notification. Defaults to 350 ms. */
  debounce?: number
}

/** Semantic colors augment syntax colors. Errors and unsupported servers leave local highlighting intact. */
export function scalaSemanticHighlighting(options: SemanticHighlightingOptions): Extension {
  return Prec.highest(
    ViewPlugin.fromClass(
      class {
        decorations: DecorationSet = Decoration.none
        timer?: ReturnType<typeof setTimeout>
        revision = 0
        destroyed = false
        initialized = false
        pending = false
        rerun = false
        tokens: RangeSet<SemanticToken> = RangeSet.empty
        abort = () => {
          clearTimeout(this.timer)
          this.revision++
          this.tokens = RangeSet.empty
          this.decorations = Decoration.none
          queueMicrotask(() => {
            if (!this.destroyed) this.view.dispatch({})
          })
        }
        constructor(readonly view: EditorView) {
          options.signal?.addEventListener("abort", this.abort, { once: true })
          void (options.ready ?? Promise.resolve())
            .then(() => {
              this.initialized = true
              this.schedule()
            })
            .catch(() => {})
        }
        schedule() {
          clearTimeout(this.timer)
          if (this.initialized && !this.destroyed && !options.signal?.aborted)
            this.timer = setTimeout(() => void this.refresh(), options.debounce ?? 350)
        }
        paint() {
          const tree = syntaxTree(this.view.state)
          const marks = new Map<string, Decoration>()
          const ranges = []
          for (let cursor = this.tokens.iter(); cursor.value; cursor.next()) {
            let scope = tree.resolveInner(cursor.from, 1)
            while (scope.parent && !scope.type.isTop) scope = scope.parent
            const { tag, deprecated } = cursor.value
            const className = highlightingFor(this.view.state, [tag], scope.type)
            if (!className && !deprecated) continue
            const key = `${deprecated ? 1 : 0}${className ?? ""}`
            let mark = marks.get(key)
            if (!mark) {
              mark = Decoration.mark({
                class: className ?? "",
                attributes: deprecated ? { style: "text-decoration: line-through" } : undefined,
              })
              marks.set(key, mark)
            }
            ranges.push(mark.range(cursor.from, cursor.to))
          }
          this.decorations = Decoration.set(ranges)
        }
        async refresh() {
          if (this.destroyed || options.signal?.aborted) return
          if (this.pending) {
            this.rerun = true
            return
          }
          const legend = options.legend()
          if (!legend) return
          const revision = this.revision,
            doc = this.view.state.doc
          this.pending = true
          try {
            const result = (await options.request("textDocument/semanticTokens/full", {
              textDocument: { uri: options.documentUri },
            })) as { data?: unknown } | null
            if (this.destroyed || options.signal?.aborted || revision !== this.revision) return
            const spans =
              result && Array.isArray(result.data)
                ? decodeSemanticTokens(doc, result.data, legend, options.lineOffset)
                : []
            this.tokens = RangeSet.of(
              spans.map((span) =>
                new SemanticToken(span.tag, span.deprecated).range(span.from, span.to),
              ),
            )
            this.paint()
            this.view.dispatch({})
          } catch {
            /** Keep syntax highlighting when a semantic request fails. */
          } finally {
            this.pending = false
            if (this.rerun) {
              this.rerun = false
              this.schedule()
            }
          }
        }
        update(update: ViewUpdate) {
          if (update.docChanged) {
            this.revision++
            // Map existing ranges to keep edit work proportional to the edit size.
            this.tokens = mapUntouched(this.tokens, update.changes)
            this.decorations = mapUntouched(this.decorations, update.changes)
            this.schedule()
          } else if (
            update.transactions.some((tr) =>
              tr.effects.some((effect) => effect.is(refreshScalaSemanticTokens)),
            )
          ) {
            // A compiler refresh does not change the document or invalidate
            // the displayed token positions. Coalesce bursts without erasing colors.
            // Results requested before the compiler refreshed may still carry
            // old classifications, even when the buffer text is unchanged.
            this.revision++
            this.schedule()
          } else if (update.transactions.some((tr) => tr.reconfigured)) this.paint()
        }
        destroy() {
          this.destroyed = true
          clearTimeout(this.timer)
          options.signal?.removeEventListener("abort", this.abort)
        }
      },
      { decorations: (plugin) => plugin.decorations },
    ),
  )
}
