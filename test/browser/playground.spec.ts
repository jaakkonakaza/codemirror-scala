import { readFile, writeFile } from "node:fs/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { expect, type Page, test } from "@playwright/test"

const pristineSource = fileURLToPath(
  new URL("../fixtures/metals-workspace/src/main/scala/Main.scala", import.meta.url),
)

// Every test starts from the pristine fixture, so none depends on the edits
// an earlier test saved into the shared disposable workspace.
test.beforeEach(async () => {
  const workspace = process.env.CODEMIRROR_SCALA_BROWSER_WORKSPACE
  if (workspace)
    await writeFile(`${workspace}/src/main/scala/Main.scala`, await readFile(pristineSource))
})

function bridgeSettings(kind: "" | "EXITING_" | "READONLY_" = "") {
  const endpoint = process.env[`CODEMIRROR_SCALA_BROWSER_${kind}BRIDGE_URL`]
  const token = process.env[`CODEMIRROR_SCALA_BROWSER_${kind}BRIDGE_TOKEN`]
  const workspace = process.env.CODEMIRROR_SCALA_BROWSER_WORKSPACE
  if (!endpoint || !token || !workspace) throw new Error("Bun browser bridge is not configured")
  return { endpoint, token, workspace, path: `${workspace}/src/main/scala/Main.scala` }
}

async function connect(
  page: Page,
  { endpoint, token, workspace, path }: ReturnType<typeof bridgeSettings>,
  saveToDisk: boolean,
) {
  await page.goto("/")
  await page.getByLabel("Endpoint").fill(endpoint)
  await page.getByLabel("Token").fill(token)
  await page.getByLabel("Workspace URI").fill(pathToFileURL(workspace).href)
  await page.getByLabel("Document URI").fill(pathToFileURL(path).href)
  await page.getByLabel("Save edits to disk").setChecked(saveToDisk)
  await page.getByRole("button", { name: "Connect Metals" }).click()
}

test("renders a working Scala 3 editor", async ({ page }) => {
  await page.goto("/")
  await expect(page.getByRole("heading", { name: "Scala CodeMirror playground" })).toBeVisible()
  const workbench = page.locator(".workbench")
  const restingBorder = await workbench.evaluate((el) => getComputedStyle(el).borderTopColor)
  await expect(page.locator(".cm-editor")).toBeVisible()
  await expect(page.locator(".cm-content")).toContainText("given Show[Planet] with")
  expect(await page.locator(".cm-content span").count()).toBeGreaterThan(10)
  const foldMarker = page.locator('.cm-foldGutter span[title="Fold line"]').first()
  await expect(foldMarker).toBeVisible()
  await foldMarker.click()
  await expect(
    page.locator('.cm-foldGutter span[title="Unfold line"]:visible').first(),
  ).toBeVisible()

  const status = page.locator(".status")
  await expect(status).toBeHidden()
  await expect(status).toHaveAttribute("role", "status")
  await expect(status).toHaveAttribute("aria-live", "polite")

  await page.locator(".cm-content").click()
  await expect(page.locator(".cm-editor")).toHaveClass(/cm-focused/)
  await expect
    .poll(() => workbench.evaluate((el) => getComputedStyle(el).borderTopColor))
    .not.toBe(restingBorder)
})

test("follows the system color scheme", async ({ browser }) => {
  // GitHub keyword colors are #ff7b72 in Dark and #d73a49 in Light.
  const keyword = (page: import("@playwright/test").Page) =>
    page.locator(".cm-content span", { hasText: /^enum$/ }).first()
  const darkKeyword = "rgb(255, 123, 114)"
  const dark = await browser.newPage({ colorScheme: "dark" })
  await dark.goto("/")
  await expect(keyword(dark)).toHaveCSS("color", darkKeyword)
  const darkBackground = await dark.evaluate(() => getComputedStyle(document.body).backgroundColor)
  await dark.close()

  const light = await browser.newPage({ colorScheme: "light" })
  await light.goto("/")
  await expect(keyword(light)).toHaveCSS("color", "rgb(215, 58, 73)")
  const lightBackground = await light.evaluate(
    () => getComputedStyle(document.body).backgroundColor,
  )
  expect(lightBackground).not.toBe(darkBackground)

  await light.emulateMedia({ colorScheme: "dark" })
  await expect(keyword(light)).toHaveCSS("color", darkKeyword)
  await light.close()
})

test("requires a real Scala document inside the Metals workspace", async ({ page }) => {
  await page.goto("/")
  const documentUri = page.getByLabel("Document URI")
  await expect(documentUri).toHaveValue("file:///tmp/scala-project/src/main/scala/Main.scala")

  await documentUri.fill("file:///tmp/another-project/Main.scala")
  await page.getByRole("button", { name: "Connect Metals" }).click()
  const error = page.getByRole("alert")
  await expect(error).toHaveText("Choose a .scala document inside the workspace.")
  await expect(documentUri).toHaveAttribute("aria-invalid", "true")
  await expect(documentUri).toBeFocused()
  // Form validation leaves the connection status unchanged.
  await expect(page.locator(".status")).toBeHidden()

  await documentUri.fill("file:///tmp/scala-project/src/main/scala/Main.scala")
  await page.getByRole("button", { name: "Connect Metals" }).click()
  await expect(error).toBeHidden()
  await expect(documentUri).not.toHaveAttribute("aria-invalid", "true")
})

test("rejects URI queries, fragments, and a filesystem-root workspace", async ({ page }) => {
  await page.goto("/")
  const connect = page.getByRole("button", { name: "Connect Metals" })
  await page.getByLabel("Document URI").fill("file:///tmp/scala-project/Main.scala?x=1#y")
  await connect.click()
  await expect(page.getByRole("alert")).toHaveText(
    "File URIs cannot contain a query (?) or fragment (#).",
  )

  await page.getByLabel("Workspace URI").fill("file:///")
  await page.getByLabel("Document URI").fill("file:///Main.scala")
  await connect.click()
  await expect(page.getByRole("alert")).toHaveText(
    "Choose a workspace directory below the filesystem root.",
  )
  await expect(page.getByLabel("Workspace URI")).toBeFocused()
})

test("reports blocked Scastie and clipboard actions", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "open", { value: () => null })
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: () => Promise.reject(new Error("denied")) },
    })
  })
  await page.goto("/")
  await page.getByRole("button", { name: "Copy and open in Scastie" }).click()
  await expect(page.getByText("Scastie unavailable")).toBeVisible()
  await expect(page.locator(".status")).toHaveAttribute("data-state", "error")
  await expect(page.locator(".cm-editor")).toHaveClass(/cm-focused/)
})

test("copies the buffer and opens Scastie in a new tab", async ({ page }) => {
  await page.addInitScript(() => {
    const calls: unknown[][] = []
    const popup = {
      opener: window as Window | null,
      location: { replace: (url: string) => calls.push(["replace", url]) },
    }
    Object.assign(window, { scastieCalls: calls, scastiePopup: popup })
    Object.defineProperty(window, "open", {
      value: (...args: unknown[]) => {
        calls.push(["open", ...args])
        return popup
      },
    })
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          calls.push(["clipboard", text])
        },
      },
    })
  })
  await page.goto("/")
  await page.locator(".cm-content").click()
  await page.keyboard.press("ControlOrMeta+End")
  // The sample ends with a newline, so this types on an empty last line.
  await page.keyboard.type("@main def scastieCheck = ()")
  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: "Copy and open in Scastie" }).click()

  await expect(page.getByText("Scastie opened")).toBeVisible()
  await expect(page.getByText("Source copied to the clipboard")).toBeVisible()
  await expect(page.locator(".status")).toHaveAttribute("data-state", "ok")
  const { calls, opener } = await page.evaluate(() => {
    const state = window as unknown as {
      scastieCalls: unknown[][]
      scastiePopup: { opener: unknown }
    }
    return { calls: state.scastieCalls, opener: state.scastiePopup.opener }
  })
  expect(calls.map((call) => call[0])).toEqual(["clipboard", "open", "replace"])
  const copied = String(calls[0]?.[1])
  expect(copied.startsWith("// Scala 3 syntax")).toBe(true)
  expect(copied).toContain("given Show[Planet] with")
  expect(copied.endsWith("@main def scastieCheck = ()")).toBe(true)
  expect(calls[1]).toEqual(["open", "about:blank", "_blank"])
  expect(calls[2]).toEqual(["replace", "https://scastie.scala-lang.org/"])
  expect(opener).toBeNull()
})

test("connects the CodeMirror adapter and uses LSP completion", async ({ page }) => {
  const settings = bridgeSettings()
  const { workspace } = settings
  const original = await readFile(`${workspace}/src/main/scala/Main.scala`, "utf8")
  await connect(page, settings, true)

  await expect(page.getByText("Metals connected")).toBeVisible()
  await expect(page.getByText("edits save to disk after one second")).toBeVisible()
  await expect(page.locator(".cm-content")).toContainText("enum Greeting")
  await expect(page.getByRole("button", { name: "Connect Metals" })).toBeEnabled()
  await expect(page.locator(".cm-lintRange-warning").first()).toBeVisible()
  await expect(page.locator(".cm-gutter-lint")).toBeVisible()
  await expect(page.locator(".cm-gutter-lint .cm-lint-marker-warning").first()).toBeVisible()
  await page.locator(".cm-content").click()
  await page.keyboard.type(".")
  await expect(page.locator(".cm-tooltip-autocomplete")).toContainText("adapterCompletion")
  await page.keyboard.press("Escape")
  // The fake server publishes an error after the one-second idle save notification.
  await expect(page.locator(".cm-gutter-lint .cm-lint-marker-error").first()).toBeVisible({
    timeout: 10_000,
  })

  const saved = await readFile(`${workspace}/src/main/scala/Main.scala`, "utf8")
  expect(saved).not.toBe(original)
  expect(saved).toBe(
    await page
      .locator(".cm-line")
      .allTextContents()
      .then((lines) => lines.join("\n")),
  )
  await page.getByRole("button", { name: "Disconnect" }).click()
  await expect(page.getByText("Metals disconnected")).toBeVisible()
  await expect(page.getByText("Local completion restored")).toBeVisible()
  await expect(page.getByRole("button", { name: "Disconnect" })).toBeHidden()
  await page.locator(".cm-content").click()
  // A new statement separates keyword completion from the preceding member selection.
  await page.keyboard.press("ControlOrMeta+a")
  await page.keyboard.insertText("\n")
  await page.keyboard.type("whil")
  await expect(page.locator(".cm-tooltip-autocomplete")).toContainText("while")
})

test("restores local completion when Metals exits after connecting", async ({ page }) => {
  await connect(page, bridgeSettings("EXITING_"), false)

  await expect(page.getByText("Metals disconnected")).toBeVisible()
  await expect(
    page.getByText("Metals exited with code 9. Local completion restored."),
  ).toBeVisible()
  await expect(page.getByRole("button", { name: "Connect Metals" })).toBeEnabled()
  await expect(page.getByRole("button", { name: "Disconnect" })).toBeHidden()
  await page.locator(".cm-content").click()

  await page.keyboard.press("ControlOrMeta+a")
  await page.keyboard.insertText("\n")
  await page.keyboard.type("whil")
  await expect(page.locator(".cm-tooltip-autocomplete")).toContainText("while")
})

test("shows save conflicts and preserves external disk edits", async ({ page }) => {
  const workspace = process.env.CODEMIRROR_SCALA_BROWSER_WORKSPACE
  const endpoint = process.env.CODEMIRROR_SCALA_BROWSER_BRIDGE_URL
  const token = process.env.CODEMIRROR_SCALA_BROWSER_BRIDGE_TOKEN
  if (!workspace || !endpoint || !token) throw new Error("Browser bridge is not configured")
  const path = `${workspace}/src/main/scala/Main.scala`
  const original = await readFile(path, "utf8")
  try {
    await connect(page, bridgeSettings(), true)
    await expect(page.getByText("Metals connected")).toBeVisible()
    await writeFile(path, "// Changed by another editor\n")
    await page.locator(".cm-content").click()
    await page.keyboard.press("ControlOrMeta+End")
    await page.keyboard.type("// browser edit")
    await page.keyboard.press("ControlOrMeta+s")
    await expect(page.getByText("Save failed")).toBeVisible()
    await expect(page.getByText("File changed on disk; reload before saving")).toBeVisible()
    expect(await readFile(path, "utf8")).toBe("// Changed by another editor\n")
    await page.getByRole("button", { name: "Disconnect" }).click()
  } finally {
    await writeFile(path, original)
  }
})

test("prefills launch settings and loads the real file without placeholder URIs", async ({
  page,
}) => {
  const workspace = process.env.CODEMIRROR_SCALA_BROWSER_WORKSPACE
  const endpoint = process.env.CODEMIRROR_SCALA_BROWSER_BRIDGE_URL
  const token = process.env.CODEMIRROR_SCALA_BROWSER_BRIDGE_TOKEN
  if (!workspace || !endpoint || !token) throw new Error("Browser bridge is not configured")
  const rootUri = pathToFileURL(workspace).href
  const documentUri = pathToFileURL(`${workspace}/src/main/scala/Main.scala`).href
  await page.route("**/__scala_session", (route) =>
    route.fulfill({ json: { endpoint, token, rootUri, documentUri, writeFiles: true } }),
  )
  await page.goto("/")
  await expect(page.getByLabel("Workspace URI")).toHaveValue(rootUri)
  await expect(page.getByLabel("Document URI")).toHaveValue(documentUri)
  await expect(page.getByLabel("Token")).toHaveValue(token)
  await expect(page.getByLabel("Save edits to disk")).toBeChecked()
  await page.getByRole("button", { name: "Connect Metals" }).click()
  await expect(page.getByText("Metals connected")).toBeVisible()
  await expect(page.locator(".cm-content")).toContainText("enum Greeting")
  await page.getByRole("button", { name: "Disconnect" }).click()
})

test("renders hover signatures and Markdown documentation in a bounded tooltip", async ({
  page,
}) => {
  const workspace = process.env.CODEMIRROR_SCALA_BROWSER_WORKSPACE
  const endpoint = process.env.CODEMIRROR_SCALA_BROWSER_BRIDGE_URL
  const token = process.env.CODEMIRROR_SCALA_BROWSER_BRIDGE_TOKEN
  if (!workspace || !endpoint || !token) throw new Error("Browser bridge is not configured")
  await page.goto("/")
  await page.getByLabel("Endpoint").fill(endpoint)
  await page.getByLabel("Token").fill(token)
  await page.getByLabel("Workspace URI").fill(pathToFileURL(workspace).href)
  await page
    .getByLabel("Document URI")
    .fill(pathToFileURL(`${workspace}/src/main/scala/Main.scala`).href)
  await page.getByRole("button", { name: "Connect Metals" }).click()
  await expect(page.getByText("Metals connected")).toBeVisible()
  await page.locator(".cm-line").first().getByText("Greeting", { exact: true }).hover()
  const tooltip = page.locator(".cm-lsp-hover-tooltip")
  await expect(tooltip).toBeVisible()
  await expect(tooltip.locator("pre code")).toHaveText("enum Greeting\n")
  await expect(tooltip.locator("strong")).toHaveText("greetings")
  await expect(tooltip).not.toContainText("```")
  expect(await tooltip.locator("img, script, [onerror]").count()).toBe(0)
  await expect(tooltip).toHaveCSS("padding-top", "12px")
  expect(
    await tooltip.evaluate((element) => element.getBoundingClientRect().width),
  ).toBeLessThanOrEqual(640)
})

test("undo after connecting cannot autosave the previous buffer over the loaded file", async ({
  page,
}) => {
  const settings = bridgeSettings()
  const original = await readFile(settings.path, "utf8")
  await connect(page, settings, true)
  await expect(page.getByText("Metals connected")).toBeVisible()
  const content = page.locator(".cm-content")
  await expect(content).toContainText("enum Greeting")
  const undoAndWaitPastIdleSave = async () => {
    await content.click()
    await page.keyboard.press("ControlOrMeta+z")
    await page.keyboard.press("ControlOrMeta+z")

    await page.waitForTimeout(1600)
    await expect(content).toContainText("enum Greeting")
    await expect(content).not.toContainText("Scala 3 syntax")
    expect(await readFile(settings.path, "utf8")).toBe(original)
  }
  await undoAndWaitPastIdleSave()

  // Reconnecting must clear undo history to prevent restoring the previous buffer.
  await page.getByRole("button", { name: "Connect Metals" }).click()
  await expect(page.getByText("Metals connected")).toBeVisible()
  await undoAndWaitPastIdleSave()
  await expect(page.getByText("Save failed")).toBeHidden()
  await page.getByRole("button", { name: "Disconnect" }).click()
})

test("a read-only bridge still notifies Metals but never claims or attempts disk saves", async ({
  page,
}) => {
  const settings = bridgeSettings("READONLY_")
  const original = await readFile(settings.path, "utf8")
  await connect(page, settings, false)
  await expect(page.getByText("Metals connected")).toBeVisible()
  await expect(page.getByText("edits are not written to disk")).toBeVisible()
  await expect(page.getByRole("button", { name: "Save file" })).toBeHidden()
  await page.locator(".cm-content").click()
  await page.keyboard.press("ControlOrMeta+End")
  await page.keyboard.type("// not persisted")
  // The fake server publishes an error only when it receives didSave.
  await expect(page.locator(".cm-gutter-lint .cm-lint-marker-error").first()).toBeVisible({
    timeout: 10_000,
  })
  await expect(page.getByText("Save failed")).toBeHidden()
  await expect(page.getByText("Metals connected")).toBeVisible()
  expect(await readFile(settings.path, "utf8")).toBe(original)
  await page.getByRole("button", { name: "Disconnect" }).click()
})

test("paints Metals semantic colors after connecting and clears them on disconnect", async ({
  page,
}) => {
  await connect(page, bridgeSettings(), false)
  await expect(page.getByText("Metals connected")).toBeVisible()
  const color = (name: string) =>
    page
      .locator(".cm-line", { hasText: "def message" })
      .locator("span", { hasText: new RegExp(`^${name}$`) })
      .last()
      .evaluate((element) => getComputedStyle(element).color)
  // The fake server classifies only Greeting as a class.
  // Local syntax gives both type references the same color.
  const syntaxColor = await color("String")
  await expect.poll(() => color("Greeting"), { timeout: 10_000 }).not.toBe(syntaxColor)
  expect(await color("String")).toBe(syntaxColor)
  await page.getByRole("button", { name: "Disconnect" }).click()
  await expect(page.getByText("Metals disconnected")).toBeVisible()
  await expect.poll(() => color("Greeting")).toBe(syntaxColor)
})
