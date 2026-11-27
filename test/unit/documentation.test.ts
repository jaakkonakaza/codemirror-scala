import { expect, test } from "bun:test"
import {
  type DocumentationNode,
  parseDocumentationMarkdown,
  safeDocumentationUrl,
} from "../../dist/lsp.js"

const allowed: Record<string, string[]> = {
  a: ["href", "rel", "target"],
  code: ["class"],
  ol: ["start"],
}
const tags = new Set(
  "p br pre code em strong del a ul ol li blockquote h1 h2 h3 h4 h5 h6 hr sub sup kbd".split(" "),
)

function elements(nodes: DocumentationNode[]): Exclude<DocumentationNode, string>[] {
  return nodes.flatMap((node) =>
    typeof node === "string" ? [] : [node, ...elements(node.children)],
  )
}
function text(nodes: DocumentationNode[]): string {
  return nodes.map((node) => (typeof node === "string" ? node : text(node.children))).join("")
}
function html(nodes: DocumentationNode[]): string {
  return nodes
    .map((node) =>
      typeof node === "string"
        ? node
        : `<${node.tag}${Object.entries(node.attributes ?? {})
            .map(([name, value]) => ` ${name}="${value}"`)
            .join("")}>${html(node.children)}</${node.tag}>`,
    )
    .join("")
}
function expectAllowlisted(nodes: DocumentationNode[]) {
  for (const node of elements(nodes)) {
    expect(tags.has(node.tag)).toBe(true)
    for (const [name, value] of Object.entries(node.attributes ?? {})) {
      expect(allowed[node.tag] ?? []).toContain(name)
      if (name === "href") expect(value).toMatch(/^(https?:\/\/|mailto:)/)
    }
  }
}

const payloads = {
  "meta refresh": '<meta http-equiv="refresh" content="0;url=https://evil.example/phish">',
  "form action": '<form action="javascript:alert(1)"><button>More</button></form>',
  formaction: '<form><button formaction="javascript:alert(1)">More</button></form>',
  "svg animate":
    '<svg><a><animate attributeName="href" values="javascript:alert(1)" /><text y="20">x</text></a></svg>',
  stylesheet: '<link rel="stylesheet" href="https://evil.example/x.css">',
  overlay: '<div style="position:fixed;inset:0;background:red;z-index:99999">overlay</div>',
  image: '<img src="https://evil.example/x.png" onerror="alert(1)">',
  script: "<script>alert(1)</script>",
  handler: '<b onclick="alert(1)">bold</b> <p onmouseover="alert(1)">text</p>',
  "markdown image": "![tracking](https://evil.example/pixel.png)",
  iframe: '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
  "base and input": '<base href="https://evil.example/"><input autofocus onfocus="alert(1)">',
  math: '<math><mtext><table><mglyph><xmp><!--</xmp><a title="--&gt;&lt;img src=1 onerror=alert(1)&gt;">',
}

for (const [name, payload] of Object.entries(payloads))
  test(`documentation keeps ${name} markup inert`, () => {
    for (const source of [
      payload,
      `Intro\n\n${payload}\n\nOutro`,
      `- item ${payload}`,
      `> ${payload}`,
    ]) {
      const parsed = parseDocumentationMarkdown(source)
      expectAllowlisted(parsed)
      for (const node of elements(parsed)) expect(["a", "pre"]).not.toContain(node.tag)

      if (!/^!\[|onclick|&gt;/.test(payload))
        expect(text(parsed).replace(/\s+/g, "")).toContain(payload.replace(/\s+/g, ""))
    }
  })

test("attribute-carrying formatting tags stay literal text", () => {
  const parsed = parseDocumentationMarkdown('<b onclick="alert(1)">bold</b>')
  expect(elements(parsed).map((node) => node.tag)).toEqual(["p"])
  expect(text(parsed)).toBe('<b onclick="alert(1)">bold</b>')
})

test("links are limited to absolute http, https, and mailto targets", () => {
  for (const url of [
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    " javascript:alert(1)",
    "java\tscript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "//evil.example/x",
    "/logout",
    "file:///etc/passwd",
    "blob:https://evil.example/1",
  ]) {
    expect(safeDocumentationUrl(url)).toBeUndefined()
    const parsed = parseDocumentationMarkdown(`[click](${url}) and <${url}>`)
    expectAllowlisted(parsed)
    expect(elements(parsed).some((node) => node.tag === "a")).toBe(false)
    expect(text(parsed)).toContain("click")
  }
  const parsed = parseDocumentationMarkdown(
    '[docs](https://scala-lang.org/api "title"), <https://example.org/a?b=1> and [mail](mailto:a@example.org)',
  )
  expect(
    elements(parsed)
      .filter((node) => node.tag === "a")
      .map((node) => node.attributes),
  ).toEqual([
    { href: "https://scala-lang.org/api", rel: "noopener noreferrer", target: "_blank" },
    { href: "https://example.org/a?b=1", rel: "noopener noreferrer", target: "_blank" },
    { href: "mailto:a@example.org", rel: "noopener noreferrer", target: "_blank" },
  ])
})

test("legitimate Markdown survives", () => {
  const parsed = parseDocumentationMarkdown(
    [
      "```scala",
      "def map[B](f: A => B): List[B]",
      "```",
      "Builds a **new** list by applying `f` to *each* element, see __also__ `` a`b ``.",
      "Second line of the paragraph.",
      "",
      "## Parameters",
      "- `f`: the function, e.g. `_ * 2`",
      "- nested:",
      "  1. one",
      "  2. two",
      "",
      "> Note: ~~old~~ snake_case_name and 2 * 3 * 4 stay literal &lt;T&gt; &amp; \\*escaped\\*",
      "",
      "---",
      "<b>bold</b> <code>x < y</code> H<sub>2</sub>O",
    ].join("\n"),
  )
  expectAllowlisted(parsed)
  expect(html(parsed)).toBe(
    '<pre><code class="language-scala">def map[B](f: A => B): List[B]\n</code></pre>' +
      "<p>Builds a <strong>new</strong> list by applying <code>f</code> to <em>each</em> element, see <strong>also</strong> <code>a`b</code>.<br></br>Second line of the paragraph.</p>" +
      "<h2>Parameters</h2>" +
      "<ul><li><code>f</code>: the function, e.g. <code>_ * 2</code></li><li>nested:<ol><li>one</li><li>two</li></ol></li></ul>" +
      "<blockquote><p>Note: <del>old</del> snake_case_name and 2 * 3 * 4 stay literal <T> & *escaped*</p></blockquote>" +
      "<hr></hr>" +
      "<p><strong>bold</strong> <code>x < y</code> H<sub>2</sub>O</p>",
  )
})

test("Metals hover output renders a signature block followed by prose", () => {
  const parsed = parseDocumentationMarkdown(
    "```scala\nenum Greeting\n```\nSupported **greetings**.",
  )
  expect(html(parsed)).toBe(
    '<pre><code class="language-scala">enum Greeting\n</code></pre><p>Supported <strong>greetings</strong>.</p>',
  )
})

test("unterminated and pathological input stays linear and literal", () => {
  expect(text(parseDocumentationMarkdown("**open `code and [link](x"))).toBe(
    "**open `code and [link](x",
  )
  const started = performance.now()
  for (const source of [
    "*a ".repeat(40_000),
    "[".repeat(60_000),
    "`a ``b ".repeat(20_000),
    "<b>".repeat(40_000),
    "> ".repeat(50_000),
    "- ".repeat(50_000),
    "\n\n- a\n\n".repeat(20_000),
    "&#".repeat(60_000),
    "x".repeat(300_000),
  ])
    expectAllowlisted(parseDocumentationMarkdown(source))
  expect(performance.now() - started).toBeLessThan(5000)
})
