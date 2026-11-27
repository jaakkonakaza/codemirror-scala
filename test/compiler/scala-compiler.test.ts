import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { scalaLanguage } from "../../dist/index.js"

const scalaCli =
  Bun.which("scala-cli") ??
  (() => {
    throw new Error(
      "scala-cli is required for compiler validation; run `nix shell nixpkgs#scala-cli -c bun run test:scalac`",
    )
  })()
const scalaVersion = "3.10.1"

function recoveryCount(source: string) {
  const tree = scalaLanguage.parser.parse(source)
  let count = 0
  const cursor = tree.cursor()
  do {
    if (cursor.type.isError) count += 1
  } while (cursor.next())
  return count
}

async function compileWithParser(sourceFile: string) {
  const process = Bun.spawn(
    [
      scalaCli,
      "compile",
      sourceFile,
      "--scala",
      scalaVersion,
      "--server=false",
      "--scalac-option",
      "-Ystop-after:parser",
      "--scalac-option",
      "-preview",
      "--scalac-option",
      "-experimental",
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ])
  return { exitCode, output: `${stdout}\n${stderr}`.trim() }
}

describe("real Scala compiler parser", () => {
  let workspace: string

  beforeAll(async () => {
    workspace = await mkdtemp(join(tmpdir(), "codemirror-scala-scalac-"))
  })

  afterAll(async () => {
    if (workspace) await rm(workspace, { recursive: true, force: true })
  })

  test("accepts the Scala 3 syntax represented by the editor grammar", async () => {
    const sourceFile = join(workspace, "Positive.scala")
    await Bun.write(
      sourceFile,
      `import scala.language.experimental.{erasedDefinitions, modularity}

enum Color:
  case Red, Blue

into trait Modifier:
  tracked val member: Int

erased val erasedValue: Int = 1
def + (left: Int, right: Int) = left + right

val triple = """a\\"""
val nested = s"\${ { val n = 1; n }; "inner" }"

class Outer:
  def answer =
    42
end Outer

val plainInterpolationText = """\${notInterpolation"""
val nestedInterpolation = s"\${ "}" + "{" /* } */ }"

class AcrossBlankLine:

  val member = 1

def ==(value: Any): Boolean = true
def +=(value: Int): Unit = ()

def +(value: Int) =
  value
end +

def braced = {
  if true then
    println("yes")
}
// Review regressions: longest-match operators and extra closing quotes.
def <:<(value: Int) = value
def <->(value: Int) = value
def >:>(value: Int) = value
def <=>(value: Int) = value
def ==>(value: Int) = value
def =>+(value: Int) = value
def ?=>+(value: Int) = value
def =>>+(value: Int) = value
val escapedDollar = s"""$\${"""
val escapedPairs = s"""$$$\${"""
val realInterpolationAfterDollar = s"""$$\${1}"""
val extraQuote = """a""""
/** documentation *//* adjacent comment */val commented = 1

val multilineInterpolation = s"\${
  val n = 1
  n
}"

def nestedArgument = call(
  {
    def answer =
      42
    val other = 1
  }
)

def parenControl = {
  if /* header */ ((true)) // reason
    println("yes")
  while (false) // reason
    println("no")
  for (n <- List(1)) // reason
    println(n)
}

// Third review: character literals, end markers, extensions, soft keywords.
val braceChar = '{'
val bracketChar = '['
def charCase(c: Char) = c match
  case '{' => 1
  case '[' => 2
  case _ => 0

def endInExpressions(r: Range, start: Int) =
  val e = r.end max 3
  val n = r.end - start
  e + n

object WithMarkers:
  def f =
    1
/* column-zero block comment */
  end f
  def g = 2
end WithMarkers

extension (x: Int) def twice = x * 2

object Extensions:
  extension (x: Int)
    def thrice = x * 3
  def after = 1

object BracedExtensions {
  extension (x: Int)
    def quadruple = x * 4
  def after = 1
}

def usingParameter(using context: Int) = context
def callUsing = usingParameter(using 1)
import scala.collection.mutable as mut
import scala.collection.{immutable as imm}
case class Point(x: Int) derives CanEqual
inline def inlineIf(inline c: Boolean) = inline if c then 1 else 2
class Tracked(tracked val size: Int)
def →(other: Int) = other
val arrow = 1 → 2
val λ = 1
var count: Int = 0
given ord: Ordering[Int] = Ordering.Int
val (first, second) = (1, 2)

// Fourth round: enum cases, inline match, type positions, interpolations.
enum Shape(val sides: Int) derives CanEqual:
  case Triangle extends Shape(3)
  case Square extends Shape(4)
  case Polygon(n: Int) extends Shape(n)
enum Braced { case A, B; case C(x: Int) }
transparent inline def describe(inline x: Any): String =
  inline x match
    case _: Int => "int"
    case _ => "other"
inline def describeParen(x: Int): Int = inline (x) match
  case 1 => 2
  case _ => 3
def typed[T <: AnyRef](xs: List[T], f: (name: String, age: Int) => Boolean): Map[String, T] =
  xs.map: x =>
    x
  Map.empty
val lambdaTyped = (y: Int) => y
val named = "world"
val greeting = s"Hello $named and \${named.length + 1} $$ done"
val formatted = f"\${1.5}%.2f"
class ColumnZero(
val x: Int,
private val y: Int)
import scala.collection.mutable
import scala.collection.immutable

// Review regressions: multiplication continuation and colon-lambda headers.
val negated = !true
val complemented = ~1
val symbolicBang = a !
  b
val symbolicTilde = a ~
  b
val product = 2 *
  3
val inlineMemberLambda = xs.map: x =>
  helper(x)
val inlineUnqualifiedLambda = map: x =>
  helper(x)
val inlineGenericLambda = xs.map[Int]: (x: Int) =>
  helper(x)
val inlineCommentLambda = xs.map: x /* comment */ =>
  helper(x)
val commentSeparatedCall = transform[String /* ] */] /* note */ (value)
`,
    )

    const source = await Bun.file(sourceFile).text()
    expect(recoveryCount(source)).toBe(0)
    const result = await compileWithParser(sourceFile)
    expect(result.exitCode, result.output).toBe(0)
  }, 120_000)

  test("rejects syntax for which the editor parser creates a recovery node", async () => {
    const sourceFile = join(workspace, "Negative.scala")
    const source = "def x = 1 def y = 2\n"
    await Bun.write(sourceFile, source)

    expect(recoveryCount(source)).toBeGreaterThan(0)
    const result = await compileWithParser(sourceFile)
    expect(result.exitCode).not.toBe(0)
    expect(result.output).toContain("error")
  }, 120_000)
})
