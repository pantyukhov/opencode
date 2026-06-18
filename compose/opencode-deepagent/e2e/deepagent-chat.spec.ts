import { test, expect } from "@playwright/test"

// Realistic user path: open the bare root and chat. Verifies full UI rendering against real OpenAI.
test("open root, chat, and verify full UI rendering", async ({ page }) => {
  const errors: string[] = []
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()) })
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message))
  await page.addInitScript(() => localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })))

  // 1) bare root lands in a new chat
  await page.goto("/")
  const input = page.locator('[data-component="prompt-input"]')
  await expect(input).toBeVisible({ timeout: 25_000 })

  // 2) markdown reply renders as a real list. li only comes from the rendered assistant markdown,
  //    so li>=3 is a reliable "assistant reply rendered + complete" signal.
  await input.click()
  await page.keyboard.type("Reply with ONLY a markdown bulleted list of these three fruits: apple, banana, cherry.")
  await page.keyboard.press("Enter")
  await page.waitForURL(/\/session\/ses_/, { timeout: 20_000 })
  await expect.poll(() => page.locator("li").count(), { timeout: 45_000 }).toBeGreaterThanOrEqual(3)
  await page.screenshot({ path: "/tmp/final-1.png", fullPage: true })
  // working indicator cleared
  await expect(page.getByText("Thinking", { exact: true }).first()).toBeHidden({ timeout: 15_000 })

  // 3) multi-turn context — reply word "honey" is NOT in the prompt, so it can only be the reply
  await input.click()
  await page.keyboard.type("Now ignore fruits. What do bees make? Answer with one lowercase word.")
  await page.keyboard.press("Enter")
  await expect(page.getByText(/honey/i).first()).toBeVisible({ timeout: 45_000 })
  await page.waitForTimeout(800)
  await page.screenshot({ path: "/tmp/final-2.png", fullPage: true })

  // 4) reload persists history
  await page.reload()
  await expect.poll(() => page.locator("li").count(), { timeout: 20_000 }).toBeGreaterThanOrEqual(3)
  await expect(page.getByText(/honey/i).first()).toBeVisible({ timeout: 20_000 })
  await page.screenshot({ path: "/tmp/final-3.png", fullPage: true })

  console.log("ERRORS:", JSON.stringify(errors.slice(0, 15)))
  expect(errors).toEqual([])
})
