import { describe, expect, test } from "bun:test"
import { type ChangedRange, Tree, TreeFragment } from "@lezer/common"
import { highlightTree, tagHighlighter, tags } from "@lezer/highlight"
import { scalaLanguage } from "../../dist/index.js"

function parseWithoutRecovery(source: string) {
  const tree = scalaLanguage.parser.parse(source)
  const errors: Array<{ from: number; to: number }> = []
  const cursor = tree.cursor()
  do {
    if (cursor.type.isError) errors.push({ from: cursor.from, to: cursor.to })
  } while (cursor.next())
  expect(errors).toEqual([])
  return tree
}

function nodeRange(tree: Tree, name: string) {
  let range: { from: number; to: number } | undefined
  tree.iterate({
    enter(node) {
      if (!range && node.name === name) range = { from: node.from, to: node.to }
    },
  })
  return range
}

function nodeRanges(tree: Tree, name: string) {
  const ranges: Array<{ from: number; to: number }> = []
  tree.iterate({
    enter(node) {
      if (node.name === name) ranges.push({ from: node.from, to: node.to })
    },
  })
  return ranges
}

function recoveryCount(source: string) {
  const tree = scalaLanguage.parser.parse(source)
  let count = 0
  const cursor = tree.cursor()
  do {
    if (cursor.type.isError) count += 1
  } while (cursor.next())
  return count
}

describe("parser regressions", () => {
  test("keeps significant-indentation bodies inside their owner", () => {
    const tree = parseWithoutRecovery("enum Color:\n  case Red\n  case Blue\n")
    const cursor = tree.cursor()
    while (cursor.name !== "EnumCaseDefinition" && cursor.next()) {}

    const ancestors: string[] = []
    while (cursor.parent()) ancestors.push(cursor.name)
    expect(ancestors).toContain("IndentedRegion")
    expect(ancestors).toContain("EnumDefinition")
  })

  test("accepts single-character symbolic definition names", () => {
    parseWithoutRecovery("def + = 1\ndef ! = true\ndef * = 2\ndef & = 3\n")
  })

  test("terminates triple-quoted strings after a backslash", () => {
    const source = 'val text = """a\\"""\nval after = 1\n'
    const tree = parseWithoutRecovery(source)
    expect(nodeRange(tree, "StringLiteral")).toEqual({
      from: source.indexOf('"""'),
      to: source.indexOf("\n"),
    })
  })

  test("tracks nested braces inside interpolations", () => {
    const source = 'val text = s"$' + '{ { 1 }; "inner" }"\nval after = 1\n'
    const tree = parseWithoutRecovery(source)
    expect(nodeRange(tree, "InterpolatedString")).toEqual({
      from: source.indexOf('"'),
      to: source.indexOf("\n"),
    })
  })

  test("ignores interpolation-looking text in plain triple-quoted strings", () => {
    const source = 'val text = """${notInterpolation"""\nval after = 1\n'
    const tree = parseWithoutRecovery(source)
    expect(nodeRanges(tree, "StringLiteral")).toEqual([
      { from: source.indexOf('"""'), to: source.indexOf("\n") },
    ])
    expect(nodeRanges(tree, "ValueDefinition")).toHaveLength(2)
  })

  test("ignores braces inside interpolation strings and comments", () => {
    parseWithoutRecovery('val text = s"$' + '{ "}" + "{" /* } */ }"\nval after = 1\n')
  })

  test("keeps bodies attached across blank and comment-only lines", () => {
    for (const source of [
      "class BlankLine:\n\n  val member = 1\n",
      "class CommentLine:\n  // explanation\n  val member = 1\n",
    ]) {
      const tree = parseWithoutRecovery(source)
      const member = nodeRanges(tree, "ValueDefinition")[0]
      expect(member).toBeDefined()
      const classRange = nodeRange(tree, "ClassDefinition")
      expect(classRange?.to).toBe(source.length)
    }
  })

  test("tracks significant-indentation blocks nested inside braces", () => {
    for (const source of [
      'def run = {\n  if true then\n    println("yes")\n}\n',
      'def run = {\n  if true then\n    /* } inside a comment */ println("yes")\n}\n',
    ]) {
      const tree = parseWithoutRecovery(source)
      expect(nodeRanges(tree, "IndentedRegion")).toHaveLength(1)
      expect(nodeRange(tree, "IfExpression")?.to).toBe(source.indexOf("\n}") + 1)
    }
  })

  test("recognizes current Scala 3 soft modifiers", () => {
    parseWithoutRecovery(
      "into trait Modifier:\n  tracked val member: Int\nerased val value: Int = 1\n",
    )
  })

  test("does not hide a missing separator between definitions", () => {
    for (const source of [
      "val x = 1 val y = 2\n",
      "def x = 1 def y = 2\n",
      "class A class B\n",
      "type A = Int type B = String\n",
      'given Int = 1 given String = "value"\n',
    ]) {
      expect(recoveryCount(source)).toBeGreaterThan(0)
    }
  })

  test("accepts operator-assignment definition names", () => {
    parseWithoutRecovery(
      "def ==(value: Any): Boolean = true\ndef !=(value: Any): Boolean = true\ndef +=(value: Int): Unit = ()\n",
    )
  })

  test("retains end markers after nested indentation regions", () => {
    const tree = parseWithoutRecovery("class Outer:\n  def answer =\n    42\nend Outer\n")
    expect(nodeRange(tree, "EndMarker")).toBeDefined()
  })

  test("retains symbolic end markers", () => {
    const tree = parseWithoutRecovery("def +(value: Int) =\n  value\nend +\n")
    expect(nodeRange(tree, "EndMarker")).toBeDefined()
  })
})

const parser = scalaLanguage.parser
// Interpolation fixtures are built from pieces so they are not template-like.
const interpolation = "$" + "{"

function names(source: string, owner?: string) {
  const result: string[] = []
  parser.parse(source).iterate({
    enter(node) {
      if (node.name !== "DefinitionName") return
      if (owner && node.node.parent?.name !== owner) return
      result.push(source.slice(node.from, node.to))
    },
  })
  return result
}

function texts(source: string, name: string) {
  return nodeRanges(parser.parse(source), name).map(({ from, to }) => source.slice(from, to))
}

/** Text of every highlighted span with its class, in document order. */
function highlights(source: string) {
  const spans: Array<[string, string]> = []
  highlightTree(
    parser.parse(source),
    tagHighlighter([
      { tag: tags.modifier, class: "modifier" },
      { tag: tags.keyword, class: "keyword" },
      { tag: tags.definition(tags.variableName), class: "definition" },
      { tag: tags.variableName, class: "variable" },
      { tag: tags.typeName, class: "type" },
      { tag: tags.operator, class: "operator" },
    ]),
    (from, to, style) => {
      spans.push([source.slice(from, to), style])
    },
  )
  return spans
}

function styleOf(source: string, word: string, occurrence = 0) {
  return highlights(source).filter(([text]) => text === word)[occurrence]?.[1]
}

function reparse(previous: Tree, next: string, change: ChangedRange) {
  return parser.parse(next, TreeFragment.applyChanges(TreeFragment.addTree(previous), [change]))
}

function member(index: number) {
  return `  def m${index}(x: Int): Int =\n    val y = x + ${index}\n    y * 2\n`
}

function bigObject(count: number) {
  return `object Big:\n${Array.from({ length: count }, (_, index) => member(index)).join("")}end Big\n`
}

/** Total length of subtrees of `next` that are shared, unchanged, with `previous`. */
function sharedLength(previous: Tree, next: Tree) {
  const old = new Set<unknown>()
  const collect = (tree: Tree) => {
    old.add(tree)
    for (const child of tree.children) if (child instanceof Tree) collect(child)
    for (const child of tree.children) if (!(child instanceof Tree)) old.add(child)
  }
  collect(previous)
  let shared = 0
  const walk = (tree: Tree) => {
    tree.children.forEach((child) => {
      if (old.has(child)) shared += child.length
      else if (child instanceof Tree) walk(child)
    })
  }
  walk(next)
  return shared
}

describe("third review: incremental parsing", () => {
  test("an edit inside one member reparses to the same tree as a fresh parse", () => {
    const source = bigObject(80)
    const at = source.indexOf("m30(") + 2
    const next = `${source.slice(0, at)}z${source.slice(at)}`
    const incremental = reparse(parser.parse(source), next, {
      fromA: at,
      toA: at,
      fromB: at,
      toB: at + 1,
    })
    expect(incremental.toString()).toBe(parser.parse(next).toString())
  })

  test("random edits reparse to the same trees as fresh parses", () => {
    const base =
      `package demo\nimport a.{b as c}\n${bigObject(20)}class C(using x: Int) derives Eq {\n` +
      `${member(1)}  if (x)\n    y\n  else z\n}\nextension (s: String)\n  def g = s\n` +
      `def h =\n  x match\n    case 1 => '{'\n    case _ => s"${interpolation}y}"\n`
    const inserts = ["\n", "  ", "(", ")", "{", "}", "[", "=", ":", "x", "def ", "end ", '"', "'"]
    const typed = ["\n  def typed(a: Int) =\n    a + 1", "\n    println(y)", `s"${interpolation}`]
    let seed = 7
    const random = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed / 0x7fffffff
    }
    const previous = parser.parse(base)
    for (let step = 0; step < 200; step++) {
      const at = Math.floor(random() * base.length)
      const remove = random() < 0.3 ? 1 + Math.floor(random() * 4) : 0
      const insert = remove ? "" : (inserts[Math.floor(random() * inserts.length)] ?? "")
      const next = base.slice(0, at) + insert + base.slice(at + remove)
      const change = { fromA: at, toA: at + remove, fromB: at, toB: at + insert.length }
      expect(reparse(previous, next, change).toString()).toBe(parser.parse(next).toString())
    }

    for (const text of typed) {
      let doc = base
      let tree = previous
      const start = base.indexOf("  def m10(")
      for (let index = 0; index < text.length; index++) {
        const at = start + index
        doc = doc.slice(0, at) + text.charAt(index) + doc.slice(at)
        tree = reparse(tree, doc, { fromA: at, toA: at, fromB: at, toB: at + 1 })
        expect(tree.toString()).toBe(parser.parse(doc).toString())
      }
    }
  })

  test("incremental parses reuse most of an indentation-based body", () => {
    const source = bigObject(400)
    const at = source.indexOf("m200(") + 2
    const next = `${source.slice(0, at)}z${source.slice(at)}`
    const previous = parser.parse(source)
    const incremental = reparse(previous, next, { fromA: at, toA: at, fromB: at, toB: at + 1 })
    expect(sharedLength(previous, incremental)).toBeGreaterThan(next.length * 0.8)
  })
})

describe("third review: tokens", () => {
  test("brace and bracket character literals do not open quotes", () => {
    for (const source of [
      "val c = '{'\nval d = 1\n",
      "val c = '['\nval d = 1\n",
      "x match\n  case '{' => 1\n  case '[' => 2\nval z = 1\n",
    ]) {
      const tree = parseWithoutRecovery(source)
      expect(nodeRanges(tree, "BracedBlock")).toEqual([])
      expect(texts(source, "CharacterLiteral").length).toBeGreaterThan(0)
    }
    const quotes = parseWithoutRecovery("val q = '{ x }\nval t = '[T]\n")
    expect(nodeRanges(quotes, "BracedBlock")).toHaveLength(1)
    expect(nodeRanges(quotes, "BracketGroup")).toHaveLength(1)
  })

  test("an unfinished interpolation in braces stops at its own line", () => {
    const source = `object O {\n  val s = s"${interpolation}x\n  def g = 1\n}\nval z = 1\n`
    expect(texts(source, "StringLiteral")).toEqual([`"${interpolation}x`])
    expect(names(source, "DefDefinition")).toEqual(["g"])
    expect(texts(source, "ObjectDefinition")).toEqual([source.slice(0, source.indexOf("\nval z"))])
    for (const literal of [`"${interpolation}\n  x\n}"`, `"""${interpolation}\n  x\n}"""`]) {
      const valid = `val s = s${literal}\nval z = 1\n`
      parseWithoutRecovery(valid)
      expect(texts(valid, "InterpolatedString")).toEqual([literal])
    }
  })

  test("Unicode math and arrow symbols are operators, letters are identifiers", () => {
    expect(texts("val p = 1→2\n", "Operator")).toEqual(["→"])
    expect(texts("val q = a≤b\n", "Operator")).toEqual(["≤"])
    expect(texts("val q = a≤b\n", "Identifier")).toEqual(["q", "a", "b"])
    expect(names("val λ = 1\nval café = 2\ndef ≤(o: Int) = true\n")).toEqual(["λ", "café", "≤"])
  })
})

describe("third review: layout", () => {
  test("regions close through dedent at the end of the file", () => {
    let source = ""
    for (let depth = 0; depth < 40; depth++) source += `${"  ".repeat(depth)}if c then\n`
    source += `${"  ".repeat(40)}1\n\n`
    const tree = parseWithoutRecovery(source)
    expect(nodeRanges(tree, "IndentedRegion")).toHaveLength(40)
    parseWithoutRecovery(source.trimEnd())
    parseWithoutRecovery("def f =\n  1\n")
  })

  test("comment-only block comment lines do not close indentation regions", () => {
    for (const comment of ["/* col0 block */", "/** doc\n * more\n */"]) {
      const source = `object A:\n  def f =\n    1\n${comment}\n  def g = 2\nval z = 1\n`
      const tree = parseWithoutRecovery(source)
      expect(nodeRange(tree, "ObjectDefinition")?.to).toBe(source.indexOf("val z"))
      expect(names(source, "DefDefinition")).toEqual(["f", "g"])
    }
    const body = parseWithoutRecovery("def f =\n/* c */\n  1\n")
    expect(nodeRanges(body, "IndentedRegion")).toHaveLength(1)
  })

  test("deep delimiter nesting parses in linear time", () => {
    const source = "def f = g(\n  val x = 1\n".repeat(4000)
    const start = performance.now()
    parser.parse(source)
    expect(performance.now() - start).toBeLessThan(1500)
  })

  test("an unclosed parenthesis or bracket keeps later definitions", () => {
    const defs = Array.from({ length: 1000 }, (_, index) => member(index).replace(/^ {2}/gm, ""))
    for (const head of ["val x = foo(\n", "type T = List[\n", "@deprecated(\n"]) {
      const source = head + defs.join("")
      expect(names(source, "DefDefinition").length).toBeGreaterThanOrEqual(999)
      expect(recoveryCount(source)).toBeLessThan(5)
    }
    const indented = "object A:\n  def f = foo(1,\n  def g = 2\n  val h = 3\nval z = 1\n"
    const tree = parser.parse(indented)
    expect(names(indented, "DefDefinition")).toEqual(["f", "g"])
    expect(nodeRange(tree, "ObjectDefinition")?.to).toBe(indented.indexOf("val z"))
    expect(recoveryCount(indented)).toBe(1)

    parseWithoutRecovery(
      "class C(\n  val x: Int,\n  val y: Int\n)\nxs.map(x =>\n  val y = x\n  y)\n",
    )
  })
})

describe("third review: soft keywords and definitions", () => {
  test("extension definitions win over identifier readings", () => {
    for (const source of [
      "extension (x: Int)\n  def f = 1\nval z = 2\n",
      "object O:\n  extension (x: Int)\n    def f = 1\n  def g = 2\n",
      "object O {\n  extension (x: a.B)\n    def f = 1\n  def g = 2\n}\n",
    ]) {
      const tree = parseWithoutRecovery(source)
      const extension = nodeRange(tree, "ExtensionDefinition")
      expect(extension).toBeDefined()
      expect(source.slice(extension?.from, extension?.to)).toContain("def f = 1")
      expect(source.slice(extension?.from, extension?.to)).not.toContain("def g")
      expect(nodeRanges(tree, "IndentedRegion").some((r) => r.from === extension?.from)).toBe(false)
    }
    const oneLine = "extension (x: Int) def foo = 1\nval z = 1\n"
    parseWithoutRecovery(oneLine)
    expect(names(oneLine, "DefDefinition")).toEqual(["foo"])
    expect(texts(oneLine, "ExtensionDefinition")).toEqual(["extension (x: Int) def foo = 1"])
    expect(texts("val extension = 1\nextension.foo()\n", "ExtensionDefinition")).toEqual([])
  })

  test("end is an end marker only on its own line", () => {
    for (const source of [
      "val e = r.end max 3\n",
      "val n = end - start\n",
      "val k = span.end match\n  case 1 => 2\n",
      "def f =\n  1\nend - start\n",
    ]) {
      parseWithoutRecovery(source)
      expect(texts(source, "EndMarker")).toEqual([])
    }
    for (const [source, marker] of [
      ["def f =\n  1\nend f\n", "end f"],
      ["object A:\n  def f =\n    1\n  end f\nend A\n", "end A"],
      ["class A:\nend A\n", "end A"],
      ["if c then\n  a\nelse\n  b\nend if\n", "end if"],
      ["def f =\n  1\nend f // trailing\nval z = 1\n", "end f"],
    ] as const) {
      parseWithoutRecovery(source)
      expect(texts(source, "EndMarker")).toContain(marker)
    }
    expect(texts("object A:\n  def f =\n    1\n  end f\n", "EndMarker")).toEqual(["end f"])
  })

  test("soft keywords are highlighted where Scala gives them meaning", () => {
    expect(styleOf("def f(using x: Int) = 1\n", "using")).toBe("modifier")
    expect(styleOf("f(using ctx)\n", "using")).toBe("modifier")
    expect(styleOf("import a.b as c\n", "as")).toBe("modifier")
    expect(styleOf("import a.{b as c, d}\n", "as")).toBe("modifier")
    expect(styleOf("case class P(x: Int) derives Eq\n", "derives")).toBe("modifier")
    expect(styleOf("enum E derives Eq:\n  case A\n", "derives")).toBe("modifier")
    expect(styleOf("val x = inline if c then 1 else 2\n", "inline")).toBe("modifier")
    expect(styleOf("inline if c then\n  a\n", "inline")).toBe("modifier")
    expect(styleOf("def f(inline x: Int, erased y: E) = 1\n", "inline")).toBe("modifier")
    expect(styleOf("def f(inline x: Int, erased y: E) = 1\n", "erased")).toBe("modifier")
    expect(styleOf("class C(tracked val x: Int)\n", "tracked")).toBe("modifier")
  })

  test("soft keywords used as names stay names", () => {
    expect(styleOf("val as = 1\n", "as")).toBe("definition")
    expect(styleOf("val y = x.end\n", "end")).toBe("variable")
    expect(styleOf("def using = 2\n", "using")).not.toBe("modifier")
    expect(styleOf("val open = 3\nopen.close()\n", "open", 1)).toBe("variable")
    expect(styleOf("open class Q\n", "open")).toBe("modifier")

    expect(styleOf("x.as", "as")).toBe("variable")
    expect(styleOf("val b = using", "using")).toBe("variable")
    expect(styleOf("val c = derives", "derives")).toBe("variable")
  })

  test("val, var and given names are definitions; patterns are not", () => {
    const source =
      "val x = 1\nvar count: Int = 0\ngiven ord: Ordering[Int] = o\nval `odd name` = 2\n" +
      "val a, b = 1\nval (p, q) = pair\nval Some(r) = opt\nval h :: t = list\n" +
      "given Ord[Int] with\n  def compare = 0\ngiven Int = 1\n"
    parseWithoutRecovery(source)
    expect(names(source, "DefinitionContent")).toEqual(["x", "count", "ord", "`odd name`", "a"])
    expect(styleOf(source, "count")).toBe("definition")
    expect(styleOf(source, "ord")).toBe("definition")
    expect(styleOf(source, "Ord")).toBe("type")
  })
})

describe("deep delimiter regression", () => {
  test("highlights documents with more than a thousand nested delimiters", () => {
    const source = "{".repeat(1001) + "}".repeat(1001)
    const tree = scalaLanguage.parser.parse(source)
    expect(() => highlightTree(tree, tagHighlighter([]), () => {})).not.toThrow()
  })
})

/** Highlight classes per span text, in document order, with type and string classes. */
function classified(source: string) {
  const spans: Array<[string, string]> = []
  highlightTree(
    parser.parse(source),
    tagHighlighter([
      { tag: tags.definition(tags.className), class: "classDefinition" },
      { tag: tags.definition(tags.variableName), class: "definition" },
      { tag: tags.definition(tags.typeName), class: "typeDefinition" },
      { tag: tags.typeName, class: "type" },
      { tag: tags.modifier, class: "modifier" },
      { tag: tags.keyword, class: "keyword" },
      { tag: tags.variableName, class: "variable" },
      { tag: tags.annotation, class: "annotation" },
      { tag: tags.special(tags.string), class: "interpolation" },
      { tag: tags.string, class: "string" },
    ]),
    (from, to, style) => {
      spans.push([source.slice(from, to), style])
    },
  )
  return spans
}

function classOf(source: string, word: string, occurrence = 0) {
  return classified(source).filter(([text]) => text === word)[occurrence]?.[1]
}

describe("fourth round: enum cases", () => {
  test("enum case names are class definitions in indented and braced enums", () => {
    const source =
      "enum Color:\n  case Red, Green, Blue\n  case Mix(a: Color, b: Color) extends Color\n" +
      "  case Gray extends Color\n  def f = this match\n    case Red => 1\n    case _ => 2\n" +
      "enum E { case A, B; case C(x: Int) }\n"
    parseWithoutRecovery(source)
    expect(names(source, "EnumCaseDefinition")).toEqual([
      "Red",
      "Green",
      "Blue",
      "Mix",
      "Gray",
      "A",
      "B",
      "C",
    ])
    for (const name of ["Red", "Mix", "Gray", "A", "C"]) {
      expect(classOf(source, name)).toBe("classDefinition")
    }

    expect(classOf(source, "Red", 1)).toBe("type")
    expect(texts(source, "CaseClause")).toEqual(["case Red => 1", "case _ => 2"])
  })

  test("match and catch cases never define names", () => {
    for (const source of [
      "x match\n  case Red => 1\n  case Blue => 2\n",
      "try f()\ncatch\n  case Red => 1\n",
      "val g = { case Red => 1 }\n",
      "class Red:\n  def f = x match\n    case Red => 1\n",
    ]) {
      parseWithoutRecovery(source)
      expect(texts(source, "EnumCaseDefinition")).toEqual([])
    }
  })
})

describe("fourth round: inline match", () => {
  test("inline before a match scrutinee is a modifier", () => {
    expect(classOf("inline x match\n  case 1 => 2\n", "inline")).toBe("modifier")
    expect(classOf("def f(x: Int) = inline x match\n  case 1 => 2\n", "inline")).toBe("modifier")
    expect(
      classOf(
        "transparent inline def g(x: Any) =\n  inline (x) match\n    case _ => 1\n",
        "inline",
        1,
      ),
    ).toBe("modifier")
    expect(classOf("val q = inline xs.head match { case 1 => 2 }\n", "inline")).toBe("modifier")
    parseWithoutRecovery("def g =\n  inline (x) match\n    case 1 => 2\n")
  })

  test("inline as a name and as a definition modifier are unchanged", () => {
    const names = "val inline = 1\ninline + 2\n"
    parseWithoutRecovery(names)
    expect(classOf(names, "inline")).toBe("definition")
    expect(classOf(names, "inline", 1)).toBe("variable")
    const body = "class A:\n  inline given x: Int = 1\n  inline val y = 2\n  inline def z = 3\n"
    parseWithoutRecovery(body)
    for (const occurrence of [0, 1, 2]) expect(classOf(body, "inline", occurrence)).toBe("modifier")
    expect(texts(body, "GivenDefinition")).toHaveLength(1)
    expect(texts(body, "DefDefinition")).toHaveLength(1)
  })
})

describe("fourth round: type positions", () => {
  function typeNames(source: string) {
    parseWithoutRecovery(source)
    return classified(source)
      .filter(([, style]) => style === "type")
      .map(([text]) => text)
  }

  test("constructor arguments end the type position opened by new", () => {
    expect(typeNames("val b = new Foo(1).bar(arr(0))\n")).toEqual(["Foo"])
    expect(typeNames("val c = new Foo[Int](1).bar\n")).toEqual(["Foo", "Int"])
    expect(typeNames("class C extends Base(x) with Logging\n")).toEqual(["Base", "Logging"])
  })

  test("names after colons, in brackets, and after template keywords are types", () => {
    expect(typeNames("def f(x: Int, xs: List[String]): Map[K, V] = g(x)\n")).toEqual([
      "Int",
      "List",
      "String",
      "Map",
      "K",
      "V",
    ])
    expect(
      typeNames(
        "class A[T <: B](p: P) extends Base(arg) with Mixin derives Eq, Show:\n  def x = 1\n",
      ),
    ).toEqual(["T", "B", "P", "Base", "Mixin", "Eq", "Show"])
    expect(typeNames("val v = new Foo[Int](n)\ntype T = Option[U]\nopaque type O = Int\n")).toEqual(
      ["Foo", "Int", "Option", "U", "Int"],
    )
    expect(
      typeNames(
        "given ord: Ordering[Int] = o\ndef g(using ctx: Context): Unit = ()\nval h: Int => Int = f\n",
      ),
    ).toEqual(["Ordering", "Int", "Context", "Unit", "Int", "Int"])
    expect(typeNames("val y = x.asInstanceOf[Seq[Int]]\nval z = (w: Long)\n")).toEqual([
      "Seq",
      "Int",
      "Long",
    ])
  })

  test("expression roles preserve bound variables and distinguish uppercase references", () => {
    const source =
      "val a = arr(0)\nval b = f[Int](a, c)\nprivate[this] val d = 1\nfoo(new A, b)\n" +
      "xs.map: x =>\n  x + 1\nxs.foreach: (k, v) =>\n  k\nval l = (y: Int) => y\n" +
      "given Ord[Int] with\n  def compare = 0\n"
    expect(typeNames(source)).toEqual(["Int", "A", "Int", "Ord", "Int"])
    for (const word of ["arr", "a", "c", "b", "x", "k", "v", "y"]) {
      expect(classOf(source, word)).not.toBe("type")
    }
    expect(classOf(source, "Ord")).toBe("type")
    expect(classOf(source, "this")).toBe("keyword")
  })

  test("case patterns end their type at the arrow or guard", () => {
    const source =
      "x match\n  case e: Exception => handle(e)\n  case s: String if s.nonEmpty => s\n" +
      "  case (n: Int, m) => m\ntry run() catch case t: Throwable => recover(t)\n"
    expect(typeNames(source)).toEqual(["Exception", "String", "Int", "Throwable"])
  })

  test("bound names in type groups and annotations are not types", () => {
    expect(typeNames("val q: (name: String, age: Int) => Boolean = p\n")).toEqual([
      "String",
      "Int",
      "Boolean",
    ])
    expect(typeNames("val r = (x: @unchecked) match\n  case 1 => 2\n")).toEqual([])
    expect(classOf("val r = (x: @unchecked)\n", "unchecked")).toBe("variable")
  })

  test("definition names keep their own highlighting", () => {
    const source = "class Foo[T](x: T)\ndef bar[U](u: U): U = u\ntype Baz = Int\nval q: Int = 1\n"
    parseWithoutRecovery(source)
    expect(classOf(source, "Foo")).toBe("classDefinition")
    expect(classOf(source, "q")).toBe("definition")
    expect(typeNames(source)).toEqual(["T", "T", "U", "U", "U", "Int", "Int"])
  })

  test("type positions do not change incremental results", () => {
    const base = `${bigObject(10)}def f(x: Map[String, Int]): Option[Int] =\n  x.get("a")\n`
    const previous = parser.parse(base)
    for (const insert of [":", "[", "]", "(", ")", " extends ", " new ", "=", ","]) {
      for (let at = base.indexOf("def f"); at < base.length; at += 7) {
        const next = base.slice(0, at) + insert + base.slice(at)
        const change = { fromA: at, toA: at, fromB: at, toB: at + insert.length }
        expect(reparse(previous, next, change).toString()).toBe(parser.parse(next).toString())
      }
    }
  })
})

describe("fourth round: string interpolation", () => {
  test("interpolations are separate nodes with their own highlighting", () => {
    const source = `val s = s"Hello $name and ${interpolation}a + b} $$ x"\nval t = "plain $x"\n`
    const tree = parseWithoutRecovery(source)
    expect(texts(source, "InterpolatedString")).toEqual([
      `"Hello $name and ${interpolation}a + b} $$ x"`,
    ])
    expect(texts(source, "Interpolation")).toEqual(["$name", `${interpolation}a + b}`])
    expect(texts(source, "StringLiteral")).toEqual(['"plain $x"'])
    expect(nodeRanges(tree, "InterpolationName")).toHaveLength(1)
    const spans = classified(source)
    expect(spans).toContainEqual(["$", "interpolation"])
    expect(spans).toContainEqual(["name", "variable"])
    expect(spans).toContainEqual(["{", "interpolation"])
    expect(spans).toContainEqual(["}", "interpolation"])
    expect(spans).toContainEqual(["a", "variable"])
    expect(spans).toContainEqual(['"Hello ', "string"])
    expect(spans).toContainEqual([' $$ x"', "string"])
  })

  test("names stop at a dollar and strings nest inside interpolations", () => {
    const source = `val s = f"$a$b ${interpolation}"}" + s"${interpolation}n}"} done"\n`
    parseWithoutRecovery(source)
    expect(texts(source, "InterpolationName")).toEqual(["a", "b"])
    expect(texts(source, "InterpolatedString")).toHaveLength(2)
    expect(texts(source, "StringLiteral")).toEqual(['"}"'])
  })

  test("triple-quoted interpolations keep layout out of the string", () => {
    const source = `val s = s"""a\n  def x = 1\n  ${interpolation}\n    val y = 2\n    y\n  } b"""\nval z = 1\n`
    const tree = parseWithoutRecovery(source)
    expect(nodeRanges(tree, "IndentedRegion")).toEqual([])
    expect(names(source)).toEqual(["s", "y", "z"])
    expect(texts(source, "InterpolatedString")).toEqual([
      source.slice(source.indexOf('"""'), source.indexOf("\nval z")),
    ])
  })

  test("prefixed strings without interpolations and raw escapes", () => {
    const source = 'val r = raw"\\d+\\"" + s"" + s"""x""""\nval z = 1\n'
    parseWithoutRecovery(source)
    expect(texts(source, "InterpolatedString")).toEqual(['"\\d+\\""', '""', '"""x""""'])
    expect(texts(source, "Interpolation")).toEqual([])
  })

  test("deep nesting falls back to a single literal", () => {
    const nested = (depth: number) =>
      `val x = ${`s"${interpolation}`.repeat(depth)}1${'}"'.repeat(depth)}\nval next = 1\n`
    expect(texts(nested(10), "InterpolatedString")).toHaveLength(10)
    expect(texts(nested(40), "InterpolatedString")).toEqual([])
    expect(texts(nested(40), "StringLiteral")).toHaveLength(1)
    parseWithoutRecovery(nested(10))
    parseWithoutRecovery(nested(40))
  })

  test("completing or breaking a string reparses like a fresh parse", () => {
    const base = `object O:\n  val s = s"a ${interpolation}x} b"\n  def f = 1\n`
    const previous = parser.parse(base)
    for (let at = base.indexOf('s"'); at < base.indexOf("\n  def"); at++) {
      for (const insert of ['"', "}", "{", "$", "\n"]) {
        const next = base.slice(0, at) + insert + base.slice(at)
        const change = { fromA: at, toA: at, fromB: at, toB: at + 1 }
        expect(reparse(previous, next, change).toString()).toBe(parser.parse(next).toString())
      }
      const removed = base.slice(0, at) + base.slice(at + 1)
      const change = { fromA: at, toA: at + 1, fromB: at, toB: at }
      expect(reparse(previous, removed, change).toString()).toBe(parser.parse(removed).toString())
    }
  })
})

describe("fourth round: unclosed group recovery", () => {
  test("parameter modifiers at the opening line's indentation do not break the group", () => {
    for (const source of [
      "class C(\nval x: Int)\n",
      "class C(\nprivate val x: Int,\nvar y: Int\n)\n",
      "case class P(\nprotected[this] val a: Int,\noverride val b: Int\n)\n",
      "def f(\nusing ctx: Ctx)\n",
      "def g(\ninline x: Int) = x\n",
    ]) {
      parseWithoutRecovery(source)
    }
  })

  test("definitions after modifiers still close an unfinished group", () => {
    for (const head of ["val x = foo(\n", "type T = List[\n"]) {
      const source = `${head}private def g = 1\noverride def h = 2\nfinal case class K()\nval z = 3\n`

      for (const group of [
        ...texts(source, "ParenthesizedExpression"),
        ...texts(source, "BracketGroup"),
      ])
        expect(group).not.toContain("private")
      expect(names(source, "DefDefinition")).toEqual(["h"])
      expect(names(source, "ClassDefinition")).toEqual(["K"])
      expect(recoveryCount(source)).toBeLessThan(3)
    }
  })
})
