import { fileURLToPath } from "node:url"
import { expect, test } from "@playwright/test"

declare global {
  interface Window {
    semanticFixture: ReturnType<typeof import("./semantic-fixture.js").createFixture>
  }
}

test("semantic colors override syntax, discard late responses, and fall back on disconnect", async ({
  page,
}) => {
  await page.goto("/")
  await page.evaluate(
    async (path) => {
      const fixture = await import(path)
      window.semanticFixture = fixture.createFixture()
    },
    `/@fs${fileURLToPath(new URL("./semantic-fixture.ts", import.meta.url))}`,
  )
  const token = page
    .locator("#semantic-fixture .cm-line span")
    .filter({ hasText: /^(foo|bar)$/ })
    .last()
  await expect(token).toHaveCSS("color", "rgb(255, 0, 0)")
  await expect.poll(() => page.evaluate(() => window.semanticFixture.pending.length)).toBe(1)
  await page.evaluate(() => {
    window.semanticFixture.respond(0)
  })
  await expect(token).toHaveCSS("color", "rgb(0, 128, 0)")
  await page.evaluate(() => window.semanticFixture.edit())
  await expect(token).toHaveCSS("color", "rgb(255, 0, 0)")
  await expect.poll(() => page.evaluate(() => window.semanticFixture.pending.length)).toBe(1)
  await page.evaluate(() => {
    window.semanticFixture.edit()
    window.semanticFixture.respond(1)
  })
  await expect(token).toHaveCSS("color", "rgb(255, 0, 0)")
  await expect.poll(() => page.evaluate(() => window.semanticFixture.pending.length)).toBe(1)
  await page.evaluate(() => window.semanticFixture.respond(1))
  await expect(token).toHaveCSS("color", "rgb(0, 0, 255)")
  // Keep existing colors during edits and compiler refresh bursts until a current response arrives.
  await page.evaluate(() => window.semanticFixture.append())
  await expect(token).toHaveCSS("color", "rgb(0, 0, 255)")
  await expect.poll(() => page.evaluate(() => window.semanticFixture.pending.length)).toBe(1)
  await page.evaluate(() => {
    window.semanticFixture.refresh()
    window.semanticFixture.refresh()
    window.semanticFixture.refresh()
  })
  await expect(token).toHaveCSS("color", "rgb(0, 0, 255)")
  // This response predates the compiler refresh. Its classifications must
  // not overwrite the displayed colors, even though the document is unchanged.
  await page.evaluate(() => window.semanticFixture.respond(0))
  await expect(token).toHaveCSS("color", "rgb(0, 0, 255)")
  await expect.poll(() => page.evaluate(() => window.semanticFixture.pending.length)).toBe(1)
  await page.evaluate(() => window.semanticFixture.respond(1))
  await expect(token).toHaveCSS("color", "rgb(0, 0, 255)")
  await page.evaluate(() => window.semanticFixture.abort())
  await expect(token).toHaveCSS("color", "rgb(255, 0, 0)")
  await page.evaluate(() => window.semanticFixture.destroy())
})

test("semantic colors use the enclosing language scope for scoped highlighting themes", async ({
  page,
}) => {
  await page.goto("/")
  await page.evaluate(
    async (path) => {
      const fixture = await import(path)
      window.semanticFixture = fixture.createFixture(true)
    },
    `/@fs${fileURLToPath(new URL("./semantic-fixture.ts", import.meta.url))}`,
  )
  const token = page.locator("#semantic-fixture .cm-line span").filter({ hasText: /^foo$/ }).last()
  await expect(token).toHaveCSS("color", "rgb(255, 0, 0)")
  await expect.poll(() => page.evaluate(() => window.semanticFixture.pending.length)).toBe(1)
  await page.evaluate(() => window.semanticFixture.respond(0))
  await expect(token).toHaveCSS("color", "rgb(0, 128, 0)")
  await page.evaluate(() => window.semanticFixture.destroy())
})

test("semantic declarations preserve custom definition colors", async ({ page }) => {
  await page.goto("/")
  await page.evaluate(
    async (path) => {
      const fixture = await import(path)
      window.semanticFixture = fixture.createFixture(false, true)
    },
    `/@fs${fileURLToPath(new URL("./semantic-fixture.ts", import.meta.url))}`,
  )
  const token = page.locator("#semantic-fixture .cm-line span").filter({ hasText: /^foo$/ }).last()
  await expect(token).toHaveCSS("color", "rgb(255, 165, 0)")
  await expect.poll(() => page.evaluate(() => window.semanticFixture.pending.length)).toBe(1)
  await page.evaluate(() => window.semanticFixture.respond(0, 1))
  await expect(token).toHaveCSS("color", "rgb(255, 165, 0)")
  await page.evaluate(() => window.semanticFixture.destroy())
})

async function open(page: import("@playwright/test").Page, definition = false) {
  await page.goto("/")
  await page.evaluate(
    async ([path, declares]) => {
      const fixture = await import(path as string)
      window.semanticFixture = fixture.createFixture(false, declares)
    },
    [
      `/@fs${fileURLToPath(new URL("./semantic-fixture.ts", import.meta.url))}`,
      definition,
    ] as const,
  )
  await expect.poll(() => page.evaluate(() => window.semanticFixture.pending.length)).toBe(1)
  return page.locator("#semantic-fixture .cm-line span").filter({ hasText: /^foo$/ }).last()
}

test("typing elsewhere moves semantic decorations without resolving them again", async ({
  page,
}) => {
  const token = await open(page, true)
  await page.evaluate(() => window.semanticFixture.respond(1))
  await expect(token).toHaveCSS("color", "rgb(0, 0, 255)")
  const painted = await page.evaluate(() => window.semanticFixture.paints())
  expect(painted).toBeGreaterThan(0)
  await page.evaluate(() => {
    window.semanticFixture.type(25)
    window.semanticFixture.prepend()
  })

  await expect(token).toHaveCSS("color", "rgb(0, 0, 255)")
  await expect(page.locator("#semantic-fixture .cm-line").first()).toHaveText(
    /^ {2}val foo = 1x{25}$/,
  )
  expect(await page.evaluate(() => window.semanticFixture.paints())).toBe(painted)
  await page.evaluate(() => window.semanticFixture.destroy())
})

test("deprecated tokens are struck through, with or without a semantic color", async ({ page }) => {
  const token = await open(page)
  // "variable" + deprecated (bit 2)
  await page.evaluate(() => window.semanticFixture.respond(0, 4))
  await expect(token).toHaveCSS("color", "rgb(0, 128, 0)")
  await expect(token).toHaveCSS("text-decoration-line", "line-through")
  await page.evaluate(() => window.semanticFixture.refresh())
  await expect.poll(() => page.evaluate(() => window.semanticFixture.pending.length)).toBe(1)
  await page.evaluate(() => window.semanticFixture.respond(0))
  await expect(token).toHaveCSS("text-decoration-line", "none")
  await page.evaluate(() => window.semanticFixture.destroy())
})

test("readonly variables are constants and defaultLibrary types are standard", async ({ page }) => {
  const token = await open(page)
  // "variable" + readonly (bit 3)
  await page.evaluate(() => window.semanticFixture.respond(0, 8))
  await expect(token).toHaveCSS("color", "rgb(128, 0, 128)")
  await page.evaluate(() => window.semanticFixture.refresh())
  await expect.poll(() => page.evaluate(() => window.semanticFixture.pending.length)).toBe(1)
  // "type" + defaultLibrary (bit 4)
  await page.evaluate(() => window.semanticFixture.respond(1, 16))
  await expect(token).toHaveCSS("color", "rgb(0, 128, 128)")
  await page.evaluate(() => window.semanticFixture.destroy())
})

test("a rejected request keeps the displayed colors and a null result clears them", async ({
  page,
}) => {
  const token = await open(page)
  await page.evaluate(() => window.semanticFixture.respond(1))
  await expect(token).toHaveCSS("color", "rgb(0, 0, 255)")
  await page.evaluate(() => window.semanticFixture.refresh())
  await expect.poll(() => page.evaluate(() => window.semanticFixture.pending.length)).toBe(1)
  await page.evaluate(() => window.semanticFixture.reject())
  await page.waitForTimeout(100)
  await expect(token).toHaveCSS("color", "rgb(0, 0, 255)")

  await page.evaluate(() => window.semanticFixture.refresh())
  await expect.poll(() => page.evaluate(() => window.semanticFixture.pending.length)).toBe(1)
  await page.evaluate(() => window.semanticFixture.respondWith(null))
  await expect(token).toHaveCSS("color", "rgb(255, 0, 0)")
  await page.evaluate(() => window.semanticFixture.destroy())
})
