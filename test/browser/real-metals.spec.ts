import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { expect, test } from "@playwright/test"

test("loads a real file, imports the build, and shows compiler errors after saving", async ({
  page,
}) => {
  const workspace = process.env.CODEMIRROR_SCALA_REAL_BROWSER_WORKSPACE
  const endpoint = process.env.CODEMIRROR_SCALA_REAL_BROWSER_URL
  const token = process.env.CODEMIRROR_SCALA_REAL_BROWSER_TOKEN
  test.skip(!workspace || !endpoint || !token, "Set CODEMIRROR_SCALA_REAL_METALS_COMMAND to opt in")
  if (!workspace || !endpoint || !token) return
  test.setTimeout(180_000)
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text())
  })

  const semanticRequests = new Set<string>()
  let semanticTokenCount = 0
  const rpc = (payload: string | Buffer) => {
    try {
      return JSON.parse(String(payload)) as {
        id?: string | number
        method?: string
        result?: { data?: unknown } | null
      }
    } catch {
      return {}
    }
  }
  page.on("websocket", (socket) => {
    socket.on("framesent", (frame) => {
      const message = rpc(frame.payload)
      if (message.method === "textDocument/semanticTokens/full")
        semanticRequests.add(String(message.id))
    })
    socket.on("framereceived", (frame) => {
      const message = rpc(frame.payload)
      const data = message.result?.data
      if (semanticRequests.has(String(message.id)) && Array.isArray(data))
        semanticTokenCount = Math.max(semanticTokenCount, data.length / 5)
    })
  })
  const path = `${workspace}/src/main/scala/Main.scala`
  await page.goto("/")
  if (process.env.CODEMIRROR_SCALA_REAL_BUILD_SERVER === "sbt")
    await page.getByLabel("Build server").selectOption("sbt")
  await page.getByLabel("Endpoint").fill(endpoint)
  await page.getByLabel("Token").fill(token)
  await page.getByLabel("Workspace URI").fill(pathToFileURL(workspace).href)
  await page.getByLabel("Document URI").fill(pathToFileURL(path).href)
  await page.getByLabel("Save edits to disk").check()
  await page.getByRole("button", { name: "Connect Metals" }).click()
  await expect(page.getByText("Metals connected")).toBeVisible({ timeout: 45_000 })
  await expect(page.locator(".cm-content")).toContainText("enum Greeting")
  await page.getByRole("button", { name: "Import build", exact: true }).click()
  await expect(page.getByText("Build imported", { exact: true })).toBeVisible({ timeout: 120_000 })

  await expect.poll(() => semanticTokenCount, { timeout: 60_000 }).toBeGreaterThan(0)
  await page
    .locator(".cm-line")
    .filter({ hasText: "enum Greeting" })
    .getByText("Greeting", { exact: true })
    .hover()
  const hover = page.locator(".cm-lsp-hover-tooltip")
  await expect(hover.locator("pre code")).toBeVisible({ timeout: 10000 })
  await expect(hover).not.toContainText("```")
  await expect(hover).toHaveCSS("padding-top", "12px")
  await page.locator(".cm-content").click()
  await page.keyboard.press("ControlOrMeta+End")
  await page.keyboard.press("Enter")
  await page.keyboard.type('val browserFailure: Int = "wrong"')
  await page.getByRole("button", { name: "Save file", exact: true }).click()
  await expect(page.getByText("File saved", { exact: true })).toBeVisible()
  expect(await readFile(path, "utf8")).toContain('val browserFailure: Int = "wrong"')
  await expect(page.locator(".cm-gutter-lint .cm-lint-marker-error").first()).toBeVisible({
    timeout: 60_000,
  })
  expect(errors).toEqual([])
  await page.getByRole("button", { name: "Disconnect" }).click()
})
