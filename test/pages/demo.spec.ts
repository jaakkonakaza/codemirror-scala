import { expect, test } from "@playwright/test"

test("the production demo loads under the Pages repository path", async ({ page }) => {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text())
  })
  page.on("response", (response) => {
    if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`)
  })

  const base = process.env.DEMO_BASE_PATH || "/"
  await page.goto(base)
  await expect(page.getByRole("heading", { name: "Scala CodeMirror playground" })).toBeVisible()
  const editor = page.getByRole("textbox", { name: "Scala source code" })
  await expect(editor).toContainText("given Show[Planet] with")
  expect(await editor.locator("span").count()).toBeGreaterThan(10)
  await expect(page.getByRole("button", { name: "Copy and open in Scastie" })).toBeEnabled()
  await expect(page.getByRole("link", { name: "GitHub", exact: true })).toHaveAttribute(
    "href",
    "https://github.com/jaakkonakaza/codemirror-scala",
  )
  await editor.click()
  await page.keyboard.press("ControlOrMeta+End")
  await page.keyboard.type("\nval pagesSmoke = 42")
  await expect(editor).toContainText("val pagesSmoke = 42")
  expect(errors).toEqual([])
})
