import assert from "node:assert/strict"
import { test } from "vitest"
import { launch } from "./browser.js"

test.runIf(process.env.LATCH_SCREENSHOT)("capture the store screenshot with a simulated card", async () => {
    const { setup, select } = await launch(false)
    const page = await setup()
    await select(page, "95", true)
    await page.mouse.move(0, 0)
    assert.equal(await page.locator("input:checked").count(), 1)
    assert.equal(await page.locator("#status").innerText(), "")
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.evaluate(() => {
        const sheet = document.styleSheets[0]
        sheet.insertRule(`
            body {
                display: flex; align-items: center; justify-content: center;
                gap: 80px; height: 100vh; color-scheme: light;
                background: linear-gradient(120deg, #073531, #006456);
            }
        `)
        sheet.insertRule(`
            body::before {
                content: "Choose your\\A SSH keys";
                white-space: pre; color: white;
                font: bold 56px/1.12 "DejaVu Sans";
                letter-spacing: -2px;
            }
        `)
        sheet.insertRule(`
            body > main {
                margin: 0; background: white; border-radius: 16px;
                box-shadow: 0 24px 60px #00232166;
                zoom: 1.35;
            }
        `)
        if (document.body.scrollHeight > innerHeight) throw Error("The popup is too tall.")
    })
    await page.screenshot({ path: process.env.LATCH_SCREENSHOT })
})
