import type { Extension } from "@codemirror/state"
import { EditorView, ViewPlugin } from "@codemirror/view"
import type { LanguageServerPlugin } from "@marimo-team/codemirror-languageserver"

/**
 * Server documentation is untrusted. Markdown is parsed into
 * the small element tree below and built with `createElement`/`textContent`,
 * so raw HTML in the source can only ever appear as literal text.
 */
const allowedAttributes: Record<string, readonly string[]> = {
  a: ["href", "rel", "target"],
  blockquote: [],
  br: [],
  code: ["class"],
  del: [],
  em: [],
  h1: [],
  h2: [],
  h3: [],
  h4: [],
  h5: [],
  h6: [],
  hr: [],
  kbd: [],
  li: [],
  ol: ["start"],
  p: [],
  pre: [],
  strong: [],
  sub: [],
  sup: [],
  ul: [],
}

/** One element of parsed documentation. Only allowlisted tags and attributes are ever produced. */
export interface DocumentationElement {
  tag: string
  attributes?: Record<string, string>
  children: DocumentationNode[]
}
export type DocumentationNode = DocumentationElement | string

const maxLength = 200_000
const maxDepth = 12
const maxLabel = 1000

const element = (
  tag: string,
  children: DocumentationNode[] = [],
  attributes?: Record<string, string>,
): DocumentationElement => (attributes ? { tag, attributes, children } : { tag, children })

/** Allow absolute http, https, and mailto URLs. Render other URLs as text. */
export function safeDocumentationUrl(value: string): string | undefined {
  const trimmed = value.trim()
  if (!/^(?:https?:\/\/|mailto:)/i.test(trimmed)) return undefined
  try {
    const url = new URL(trimmed)
    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:"
      ? url.href
      : undefined
  } catch {
    return undefined
  }
}

const link = (href: string, children: DocumentationNode[]) =>
  element("a", children, { href, rel: "noopener noreferrer", target: "_blank" })

const entities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  rarr: "→",
  larr: "←",
  copy: "©",
}
const inlineTags: Record<string, string> = {
  b: "strong",
  strong: "strong",
  i: "em",
  em: "em",
  code: "code",
  tt: "code",
  sub: "sub",
  sup: "sup",
  kbd: "kbd",
}
const punctuation = /[!-/:-@[-`{-~]/
const word = /[\p{L}\p{N}_]/u

function parseInline(text: string, depth: number): DocumentationNode[] {
  const out: DocumentationNode[] = []
  if (depth > maxDepth) return text ? [text] : out
  let buffer = ""
  const flush = () => {
    if (buffer) out.push(buffer)
    buffer = ""
  }
  // Once a closing delimiter is known to be absent after some offset it is
  // absent after every later one, which keeps unmatched openers linear.
  const missing = new Set<string>()
  const find = (delimiter: string, from: number) => {
    if (missing.has(delimiter)) return -1
    const at = text.indexOf(delimiter, from)
    if (at < 0) missing.add(delimiter)
    return at
  }
  const nested = (content: string) => parseInline(content, depth + 1)
  let i = 0
  while (i < text.length) {
    const char = text[i] as string
    const next = text[i + 1] ?? ""
    if (char === "\\" && punctuation.test(next)) {
      buffer += next
      i += 2
      continue
    }
    if (char === "\n") {
      buffer = buffer.replace(/[ \t\\]+$/, "")
      flush()
      out.push(element("br"))
      i++
      while (text[i] === " " || text[i] === "\t") i++
      continue
    }
    if (char === "`") {
      let run = 1
      while (text[i + run] === "`") run++
      const fence = "`".repeat(run)
      let close = -1
      if (!missing.has(`code${run}`)) {
        let at = i + run
        while (true) {
          at = text.indexOf(fence, at)
          if (at < 0) break
          let end = at + run
          while (text[end] === "`") end++
          if (end - at === run) {
            close = at
            break
          }
          at = end
        }
        if (close < 0) missing.add(`code${run}`)
      }
      if (close >= 0) {
        let code = text.slice(i + run, close).replace(/\n/g, " ")
        if (code.length > 1 && code.startsWith(" ") && code.endsWith(" ") && code.trim())
          code = code.slice(1, -1)
        flush()
        out.push(element("code", [code]))
        i = close + run
      } else {
        buffer += fence
        i += run
      }
      continue
    }
    if (char === "<") {
      const rest = text.slice(i, i + 2100)
      const auto = /^<((?:https?:\/\/|mailto:)[^\s<>]{1,2000})>/i.exec(rest)
      const href = auto ? safeDocumentationUrl(auto[1] as string) : undefined
      if (auto && href) {
        flush()
        out.push(link(href, [auto[1] as string]))
        i += auto[0].length
        continue
      }
      const breakTag = /^<(?:br\s*\/?|\/?p)>/i.exec(rest)
      if (breakTag) {
        if (buffer || out.length) {
          flush()
          out.push(element("br"))
        }
        i += breakTag[0].length
        continue
      }
      // Attribute-free formatting tags that Scaladoc and Javadoc use. They are
      // recognised textually and rebuilt as elements, never parsed as HTML.
      const open = /^<(b|strong|i|em|code|tt|sub|sup|kbd)>/i.exec(rest)
      if (open) {
        const closing = `</${open[1]}>`
        const close = find(closing, i + open[0].length)
        if (close >= 0) {
          const content = text.slice(i + open[0].length, close)
          flush()
          const tag = inlineTags[(open[1] as string).toLowerCase()] as string
          out.push(element(tag, tag === "code" ? [content.replace(/\n/g, " ")] : nested(content)))
          i = close + closing.length
          continue
        }
      }
      buffer += char
      i++
      continue
    }
    if (char === "&") {
      const entity = /^&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]{2,8}));/.exec(
        text.slice(i, i + 12),
      )
      if (entity) {
        const code = entity[1] ? Number(entity[1]) : entity[2] ? Number.parseInt(entity[2], 16) : -1
        const value =
          code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
            ? String.fromCodePoint(code)
            : entity[3] && Object.hasOwn(entities, entity[3])
              ? entities[entity[3]]
              : undefined
        if (value !== undefined) {
          buffer += value
          i += entity[0].length
          continue
        }
      }
      buffer += char
      i++
      continue
    }
    if (char === "[" || (char === "!" && next === "[")) {
      const image = char === "!"
      const start = image ? i + 1 : i
      const target = find("](", start + 1)
      const labelEnd =
        target < 0 || target - start > maxLabel ? -1 : matchingBracket(text, start, target)
      if (labelEnd >= 0 && text[labelEnd + 1] === "(") {
        const destination = linkDestination(text, labelEnd + 2)
        if (destination) {
          const label = text.slice(start + 1, labelEnd)
          const href = image ? undefined : safeDocumentationUrl(destination.url)
          flush()
          // Images would load remote resources. Keep their description only.
          if (image) out.push(label)
          else if (href) out.push(link(href, nested(label)))
          else out.push(...nested(label))
          i = destination.end
          continue
        }
      }
      buffer += char
      i++
      continue
    }
    if (char === "*" || char === "_" || char === "~") {
      let run = 1
      while (text[i + run] === char) run++
      const before = text[i - 1] ?? " "
      const after = text[i + run] ?? " "
      const intraword = char === "_" && word.test(before)
      const opens = !/\s/.test(after) && !intraword && (char !== "~" || run >= 2)
      if (opens) {
        const size = run >= 2 ? 2 : 1
        const close = closingDelimiter(text, char, size, i + run, missing)
        if (close >= 0) {
          flush()
          out.push(
            element(
              char === "~" ? "del" : size === 2 ? "strong" : "em",
              nested(text.slice(i + size, close)),
            ),
          )
          i = close + size
          continue
        }
      }
      buffer += char.repeat(run)
      i += run
      continue
    }
    buffer += char
    i++
  }
  flush()
  return out
}

function matchingBracket(text: string, open: number, limit: number) {
  let depth = 0
  for (let i = open; i <= limit; i++) {
    const char = text[i]
    if (char === "\\") i++
    else if (char === "[") depth++
    else if (char === "]" && --depth === 0) return i === limit ? i : -1
  }
  return -1
}

function linkDestination(text: string, from: number) {
  let i = from
  while (text[i] === " ") i++
  let url = ""
  if (text[i] === "<") {
    const close = text.indexOf(">", i)
    if (close < 0 || close - i > 2100) return undefined
    url = text.slice(i + 1, close)
    i = close + 1
  } else {
    let depth = 0
    const start = i
    for (; i < text.length && i - start <= 2100; i++) {
      const char = text[i]
      if (char === "\\") i++
      else if (char === "(") depth++
      else if (char === ")") {
        if (!depth) break
        depth--
      } else if (char === " " || char === "\n") break
    }
    url = text.slice(start, i).replace(/\\([!-/:-@[-`{-~])/g, "$1")
  }
  while (text[i] === " " || text[i] === "\n") i++
  const quote = text[i]
  if (quote === '"' || quote === "'") {
    const close = text.indexOf(quote, i + 1)
    if (close < 0) return undefined
    i = close + 1
    while (text[i] === " ") i++
  }
  return text[i] === ")" ? { url, end: i + 1 } : undefined
}

function closingDelimiter(
  text: string,
  char: string,
  size: number,
  from: number,
  missing: Set<string>,
) {
  const key = `${char}${size}`
  if (missing.has(key)) return -1
  for (let i = from; i < text.length; i++) {
    const current = text[i]
    if (current === "\\") i++
    else if (current === "`") {
      // Delimiters inside a code span do not close emphasis.
      const close = text.indexOf("`", i + 1)
      if (close > 0) i = close
    } else if (current === char) {
      let run = 1
      while (text[i + run] === char) run++
      const closes =
        !/\s/.test(text[i - 1] ?? " ") && (char !== "_" || !word.test(text[i + run] ?? " "))
      if (closes && size === 2 && run >= 2) return i + run - 2
      if (closes && size === 1 && run !== 2) return i + run - 1
      i += run - 1
    }
  }
  missing.add(key)
  return -1
}

const fenceStart = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)[^`]*$/
const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/
const rule = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
const quote = /^ {0,3}>[ \t]?/
const listItem = /^( {0,3})([-*+]|\d{1,9}[.)])([ \t]+|$)/

function nextText(lines: string[], from: number) {
  let at = from
  while (at < lines.length && !(lines[at] as string).trim()) at++
  return at
}

function parseBlocks(lines: string[], depth: number): DocumentationNode[] {
  const out: DocumentationNode[] = []
  if (depth > maxDepth) {
    const text = lines.join("\n").trim()
    return text ? [element("p", [text])] : out
  }
  let i = 0
  while (i < lines.length) {
    const line = lines[i] as string
    if (!line.trim()) {
      i++
      continue
    }
    const fence = fenceStart.exec(line)
    if (fence) {
      const marker = fence[1] as string
      const indent = line.length - line.trimStart().length
      const closing = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[ \\t]*$`)
      const code: string[] = []
      for (i++; i < lines.length && !closing.test(lines[i] as string); i++) {
        const content = lines[i] as string
        const leading = content.length - content.trimStart().length
        code.push(content.slice(Math.min(indent, leading)))
      }
      i++
      const language = (fence[2] ?? "").replace(/[^\w+-]/g, "")
      if (code.join("").trim())
        out.push(
          element("pre", [
            element(
              "code",
              [`${code.join("\n")}\n`],
              language ? { class: `language-${language}` } : undefined,
            ),
          ]),
        )
      continue
    }
    const title = heading.exec(line)
    if (title) {
      out.push(element(`h${(title[1] as string).length}`, parseInline(title[2] ?? "", depth + 1)))
      i++
      continue
    }
    if (rule.test(line)) {
      out.push(element("hr"))
      i++
      continue
    }
    if (quote.test(line)) {
      const quoted: string[] = []
      for (; i < lines.length && quote.test(lines[i] as string); i++)
        quoted.push((lines[i] as string).replace(quote, ""))
      out.push(element("blockquote", parseBlocks(quoted, depth + 1)))
      continue
    }
    const first = listItem.exec(line)
    if (first) {
      const ordered = /\d/.test(first[2] as string)
      const items: DocumentationNode[] = []
      while (i < lines.length) {
        const item = listItem.exec(lines[i] as string)
        if (!item || /\d/.test(item[2] as string) !== ordered) break
        const content = (item[1] as string).length + (item[2] as string).length + 1
        const body = [(lines[i] as string).slice(item[0].length)]
        for (i++; i < lines.length; i++) {
          const current = lines[i] as string
          const leading = current.length - current.trimStart().length
          if (!current.trim()) {
            // A blank line continues the item only when indented text follows.
            const at = nextText(lines, i)
            const following = lines[at]
            if (!following || following.length - following.trimStart().length < content) break
            body.push("")
            i = at - 1
          } else if (leading >= content) body.push(current.slice(content))
          else if (
            listItem.test(current) ||
            fenceStart.test(current) ||
            heading.test(current) ||
            quote.test(current)
          )
            break
          else body.push(current.trimStart())
        }
        const blocks = parseBlocks(body, depth + 1)
        const lead = blocks[0]
        const paragraphs = blocks.filter((block) => typeof block === "object" && block.tag === "p")
        items.push(
          element(
            "li",
            typeof lead === "object" && lead.tag === "p" && paragraphs.length === 1
              ? [...lead.children, ...blocks.slice(1)]
              : blocks,
          ),
        )
        if (i < lines.length && !(lines[i] as string).trim()) {
          const at = nextText(lines, i)
          if (at < lines.length && listItem.test(lines[at] as string)) i = at
        }
      }
      const start = ordered ? Number.parseInt(first[2] as string, 10) : 1
      out.push(
        element(ordered ? "ol" : "ul", items, start !== 1 ? { start: String(start) } : undefined),
      )
      continue
    }
    const paragraph: string[] = []
    for (; i < lines.length; i++) {
      const current = lines[i] as string
      if (
        !current.trim() ||
        (paragraph.length &&
          (fenceStart.test(current) ||
            heading.test(current) ||
            rule.test(current) ||
            quote.test(current) ||
            listItem.test(current)))
      )
        break
      paragraph.push(current.trim())
    }
    out.push(element("p", parseInline(paragraph.join("\n"), depth + 1)))
  }
  return out
}

/**
 * Parse documentation Markdown into an allowlisted element tree. Supports
 * paragraphs, fenced code, headings, lists, block quotes, rules, emphasis,
 * inline code, and http/https/mailto links. Raw HTML is kept as text, apart
 * from attribute-free `<b> <i> <em> <strong> <code> <tt> <sub> <sup> <kbd>
 * <br> <p>`. Images are reduced to their description.
 */
export function parseDocumentationMarkdown(markdown: string): DocumentationNode[] {
  const text = String(markdown ?? "").replace(/\r\n?/g, "\n")
  if (text.length > maxLength) return [element("pre", [text])]
  return parseBlocks(text.replace(/\t/g, "    ").split("\n"), 0)
}

function build(node: DocumentationNode, document: Document): Node {
  if (typeof node === "string") return document.createTextNode(node)
  const allowed = Object.hasOwn(allowedAttributes, node.tag) ? allowedAttributes[node.tag] : null
  // The parser only emits allowlisted elements. Anything else stays text.
  if (!allowed) return document.createTextNode("")
  const dom = document.createElement(node.tag)
  for (const [name, value] of Object.entries(node.attributes ?? {})) {
    if (!allowed.includes(name)) continue
    if (name === "href" && safeDocumentationUrl(value) === undefined) continue
    dom.setAttribute(name, value)
  }
  for (const child of node.children) dom.append(build(child, document))
  return dom
}

/**
 * Render documentation Markdown as DOM without an HTML parser. The result
 * cannot run script, navigate, submit forms, load resources, or carry styles.
 * It contains only `p br pre code em strong del a ul ol li blockquote h1-h6 hr
 * sub sup kbd`, and links are http/https/mailto with `rel="noopener
 * noreferrer"` and `target="_blank"`.
 */
export function renderDocumentationMarkdown(
  markdown: string,
  document: Document = globalThis.document,
): DocumentFragment {
  const fragment = document.createDocumentFragment()
  for (const node of parseDocumentationMarkdown(markdown)) fragment.append(build(node, document))
  return fragment
}

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)

function serialize(node: DocumentationNode): string {
  if (typeof node === "string") return escapeHtml(node)
  const allowed = Object.hasOwn(allowedAttributes, node.tag) ? allowedAttributes[node.tag] : null
  if (!allowed) return ""
  let attributes = ""
  for (const [name, value] of Object.entries(node.attributes ?? {})) {
    if (!allowed.includes(name)) continue
    if (name === "href" && safeDocumentationUrl(value) === undefined) continue
    attributes += ` ${name}="${escapeHtml(value)}"`
  }
  if (node.tag === "br" || node.tag === "hr") return `<${node.tag}${attributes}>`
  return `<${node.tag}${attributes}>${node.children.map(serialize).join("")}</${node.tag}>`
}

/**
 * Render documentation Markdown as an HTML string holding only the elements
 * and attributes {@link renderDocumentationMarkdown} produces. Every other
 * character of the source is escaped. Use it as the client library's
 * `markdownRenderer`. Use {@link safeLspDocumentation} for completion
 * documentation and diagnostics, which client 2.0 renders separately.
 */
export function documentationMarkdownToHtml(markdown: string): string {
  return parseDocumentationMarkdown(markdown).map(serialize).join("")
}

const documentationTheme = EditorView.baseTheme({
  ".cm-tooltip-hover:has(.cm-lsp-hover-tooltip)": {
    borderRadius: "6px",
    boxShadow: "0 4px 16px #0002",
  },
  ".cm-lsp-hover-tooltip": {
    maxWidth: "min(40rem, calc(100vw - 32px))",
    maxHeight: "min(24rem, 60vh)",
    overflow: "auto",
    padding: "12px 14px",
    fontFamily: "system-ui, sans-serif",
    fontSize: "13px",
    lineHeight: "1.5",
    overflowWrap: "anywhere",
  },
  ".cm-lsp-hover-tooltip p": { margin: "8px 0" },
  ".cm-lsp-hover-tooltip > :first-child": { marginTop: "0" },
  ".cm-lsp-hover-tooltip > :last-child": { marginBottom: "0" },
  ".cm-lsp-hover-tooltip pre": {
    margin: "0 0 10px",
    whiteSpace: "pre-wrap",
    fontFamily: "monospace",
    fontSize: "13px",
  },
  ".cm-lsp-hover-tooltip code": { fontFamily: "monospace", fontSize: "0.95em" },
  ".cm-lsp-hover-tooltip ul, .cm-lsp-hover-tooltip ol": {
    paddingLeft: "20px",
  },
  ".cm-lsp-diagnostic-message > div:first-child": { whiteSpace: "pre-wrap" },
  "&light .cm-tooltip-hover:has(.cm-lsp-hover-tooltip)": {
    backgroundColor: "#fff",
    color: "#1b1f27",
    border: "1px solid #d6dae2",
  },
  "&dark .cm-tooltip-hover:has(.cm-lsp-hover-tooltip)": {
    backgroundColor: "#161920",
    color: "#e6e8ee",
    border: "1px solid #4a5160",
  },
})

function isLanguageServerPlugin(value: unknown): value is LanguageServerPlugin {
  return (
    typeof value === "object" &&
    value !== null &&
    "allowHTMLContent" in value &&
    "client" in value &&
    // A destroyed view still returns its last plugin value.
    (value as { destroyed?: unknown }).destroyed !== true &&
    typeof (value as { documentUri?: unknown }).documentUri === "string" &&
    typeof (value as { requestHoverTooltip?: unknown }).requestHoverTooltip === "function"
  )
}

/**
 * Find live plugins installed by the extension returned from
 * `languageServerWithClient`. The lookup is scoped to that extension.
 */
export function languageServerPlugins(
  view: EditorView,
  languageServer: Extension,
): LanguageServerPlugin[] {
  const found: LanguageServerPlugin[] = []
  const visit = (extension: unknown, depth: number) => {
    if (Array.isArray(extension)) {
      if (depth < 32) for (const child of extension) visit(child, depth + 1)
    } else if (extension instanceof ViewPlugin) {
      const value = view.plugin(extension)
      if (isLanguageServerPlugin(value) && !found.includes(value)) found.push(value)
    } else if (typeof extension === "object" && extension !== null && "extension" in extension) {
      if (depth < 32) visit((extension as { extension: unknown }).extension, depth + 1)
    }
  }
  visit(languageServer, 0)
  return found
}

export interface SafeLspDocumentationOptions {
  /** Render Markdown as formatted, allowlisted DOM. Defaults to true. False shows plain text. */
  format?: boolean
}

const hooked = new WeakSet<object>()
const upgraded = new WeakSet<Node>()

function format(node: unknown) {
  if (!(node instanceof HTMLElement) || upgraded.has(node)) return
  upgraded.add(node)
  node.replaceChildren(renderDocumentationMarkdown(node.textContent ?? "", node.ownerDocument))
}

type Method = (...args: unknown[]) => unknown

function wrap(plugin: object, name: string, after: (result: unknown) => unknown) {
  const original = (plugin as Record<string, unknown>)[name]
  if (typeof original !== "function") return
  Object.defineProperty(plugin, name, {
    configurable: true,
    writable: true,
    value(this: unknown, ...args: unknown[]) {
      const result = (original as Method).apply(this, args)
      return result instanceof Promise ? result.then(after) : after(result)
    },
  })
}

function secure(plugin: LanguageServerPlugin, formatted: boolean) {
  // With HTML disabled the client writes documentation and diagnostics with
  // `textContent` only. That holds even if a hook below stops matching a
  // future client release. Formatting degrades to plain text, never to HTML.
  plugin.allowHTMLContent = false
  if (hooked.has(plugin)) return
  hooked.add(plugin)
  if (!formatted) return
  wrap(plugin, "requestHoverTooltip", (tooltip) => {
    const target = tooltip as { create?: Method } | null
    if (target && typeof target.create === "function") {
      const create = target.create
      target.create = (...args: unknown[]) => {
        const created = create(...args) as { dom?: unknown } | null
        format(created?.dom)
        return created
      }
    }
    return tooltip
  })
  wrap(plugin, "requestCompletion", (result) => {
    const options = (result as { options?: unknown } | null)?.options
    if (Array.isArray(options))
      for (const option of options as { info?: unknown }[]) {
        const info = option.info
        if (typeof info !== "function") continue
        option.info = (...args: unknown[]) => {
          const finish = (value: unknown) => {
            format(value instanceof Node ? value : (value as { dom?: unknown } | null)?.dom)
            return value
          }
          const value = (info as Method)(...args)
          return value instanceof Promise ? value.then(finish) : finish(value)
        }
      }
    return result
  })
  for (const name of ["createDocumentationElement", "createParameterDocElement"])
    wrap(plugin, name, (dom) => {
      format(dom)
      return dom
    })
}

/**
 * Render documentation safely in a `@marimo-team/codemirror-languageserver`
 * plugin. Wrap the extension returned by `languageServerWithClient` or
 * `languageServer`.
 *
 * ```ts
 * safeLspDocumentation(languageServerWithClient({client, documentUri, languageId: "scala"}))
 * ```
 *
 * The client's HTML rendering is switched off for those plugins whatever
 * `allowHTMLContent` was set to, so compiler diagnostics are plain text, and
 * hover, completion, and signature-help documentation is rendered from
 * Markdown by {@link renderDocumentationMarkdown}. Also adds the tooltip theme.
 */
export function safeLspDocumentation(
  languageServer: Extension,
  options: SafeLspDocumentationOptions = {},
): Extension {
  const formatted = options.format ?? true
  const guard = ViewPlugin.define((view) => {
    const apply = () => {
      for (const plugin of languageServerPlugins(view, languageServer)) secure(plugin, formatted)
    }
    apply()
    // A reconfiguration can recreate the language-server plugin.
    return {
      update(update) {
        if (update.transactions.some((tr) => tr.reconfigured)) apply()
      },
    }
  })
  return [languageServer, guard, documentationTheme]
}
