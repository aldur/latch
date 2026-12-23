import assert from "node:assert/strict"
import { createHash, verify } from "node:crypto"
import { test } from "vitest"
import type { Page } from "playwright-core"
import { launch, none, openPackage, request } from "./browser.js"
import { key, read, rsaKey } from "./card.js"

async function forgetAll(settings: Page) {
    await settings.getByRole("button", { name: "Forget all keys" }).click()
    await settings.getByText("All key selections cleared.").waitFor()
}

test("the release ZIP starts without Smart Card Connector and keeps the PIN form hidden", async () => {
    const { page, agent } = await openPackage()
    assert.equal(await page.locator("code").innerText(), "--ssh-agent=" + agent)
    await page.getByText("Check Smart Card Connector and its permissions.", { exact: true }).waitFor()
    assert.equal(await page.locator("#pin").isVisible(), false)
})

test("only selected keys are listed and available to authorized clients", async () => {
    const { card, selected, objects, state, ctx, client, agent, fixture, setup, select } = await launch(false)
    await assert.rejects(request(fixture, agent, [11]))
    assert.deepEqual(await request(client, agent, [0]), [5])
    const count = ctx.pages().length
    assert.deepEqual(await request(client, agent, [11]), none)
    assert.deepEqual(await request(client, agent, state.packet), [5])
    assert.equal(card.resets, 0)
    assert.equal(objects.size, 0)
    const settings = await setup()
    assert.equal(objects.size, 24)
    await select(settings, "95", true)
    objects.clear()
    const single = await request(client, agent, [11])
    assert.deepEqual(single.slice(0, 5), [12, 0, 0, 0, 1])
    assert.deepEqual(read(Buffer.from(single.slice(5)))[0], selected.blob)
    assert.deepEqual([...objects], [0x20])
    await select(settings, "95", false)
    await select(settings, "93", true)
    const resets = card.resets
    assert.deepEqual(await request(client, agent, state.packet), [5])
    assert.equal(card.resets, resets)
    objects.clear()
    await select(settings, "95", true)
    await settings.close()
    const keys = await request(client, agent, [11])
    assert.deepEqual(keys.slice(0, 5), [12, 0, 0, 0, 2])
    assert.deepEqual([...objects], [0x1e, 0x20])
    assert.equal(ctx.pages().length, count)
    assert.equal(card.attempts, 0)
    assert.deepEqual(await request(client, agent, [13, 0]), [5])
})

test("PIN reuse requires the card policy, serial and a matching key", async () => {
    const { card, selected, state, client, agent, prompt } = await launch()
    for (const setting of [[2, 1], [2, 3], [3, 2]]) {
        card.policy = setting
        assert.deepEqual([...await prompt("close")], [5])
    }
    card.policy = [2, 2]
    card.serial = 0
    assert.deepEqual([...await prompt("close")], [5])
    card.serial = 1
    card.slotKey = key()
    assert.deepEqual((await request(client, agent, [11])).slice(0, 5), [12, 0, 0, 0, 1])
    assert.deepEqual(await request(client, agent, state.packet), [5])
    card.metadata = false
    assert.deepEqual(await request(client, agent, state.packet), [5])
    card.slotKey = selected
    card.attestation = false
    assert.deepEqual([...await prompt("close")], [5])
    card.attestation = true
    card.policy = [2, 3]
    assert.deepEqual([...await prompt("close")], [5])
    card.policy = [2, 2]
})

test("recheck the card after approval before sending a PIN", async () => {
    const { card, selected, client, prompt } = await launch()
    card.metadata = false
    async function changed(change: () => void) {
        const result = await prompt("654321", "Card or slot changed", true, client, change)
        assert.deepEqual([...result], [5])
        assert.equal(card.attempts, 0)
    }
    await changed(() => { card.serial++ })
    await changed(() => { card.policy = [2, 1] })
    card.policy = [2, 2]
    card.metadata = true
    await changed(() => { card.slotKey = key() })
    card.slotKey = selected
    await changed(() => { selected.certificate[30] ^= 1 })
    selected.certificate[30] ^= 1
    assert.equal(card.attempts, 0)
})

test("verify P-384 signatures and reject wrong PINs and signatures", async () => {
    const { card, selected, challenge, objects, signed, prompt } = await launch()
    assert.deepEqual([...await prompt("123456", "Incorrect PIN", true)], [5])
    assert.equal(card.attempts, 1)
    assert.equal(signed.length, 0)
    objects.clear()
    const result = await prompt("654321")
    assert.deepEqual([...objects], [0x20])
    assert.equal(result[0], 14)
    const [algorithm, value] = read(read(result.subarray(1))[0])
    assert.equal(algorithm.toString(), "ecdsa-sha2-nistp384")
    const [r, tail] = read(read(value)[0])
    const [s] = read(tail)
    const raw = [r, s].map(n => n.toString("hex").padStart(96, "0").slice(-96)).join("")
    assert(verify("sha384", challenge, { key: selected.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(raw, "hex")))
    assert.deepEqual(signed, [0x95])
    card.signer = key().privateKey
    assert.deepEqual([...await prompt("654321", "Invalid PIV signature", true)], [5])
})

test("reuse follows the document, reader, certificate and policy", async () => {
    const { card, selected, state, ctx, client, agent, prompt, enable } = await launch()
    card.metadata = false
    await enable()
    // Each forwarded socket opens a new Chrome port in the same page.
    assert.equal((await request(client, agent, state.packet))[0], 14)
    assert.equal(card.attempts, 2)
    const other = await ctx.newPage()
    await other.goto(client.url())
    assert.deepEqual([...await prompt("close", undefined, false, other)], [5])
    await other.close()
    await client.bringToFront()
    assert.equal((await request(client, agent, state.packet))[0], 14)
    card.serial++
    assert.deepEqual([...await prompt("close")], [5])
    card.serial--
    selected.certificate[30] ^= 1
    assert.deepEqual([...await prompt("close")], [5])
    selected.certificate[30] ^= 1
    card.policy = [2, 1]
    assert.deepEqual([...await prompt("close")], [5])
    card.policy = [2, 2]
    card.metadata = true
    assert.deepEqual([...await prompt("close")], [5])
    card.tries = 1
    assert.deepEqual([...await prompt("close")], [5])
    assert.equal(card.attempts, 3)
    card.tries = 3
    await enable()
    card.readerName = "Another reader"
    assert.deepEqual([...await prompt("close")], [5])
    assert.equal(card.attempts, 4)
    await enable()
    await client.reload()
    assert.deepEqual([...await prompt("close")], [5])
})

test("revocation during touch discards the signature and the PIN", async () => {
    const { card, selected, state, client, agent, worker, setup, prompt, select, enable, expectForgotten } = await launch()

    const fingerprint = createHash("sha256").update(selected.blob).digest("base64").replace(/=+$/, "")
    async function revokeDuringTouch(revoke: (settings: Page) => Promise<void>) {
        await enable()
        const settings = await setup()
        card.waiting = Promise.withResolvers<undefined>()
        card.touch = Promise.withResolvers<undefined>()
        const signing = request(client, agent, state.packet)
        await card.waiting.promise
        const notification = await settings.evaluate(() => chrome.notifications.getAll())
        assert.deepEqual(Object.keys(notification), ["signature"])
        await revoke(settings)
        card.touch.resolve(undefined)
        assert.deepEqual(await signing, [5])
        assert.deepEqual(await settings.evaluate(() => chrome.notifications.getAll()), {})
        card.waiting = card.touch = undefined
        return settings
    }
    let settings = await revokeDuringTouch(async settings => {
        const notification = await worker.evaluate(() => (globalThis as typeof globalThis & {
            notice: { title: string, message: string }
        }).notice)
        assert.match(notification.title, /Secure Shell/)
        assert.equal(notification.message, "PIV 95 · SHA256:" + fingerprint)
        const forget = settings.getByRole("button", { name: "Forget PIN" })
        await forget.click()
        await forget.waitFor({ state: "hidden" })
    })
    await settings.close()
    assert.deepEqual([...await prompt("close")], [5])
    settings = await revokeDuringTouch(page => select(page, "95", false))
    assert.deepEqual(await request(client, agent, state.packet), [5])
    await select(settings, "95", true)
    await settings.close()
    await expectForgotten()
    settings = await revokeDuringTouch(forgetAll)
    assert.equal(await settings.locator("input:checked").count(), 0)
    assert.deepEqual(await request(client, agent, [11]), none)
    await select(settings, "93", true)
    await select(settings, "95", true)
    await settings.close()
    await expectForgotten()
})

test("invalidate the PIN on expiry, failed verification or fewer retries", async () => {
    const { card, state, client, agent, worker, prompt, enable, expectForgotten } = await launch()
    await enable()
    await worker.evaluate(() => {
        const now = Date.now
        Date.now = () => now() + 16 * 60_000
    })
    assert.deepEqual([...await prompt("close")], [5])
    await enable()
    card.validPin = "313233343536ffff"
    assert.deepEqual(await request(client, agent, state.packet), [5])
    assert.deepEqual([...await prompt("close")], [5])
    assert.equal(card.attempts, 3)
    card.validPin = "363534333231ffff"
    await enable()
    card.tries = 2
    await expectForgotten()
    await enable()
    card.tries = 3
    assert.equal((await request(client, agent, state.packet))[0], 14)
    card.tries = 2
    await expectForgotten()
    card.tries = 3
    await expectForgotten()
})

test("invalidate the PIN on card or connector changes", async () => {
    const { card, selected, slots, client, agent, fixture, enable, expectForgotten } = await launch()
    const keys = await request(client, agent, [11])
    await enable()
    card.serial++
    assert.deepEqual(await request(client, agent, [11]), keys)
    card.serial--
    await expectForgotten()
    await enable()
    card.disconnected = true
    assert.deepEqual(await request(client, agent, [11]), [5])
    card.disconnected = false
    await expectForgotten()
    await enable()
    await fixture.evaluate(() => { sessionStorage.setItem("failMetadata", "1") })
    assert.deepEqual(await request(client, agent, [11]), [5])
    await fixture.evaluate(() => { sessionStorage.removeItem("failMetadata") })
    await expectForgotten()
    await enable()
    slots.delete(0x20)
    assert.deepEqual((await request(client, agent, [11])).slice(0, 5), [12, 0, 0, 0, 1])
    slots.set(0x20, selected)
    await expectForgotten()
})

test("lock, denied notifications and restart clear only the cached PIN", async () => {
    const { state, ctx, client, agent, worker, enable, expectForgotten } = await launch()
    const keys = await request(client, agent, [11])
    await enable()
    await worker.evaluate(() => {
        (globalThis as typeof globalThis & { lock: (state: string) => void }).lock("locked")
    })
    await expectForgotten()
    await enable()
    state.notifications = false
    await worker.evaluate(() => {
        Object.assign(chrome.notifications, { getPermissionLevel: () => Promise.resolve("denied") })
    })
    await expectForgotten()
    state.notifications = true
    await worker.evaluate(() => {
        Object.assign(chrome.notifications, { getPermissionLevel: () => Promise.resolve("granted") })
    })
    await enable()
    const cdp = await ctx.newCDPSession(client)
    const running = Promise.withResolvers<string>()
    cdp.on("ServiceWorker.workerVersionUpdated", ({ versions }) => {
        const match = versions.find(v => v.scriptURL === worker.url() && v.runningStatus === "running")
        if (match) running.resolve(match.versionId)
    })
    await cdp.send("ServiceWorker.enable")
    await cdp.send("ServiceWorker.stopWorker", { versionId: await running.promise })
    await cdp.detach()
    assert.deepEqual(await request(client, agent, [11]), keys)
    await expectForgotten()
})

test("a PIN notification focuses the pending prompt", async () => {
    const { state, ctx, client, agent, worker } = await launch()
    const opened = ctx.waitForEvent("page")
    const response = request(client, agent, state.packet)
    const page = await opened
    await page.locator("#pin").waitFor()
    await client.bringToFront()
    const ids = await worker.evaluate(async () => Object.keys(await chrome.notifications.getAll()))
    assert.equal(ids.length, 1)
    await worker.evaluate(id => {
        const fixture = globalThis as typeof globalThis & { clickNotice: (id: string) => void }
        fixture.clickNotice(id)
    }, ids[0])
    await page.waitForFunction(() => document.hasFocus())
    await page.close()
    assert.deepEqual(await response, [5])
    assert.deepEqual(await worker.evaluate(() => chrome.notifications.getAll()), {})
})

test("clock rollback cannot extend approval or PIN reuse", async () => {
    const { card, state, ctx, client, agent, worker, enable, expectForgotten } = await launch()
    await enable()
    const rollback = async (ms: number) => {
        await worker.evaluate(ms => {
            const wall = Date.now()
            const elapsed = performance.now()
            Date.now = () => wall - 3600_000
            performance.now = () => elapsed + ms
        }, ms)
    }
    await rollback(15 * 60_000)
    await expectForgotten()
    const opened = ctx.waitForEvent("page")
    const expired = request(client, agent, state.packet)
    const page = await opened
    await page.bringToFront()
    await page.fill("#pin", "654321")
    const prior = card.attempts
    await rollback(45_000)
    await page.click("button:last-child")
    assert.deepEqual(await expired, [5])
    await page.getByText("Request expired.").waitFor()
    await page.close()
    assert.equal(card.attempts, prior)
})

test("malformed card replies fail before verification", async () => {
    const { card, slots, state, client, agent, prompt } = await launch()
    const prior = card.attempts
    card.malformed = true
    assert.deepEqual(await request(client, agent, [11]), none)
    assert.deepEqual(await request(client, agent, state.packet), [5])
    card.metadata = false
    assert.deepEqual(await request(client, agent, state.packet), [5])
    card.malformed = false
    assert.equal(card.attempts, prior)
    card.validPin = "313233343536ffff"
    card.metadata = card.attestation = false
    card.serial = 0
    assert.equal((await prompt("123456"))[0], 14)
    assert.equal(card.attempts - prior, 1)
    const before = card.resets
    slots.delete(0x20)
    assert.deepEqual(await request(client, agent, state.packet), [5])
    assert.equal(card.resets, before + 1)
})

test("RSA requires SHA-2 and replacement keys require selection", async () => {
    const { card, selected, slots, challenge, state, ctx, client, agent, setup, prompt, select, signRequest } = await launch()
    card.slotKey = rsaKey(selected.certificate)
    slots.set(0x20, card.slotKey)
    let settings = await setup()
    assert.equal(await settings.getByRole("checkbox", { name: "PIV 95" }).isChecked(), false)
    assert.deepEqual(await request(client, agent, signRequest(card.slotKey.blob, 2)), [5])
    await select(settings, "95", true)
    await settings.close()
    assert.deepEqual(await request(client, agent, signRequest(card.slotKey.blob)), [5])
    for (const flags of [2, 4]) {
        card.rsaHash = flags === 2 ? "sha256" : "sha512"
        state.packet = signRequest(card.slotKey.blob, flags)
        const response = await prompt("654321")
        assert.equal(response[0], 14)
        const [name, signature] = read(read(response.subarray(1))[0])
        assert.equal(name.toString(), flags === 2 ? "rsa-sha2-256" : "rsa-sha2-512")
        assert(verify(card.rsaHash, challenge, card.slotKey.publicKey, read(signature)[0]))
    }

    card.disconnected = true
    settings = await ctx.newPage()
    await settings.goto("chrome-extension://" + agent + "/index.html")
    await settings.getByText("Connect one PIV reader.").waitFor()
    await forgetAll(settings)
    assert.deepEqual(await settings.evaluate(() => chrome.storage.local.get()), {})
    await settings.close()
    assert.deepEqual(await request(client, agent, [11]), none)
    card.disconnected = false
    assert.deepEqual(await request(client, agent, [11]), none)
    assert.deepEqual(await request(client, agent, state.packet), [5])
    slots.set(0x20, selected)
    card.slotKey = selected
    assert.deepEqual(await request(client, agent, [11]), none)
    assert.deepEqual(await request(client, agent, signRequest(selected.blob)), [5])
})

test("closing the toolbar during discovery preserves a valid PIN", async () => {
    const { ctx, client, agent, fixture, state, setup, enable } = await launch()
    await enable()
    await fixture.evaluate(() => {
        const reader = window as Window & typeof globalThis & { transmit: (c: number[]) => Promise<number[]> }
        const transmit = reader.transmit
        const reading = Promise.withResolvers<undefined>()
        const resume = Promise.withResolvers<undefined>()
        const closed = Promise.withResolvers<undefined>()
        Object.assign(window, { reading: reading.promise, resume: resume.resolve, closedReader: closed.promise })
        chrome.runtime.onConnectExternal.addListener(port => {
            port.onDisconnect.addListener(() => { closed.resolve(undefined) })
        })
        reader.transmit = async command => {
            reading.resolve(undefined)
            await resume.promise
            return transmit(command)
        }
    })
    const toolbar = await ctx.newPage()
    await toolbar.goto("chrome-extension://" + agent + "/index.html")
    await fixture.evaluate("reading")
    await toolbar.close()
    await fixture.evaluate("resume(); closedReader")
    const reopened = await setup()
    assert.equal(await reopened.locator("#forget").isVisible(), true)
    await reopened.close()
    assert.equal((await request(client, agent, state.packet))[0], 14)
})
