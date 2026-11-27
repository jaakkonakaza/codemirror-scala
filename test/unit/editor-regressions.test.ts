import { describe, expect, test } from "bun:test"
import { CompletionContext } from "@codemirror/autocomplete"
import { indentSelection, insertNewlineAndIndent } from "@codemirror/commands"
import { ensureSyntaxTree, foldable, indentOnInput, indentUnit } from "@codemirror/language"
import { EditorSelection, EditorState } from "@codemirror/state"
import { highlightTree, tagHighlighter, tags } from "@lezer/highlight"
import { scala, scalaCompletionSource, scalaLanguage } from "../../dist/index.js"

/** Press Enter at `|` and return the new line's indentation width. */
function enter(docWithCursor: string, unit = "  ") {
  const pos = docWithCursor.indexOf("|")
  const doc = docWithCursor.replace("|", "")
  const state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(pos),
    extensions: [scala(), indentUnit.of(unit)],
  })
  ensureSyntaxTree(state, state.doc.length, 5000)
  let result = state
  insertNewlineAndIndent({ state, dispatch: (tr) => (result = tr.state) })
  const line = result.doc.lineAt(result.selection.main.head)
  return /^\s*/.exec(line.text)?.[0] ?? ""
}

/** Type `text` character by character at the end of `doc` with re-indentation enabled. */
function type(doc: string, text: string) {
  let state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(doc.length),
    extensions: [scala(), indentOnInput()],
  })
  for (const character of text) {
    ensureSyntaxTree(state, state.doc.length, 5000)
    const pos = state.selection.main.head
    state = state.update({
      changes: { from: pos, insert: character },
      selection: EditorSelection.cursor(pos + 1),
      userEvent: "input.type",
    }).state
  }
  return state.doc.toString()
}

/** Type `text` at the end of `doc`, press Enter, and mark the cursor with `|`. */
function typeThenEnter(doc: string, text: string) {
  let state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(doc.length),
    extensions: [scala(), indentOnInput()],
  })
  for (const character of text) {
    ensureSyntaxTree(state, state.doc.length, 5000)
    const pos = state.selection.main.head
    state = state.update({
      changes: { from: pos, insert: character },
      selection: EditorSelection.cursor(pos + 1),
      userEvent: "input.type",
    }).state
  }
  ensureSyntaxTree(state, state.doc.length, 5000)
  insertNewlineAndIndent({ state, dispatch: (tr) => (state = tr.state) })
  const head = state.selection.main.head
  return `${state.sliceDoc(0, head)}|${state.sliceDoc(head)}`
}

function enterTimes(doc: string, count: number) {
  let state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(doc.length),
    extensions: [scala()],
  })
  for (let index = 0; index < count; index += 1) {
    ensureSyntaxTree(state, state.doc.length, 5000)
    insertNewlineAndIndent({ state, dispatch: (tr) => (state = tr.state) })
  }
  return state.doc.toString()
}

function reindent(doc: string) {
  let state = EditorState.create({
    doc,
    selection: EditorSelection.range(0, doc.length),
    extensions: [scala()],
  })
  ensureSyntaxTree(state, state.doc.length, 5000)
  // Publish the finished tree to the state, as the editor's parse worker does.
  state = state.update({}).state
  indentSelection({ state, dispatch: (tr) => (state = tr.state) })
  return state.doc.toString()
}

const tagNames = tagHighlighter([
  { tag: tags.annotation, class: "annotation" },
  { tag: tags.modifier, class: "modifier" },
  { tag: tags.keyword, class: "keyword" },
  { tag: tags.squareBracket, class: "squareBracket" },
  { tag: tags.variableName, class: "variableName" },
])

function highlightNames(source: string) {
  const tree = scalaLanguage.parser.parse(source)
  const spans = new Map<string, string>()
  highlightTree(tree, tagNames, (from, to, classes) => {
    spans.set(source.slice(from, to), classes)
  })
  return spans
}

describe("Enter indentation", () => {
  test.each([
    ["class A:|", "  "],
    ["class A:|\n  def y = 1", "  "],
    ["class A extends B:|", "  "],
    ["def f(x: Int): Int =|", "  "],
    ["xs.map(x =>|", "  "],
    ["xs.foreach:|", "  "],
    ["x.foreach: y =>|", "  "],
    ["if x then|", "  "],
    ["if (x)|", "  "],
    ["while (x > 0)|", "  "],
    ["x match|", "  "],
    ["given Foo with|", "  "],
    ["new Foo:|", "  "],
    ["try|", "  "],
    ["try foo()\ncatch|", "  "],
    ["class A: // comment|", "  "],
    ["def f = // comment|", "  "],
    ["type F = [X] =>>|", "  "],
    ["val f: Int => Int =|", "  "],
    ["@main def run() =|", "  "],
    ["x match\n  case 1 =>|", "    "],
    ["def f =\n  if x then|", "    "],
    ["class A:\n  class B:\n    class C:\n      def f =|", "        "],
    ["extension (s: String)|", "  "],
    ["extension [T](xs: List[T])|", "  "],
  ])("opens a body after %j", (source, expected) => {
    expect(enter(source)).toBe(expected)
  })

  test.each([
    ["class A:\n  def x = 1|", "  "],
    ["class A:\n  def x = 1\n  def y = 2|", "  "],
    ["object O:\n  def f =\n    val a = 1\n    a|", "    "],
    ["def f =\n  foo(1)|", "  "],
    ["def f =\n  foo(\n    a\n  )|", "  "],
    ["x match\n  case 1 => 2|", "  "],
    ["extension (s: String)\n  def a = 1|", "  "],
    ["class A:\n  // comment|", "  "],
    ["  val x = 1|", "  "],
    ["foo(a,\n    b)|", ""],
    ["def foo =\n  1\nend foo|", ""],
    ["class A:\n  def f = 1\nend A|", ""],
    ["val x = 1|", ""],
    ["object O {\n  def f = 1|\n}", "  "],
    ["object O {\n  def f = 1\n|}", ""],
    ["object O {|}", "  "],
  ])("keeps the body indentation at the end of the document for %j", (source, expected) => {
    expect(enter(source)).toBe(expected)
  })

  test.each([
    ["val x = a +|", "  "],
    ["val x = a *|", "  "],
    ["val x = a !|", "  "],
    ["val x = a ~|", "  "],
    ["val x = a &&|", "  "],
    ["def f =\n  a +|", "    "],
    ["for\n  x <-|", "    "],
  ])("continues after a trailing operator in %j", (source, expected) => {
    expect(enter(source)).toBe(expected)
  })

  test("a vararg star, a splice and a postfix call do not continue the line", () => {
    expect(enter("def f(rest: String*)|")).toBe("")
    expect(enter("def f(\n    rest: String*|\n)")).toBe("    ")
    expect(enter("f(\n  xs*|\n)")).toBe("  ")
    expect(enter('val r = "ls".!|')).toBe("")
    expect(enter("val x = a!|")).toBe("")
  })

  test("keeps the body at the end of the document after blank lines and comments", () => {
    expect(enterTimes("object O:\n  val x = 1", 2)).toBe("object O:\n  val x = 1\n\n  ")
    expect(enterTimes("object O:\n  def f =\n    val a = 1", 2)).toBe(
      "object O:\n  def f =\n    val a = 1\n\n    ",
    )
    expect(enterTimes("class A:", 2)).toBe("class A:\n\n  ")
    expect(enterTimes("object O:\n  def f =", 2)).toBe("object O:\n  def f =\n\n    ")
    expect(enter("class A:\n  def f = 1 // c|")).toBe("  ")
    expect(enter("class A:\n  def f = 1 /* c */|")).toBe("  ")
    expect(enter("def f =\n  val x = 1 // c|")).toBe("  ")

    expect(enter("object O:\n  def f =\n    1\n  |")).toBe("  ")
  })

  test.each([
    ["if a then\n  1\nend if|", ""],
    ["def f =\n  if a then\n    1\n  end if|\n  val y = 1", "  "],
    ["while a do\n  1\nend while|\nval x = 1", ""],
    ["for x <- xs do\n  1\nend for|\nval x = 1", ""],
    ["try\n  1\ncatch\n  case e => 2\nend try|\nval x = 1", ""],
    ["x match\n  case 1 => 2\nend match|\nval y = 1", ""],
    ["def f =\n  x match\n    case 1 => 2\n  end match|", "  "],
    ["extension (x: Int)\n  def a = 1\nend extension|\nval z = 1", ""],
  ])("does not open a body after the end marker in %j", (source, expected) => {
    expect(enter(source)).toBe(expected)
  })

  test("a one-line extension does not open a body", () => {
    expect(enter("extension (s: String) def a = 1|")).toBe("")
    expect(enter("object X:\n  extension (x: Int) def a = 1|\n  val y = 1")).toBe("  ")
    expect(enter("extension (s: String)|")).toBe("  ")
  })

  test("a body is indented from the first line of a header continued over several lines", () => {
    expect(enter("class A(x: Int)\n    extends B\n    with C:|")).toBe("  ")
    expect(enter("def f(x: Int)\n    (using y: Int): Int =|")).toBe("  ")
    expect(enter("if a &&\n   b then|")).toBe("  ")
    expect(enter("val x = foo(a,\n            b) match|")).toBe("  ")

    expect(enter("xs.map(_ + 1)\n  .foreach: x =>|")).toBe("    ")
    expect(enter("val total = xs\n  .foldLeft(0):|")).toBe("    ")
  })

  test("a closing delimiter returns to the line that opened its group", () => {
    expect(type("xs.map(x =>\n  x + 1\n  ", ")")).toBe("xs.map(x =>\n  x + 1\n)")
    expect(type("def f =\n  xs.map(x =>\n    x + 1\n    ", ")")).toBe(
      "def f =\n  xs.map(x =>\n    x + 1\n  )",
    )
    expect(enter("xs.map(x =>\n  x + 1|)")).toBe("")
    expect(enter("def f =\n  xs.map(x =>\n    x + 1|)")).toBe("  ")
    expect(type("object A {\n  def f =\n    1\n    ", "}")).toBe("object A {\n  def f =\n    1\n}")
    expect(type("object A {\n  class B:\n    def f = 1\n    ", "}")).toBe(
      "object A {\n  class B:\n    def f = 1\n}",
    )
    expect(enter("object A {\n  def f =\n    1\n|}")).toBe("")
    expect(enter("object A {\n  class B:\n    def f = 1\n|}")).toBe("")

    expect(enter("xs.map(x =>|)")).toBe("  ")
    expect(enter("foo(a,|)")).toBe("  ")
  })

  test("arguments and parameters continue from the line that opened the group", () => {
    expect(enter("val shadow = Ellipse(Pos(0, 175), 14,|")).toBe("  ")
    expect(enter("  Ball(Pos(1, 2),\n    Pos(3, 4),|\n    c)")).toBe("    ")
    expect(enter("def label(content: String,|")).toBe("    ")
    expect(enter("foo(\n  a +|\n)")).toBe("  ")
  })

  test("wildcard imports and exports do not continue onto an indented line", () => {
    expect(enter("import scala.math.*|")).toBe("")
    expect(enter("export foo.*|")).toBe("")
  })

  test("keeps the line's indentation inside multi-line strings and comments", () => {
    expect(enter('val s = """\n  abc|\n  """')).toBe("  ")
    expect(enter('def f =\n  val s = """\n      abc|\n  """')).toBe("      ")
    expect(enter('val s = """abc|\ndef"""')).toBe("")
    expect(enter("/*\n   text|\n */")).toBe("   ")
  })

  test("respects the configured indentation unit", () => {
    expect(enter("class A:|", "    ")).toBe("    ")
    expect(enter("class A:\n    def f =|", "    ")).toBe("        ")
    expect(enter("class A:|", "\t")).toBe("\t")
    expect(enter("class A:\n\tdef f =|", "\t")).toBe("\t\t")
  })
})

describe("re-indentation on input", () => {
  test.each([
    ["if a then\n  1\n  ", "else", "if a then\n  1\nelse\n  |"],
    ["def f =\n  if a then\n    1\n    ", "else", "def f =\n  if a then\n    1\n  else\n    |"],
    ["def f =\n  if a then\n    1\n  ", "else", "def f =\n  if a then\n    1\n  else\n    |"],
    [
      "if a then\n  1\nelse if b then\n  2\n  ",
      "else",
      "if a then\n  1\nelse if b then\n  2\nelse\n  |",
    ],
    ["try\n  foo\n  ", "catch", "try\n  foo\ncatch\n  |"],
    ["try\n  foo\n  ", "finally", "try\n  foo\nfinally\n  |"],
    [
      "try\n  foo\ncatch\n  case e => 1\n  ",
      "finally",
      "try\n  foo\ncatch\n  case e => 1\nfinally\n  |",
    ],
    ["class A:\n  def f =\n    1\n    ", "end f", "class A:\n  def f =\n    1\n  end f\n  |"],
    ["class A:\n  def f =\n    1\n    ", "end A", "class A:\n  def f =\n    1\nend A\n|"],
    ["class A:\n  def f =\n    1\n  ", "end f", "class A:\n  def f =\n    1\n  end f\n  |"],
    ["def f =\n  if a then\n    1\n    ", "end if", "def f =\n  if a then\n    1\n  end if\n  |"],

    [
      "object Foo:\n  class FooBar:\n    def a = 1\n    ",
      "end FooBar",
      "object Foo:\n  class FooBar:\n    def a = 1\n  end FooBar\n  |",
    ],
    [
      "object Foo:\n  class FooBar:\n    def a = 1\n    ",
      "end Foo",
      "object Foo:\n  class FooBar:\n    def a = 1\nend Foo\n|",
    ],
    [
      "def run =\n  def runLoop =\n    1\n    ",
      "end runLoop",
      "def run =\n  def runLoop =\n    1\n  end runLoop\n  |",
    ],
    [
      "class A:\n  def f =\n    def foo =\n      1\n      ",
      "end foo",
      "class A:\n  def f =\n    def foo =\n      1\n    end foo\n    |",
    ],

    [
      "object O:\n  if a then\n    1\n  else\n    2\n    ",
      "end if",
      "object O:\n  if a then\n    1\n  else\n    2\n  end if\n  |",
    ],
    [
      "object O:\n  for\n    x <- xs\n  yield\n    x\n    ",
      "end for",
      "object O:\n  for\n    x <- xs\n  yield\n    x\n  end for\n  |",
    ],
    [
      "object O:\n  for\n    x <- xs\n  do\n    x\n    ",
      "end for",
      "object O:\n  for\n    x <- xs\n  do\n    x\n  end for\n  |",
    ],
    [
      "object O:\n  while\n    x\n  do\n    y\n    ",
      "end while",
      "object O:\n  while\n    x\n  do\n    y\n  end while\n  |",
    ],
    [
      "object O:\n  try\n    foo\n  finally\n    bar\n    ",
      "end try",
      "object O:\n  try\n    foo\n  finally\n    bar\n  end try\n  |",
    ],

    [
      "if a then\n  val elseBranch = 1\n  ",
      "elseBranch",
      "if a then\n  val elseBranch = 1\n  elseBranch\n  |",
    ],
    [
      "try\n  val finallyDone = 1\n  ",
      "finallyDone",
      "try\n  val finallyDone = 1\n  finallyDone\n  |",
    ],
    ["try\n  val catcher = 1\n  ", "catcher", "try\n  val catcher = 1\n  catcher\n  |"],
    ["class A:\n  def f =\n    1\n    ", "end g", "class A:\n  def f =\n    1\n    end g\n    |"],
  ])("leaving %j + %j moves it to its opener", (doc, text, expected) => {
    expect(typeThenEnter(doc, text)).toBe(expected)
  })

  test.each([
    ["if a then\n  1\n  ", "else 2", "if a then\n  1\nelse 2"],
    ["if a then\n  1\n  ", "else if b then", "if a then\n  1\nelse if b then"],
    [
      "class A:\n  def f =\n    1\n    ",
      "end f // done",
      "class A:\n  def f =\n    1\n  end f // done",
    ],
    [
      "object Foo:\n  class FooBar:\n    def a = 1\n    ",
      "end FooBar ",
      "object Foo:\n  class FooBar:\n    def a = 1\n  end FooBar ",
    ],
    [
      "def f =\n  x match\n    case 1 =>\n      foo\n      ",
      "case 2 =>",
      "def f =\n  x match\n    case 1 =>\n      foo\n    case 2 =>",
    ],
    [
      "def f =\n  x match\n    case 1 => 2\n    ",
      "case 3 => 4",
      "def f =\n  x match\n    case 1 => 2\n    case 3 => 4",
    ],
    ["def f =\n  x match\n    ", "case 1 =>", "def f =\n  x match\n    case 1 =>"],

    [
      "x match\n  case 1 =>\n    if a then\n      foo\n      ",
      "case 2 =>",
      "x match\n  case 1 =>\n    if a then\n      foo\n  case 2 =>",
    ],
    [
      "x match\n  case 1 =>\n    xs.foreach: y =>\n      foo(y)\n      ",
      "case 2 =>",
      "x match\n  case 1 =>\n    xs.foreach: y =>\n      foo(y)\n  case 2 =>",
    ],
    [
      "x match\n  case 1 =>\n    foo\n    ",
      "case c =>",
      "x match\n  case 1 =>\n    foo\n  case c =>",
    ],
    ["x match\ncase 1 =>\n  foo\n  ", "case 2 =>", "x match\ncase 1 =>\n  foo\ncase 2 =>"],
  ])("moves %j + %j to its opener", (doc, text, expected) => {
    expect(type(doc, text)).toBe(expected)
  })

  test.each([
    ["def f =\n  val x = 1\n  ", "endpoint"],
    ["def f =\n  val x = 1\n  ", "end"],
    ["def f =\n  val x = 1\n  ", "elseValue"],
    ["def f =\n  val x = 1\n  ", "catchAll"],
    ["def f =\n  val x = 1\n  ", "finallyDone"],
    ['def f =\n  val s = """\n      ', "}"],
    ['def f =\n  val s = """\n      ', "end "],
    ['def f =\n  val s = """\n      ', "case x =>"],
    ["def f =\n  /*\n     ", "end "],

    ["if a then\n  1\n  ", "else"],
    ["if a then\n  val elseBranch = 1\n  ", "elseBranch + 1"],
    ["x match\n  case 1 =>\n    val cases = 1\n    ", "cases + 1"],
    ["x match\n  case 1 =>\n    foo\n    ", "caseClass"],
    ["try\n  val finallyDone = 1\n  ", "finallyDone"],
    ["try\n  val catcher = 1\n  ", "catcher.go()"],
    ["class A:\n  def f =\n    1\n    ", "end f"],
    ["object Foo:\n  class FooBar:\n    def a = 1\n    ", "end FooBar"],
    ["class A:\n  def f =\n    val r = range\n    ", "end - start"],

    ["x match\n  case 1 =>\n    xs.collect:\n      ", "case a => a"],
    ["x match\n  case 1 =>\n    xs.collect:\n      case a => a\n      ", "case b => b"],
    ["x match\n  case 1 =>\n    val pf: PartialFunction[Int, Int] =\n      ", "case a => a"],
    ["x match\n  case 1 =>\n    enum E:\n      ", "case A"],
    ["xs.foreach:\n  case (a, b) =>\n    ys.foreach:\n      ", "case (c, d) => 1"],

    ["case class Outer(x: Int):\n  ", "case class Inner(y: Int)"],
    ["case class Outer(x: Int):\n  def f = 1\n  ", "case class Inner(y: Int)"],
    ["case object Outer:\n  ", "case object Inner"],
    ["x match\n  case 1 =>\n    foo\n    ", "case class A(x: Int)"],
    ["x match\n  case 1 =>\n    foo\n    ", "case object A"],
    ["x match\n  case 1 =>\n    foo\n    ", "case c"],

    ["val x = if a then b\n    ", "else c"],
  ])("leaves %j + %j alone", (doc, text) => {
    expect(type(doc, text)).toBe(doc + text)
  })
})

describe("re-indenting a document", () => {
  test.each([
    "class Point:\n  def f =\n    1\n\n  /** Doc for g */\n  def g = 2\nend Point\n",
    "object O:\n  def f =\n    1\n  // about g\n  def g = 2\n",
    "x match\n  case 1 =>\n    a\n  // other\n  case 2 => b\n",
    "if a then\n  b\n// otherwise\nelse\n  c\n",
    "def f =\n  x match\n    case 1 => 2\n    case _ => 3\n  end match\nend f\n",
    "x match\n  case 1 => 2\nend match\n",
    "x match\ncase 1 => 2\ncase 2 => 3\n",
    "class A\n    extends B\n    with C:\n  def f = 1\n",
    "def f(x: Int)\n    (using y: Int): Int =\n  x\n",
    "def label(content: String, center: Pos,\n    color: Color) =\n  Text(center, content, font,\n    fontWeight, None)\n",
    "val needles = if a then b\n    else c\n",
    "Scene.draw { _ =>\n  val word = 1\n  canvas.fit(a, b)\n    .addToBack(c)\n}\n",
    "def f =\n    val a = 1\n    a\n",
    "object O:\n  def f =\n    try\n      a\n    catch\n      case e => 1\n    finally\n      b\n    end try\n  end f\nend O\n",
  ])("leaves the correctly indented %j unchanged", (doc) => {
    expect(reindent(doc)).toBe(doc)
  })

  test("still corrects delimiters and misplaced end markers", () => {
    expect(reindent("foo(\n  a\n  )\n")).toBe("foo(\n  a\n)\n")
    expect(reindent("x match\n  case 1 => 2\n  end match\n")).toBe(
      "x match\n  case 1 => 2\nend match\n",
    )
  })
})

describe("folding", () => {
  function foldAtLine(doc: string, lineNumber: number) {
    const state = EditorState.create({ doc, extensions: [scala()] })
    ensureSyntaxTree(state, state.doc.length, 5000)
    const line = state.doc.line(lineNumber)
    const range = foldable(state, line.from, line.to)
    return range ? state.doc.sliceString(range.from, range.to) : null
  }

  test("stops before trailing blank lines", () => {
    expect(foldAtLine("class A:\n  def f =\n    1\n\n\n  def g = 2\n", 2)).toBe("\n    1")
  })

  test("leaves the comments that document the next member visible", () => {
    expect(foldAtLine("class A:\n  def f =\n    1\n\n  /** Doc for g */\n  def g = 2\n", 2)).toBe(
      "\n    1",
    )
    expect(foldAtLine("class A:\n  def f =\n    1\n\n  // about g\n  def g = 2\n", 2)).toBe(
      "\n    1",
    )
    expect(foldAtLine("def f =\n  1\n\n/** Doc for g */\ndef g = 2\n", 1)).toBe("\n  1")
    expect(foldAtLine("class A:\n  def f =\n    1\n\n// top comment\nclass B\n", 1)).toBe(
      "\n  def f =\n    1",
    )
    expect(
      foldAtLine(
        "object O:\n  x match\n    case 1 =>\n      a\n\n    // second\n    case 2 => b\n",
        3,
      ),
    ).toBe("\n      a")

    expect(foldAtLine("def f =\n  1 // one\n  // tail\ndef g = 2\n", 1)).toBe(
      "\n  1 // one\n  // tail",
    )
  })

  test("folds comments, delimiter groups, and import groups", () => {
    expect(foldAtLine("/** doc\n  * more\n  */\ndef f = 1\n", 1)).toBe(" doc\n  * more\n  ")
    expect(foldAtLine("/* a\n   b */\n", 1)).toBe(" a\n   b ")
    expect(foldAtLine("/* first\n   second", 1)).toBe(" first\n   second")
    expect(foldAtLine("/** first\n   second", 1)).toBe(" first\n   second")
    expect(foldAtLine("/* one line */\nval x = 1\n", 1)).toBeNull()
    expect(foldAtLine("foo(\n  a,\n  b\n)\n", 1)).toBe("\n  a,\n  b\n")
    expect(foldAtLine("def f(\n  a: Int,\n  b: Int\n): Int = a\n", 1)).toBe(
      "\n  a: Int,\n  b: Int\n",
    )
    expect(foldAtLine("import a.{\n  b,\n  c\n}\n", 1)).toBe("\n  b,\n  c\n")
  })

  test("folds runs of adjacent imports and exports", () => {
    const run = "import a.b\nimport c.{d, e}\nexport f.g\nimport h.{\n  i,\n  j\n}\n\nval x = 1\n"
    expect(foldAtLine(run, 1)).toBe("\nimport c.{d, e}\nexport f.g\nimport h.{\n  i,\n  j\n}")
    // Brace-group folds remain available inside an import run.
    expect(foldAtLine(run, 2)).toBeNull()
    expect(foldAtLine(run, 4)).toBe("\n  i,\n  j\n")
    const nested = "object A:\n  import x.y\n  import z.w\n  def f = 1\n"
    expect(foldAtLine(nested, 2)).toBe("\n  import z.w")
  })

  test("import runs need two adjacent imports at one indentation", () => {
    expect(foldAtLine("import a.b\nval x = 1\n", 1)).toBeNull()
    expect(foldAtLine("import a.b\n\nimport c.d\n", 1)).toBeNull()
    expect(foldAtLine("import a.b\n  import c.d\n", 1)).toBeNull()
    expect(foldAtLine("val importer = 1\nval important = 2\n", 1)).toBeNull()

    expect(foldAtLine("import a.b\nimport c.d\n\nimport e.f\nimport g.h\n", 4)).toBe("\nimport g.h")
  })

  test("folds multi-line interpolated strings", () => {
    const interpolation = "$" + "{"
    const doc = `val s = s"""a\n  ${interpolation}x}\n  b"""\nval z = 1\n`
    expect(foldAtLine(doc, 1)).toBe(`\n  ${interpolation}x}\n  b"""`)
    expect(foldAtLine('val s = s"a $x"\n', 1)).toBeNull()
  })
})

describe("interpolated strings in the editor", () => {
  const interpolation = "$" + "{"

  test("lines inside interpolated strings keep their indentation", () => {
    expect(enter(`val s = s"""a $x|\n  b"""\n`)).toBe("")

    expect(enter(`def f =\n  s"""a ${interpolation}x} b =|\n  c"""\n`)).toBe("  ")
    expect(enter(`def f =\n  s"""a ${interpolation}x} b:|\n  c"""\n`)).toBe("  ")
    expect(type(`val s = s"""\n    a ${interpolation}x}\n`, "  }")).toBe(
      `val s = s"""\n    a ${interpolation}x}\n  }`,
    )
  })
})

describe("highlighting details", () => {
  test("styles annotation names and keeps access modifier brackets separate", () => {
    expect(highlightNames("@main def run() = 1\n").get("main")).toBe("annotation")
    const tailrec = highlightNames("@annotation.tailrec def f = 1\n")
    expect(tailrec.get("annotation")).toBe("annotation")
    expect(tailrec.get("tailrec")).toBe("annotation")

    const access = highlightNames("private[this] val x = 1\n")
    expect(access.get("private")).toBe("modifier")
    expect(access.get("[")).toBe("squareBracket")
    expect(access.get("this")).toBe("keyword")
    const chain = highlightNames("abstract override lazy val y = 1\n")
    for (const word of ["abstract", "override", "lazy"]) expect(chain.get(word)).toBe("modifier")
    expect(highlightNames("x match\n  case 1 => 2\n").get("case")).toBe("keyword")
  })
})

describe("completion boundaries", () => {
  function complete(doc: string) {
    const pos = doc.indexOf("|")
    const state = EditorState.create({ doc: doc.replace("|", ""), extensions: [scala()] })
    return scalaCompletionSource(new CompletionContext(state, pos, true))
  }

  test("offers no keywords after a member selection or inside a backtick name", () => {
    expect(complete("list.fi|")).toBeNull()
    expect(complete("list. fi|")).toBeNull()
    expect(complete("list. /* comment */ fi|")).toBeNull()
    expect(complete("x.|")).toBeNull()
    expect(complete("`va|")).toBeNull()
    expect(complete("val `hello wo|rld` = 1")).toBeNull()
    expect(complete("val `hello va|")).toBeNull()
    expect(complete("`hello + va|`")).toBeNull()
    expect(complete('val text = "`"; va|')).not.toBeNull()
    expect(complete("val `hello world` = 1; va|")).not.toBeNull()
    expect(complete("va|")).not.toBeNull()
  })

  test("completes inside interpolation blocks but not in string text", () => {
    const interpolation = "$" + "{"
    expect(complete('val s = s"va| $x"')).toBeNull()
    expect(complete(`val s = s"a $va|"`)).toBeNull()
    expect(complete(`val s = s"a ${interpolation}va|} b"`)).not.toBeNull()
    expect(complete(`val s = s"""a\n${interpolation}\n  va|\n}"""`)).not.toBeNull()
    expect(complete(`val s = s"a ${interpolation}x} va|"`)).toBeNull()
    expect(complete('val s = "plain va|"')).toBeNull()
  })

  test("does not auto-close the quote character", () => {
    const state = EditorState.create({ extensions: [scala()] })
    const config = state.languageDataAt<{ brackets: string[] }>("closeBrackets", 0)[0]
    expect(config?.brackets).not.toContain("'")
  })
})
