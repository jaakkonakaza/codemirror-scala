import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { scalaLanguage } from "../../dist/index.js"

const upstreamRoot = process.env.TREE_SITTER_SCALA_ROOT
if (!upstreamRoot) {
  throw new Error(
    "Set TREE_SITTER_SCALA_ROOT to a tree-sitter-scala checkout before running this test",
  )
}

type CorpusCase = {
  file: string
  title: string
  source: string
  scala3: boolean
}

function readCorpusCases(root: string): CorpusCase[] {
  const corpusDirectory = join(root, "test", "corpus")
  return readdirSync(corpusDirectory)
    .filter((file) => file.endsWith(".txt") && !file.includes("pending"))
    .flatMap((file) => {
      const content = readFileSync(join(corpusDirectory, file), "utf8")
      const sections = content.split(/^={20,}\s*$/m)
      const cases: CorpusCase[] = []

      for (let index = 1; index + 1 < sections.length; index += 2) {
        const title = sections[index]?.trim() ?? ""
        const testAndTree = sections[index + 1]?.split(/^-{20,}\s*$/m)
        if (!testAndTree || testAndTree.length < 2) continue
        const expectedTree = testAndTree[1] ?? ""
        // Recovery fixtures contain invalid syntax. Exclude them from the positive cases.
        if (expectedTree.includes("(ERROR") || /^:error$/m.test(title)) continue

        cases.push({
          file,
          title,
          source: (testAndTree[0] ?? "").replace(/^\s*\n/, "").replace(/\s*$/, "\n"),
          scala3: /Scala 3/i.test(title),
        })
      }
      return cases
    })
}

function recoveryNodes(source: string) {
  const tree = scalaLanguage.parser.parse(source)
  let count = 0
  const cursor = tree.cursor()
  do {
    if (cursor.type.isError) count += 1
  } while (cursor.next())
  return count
}

const cases = readCorpusCases(upstreamRoot)
const results = cases.map((fixture) => ({ ...fixture, errors: recoveryNodes(fixture.source) }))

function cleanCount(fixtures: typeof results) {
  return fixtures.filter((fixture) => fixture.errors === 0).length
}

describe("tree-sitter-scala positive corpus", () => {
  test("loads the expected breadth of upstream fixtures", () => {
    expect(cases).toHaveLength(242)
  })

  test("keeps literals, comments, and annotations recovery-free", () => {
    const lexicalCases = results.filter((fixture) =>
      ["annotations.txt", "comments.txt", "literals.txt"].includes(fixture.file),
    )
    expect(lexicalCases.length).toBeGreaterThanOrEqual(20)
    expect(lexicalCases.filter((fixture) => fixture.errors > 0)).toEqual([])
  })

  test("parses the full positive corpus without recovery", () => {
    const clean = cleanCount(results)
    const rate = clean / results.length
    console.log(
      `tree-sitter-scala: ${clean}/${results.length} recovery-free (${(rate * 100).toFixed(1)}%)`,
    )
    expect(results.filter((fixture) => fixture.errors > 0)).toEqual([])
  })

  test("parses every explicitly labeled Scala 3 fixture without recovery", () => {
    const scala3Cases = results.filter((fixture) => fixture.scala3)
    const clean = cleanCount(scala3Cases)
    console.log(`tree-sitter-scala Scala 3: ${clean}/${scala3Cases.length} recovery-free`)
    expect(scala3Cases).toHaveLength(76)
    expect(scala3Cases.filter((fixture) => fixture.errors > 0)).toEqual([])
  })
})
