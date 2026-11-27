import { expect, test } from "bun:test"
import { CompletionContext } from "@codemirror/autocomplete"
import { foldable, getIndentation, syntaxTree } from "@codemirror/language"
import { EditorState } from "@codemirror/state"
import { TreeFragment } from "@lezer/common"
import { highlightTree, tagHighlighter, tags } from "@lezer/highlight"
import { scala, scalaCompletionSource, scalaLanguage } from "../../dist/index.js"

function ranges(source: string, name: string) {
  const result: string[] = []
  scalaLanguage.parser.parse(source).iterate({
    enter(node) {
      if (node.name === name) result.push(source.slice(node.from, node.to))
    },
  })
  return result
}

test("definition and modifier highlights survive their child tokens", () => {
  const source = "final class Foo\ndef bar = 1\ntype Baz = Int"
  const spans: Record<string, string> = {}
  highlightTree(
    scalaLanguage.parser.parse(source),
    tagHighlighter([
      { tag: tags.definition(tags.className), class: "class" },
      { tag: tags.definition(tags.function(tags.variableName)), class: "function" },
      { tag: tags.definition(tags.typeName), class: "type" },
      { tag: tags.modifier, class: "modifier" },
      { tag: tags.variableName, class: "variable" },
    ]),
    (from, to, style) => {
      spans[source.slice(from, to)] = style
    },
  )
  expect(spans).toMatchObject({ Foo: "class", bar: "function", Baz: "type", final: "modifier" })
})

test.each(["<:<", "<->", ">:>"])("keeps symbolic name %s whole", (name) => {
  const source = `def ${name}(x: Int) = x`
  expect(ranges(source, "DefinitionName")).toEqual([name])
  expect(scalaLanguage.parser.parse(source).toString()).not.toContain("⚠")
})

test("extra triple-string quotes belong to the same literal", () => {
  const source = 'object X { val x = """a"""" }\nval y = 1'
  expect(ranges(source, "StringLiteral")).toEqual(['"""a""""'])
  expect(ranges(source, "ValueDefinition")).toHaveLength(2)
  expect(scalaLanguage.parser.parse(source).toString()).not.toContain("⚠")
})

test("adjacent doc and block comments remain distinct", () => {
  const source = "/** a *//* b */val x = 1"
  expect(ranges(source, "DocComment")).toEqual(["/** a */"])
  expect(ranges(source, "BlockComment")).toEqual(["/* b */"])
})

test("nested braces restore layout within a parenthesized argument", () => {
  const source = "call(\n  {\n    def answer =\n      42\n    val other = 1\n  }\n)"
  expect(ranges(source, "DefDefinition")).toEqual(["def answer =\n      42\n"])
  expect(ranges(source, "IndentedRegion")).toEqual(["\n      42\n"])
})

test.each(["if (cond)", "while (cond)", "for (i <- xs)"])(
  "indents and folds %s bodies",
  (header) => {
    const blank = EditorState.create({ doc: `${header}\n\n`, extensions: [scala()] })
    expect(getIndentation(blank, blank.doc.line(2).from)).toBe(2)
    const state = EditorState.create({
      doc: `${header}\n  work()\n  more()\n`,
      extensions: [scala()],
    })
    const first = state.doc.line(1)
    expect(foldable(state, first.from, first.to)).toEqual({
      from: first.to,
      to: state.doc.line(3).to,
    })
  },
)

test.each(["// de", "/** de", "/* de", 'val x = "de', 'val x = """de'])(
  "suppresses completion in %s",
  (doc) => {
    const state = EditorState.create({ doc, extensions: [scala()] })
    expect(scalaCompletionSource(new CompletionContext(state, doc.length, true))).toBeNull()
  },
)

test("unfinished interpolation recovers before unrelated definitions", () => {
  const doc = 'val x = s"${oops\nval after = 1\nval last = 2'
  expect(ranges(doc, "StringLiteral")).toEqual(['"${oops'])
  expect(ranges(doc, "ValueDefinition")).toHaveLength(3)
  const state = EditorState.create({ doc, extensions: [scala()] })
  expect(foldable(state, 0, state.doc.line(1).to)).toBeNull()
})

test("legal multiline interpolations remain intact", () => {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: Scala interpolation fixture
  const literal = '"${\n  val x = "inner"\n  x\n}"'
  expect(ranges(`val x = s${literal}\nval next = 1`, "InterpolatedString")).toEqual([literal])
})

test("long trivia runs stay attached and require only linear lookahead", () => {
  // Input access counts measure scaling without timing noise.
  for (const tail of ["  42\nval next = 1", "val next = 1", ""]) {
    const source = `def f =\n${"  // comment\n".repeat(3200)}${tail}`
    let reads = 0
    const tree = scalaLanguage.parser.parse({
      length: source.length,
      lineChunks: false,
      chunk(from) {
        reads++
        return source.slice(from, from + 128)
      },
      read(from, to) {
        reads++
        return source.slice(from, to)
      },
    })
    expect(reads).toBeLessThan(source.length * 2)
    if (tail.startsWith("  ")) {
      const definition = tree.topNode
        .getChild("StatementList")
        ?.getChild("TopStatement")
        ?.getChild("Definition")
      expect(definition?.to).toBe(source.indexOf("val next"))
    }
  }
})

test("comment lookahead stays correct after incremental edits", () => {
  const state = EditorState.create({
    doc: "def f =\n  // comment\n  42\nval next = 1",
    extensions: [scala()],
  })
  const changed = state.update({
    changes: { from: state.doc.toString().indexOf("  42"), insert: "\n" },
  }).state
  expect(syntaxTree(changed).toString()).toBe(
    scalaLanguage.parser.parse(changed.doc.toString()).toString(),
  )
})

test("paren-form control bodies work inside braces and definitions", () => {
  for (const header of ["if (cond)", "while (cond)", "for (i <- xs)"]) {
    const doc = `def f = {\n  ${header}\n    work()\n    more()\n}\n`
    const state = EditorState.create({ doc, extensions: [scala()] })
    const line = state.doc.line(2)
    expect(foldable(state, line.from, line.to)).toEqual({ from: line.to, to: state.doc.line(4).to })
    expect(scalaLanguage.parser.parse(doc).toString()).not.toContain("⚠")
  }
  const state = EditorState.create({ doc: "val x = if (cond)\n\n", extensions: [scala()] })
  expect(getIndentation(state, state.doc.line(2).from)).toBe(2)
})

test("calls inside control bodies do not make continuations foldable", () => {
  for (const doc of [
    "if (cond) work()\n  .next()\n",
    "def f = {\n  val x = work()\n    .next()\n}\n",
  ]) {
    const state = EditorState.create({ doc, extensions: [scala()] })
    const line = state.doc.line(doc.startsWith("def") ? 2 : 1)
    expect(foldable(state, line.from, line.to)).toBeNull()
  }
})

test("call-ending definitions keep equally indented siblings outside their body", () => {
  for (const keyword of ["def", "val"]) {
    const source = `object X {\n  ${keyword} a = foo()\n  ${keyword} b = 1\n}\n`
    const name = keyword === "def" ? "DefDefinition" : "ValueDefinition"
    expect(ranges(source, name)).toEqual([`${keyword} a = foo()`, `${keyword} b = 1`])
    expect(ranges(source, "IndentedRegion")).toEqual([])
  }
})

test.each(["<=>", "==>", "=>+", "?=>+", "=>>+"])("preserves the complete operator %s", (name) => {
  const source = `def ${name}(x: Int) = x`
  expect(ranges(source, "DefinitionName")).toEqual([name])
  expect(scalaLanguage.parser.parse(source).toString()).not.toContain("⚠")
})

// biome-ignore lint/suspicious/noTemplateCurlyInString: Scala interpolation fixtures
test.each(['"$${"', '"""$${"""', '"""$$$${"""', '"""$$${1}"""'])(
  "handles escaped dollars in %s",
  (literal) => {
    const source = `val text = s${literal}\nval after = 1\n`
    expect(ranges(source, "InterpolatedString")).toEqual([literal])
    expect(ranges(source, "ValueDefinition")).toHaveLength(2)
  },
)

test.each(["def f =", "if (cond)", "while (cond)", "for (n <- xs)"])(
  "comments preserve indentation and folding after %s",
  (header) => {
    for (const comment of ["// reason", "/* reason */  ", "/** reason *//* another */"]) {
      const blank = EditorState.create({ doc: `${header} ${comment}\n\n`, extensions: [scala()] })
      expect(getIndentation(blank, blank.doc.line(2).from)).toBe(2)
      const full = EditorState.create({
        doc: `${header} ${comment}\n  work()\n  more()\n`,
        extensions: [scala()],
      })
      expect(foldable(full, 0, full.doc.line(1).to)).toEqual({
        from: full.doc.line(1).to,
        to: full.doc.line(3).to,
      })
    }
  },
)

test("repeated unfinished interpolations require linear input work", () => {
  const source = 'val x = s"${oops\n'.repeat(8000)
  let reads = 0
  let copied = 0
  const tree = scalaLanguage.parser.parse({
    length: source.length,
    lineChunks: false,
    chunk(from) {
      reads++
      return source.slice(from, from + 128)
    },
    read(from, to) {
      reads++
      copied += to - from
      return source.slice(from, to)
    },
  })
  expect(reads).toBeLessThan(source.length * 2)
  expect(copied).toBeLessThan(source.length * 100)
  let definitions = 0
  tree.iterate({
    enter(node) {
      if (node.name === "ValueDefinition") definitions++
    },
  })
  expect(definitions).toBe(8000)
})

test("deeply nested valid interpolations remain a single literal", () => {
  const source = `val x = ${'s"${'.repeat(2000)}1${'}"'.repeat(2000)}\nval next = 1\n`
  expect(ranges(source, "StringLiteral")).toEqual([
    source.slice(source.indexOf('"'), source.indexOf("\n")),
  ])
  expect(ranges(source, "ValueDefinition")).toHaveLength(2)
})

test("failed-string memoization does not survive an incremental repair", () => {
  const source = `${"val prefix = 1\n".repeat(100)}${'val x = s"${oops\n'.repeat(100)}`
  const original = scalaLanguage.parser.parse(source)
  for (const at of [source.indexOf("oops") + 4, source.length]) {
    const insert = '}"\n'
    const repaired = source.slice(0, at) + insert + source.slice(at)
    const fragments = TreeFragment.applyChanges(
      TreeFragment.addTree(original),
      [{ fromA: at, toA: at, fromB: at, toB: at + insert.length }],
      0,
    )
    expect(scalaLanguage.parser.parse(repaired, fragments).toString()).toBe(
      scalaLanguage.parser.parse(repaired).toString(),
    )
  }
})

test("nested and commented control headers retain layout inside braces", () => {
  const source =
    "def f = {\n  if /* reason */ ((predicate())) // reason\n    work()\n    more()\n  val after = 1\n}\n"
  const state = EditorState.create({ doc: source, extensions: [scala()] })
  const line = state.doc.line(2)
  expect(foldable(state, line.from, line.to)).toEqual({ from: line.to, to: state.doc.line(4).to })
  expect(ranges(source, "ValueDefinition")).toEqual(["val after = 1"])
})
