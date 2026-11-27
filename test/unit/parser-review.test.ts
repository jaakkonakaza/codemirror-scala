import { expect, test } from "bun:test"
import { TreeFragment } from "@lezer/common"
import { scalaLanguage } from "../../dist/index.js"
import { expressionNames } from "../../src/tokens"

function roles(source: string) {
  const result: Record<string, string[]> = {}
  scalaLanguage.parser.parse(source).iterate({
    enter(node) {
      expect(node.type.isError).toBe(false)
      if (["CallName", "MemberName", "TypeName"].includes(node.name)) {
        const entries = result[node.name] ?? []
        entries.push(source.slice(node.from, node.to))
        result[node.name] = entries
      }
    },
  })
  return result
}

test("colon lambda headers keep their parameters and multiline bodies in expression mode", () => {
  for (const source of [
    "xs.map: x =>\n  x + helper(x)\n",
    "xs.map: (x: Int) =>\n  x + helper(x)\n",
    "map: x =>\n  x + helper(x)\n",
    "map: (x: Int) =>\n  x + helper(x)\n",
    "xs.map: x /* nested /* c */ */ =>\n  x + helper(x)\n",
    "xs.map: (x: Int) /* c */ =>\n  x + helper(x)\n",
    "xs.map[Int]: x =>\n  x + helper(x)\n",
  ]) {
    const result = roles(source)
    expect(result.CallName).toEqual(["map", "helper"])
    expect(result.TypeName ?? []).toEqual(source.includes("Int") ? ["Int"] : [])
  }
  expect(roles("val f: Input => Output = identity\n").TypeName).toEqual(["Input", "Output"])
  expect(roles("def f(x: input => output): result = body\n").TypeName).toEqual([
    "input",
    "output",
    "result",
  ])
  expect(roles("val f: input => output = body\n").TypeName).toEqual(["input", "output"])
  expect(roles("val x = obj.member: Value\n").MemberName).toEqual(["member"])
})

test("call lookahead skips comments without interpreting their brackets as type arguments", () => {
  for (const source of [
    "transform /* note */ (value)\n",
    "transform[String /* ] */](value)\n",
    "transform[String /* nested /* ] */ comment */] /* note */ (value)\n",
    'transform["]"](value)\n',
    "transform[`name]with]brackets`](value)\n",
  ] as const) {
    expect(roles(source).CallName).toEqual(["transform"])
  }
  expect(roles("obj. /* note */ property\n").MemberName).toEqual(["property"])
})

test("colon lambda roles tolerate a body being moved onto the header while editing", () => {
  // Scala requires a newline after this arrow. The editor deliberately keeps
  // expression roles coherent while the user temporarily removes that newline.
  const result = roles("xs.map: (x: Int) => helper(x)\n")
  expect(result.CallName).toEqual(["map", "helper"])
  expect(result.TypeName).toEqual(["Int"])
})

test("function and context-function aliases keep lower-case result types in type mode", () => {
  for (const arrow of ["=>", "?=>"]) {
    expect(roles(`type function = input ${arrow} output\n`).TypeName).toEqual(["input", "output"])
    expect(roles(`type function = input ${arrow} middle ${arrow} output\n`).TypeName).toEqual([
      "input",
      "middle",
      "output",
    ])
  }
  expect(roles("val instance = new Factory(1).member\n").MemberName).toEqual(["member"])
  expect(roles("xs.map: (x: Int) =>\n  helper(x)\n").CallName).toEqual(["map", "helper"])
})

test("lexical call roles use a bounded lookahead budget even through huge unfinished comments", () => {
  for (const source of [
    `call /*${"x".repeat(100_000)}`,
    `call[A /*${"x".repeat(100_000)} */](x)`,
    `map: x /*${"x".repeat(100_000)} */ => helper(x)`,
    `call${" ".repeat(100_000)}(x)`,
  ]) {
    let peeks = 0
    let furthest = 0
    const input = {
      pos: 0,
      next: source.charCodeAt(0),
      peek(offset: number) {
        peeks++
        furthest = Math.max(furthest, offset)
        return offset < 0 || offset >= source.length ? -1 : source.charCodeAt(offset)
      },
      read: (from: number, to: number) => source.slice(from, to),
      acceptToken() {},
    }
    const stack = {
      canShift: () => true,
      context: { typeState: 0, lastKind: 0, delimiters: null },
    }
    const tokenizer = expressionNames as unknown as {
      token(stream: typeof input, parsingStack: typeof stack): void
    }
    tokenizer.token(input, stack)
    expect(furthest).toBeLessThanOrEqual(520)
    expect(peeks).toBeLessThan(6000)
  }
})

test("editing call trivia and colon lambdas produces the same tree as a full parse", () => {
  const parser = scalaLanguage.parser
  const source = `${"val before = 1\n".repeat(30)}xs.map: (x: Int) =>\n  helper(x)\ntransform[String /* ] */](value)\n${"val after = 2\n".repeat(30)}`
  const previous = parser.parse(source)
  for (const [needle, insert] of [
    ["helper", "other"],
    ["/* ] */", "/* [ */"],
    ["Int", "Long"],
  ] as const) {
    const at = source.indexOf(needle)
    const next = source.slice(0, at) + insert + source.slice(at + needle.length)
    const fragments = TreeFragment.applyChanges(TreeFragment.addTree(previous), [
      { fromA: at, toA: at + needle.length, fromB: at, toB: at + insert.length },
    ])
    expect(parser.parse(next, fragments).toString()).toEqual(parser.parse(next).toString())
  }
})

function errorCount(source: string) {
  let count = 0
  scalaLanguage.parser.parse(source).iterate({
    enter(node) {
      if (node.type.isError) count += 1
    },
  })
  return count
}

function nodeTexts(source: string, name: string) {
  const result: string[] = []
  scalaLanguage.parser.parse(source).iterate({
    enter(node) {
      if (node.name === name) result.push(source.slice(node.from, node.to))
    },
  })
  return result
}

/** Name tokens and their syntax roles. Plain names use `Identifier`. */
function nameRoles(source: string) {
  const result: string[] = []
  const named = ["TypeName", "CallName", "ConstructorName", "MemberName", "CapitalizedName"]
  scalaLanguage.parser.parse(source).iterate({
    enter(node) {
      const text = source.slice(node.from, node.to)
      if (named.includes(node.name) || node.name === "InfixName")
        result.push(`${text}:${node.name}`)
      else if (node.name === "Identifier" && !node.node.firstChild)
        result.push(`${text}:Identifier`)
    },
  })
  return result
}

const tail = "class B:\n  def h = 3\nobject C:\n  val j = 5\ndef k = 6\nval l = 7\n"

function expectIntactTail(source: string) {
  expect(nodeTexts(source, "ClassDefinition")).toContain("class B:\n  def h = 3\n")
  expect(nodeTexts(source, "ObjectDefinition")).toContain("object C:\n  val j = 5\n")
  expect(nodeTexts(source, "DefDefinition")).toContain("def k = 6")
  expect(nodeTexts(source, "ValueDefinition")).toContain("val l = 7")
}

test("a region closed by error recovery does not corrupt the rest of the file", () => {
  for (const broken of [
    "object A:\n  def f = 1}\n  def g = 2\n",
    "object A:\n  def f = {\n    1\n  }}\n  def g = 2\n",
    "object A:\n  x match\n    case 1 => 2 }\n    case 3 => 4\n  def g = 2\n",
    "def f =\n  val x = 1 }\n  x\n",
  ]) {
    const source = broken + tail
    expect(errorCount(source)).toBe(1)
    expectIntactTail(source)
  }
})

test("a comment-only body before an indented closing brace parses cleanly", () => {
  for (const source of [
    "object A {\n  x match {\n    case B => 1\n    case _ =>\n      // ignore\n  }\n  val y = 2\n}\n",
    "class A {\n  def f = foo { x =>\n    // TODO\n  }\n}\n",
    "object A {\n  def f = {\n    try {\n      g()\n    } catch {\n      case _: E =>\n        /* ignore */\n    }\n  }\n}\n",
    "object A {\n  foo(x => {\n    bar { y =>\n      // c\n    }\n  })\n}\n",
    "foo { x =>\n  // comment\n    bar }\nval y = 1\n",
  ]) {
    expect(errorCount(source)).toBe(0)
    expect(nodeTexts(source, "IndentedRegion").filter((text) => !/\w/.test(text))).toEqual([])
  }
})

test("brace contents left of the enclosing indentation region stay in the brace", () => {
  const braces =
    "object A {\n  def f =\n    xs.map { i =>\n  i.name\n    }\n  val t = 1\n}\nval z = 1\n"
  expect(errorCount(braces)).toBe(0)
  expect(nodeTexts(braces, "ValueDefinition")).toEqual(["val t = 1", "val z = 1"])
  expect(nodeTexts(braces, "BracedBlock")).toContain("{ i =>\n  i.name\n    }")

  const dollar = "$"
  const literal = `"""<ul>${dollar}{items.map { i =>\n  i.name\n}.mkString}</ul>"""`
  const template = `object A:\n  def f =\n    val html = s${literal}\n    html\nval z = 1\n`
  expect(errorCount(template)).toBe(0)
  expect(nodeTexts(template, "InterpolatedString")).toEqual([literal])
  expect(nodeTexts(template, "ValueDefinition")).toContain("val z = 1")

  const unindented = "object A:\n  val s = foo {\nbar\n  }\n  val t = 1\nval u = 2\n"
  expect(errorCount(unindented)).toBe(0)
  expect(nodeTexts(unindented, "ValueDefinition")).toEqual([
    "val s = foo {\nbar\n  }",
    "val t = 1",
    "val u = 2",
  ])
})

test("an unclosed brace still ends at a dedented definition", () => {
  const source = `object A:\n  def f = xs.map { x =>\n    x + 1\n  def g = 2\n${tail}`
  expect(errorCount(source)).toBe(1)
  expectIntactTail(source)
})

test("a brace block has its own indentation base", () => {
  const cases = "x match {\n  case A =>\n  case B => foo\n  case C => bar\n}\n"
  expect(nodeTexts(cases, "CaseDefinition")).toEqual([
    "case A =>",
    "case B => foo",
    "case C => bar",
  ])
  expect(nodeTexts(cases, "IndentedRegion")).toEqual([])

  const allman = "class A {\n  def f: Int =\n  {\n    1\n  }\n  def g: Int = 2\n}\n"
  expect(errorCount(allman)).toBe(0)
  expect(nodeTexts(allman, "DefDefinition")).toEqual(["def f: Int =", "def g: Int = 2"])

  const body = "x match {\n  case A =>\n    foo\n    bar\n  case B => baz\n}\n"
  expect(nodeTexts(body, "IndentedRegion")).toEqual(["\n    foo\n    bar\n"])
  const lambda = "xs.foreach { x =>\n  a(x)\n  b(x)\n}\n"
  expect(nodeTexts(lambda, "IndentedRegion")).toEqual(["\n  a(x)\n  b(x)\n"])
})

test("an indented first line sets the top-level indentation", () => {
  for (const source of [
    "  val x = 1\n  val y = 2\n  val z = 3\n",
    "\n  val x = 1\n  val y = 2\n  val z = 3\n",
    "// c\n  val x = 1\n  val y = 2\n  val z = 3\n",
    "\tval x = 1\n\tval y = 2\n\tval z = 3\n",
  ]) {
    expect(errorCount(source)).toBe(0)
    expect(nodeTexts(source, "ValueDefinition")).toEqual(["val x = 1", "val y = 2", "val z = 3"])
    expect(nodeTexts(source, "IndentedRegion")).toEqual([])
  }
  const nested = "  class A:\n    def f = 1\n  end A\n  val z = 1\n"
  expect(nodeTexts(nested, "IndentedRegion")).toEqual(["\n    def f = 1\n"])
  expect(nodeTexts(nested, "ClassDefinition")).toEqual(["class A:\n    def f = 1\n  end A"])

  const lowered = "  val x = 1\nclass A:\n  def f = 1\nval z = 1\n"
  expect(errorCount(lowered)).toBe(0)
  expect(nodeTexts(lowered, "ClassDefinition")).toEqual(["class A:\n  def f = 1\n"])
})

test("`yield`, `then` and `do` after an indented block continue their statement", () => {
  const loop = "for\n  x <- xs\nyield x\nval y = 1\n"
  expect(nodeTexts(loop, "ForExpression")).toEqual(["for\n  x <- xs\nyield x"])
  const branch = "if\n  a\nthen\n  b\nelse\n  c\nval y = 1\n"
  expect(nodeTexts(branch, "IfExpression")).toEqual(["if\n  a\nthen\n  b\nelse\n  c\n"])
  const repeat = "while\n  a\ndo\n  b\nval y = 1\n"
  expect(nodeTexts(repeat, "WhileExpression")).toEqual(["while\n  a\ndo\n  b\n"])
  const nested = "def f =\n  for\n    x <- xs\n  yield x\nval y = 1\n"
  expect(nodeTexts(nested, "ForExpression")).toEqual(["for\n    x <- xs\n  yield x"])
  for (const source of [loop, branch, repeat, nested]) {
    expect(errorCount(source)).toBe(0)
    expect(nodeTexts(source, "ValueDefinition")).toEqual(["val y = 1"])
  }

  const words = "def f =\n  a\nyielded(1)\ndoIt()\n"
  expect(nodeTexts(words, "ExpressionStatement")).toEqual(["a", "yielded(1)", "doIt()"])
})

test("`case` clauses at the indentation of their `match` or `catch` form its body", () => {
  const top = "x match\ncase 1 => a\ncase 2 =>\n  b\nval z = 1\n"
  expect(errorCount(top)).toBe(0)
  expect(nodeTexts(top, "CaseClause")).toEqual(["case 1 => a", "case 2 =>\n  b\n"])
  expect(nodeTexts(top, "ExpressionStatement")[0]).toBe("x match\ncase 1 => a\ncase 2 =>\n  b\n")
  expect(nodeTexts(top, "ValueDefinition")).toEqual(["val z = 1"])

  const handler = "try f()\ncatch\ncase e: A => 1\nval y = 2\n"
  expect(nodeTexts(handler, "CatchClause")).toEqual(["catch\ncase e: A => 1\n"])
  expect(nodeTexts(handler, "ValueDefinition")).toEqual(["val y = 2"])

  const block = "def f =\n  x match\n  case 1 => a\n  case 2 => b\n  val y = 2\nval z = 1\n"
  expect(nodeTexts(block, "ExpressionStatement")[0]).toBe("x match\n  case 1 => a\n  case 2 => b\n")
  expect(nodeTexts(block, "ValueDefinition")).toEqual(["val y = 2", "val z = 1"])

  const marked = "x match\ncase 1 => a\nend match\nval z = 1\n"
  expect(nodeTexts(marked, "ExpressionStatement")[0]).toBe("x match\ncase 1 => a\nend match")

  const definitions = "val y = x match\ncase class A()\n"
  expect(nodeTexts(definitions, "ClassDefinition")).toEqual(["class A()"])
  expect(nodeTexts(definitions, "CaseClause")).toEqual([])
})

test("types before a lambda that ends the line stay types", () => {
  expect(roles("val handler: Request => Response = req =>\n  respond(req)\n").TypeName).toEqual([
    "Request",
    "Response",
  ])
  expect(roles("def f(x: Int): Int => Int = y =>\n  x + y\n").TypeName).toEqual([
    "Int",
    "Int",
    "Int",
  ])
  expect(roles("val f: (Int, Int) => Int = (a, b) =>\n  a + b\n").TypeName).toEqual([
    "Int",
    "Int",
    "Int",
  ])
  expect(roles("implicit val enc: Encoder[Foo] = foo =>\n  bar(foo)\n").TypeName).toEqual([
    "Encoder",
    "Foo",
  ])

  expect(roles("xs.foldLeft(0): acc =>\n  acc\n").TypeName).toBeUndefined()
  expect(roles("xs.foldLeft(0): (acc, x) =>\n  acc + x\n").TypeName).toBeUndefined()
})

test("the type position after `new` ends at an operator or a body", () => {
  expect(nameRoles("val x = new Foo { def a = 1 }.bar\n")).toEqual([
    "x:Identifier",
    "Foo:TypeName",
    "a:Identifier",
    "bar:MemberName",
  ])
  expect(nameRoles("val x = new Foo + bar\n")).toEqual([
    "x:Identifier",
    "Foo:TypeName",
    "bar:Identifier",
  ])
  expect(nameRoles("val x = new Foo :: rest\n").at(-1)).toBe("rest:Identifier")
  expect(nameRoles("f(new A, b)\n")).toEqual(["f:CallName", "A:TypeName", "b:Identifier"])
  expect(roles("val x = new A(1) with B { def f = 1 }\n").TypeName).toEqual(["A", "B"])
  expect(roles("val y = new a.b.Foo[Int](x)\n").TypeName).toEqual(["a", "b", "Foo", "Int"])
})

test("comparison and evidence operators are not assignments", () => {
  expect(nodeTexts("val ok = a == b && c <= d\nx += 1\ny ::= 2\n", "OperatorAssign")).toEqual([
    "+=",
    "::=",
  ])
  expect(roles("def f(using ev: a =:= b): c = d\n").TypeName).toEqual(["a", "b", "c"])
})

test("a type alias body on the next line is a type position", () => {
  expect(roles("type T =\n  foo.Bar | baz\nval x = y\n").TypeName).toEqual(["foo", "Bar", "baz"])
})

test("an operator directly before a comment does not swallow it", () => {
  const line = "val x = a +// note about b\nval y = 1\n"
  expect(nodeTexts(line, "LineComment")).toEqual(["// note about b"])
  expect(nodeTexts(line, "Plus")).toEqual(["+"])
  const block = "val x = a +/* c */ b\n"
  expect(nodeTexts(block, "BlockComment")).toEqual(["/* c */"])
  const annotated = "def f(x:/* in */ Int) = x\n"
  expect(nodeTexts(annotated, "BlockComment")).toEqual(["/* in */"])
  expect(roles(annotated).TypeName).toEqual(["Int"])
  const equality = "val x = y ==// c\n  z\n"
  expect(nodeTexts(equality, "Operator")).toEqual(["=="])
  expect(nodeTexts(equality, "LineComment")).toEqual(["// c"])
  const arrow = "xs.map(x =>// c\n  x)\n"
  expect(nodeTexts(arrow, "FatArrow")).toEqual(["=>"])
  for (const source of [line, block, annotated, equality, arrow]) expect(errorCount(source)).toBe(0)

  expect(nodeTexts("val x = (a /: b) + (c \\/ d) / e\n", "Operator")).toEqual(["/:", "\\/", "/"])
})

test("a backslash at the end of a line does not continue a string", () => {
  const source = 'val a = "abc\\\nval b = 1\nval c = "x"\n'
  expect(nodeTexts(source, "StringLiteral")).toEqual(['"abc\\', '"x"'])
  expect(nodeTexts(source, "ValueDefinition")).toHaveLength(3)
  const windows = 'val a = "abc\\\r\nval b = 1\r\n'
  expect(nodeTexts(windows, "StringLiteral")).toEqual(['"abc\\'])
})

test("a modifier may end the line before its definition", () => {
  const annotated = "@inline final\ndef f = 1\nval x = 1\n"
  expect(errorCount(annotated)).toBe(0)
  expect(nodeTexts(annotated, "Definition")).toEqual(["@inline final\ndef f = 1", "val x = 1"])
  const members = "object A:\n  override\n  def g = 2\n  private\n  val h = 3\n"
  expect(errorCount(members)).toBe(0)
  expect(nodeTexts(members, "Definition").slice(1)).toEqual([
    "override\n  def g = 2",
    "private\n  val h = 3",
  ])

  expect(nodeTexts("final\nfoo(1)\n", "Definition")).toEqual([])
  expect(errorCount("final\nfoo(1)\n")).toBe(0)
})

test("a name before a type ascription and an arrow is not a call", () => {
  expect(nameRoles("x match\n  case e: Exception => g(e)\n  case b: Baz | Qux => quux\n")).toEqual([
    "x:Identifier",
    "e:Identifier",
    "Exception:TypeName",
    "g:CallName",
    "e:Identifier",
    "b:Identifier",
    "Baz:TypeName",
    "Qux:TypeName",
    "quux:Identifier",
  ])
  expect(nameRoles("try f() catch { case e: Exception if e.ok => bar }\n")).toEqual([
    "f:CallName",
    "e:Identifier",
    "Exception:TypeName",
    "e:Identifier",
    "ok:MemberName",
    "bar:Identifier",
  ])
  for (const source of [
    "class A { self: Foo =>\n  val x = y\n}\n",
    "class A {\n  self: Foo =>\n  val x = y\n}\n",
    "class A:\n  self: Foo =>\n  val x = y\n",
  ]) {
    expect(nameRoles(source).slice(1)).toEqual([
      "self:Identifier",
      "Foo:TypeName",
      "x:Identifier",
      "y:Identifier",
    ])
  }
  expect(nameRoles("xs.map { x: Int => x + y }\n")).toEqual([
    "xs:Identifier",
    "map:CallName",
    "x:Identifier",
    "Int:TypeName",
    "x:Identifier",
    "y:Identifier",
  ])
})

test("alphabetic infix names alternate with their operands", () => {
  const plain = (source: string) => nameRoles(source).filter((role) => role.endsWith("InfixName"))
  expect(plain("if (a) b else c\n")).toEqual([])
  expect(plain("val v = if (a) b else c\n")).toEqual([])
  expect(plain("while (x) y\n")).toEqual([])
  expect(nameRoles("xs map f filter g\n")).toEqual([
    "xs:Identifier",
    "map:InfixName",
    "f:Identifier",
    "filter:InfixName",
    "g:Identifier",
  ])
  expect(plain("val r = 1 to 10 by 2\n")).toEqual(["to:InfixName", "by:InfixName"])
  expect(plain("val m = x max this\n")).toEqual(["max:InfixName"])
  expect(plain("if (a) b max c else d\n")).toEqual(["max:InfixName"])
  expect(plain("return x\nval y = z\n")).toEqual([])
})

test("the names of a package clause are not calls", () => {
  expect(nameRoles("package foo {\n  class A\n}\n")).toEqual([
    "foo:Identifier",
    "A:CapitalizedName",
  ])
  expect(nameRoles("package object foo {\n  val x = 1\n}\n")).toEqual([
    "foo:Identifier",
    "x:Identifier",
  ])
  expect(nameRoles("package foo.bar\nfoo { x }\n")).toEqual([
    "foo:Identifier",
    "bar:MemberName",
    "foo:CallName",
    "x:Identifier",
  ])
})

test("edits in brace-style, indented and case-region code reparse like a fresh parse", () => {
  const parser = scalaLanguage.parser
  const base = `
  // leading comment
  object Legacy {
    def f(x: Int): Int = x match {
      case 1 =>
      case 2 => foo
      case _ =>
        // ignore
    }
    class B { self: Foo =>
      val g = xs map f filter h
      val t = xs.map { i: Int =>
    i + 1
      }
    }
    val h: Int => Int = y =>
      y +// note
        1
    final
    def last = new Foo { }.bar
  }
  def top(x: Any) = x match
  case 1 => a
  case 2 =>
    b
  val after = for
    i <- xs
  yield i
  package foo {
    class P
  }
${"  val filler = compute(1) max other\n".repeat(40)}`
  const inserts = [
    "\n",
    "  ",
    "(",
    ")",
    "{",
    "}",
    "=",
    ":",
    "x",
    "def ",
    "case ",
    "=>",
    ".",
    "//",
    " ",
  ]
  let seed = 11
  const random = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed / 0x7fffffff
  }
  const dump = (source: string, fragments?: readonly TreeFragment[]) => {
    const nodes: string[] = []
    parser.parse(source, fragments).iterate({
      enter(node) {
        nodes.push(`${node.name}:${node.from}:${node.to}`)
      },
    })
    return nodes.join(" ")
  }
  const previous = parser.parse(base)
  expect(errorCount(base)).toBe(0)
  for (let step = 0; step < 300; step++) {
    const at = Math.floor(random() * base.length)
    const remove = random() < 0.35 ? 1 + Math.floor(random() * 5) : 0
    const insert = remove ? "" : (inserts[Math.floor(random() * inserts.length)] ?? "")
    const next = base.slice(0, at) + insert + base.slice(at + remove)
    const fragments = TreeFragment.applyChanges(TreeFragment.addTree(previous), [
      { fromA: at, toA: at + remove, fromB: at, toB: at + insert.length },
    ])
    expect(dump(next, fragments)).toBe(dump(next))
  }
})
