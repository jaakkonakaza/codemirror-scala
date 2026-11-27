import { fileURLToPath } from "node:url"
import { expect, test } from "@playwright/test"

declare global {
  interface Window {
    lspReviewFixture: Awaited<
      ReturnType<typeof import("./lsp-review-fixture.js").createLspReviewFixture>
    >
  }
}

test.beforeEach(async ({ page }) => {
  await page.goto("/")
  await page.evaluate(
    async (path) => {
      const fixture = await import(path)
      window.lspReviewFixture = await fixture.createLspReviewFixture()
    },
    `/@fs${fileURLToPath(new URL("./lsp-review-fixture.ts", import.meta.url))}`,
  )
})

test.afterEach(async ({ page }) => {
  await page.evaluate(() => window.lspReviewFixture.destroy())
})

test("compiler refresh reaches every session editor and surviving editors after teardown", async ({
  page,
}) => {
  await expect.poll(() => page.evaluate(() => window.lspReviewFixture.semanticRequests())).toBe(2)
  await page.evaluate(() => window.lspReviewFixture.refresh())
  await expect.poll(() => page.evaluate(() => window.lspReviewFixture.semanticRequests())).toBe(4)
  await page.evaluate(() => {
    window.lspReviewFixture.destroyFirst()
    window.lspReviewFixture.refresh()
  })
  await expect.poll(() => page.evaluate(() => window.lspReviewFixture.semanticRequests())).toBe(5)
})

test("saving another session's editor cannot overwrite this session's document", async ({
  page,
}) => {
  expect(await page.evaluate(() => window.lspReviewFixture.saveForeign())).toContain(
    "does not belong",
  )
  expect(await page.evaluate(() => window.lspReviewFixture.diskWrites())).toBe(0)
})

test("requests made in the socket-close microtask reject immediately", async ({ page }) => {
  const result = await page.evaluate(() => window.lspReviewFixture.dropAndRead())
  expect(result.error).toBe("Scala LSP session is closed")
  expect(result.elapsed).toBeLessThan(100)
})

test("destroying an editor during the save handshake prevents a detached disk write", async ({
  page,
}) => {
  await page.evaluate(() => window.lspReviewFixture.startDetachedSave())
  await expect.poll(() => page.evaluate(() => window.lspReviewFixture.pendingSaves())).toBe(1)
  expect(await page.evaluate(() => window.lspReviewFixture.finishDetachedSave())).toContain(
    "does not belong",
  )
  expect(await page.evaluate(() => window.lspReviewFixture.diskWrites())).toBe(0)
})

test("replacing an editor's LSP plugin during the save handshake prevents a disk write", async ({
  page,
}) => {
  await page.evaluate(() => window.lspReviewFixture.startDetachedSave())
  await expect.poll(() => page.evaluate(() => window.lspReviewFixture.pendingSaves())).toBe(1)
  expect(await page.evaluate(() => window.lspReviewFixture.finishReconfiguredSave())).toContain(
    "changed its Scala LSP session",
  )
  expect(await page.evaluate(() => window.lspReviewFixture.diskWrites())).toBe(0)
})

test("explicit saves on a closed session reject instead of reporting success", async ({ page }) => {
  expect(await page.evaluate(() => window.lspReviewFixture.closeAndSave())).toBe(
    "Scala LSP session is closed",
  )
  expect(await page.evaluate(() => window.lspReviewFixture.diskWrites())).toBe(0)
})

const formatted = {
  forbidden: 0,
  fixed: 0,
  code: "def greet(name: String): String\n",
  strong: "greeting",
  items: 2,
  links: [["https://docs.example.org/guide", "noopener noreferrer", "_blank"]],
}

for (const [name, render] of [
  ["connectScalaLsp", () => window.lspReviewFixture.documentation()],
  [
    "safeLspDocumentation around a host's own client",
    () => window.lspReviewFixture.hostDocumentation(),
  ],
] as const)
  test(`${name} renders hostile documentation as inert, formatted DOM`, async ({ page }) => {
    const requests: string[] = []
    page.on("request", (request) => {
      if (request.url().includes("evil.example")) requests.push(request.url())
    })
    await page.route("**/*evil.example/**", (route) => route.abort())
    const url = page.url()
    const rendered = await page.evaluate(render)

    expect(Object.keys(rendered)).toEqual(["hover", "completion", "signature"])
    expect(rendered.signature).toHaveLength(2)
    for (const surface of Object.values(rendered).flat()) {
      expect(surface).toMatchObject(formatted)
      // Markup the allowlist does not know stays visible as text.
      expect(surface.text).toContain('<meta http-equiv="refresh"')
      expect(surface.text).toContain("<script>window.__pwned=1</script>")
      expect(surface.text).not.toContain("```")
    }

    for (const target of await page.locator(".documentation-stage :is(a, button, p, li)").all())
      await target.dispatchEvent("click").catch(() => {})
    await page.waitForTimeout(500)
    expect(page.url()).toBe(url)
    expect(requests).toEqual([])
    expect(await page.evaluate(() => window.lspReviewFixture.pwned())).toBeNull()
  })

test("formatDocumentation: false shows the Markdown source as plain text", async ({ page }) => {
  const url = page.url()
  const rendered = await page.evaluate(() => window.lspReviewFixture.plainDocumentation())
  for (const surface of Object.values(rendered).flat()) {
    expect(surface.elements).toBe(0)
    expect(surface.text).toContain("```scala")
    expect(surface.text).toContain("**greeting**")
  }
  await page.waitForTimeout(300)
  expect(page.url()).toBe(url)
})

test("the string renderer emits only allowlisted markup", async ({ page }) => {
  const result = await page.evaluate(() => {
    const host = document.createElement("div")
    host.innerHTML = window.lspReviewFixture.markdownToHtml()
    document.body.append(host)
    const tags = [...new Set([...host.querySelectorAll("*")].map((element) => element.tagName))]
    const attributes = [
      ...new Set(
        [...host.querySelectorAll("*")].flatMap((element) =>
          [...element.attributes].map((attribute) => `${element.tagName}.${attribute.name}`),
        ),
      ),
    ]
    return { tags: tags.sort(), attributes: attributes.sort(), text: host.textContent ?? "" }
  })
  expect(result.tags).toEqual(["A", "CODE", "LI", "P", "PRE", "STRONG", "UL"])
  expect(result.attributes).toEqual(["A.href", "A.rel", "A.target", "CODE.class"])
  expect(result.text).toContain("<script>window.__pwned=1</script>")
  await page.waitForTimeout(300)
  expect(await page.evaluate(() => window.lspReviewFixture.pwned())).toBeNull()
})

test("compiler diagnostics are plain text even with formatted documentation", async ({ page }) => {
  const url = page.url()
  const rendered = await page.evaluate(() => window.lspReviewFixture.diagnostic())
  expect(rendered).toHaveLength(1)
  expect(rendered[0]?.elements).toEqual([])
  expect(rendered[0]?.whiteSpace).toBe("pre-wrap")
  expect(rendered[0]?.text).toBe(
    "constructor <init> in class Secret cannot be accessed as a member of <none>\n" +
      "did you mean __init__ or *x*?\n\n" +
      "    where:    A is a type variable with constraint <: Ordered[A]\n" +
      '<meta http-equiv="refresh" content="0;url=https://evil.example/diagnostic">',
  )
  await page.waitForTimeout(300)
  expect(page.url()).toBe(url)
})

test("a disk write that is never acknowledged does not turn later saves into conflicts", async ({
  page,
}) => {
  const result = await page.evaluate(() => window.lspReviewFixture.saveAfterLostWrite())
  expect(result.lost).toBe("Timed out waiting for scala/writeFile")
  expect(result.next).toBe("saved")
  expect(result.disk).toBe("foo() // one // two")
  expect(result.editor).toBe(result.disk)
})

test("an external edit after an unacknowledged write is still reported as a conflict", async ({
  page,
}) => {
  const result = await page.evaluate(() => window.lspReviewFixture.saveAfterLostWrite(true))
  expect(result.lost).toBe("Timed out waiting for scala/writeFile")
  expect(result.next).toContain("File changed on disk")
  expect(result.disk).toBe("changed elsewhere")
})

test("a session saves its editor when another language server was attached later", async ({
  page,
}) => {
  const result = await page.evaluate(() => window.lspReviewFixture.saveBesideAnotherServer())
  expect(result.latestIsOther).toBe(true)
  expect(result.result).toBe("saved")
  expect(result.disk).toBe("foo() // shared")
})

for (const closeWhileSaving of [true, false])
  test(`an idle save ${closeWhileSaving ? "underway" : "scheduled"} at close() is not reported as a failure`, async ({
    page,
  }) => {
    const result = await page.evaluate(
      (underway) => window.lspReviewFixture.idleSaveAroundClose(underway),
      closeWhileSaving,
    )
    expect(result.errors).toEqual([])
    expect(result.writes).toBe(0)
    expect(result.explicit).toBe("Scala LSP session is closed")
  })

test("idle-save failures on an open session still reach onSaveError", async ({ page }) => {
  expect(await page.evaluate(() => window.lspReviewFixture.idleSaveFailure())).toEqual([
    "Load the document before saving to disk",
  ])
})

test("published diagnostics re-request semantic tokens without a refresh request", async ({
  page,
}) => {
  await expect.poll(() => page.evaluate(() => window.lspReviewFixture.semanticRequests())).toBe(2)
  await page.evaluate(() => window.lspReviewFixture.publishDiagnostics())
  await expect.poll(() => page.evaluate(() => window.lspReviewFixture.semanticRequests())).toBe(4)
})

test("semanticHighlighting: false requests no semantic tokens", async ({ page }) => {
  expect(await page.evaluate(() => window.lspReviewFixture.disabledSemanticRequests())).toBe(0)
})
