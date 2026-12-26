import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { onTestFinished } from "vitest"
import { chromium, type Page } from "playwright-core"
import { connectReader, field } from "./card.js"
import { instrument, snapshot, track } from "./coverage.js"

function id(path: string) {
    return createHash("sha256").update(path).digest("hex").slice(0, 32)
        .replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)))
}

export function request(page: Page, app: string, packet: number[]) {
    return page.evaluate(({ app, packet }) => new Promise<number[]>((resolve, reject) => {
        const port = chrome.runtime.connect(app)
        port.onMessage.addListener((reply: { data: number[] }) => {
            resolve(reply.data)
            port.disconnect()
        })
        port.onDisconnect.addListener(() => { reject(Error(chrome.runtime.lastError?.message ?? "Disconnected")) })
        port.postMessage({ type: "auth-agent@openssh.com", data: packet })
    }), { app, packet })
}

export const none = [12, 0, 0, 0, 0]

async function start(dir: string, app: string, ...peers: string[]) {
    const paths = [app, ...peers].join(",")
    const ctx = await chromium.launchPersistentContext("", {
        channel: "chromium", executablePath: process.env.CHROMIUM,
        args: ["--disable-extensions-except=" + paths, "--load-extension=" + paths],
    })
    const coverage = process.env.LATCH_COVERAGE && peers.length > 0
    if (coverage) track(ctx)
    onTestFinished(async () => {
        try {
            if (coverage) await snapshot(ctx)
        } finally {
            await ctx.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })
    ctx.setDefaultTimeout(5000)
    const agent = id(app)
    const worker = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent("serviceworker", { timeout: 15_000 })
    assert.equal(worker.url(), "chrome-extension://" + agent + "/worker.js")
    async function popup() {
        const page = await ctx.newPage()
        await page.goto("chrome-extension://" + agent + "/index.html")
        return page
    }
    return { ctx, agent, worker, popup }
}

export async function openPackage() {
    const dir = mkdtempSync(join(tmpdir(), "latch-"))
    execFileSync("unzip", ["-q", "latch.zip", "-d", dir])
    const { agent, popup } = await start(dir, dir)
    return { agent, page: await popup() }
}

export async function launch(preselect = true) {
    const dir = mkdtempSync(join(tmpdir(), "latch-"))
    const app = join(dir, "agent")
    const peer = join(dir, "client")
    const reader = join(dir, "reader")
    cpSync("dist", app, { recursive: true })
    if (process.env.LATCH_COVERAGE) instrument(app)
    for (const path of [peer, reader]) {
        mkdirSync(path)
        writeFileSync(join(path, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Fixture", version: "1" }))
    }
    function redirect(file: string, from: string, to: string) {
        const path = join(app, file)
        const source = readFileSync(path, "utf8")
        assert(source.includes(from))
        writeFileSync(path, source.replaceAll(from, id(to)))
    }
    redirect("google-smart-card-client.js", "khpfeaanjngmcnplbdlpegiifgpfgdco", reader)
    redirect("manifest.json", "iodihamcpbpeioajjeobimgagajmlibd", peer)
    const script = join(app, "worker.js")
    writeFileSync(script, `
        const idle = chrome.idle.onStateChanged
        const register = idle.addListener.bind(idle)
        idle.addListener = cb => { self.lock = cb; register(cb) }
        const clicks = chrome.notifications.onClicked
        const listen = clicks.addListener.bind(clicks)
        clicks.addListener = cb => { self.clickNotice = cb; listen(cb) }
        const create = chrome.notifications.create.bind(chrome.notifications)
        chrome.notifications.create = (id, opts) => { self.notice = opts; return create(id, opts) }
    ` + readFileSync(script, "utf8"))
    const { ctx, agent, worker, popup } = await start(dir, app, peer, reader)
    const client = await ctx.newPage()
    await client.goto("chrome-extension://" + id(peer) + "/manifest.json")
    const fixture = await ctx.newPage()
    await fixture.goto("chrome-extension://" + id(reader) + "/manifest.json")
    const readerFixture = await connectReader(fixture)
    const { card, selected, challenge } = readerFixture
    function signRequest(blob: Buffer, flags = 0) {
        return [13, ...field(blob), ...field(challenge), 0, 0, 0, flags]
    }
    const state = { packet: signRequest(selected.blob) }
    async function setup() {
        const page = await popup()
        await page.getByText("PIV 95", { exact: false }).waitFor()
        return page
    }
    async function select(settings: Page, slot: string, checked: boolean) {
        const box = settings.getByRole("checkbox", { name: "PIV " + slot })
        await box.setChecked(checked)
        await settings.locator("input[type=checkbox]:disabled").waitFor({ state: "hidden" })
    }
    if (preselect) {
        const settings = await setup()
        await select(settings, "93", true)
        await select(settings, "95", true)
        await settings.close()
    }
    async function prompt(action: string, error?: string, retry?: string, change?: () => void) {
        const opened = ctx.waitForEvent("page")
        const response = request(client, agent, state.packet)
        const page = await opened
        await page.bringToFront()
        await page.getByText("PIV 95", { exact: false }).waitFor()
        assert.equal(card.held, false)
        async function submit(pin: string) {
            await page.fill("#pin", pin)
            await page.getByRole("button", { name: "Sign", exact: true }).click()
        }
        if (action === "close") await page.close()
        else {
            change?.()
            await submit(action)
            if (retry) {
                await page.getByText("The last PIN was incorrect.", { exact: true }).waitFor()
                assert.equal(await page.locator("#attempts").textContent(), "Attempts left: " + String(card.tries))
                assert.equal(await page.locator("#pin").inputValue(), "")
                assert.equal(card.held, false)
                await submit(retry)
            }
        }
        const result = await response
        if (error) {
            await page.getByText(error, { exact: false }).waitFor()
            await page.close()
        }
        return Buffer.from(result)
    }
    async function signDuringTouch(action: () => void | Promise<void>) {
        card.waiting = Promise.withResolvers<undefined>()
        card.touch = Promise.withResolvers<undefined>()
        const response = request(client, agent, state.packet)
        await card.waiting.promise
        try {
            await action()
        } finally {
            card.touch.resolve(undefined)
        }
        const reply = await response
        card.waiting = undefined
        card.touch = undefined
        return reply
    }
    async function unlock() {
        assert.equal((await prompt("654321"))[0], 14)
    }
    async function expectLocked() {
        const before = card.attempts
        assert.deepEqual([...await prompt("close")], [5])
        assert.equal(card.attempts, before)
    }
    return {
        ...readerFixture, state, ctx, client, agent, worker, fixture, popup, setup, prompt, select,
        signRequest, signDuringTouch, unlock, expectLocked,
    }
}
