import assert from "node:assert/strict"
import { createHash, verify } from "node:crypto"
import { afterAll, expect, test } from "vitest"
import type { BrowserContext, Page, Worker } from "playwright-core"
import { launch, none, openPackage, request } from "./browser.js"
import { key, read, rsaKey } from "./card.js"
import { report } from "./coverage.js"

if (process.env.LATCH_COVERAGE) afterAll(report)

function lastNotice(worker: Worker) {
    return worker.evaluate(() => (globalThis as typeof globalThis & {
        notice: { title: string, message: string }
    }).notice)
}

async function forgetAll(settings: Page) {
    await settings.getByRole("button", { name: "Forget all keys" }).click()
    await settings.getByText("All key selections cleared.").waitFor()
}

test("the release ZIP starts without Smart Card Connector and keeps the PIN form hidden", async () => {
    const { page, agent } = await openPackage()
    assert.equal(await page.title(), "Latch")
    assert.equal(await page.evaluate(() => chrome.runtime.getManifest().name), "Latch — SSH agent for ChromeOS")
    assert.equal(await page.locator("code").innerText(), "--ssh-agent=" + agent)
    await page.getByText("Check Smart Card Connector and its permissions.", { exact: true }).waitFor()
    assert.equal(await page.locator("#pin").isVisible(), false)
    await page.getByRole("button", { name: "Copy" }).click()
    await page.getByRole("button", { name: "Copied" }).waitFor()
    await page.evaluate(() => { document.body.appendChild(document.createElement("input")).focus() })
    await page.keyboard.press("Control+v")
    assert.equal(await page.locator("body > input").inputValue(), "--ssh-agent=" + agent)
})

test("the popup shows and copies a public key without enabling it", async () => {
    const { setup, selected, card } = await launch(false)
    const page = await setup()
    const row = page.getByRole("listitem").filter({ has: page.getByRole("checkbox", { name: "PIV 95" }) })
    const expected = "ecdsa-sha2-nistp384 " + selected.blob.toString("base64") + " PIV 95"
    await row.getByText("SSH public key").click()
    assert.equal(await row.getByRole("textbox").inputValue(), expected)
    await row.getByRole("button", { name: "Copy public key" }).click()
    await row.getByRole("button", { name: "Copied" }).waitFor()
    await page.evaluate(() => { document.body.appendChild(document.createElement("input")).focus() })
    await page.keyboard.press("Control+v")
    assert.equal(await page.locator("body > input").inputValue(), expected)
    assert.equal(await row.getByRole("checkbox").isChecked(), false)
    assert.deepEqual(await page.evaluate(() => chrome.storage.local.get()), {})
    assert.equal(card.attempts, 0)
})

async function openRelay(client: Page, agent: string) {
    const relay = await client.evaluateHandle(app => {
        const port = chrome.runtime.connect(app)
        function send(data: number[]) {
            port.postMessage({ type: "auth-agent@openssh.com", data })
        }
        function exchange(data: number[]) {
            return new Promise<number[]>((resolve, reject) => {
                function disconnected() {
                    reject(Error(chrome.runtime.lastError?.message ?? "Disconnected"))
                }
                function receive(reply: { data: number[] }) {
                    port.onMessage.removeListener(receive)
                    port.onDisconnect.removeListener(disconnected)
                    resolve(reply.data)
                }
                port.onMessage.addListener(receive)
                port.onDisconnect.addListener(disconnected)
                send(data)
            })
        }
        return { send, exchange, disconnect: () => { port.disconnect() } }
    }, agent)
    assert.deepEqual(await relay.evaluate(r => r.exchange([0])), [5])
    return relay
}

test("the relay lists keys and signs twice on the same port", async () => {
    const { client, agent, ctx, state, card, signed } = await launch()
    const relay = await openRelay(client, agent)
    const keys = await relay.evaluate(r => r.exchange([11]))
    assert.deepEqual(keys.slice(0, 5), [12, 0, 0, 0, 2])
    const opened = ctx.waitForEvent("page")
    const first = relay.evaluate((r, packet) => r.exchange(packet), state.packet)
    const page = await opened
    await page.bringToFront()
    await page.fill("#pin", "654321")
    await page.getByRole("button", { name: "Sign", exact: true }).click()
    assert.equal((await first)[0], 14)
    const second = await relay.evaluate((r, packet) => r.exchange(packet), state.packet)
    assert.equal(second[0], 14)
    await relay.evaluate(r => { r.disconnect() })
    assert.deepEqual(signed, [0x95, 0x95])
    assert.equal(card.attempts, 1)
})

test("disconnecting the relay cancels an open PIN prompt", async () => {
    const { client, agent, ctx, state, card, signed, worker, unlock } = await launch()
    const relay = await openRelay(client, agent)
    const opened = ctx.waitForEvent("page")
    await relay.evaluate((r, packet) => { r.send(packet) }, state.packet)
    const page = await opened
    await page.locator("#pin").waitFor()
    const closed = page.waitForEvent("close")
    await relay.evaluate(r => { r.disconnect() })
    await closed
    await expect.poll(() => worker.evaluate(() => chrome.notifications.getAll())).toEqual({})
    assert.equal(card.attempts, 0)
    assert.deepEqual(signed, [])
    assert.equal(card.held, false)
    await unlock()
})

test("the relay can retry a failed signature on the same port", async () => {
    const { client, agent, card, state, signed } = await launch()
    const relay = await openRelay(client, agent)
    card.verified = true
    const invalid = [...state.packet]
    invalid[invalid.length - 1] = 1
    assert.deepEqual(await relay.evaluate((r, packet) => r.exchange(packet), invalid), [5])
    const reply = await relay.evaluate((r, packet) => r.exchange(packet), state.packet)
    assert.equal(reply[0], 14)
    assert.deepEqual(signed, [0x95])
    await relay.evaluate(r => { r.disconnect() })
})

test.each(["screen lock", "worker stop", "connector disconnect"])("%s during PIN entry", async event => {
    const { client, agent, ctx, state, card, signed, worker, fixture, unlock } = await launch()
    const opened = ctx.waitForEvent("page")
    const response = request(client, agent, state.packet)
    const page = await opened
    await page.locator("#pin").waitFor()
    const closed = event === "connector disconnect" ? undefined : page.waitForEvent("close")
    if (event === "worker stop") {
        const disconnected = assert.rejects(response, /Disconnected/)
        await stopWorker(ctx, client, worker)
        await disconnected
    } else {
        const resets = card.resets
        if (event === "screen lock") await lockScreen(worker)
        else await fixture.evaluate(() => { window.dispatchEvent(new Event("disconnectReader")) })
        assert.deepEqual(await response, [5])
        if (event === "screen lock") assert.equal(card.resets, resets + 1)
    }
    if (closed) await closed
    else {
        await page.getByText("Check Smart Card Connector and its permissions.").waitFor()
        assert.equal(await page.locator("#pin").isVisible(), false)
        await page.close()
    }
    assert.equal(card.attempts, 0)
    assert.deepEqual(signed, [])
    await unlock()
})

test("removing the card during touch releases the transaction", async () => {
    const { card, signed, signDuringTouch, unlock } = await launch()
    card.verified = true
    const response = await signDuringTouch(() => { card.removed = true })
    assert.deepEqual(response, [5])
    assert.deepEqual(signed, [])
    assert.equal(card.held, false)
    card.removed = false
    await unlock()
})

test("two resets during touch share one card reset", async () => {
    const { card, signDuringTouch, setup, unlock } = await launch()
    await unlock()
    const settings = [await setup(), await setup()]
    const resets = card.resets
    const response = await signDuringTouch(async () => {
        for (const page of settings) {
            await page.getByRole("button", { name: "Reset card" }).click()
            await page.getByText("Resetting card…").waitFor()
        }
    })
    assert.deepEqual(response, [5])
    for (const page of settings) await page.getByText("Card reset requested.").waitFor()
    assert.equal(card.resets, resets + 1)
    assert.equal(card.verified, false)
})

test("only selected keys are listed and available to authorized clients", async () => {
    const { card, selected, objects, state, ctx, client, agent, fixture, setup, select } = await launch(false)
    await assert.rejects(request(fixture, agent, [11]))
    const count = ctx.pages().length
    assert.deepEqual(await request(client, agent, [11]), none)
    assert.deepEqual(await request(client, agent, state.packet), [5])
    assert.equal(card.resets, 0)
    assert.equal(objects.size, 0)
    const settings = await setup()
    assert.equal(objects.size, 21)
    assert.equal(card.resets, 0)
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

test("mutated SSH requests cannot sign with a selected key", async () => {
    const { card, signed, state, client, agent } = await launch()
    card.verified = true
    let seed = 0x3842026
    function random(limit: number) {
        seed ^= seed << 13
        seed ^= seed >>> 17
        seed ^= seed << 5
        return (seed >>> 0) % limit
    }
    const original = Uint8Array.from(state.packet)
    const keyLength = new DataView(original.buffer).getUint32(1)
    for (let i = 0; i < 240; i++) {
        let packet = Uint8Array.from(original)
        switch (i % 4) {
            case 0:
                packet[5 + random(keyLength)] ^= 1 << random(8)
                break
            case 1:
                packet[random(5)] ^= 1 << random(8)
                break
            case 2:
                packet = packet.subarray(0, random(5 + keyLength))
                break
            default:
                packet[packet.length - 1] = 1 + random(255)
        }
        const reply = await request(client, agent, [...packet])
        assert.deepEqual(reply, [5], `seed 0x3842026, case ${String(i)}`)
        assert.equal(signed.length, 0, `case ${String(i)}`)
    }
    assert.equal(card.attempts, 0)
    assert.equal(card.held, false)
    assert.equal((await request(client, agent, [11]))[0], 12)
})

test("mutated card certificates leave the next request usable", async () => {
    const { card, slots, selected, state, client, agent, signed } = await launch()
    card.verified = true
    let seed = 0x952026
    function random(limit: number) {
        seed ^= seed << 13
        seed ^= seed >>> 17
        seed ^= seed << 5
        return (seed >>> 0) % limit
    }
    for (let i = 0; i < 96; i++) {
        const source = selected.certificate
        let certificate: Buffer
        switch (i % 4) {
            case 0:
                certificate = Buffer.from(source)
                certificate[random(certificate.length)] ^= 1 << random(8)
                break
            case 1:
                certificate = source.subarray(0, random(source.length))
                break
            case 2:
                certificate = Buffer.concat([source, Buffer.alloc(random(64), 0xff)])
                break
            default:
                certificate = Buffer.alloc(random(512), 0xff)
        }
        slots.set(0x20, { ...selected, certificate: Buffer.from(certificate) })
        const reply = await request(client, agent, [11])
        assert([5, 12].includes(reply[0]), `case ${String(i)}`)
        assert.equal(signed.length, 0)
        slots.set(0x20, selected)
        if (i % 16 === 15) {
            assert.deepEqual((await request(client, agent, [11])).slice(0, 5), [12, 0, 0, 0, 2])
        }
    }
    assert.equal((await request(client, agent, state.packet))[0], 14)
})

test("recheck the selected key after PIN entry before sending the PIN", async () => {
    const { card, slots, prompt } = await launch()
    const result = await prompt("654321", "Unable to sign", undefined, () => { slots.set(0x20, key()) })
    assert.deepEqual([...result], [5])
    assert.equal(card.attempts, 0)
})

test("upstream rejects a repeated wrong PIN without a second card attempt", async () => {
    const { card, signed, prompt, worker } = await launch()
    assert.deepEqual([...await prompt("123456", "same wrong PIN", "123456")], [5])
    assert.match((await lastNotice(worker)).title, /same wrong PIN/)
    assert.equal(card.attempts, 1)
    assert.equal(card.tries, 2)
    assert.equal(signed.length, 0)
})

test("a blocked PIN reports the upstream error without prompting", async () => {
    const { card, worker, state, client, agent, ctx } = await launch()
    card.tries = 0
    const count = ctx.pages().length
    assert.deepEqual(await request(client, agent, state.packet), [5])
    assert.equal(card.attempts, 0)
    assert.equal(ctx.pages().length, count)
    assert.match((await lastNotice(worker)).title, /PIN is blocked/)
    await expect.poll(() => worker.evaluate(() => chrome.notifications.getAll())).toHaveProperty("error")
})

test("a missing certificate fails signing without resetting a verified card", async () => {
    const { card, slots, selected, state, client, agent, unlock } = await launch()
    await unlock()
    const { resets, connects } = card
    slots.delete(0x20)
    assert.deepEqual(await request(client, agent, state.packet), [5])
    assert.equal(card.resets, resets)
    assert(card.verified)
    slots.set(0x20, selected)
    assert.equal((await request(client, agent, state.packet))[0], 14)
    assert.equal(card.attempts, 1)
    assert.equal(card.connects, connects)
})

test("retry in the same prompt, verify P-384 signatures and reject invalid signatures", async () => {
    const { card, selected, slots, challenge, objects, signed, prompt, client, agent, state, worker } = await launch()
    objects.clear()
    const result = await prompt("123456", undefined, "654321")
    assert.equal(card.attempts, 2)
    assert.deepEqual([...objects], [0x20])
    assert.equal(result[0], 14)
    const [algorithm, value] = read(read(result.subarray(1))[0])
    assert.equal(algorithm.toString(), "ecdsa-sha2-nistp384")
    const [r, tail] = read(read(value)[0])
    const [s] = read(tail)
    const raw = [r, s].map(n => n.toString("hex").padStart(96, "0").slice(-96)).join("")
    assert(verify("sha384", challenge, { key: selected.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(raw, "hex")))
    assert.deepEqual(signed, [0x95])
    slots.set(0x20, { ...selected, privateKey: key().privateKey })
    assert.deepEqual(await request(client, agent, state.packet), [5])
    assert.equal((await lastNotice(worker)).message, "Invalid card signature.")
    slots.set(0x20, selected)
    assert.equal((await request(client, agent, state.packet))[0], 14)
})

test.each([true, false])("PIN Once reuses card verification across tabs with metadata=%s", async metadata => {
    const { card, state, client, agent, ctx, unlock, expectLocked } = await launch()
    card.metadata = metadata
    await unlock()
    const { connects, resets } = card
    const other = await ctx.newPage()
    await other.goto(client.url())
    for (const page of [client, other]) {
        assert.equal((await request(page, agent, [11]))[0], 12)
        assert.equal((await request(page, agent, state.packet))[0], 14)
        assert.equal(card.held, false)
        assert(card.verified)
    }
    assert.equal(card.attempts, 1)
    assert.equal(card.connects, connects)
    assert.equal(card.resets, resets)
    card.removed = true
    await expectLocked()
    assert.equal(card.connects, connects + 1)
    assert.equal(card.verified, false)
})

test("PIN Always asks for each signature even on a verified card", async () => {
    const { card, unlock } = await launch()
    card.policy = [3, 2]
    card.verified = true
    await unlock()
    await unlock()
    assert.equal(card.attempts, 2)
})

test("revocation during touch discards the signature and resets the card", async () => {
    const { card, selected, state, client, agent, worker, setup, select, signDuringTouch, unlock, expectLocked } = await launch()

    const fingerprint = createHash("sha256").update(selected.blob).digest("base64").replace(/=+$/, "")
    async function resetDuringTouch(page: Page) {
        await page.getByRole("button", { name: "Reset card" }).click()
        await page.getByText("Resetting card…").waitFor()
    }
    async function revokeDuringTouch(revoke: (settings: Page) => Promise<void>) {
        await unlock()
        const settings = await setup()
        assert.deepEqual(await signDuringTouch(() => revoke(settings)), [5])
        assert.deepEqual(await settings.evaluate(() => chrome.notifications.getAll()), {})
        return settings
    }
    let settings = await revokeDuringTouch(async settings => {
        assert.deepEqual(await settings.evaluate(() => chrome.notifications.getAll()), {})
        await expect.poll(() => settings.evaluate(() => chrome.notifications.getAll()), { timeout: 10_000 })
            .toHaveProperty("signature")
        const notification = await lastNotice(worker)
        assert.match(notification.title, /Secure Shell.*Waiting for YubiKey touch/)
        assert.equal(notification.message, "PIV 95 · SHA256:" + fingerprint)
        await resetDuringTouch(settings)
    })
    await settings.getByText("Card reset requested.").waitFor()
    await settings.close()
    await expectLocked()
    settings = await revokeDuringTouch(page => select(page, "95", false))
    assert.deepEqual(await request(client, agent, state.packet), [5])
    await select(settings, "95", true)
    await settings.close()
    await expectLocked()
    settings = await revokeDuringTouch(forgetAll)
    assert.equal(await settings.locator("input:checked").count(), 0)
    assert.deepEqual(await request(client, agent, [11]), none)
    await select(settings, "93", true)
    await select(settings, "95", true)
    await settings.close()
    await expectLocked()

    card.failReset = true
    settings = await revokeDuringTouch(resetDuringTouch)
    await settings.getByText("Could not reset the YubiKey.").waitFor()
    assert(card.verified)
})

test("verification loss and failed transactions require a new PIN", async () => {
    const { card, state, client, agent, unlock, expectLocked } = await launch()
    await unlock()
    card.verified = false
    await expectLocked()
    await unlock()
    card.failEnd = true
    assert.deepEqual(await request(client, agent, state.packet), [5])
    card.failEnd = false
    await expectLocked()
})

test("multiple readers require exactly one YubiKey", async () => {
    const { card, popup, setup } = await launch(false)
    for (const readers of [["Built-in", "USB"], ["YubiKey A", "YubiKey B"]]) {
        card.readers = readers
        const page = await popup()
        await page.getByText("Connect one YubiKey.").waitFor()
        await page.close()
        assert.equal(card.connects, 0)
    }
    card.readers = ["Built-in", "Yubico YubiKey CCID"]
    await setup()
    assert.equal(card.connectedTo, "Yubico YubiKey CCID")
})

test("SSH waits for a toolbar scan", async () => {
    const { setup, worker, client, agent } = await launch()
    await worker.evaluate(() => {
        const started = Promise.withResolvers<undefined>()
        Object.assign(globalThis, { scanning: started.promise })
        const query = chrome.idle.queryState.bind(chrome.idle)
        chrome.idle.queryState = () => {
            chrome.idle.queryState = query
            started.resolve(undefined)
            return new Promise<"active">(resolve => {
                chrome.runtime.onConnectExternal.addListener(port => {
                    port.onMessage.addListener(() => { resolve("active") })
                })
            })
        }
    })
    const scanning = setup()
    await worker.evaluate(() => (globalThis as typeof globalThis & { scanning: Promise<undefined> }).scanning)
    const keys = await request(client, agent, [11])
    await scanning
    assert.deepEqual(keys.slice(0, 5), [12, 0, 0, 0, 2])
})

test("a missing reader or failed metadata read ends the session", async () => {
    const { card, client, agent, state, fixture, unlock, expectLocked } = await launch()
    await unlock()
    card.readers = []
    assert.deepEqual(await request(client, agent, [11]), [5])
    card.readers = ["YubiKey"]
    await expectLocked()
    await unlock()
    await fixture.evaluate(() => { sessionStorage.setItem("failMetadata", "1") })
    assert.deepEqual(await request(client, agent, state.packet), [5])
    await fixture.evaluate(() => { sessionStorage.removeItem("failMetadata") })
    await expectLocked()
})

function lockScreen(worker: Worker) {
    return worker.evaluate(() => {
        (globalThis as typeof globalThis & { lock: (state: string) => void }).lock("locked")
    })
}

async function stopWorker(ctx: BrowserContext, client: Page, worker: Worker) {
    const cdp = await ctx.newCDPSession(client)
    const running = Promise.withResolvers<string>()
    cdp.on("ServiceWorker.workerVersionUpdated", ({ versions }) => {
        const match = versions.find(v => v.scriptURL === worker.url() && v.runningStatus === "running")
        if (match) running.resolve(match.versionId)
    })
    await cdp.send("ServiceWorker.enable")
    await cdp.send("ServiceWorker.stopWorker", { versionId: await running.promise })
    await cdp.detach()
}

test("screen lock resets the card and restart preserves selections", async () => {
    const { ctx, client, agent, worker, unlock, expectLocked } = await launch()
    const keys = await request(client, agent, [11])
    await unlock()
    await lockScreen(worker)
    await expectLocked()
    await stopWorker(ctx, client, worker)
    assert.deepEqual(await request(client, agent, [11]), keys)
    await expectLocked()
})

test("a failed PIN window leaves an error notification and permits retry", async () => {
    const { card, state, client, agent, worker, unlock } = await launch()
    await worker.evaluate(() => {
        const create = chrome.windows.create.bind(chrome.windows)
        chrome.windows.create = () => {
            chrome.windows.create = create
            return Promise.reject(Error("Cannot open PIN window."))
        }
    })
    assert.deepEqual(await request(client, agent, state.packet), [5])
    assert.equal(card.attempts, 0)
    assert.equal((await lastNotice(worker)).message, "Cannot open PIN window.")
    await expect.poll(() => worker.evaluate(async () => Object.keys(await chrome.notifications.getAll()))).toEqual(["error"])
    await unlock()
})

test("a pending PIN prompt keeps focus control and rejects overlapping requests", async () => {
    const { card, state, ctx, client, agent, worker } = await launch()
    const opened = ctx.waitForEvent("page")
    const response = request(client, agent, state.packet)
    const page = await opened
    await page.locator("#pin").waitFor()
    assert.equal(await worker.evaluate(() => "runAgent" in globalThis || "cardCall" in globalThis), false)
    assert.deepEqual(await request(client, agent, [11]), [5])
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
    assert.equal(card.resets, 0)
    assert.equal((await request(client, agent, [11]))[0], 12)
})

test("a PIN prompt expires despite clock rollback and a failed reset", async () => {
    const { card, state, ctx, client, agent, worker } = await launch()
    const rollback = async (ms: number) => {
        await worker.evaluate(ms => {
            const wall = Date.now()
            const elapsed = performance.now()
            Date.now = () => wall - 3600_000
            performance.now = () => elapsed + ms
        }, ms)
    }
    const opened = ctx.waitForEvent("page")
    const expired = request(client, agent, state.packet)
    const page = await opened
    await page.bringToFront()
    await page.fill("#pin", "654321")
    const prior = card.attempts
    card.failReset = true
    await rollback(45_000)
    await page.getByRole("button", { name: "Sign", exact: true }).click()
    assert.deepEqual(await expired, [5])
    await page.getByText("Request expired.").waitFor()
    await page.close()
    assert.equal(card.attempts, prior)
})

test("malformed card replies fail before verification", async () => {
    const { card, state, client, agent, prompt } = await launch()
    const prior = card.attempts
    card.malformed = true
    assert.deepEqual(await request(client, agent, state.packet), [5])
    card.metadata = false
    assert.deepEqual(await request(client, agent, state.packet), [5])
    card.malformed = false
    assert.equal(card.attempts, prior)
    card.validPin = "313233343536ffff"
    card.attestation = false
    card.serial = 0
    assert.equal((await prompt("123456"))[0], 14)
    assert.equal(card.attempts - prior, 1)
})

test("RSA requires SHA-2 and replacement keys require selection", async () => {
    const { card, selected, slots, challenge, state, popup, client, agent, setup, prompt, select, signRequest } = await launch()
    card.policy = [3, 2]
    const rsa = rsaKey(selected.certificate)
    slots.set(0x20, rsa)
    let settings = await setup()
    assert.equal(await settings.getByRole("checkbox", { name: "PIV 95" }).isChecked(), false)
    assert.deepEqual(await request(client, agent, signRequest(rsa.blob, 2)), [5])
    await select(settings, "95", true)
    await settings.close()
    assert.deepEqual(await request(client, agent, signRequest(rsa.blob)), [5])
    for (const flags of [2, 4]) {
        card.rsaHash = flags === 2 ? "sha256" : "sha512"
        state.packet = signRequest(rsa.blob, flags)
        const response = await prompt("654321")
        assert.equal(response[0], 14)
        const [name, signature] = read(read(response.subarray(1))[0])
        assert.equal(name.toString(), flags === 2 ? "rsa-sha2-256" : "rsa-sha2-512")
        assert(verify(card.rsaHash, challenge, rsa.publicKey, read(signature)[0]))
    }

    card.readers = []
    settings = await popup()
    await settings.getByText("Connect one YubiKey.").waitFor()
    await forgetAll(settings)
    assert.deepEqual(await settings.evaluate(() => chrome.storage.local.get()), {})
    await settings.close()
    assert.deepEqual(await request(client, agent, [11]), none)
    card.readers = ["YubiKey"]
    assert.deepEqual(await request(client, agent, [11]), none)
    assert.deepEqual(await request(client, agent, state.packet), [5])
    slots.set(0x20, selected)
    assert.deepEqual(await request(client, agent, [11]), none)
    assert.deepEqual(await request(client, agent, signRequest(selected.blob)), [5])
})

test("PIN Once honors prior verification and PIN Never signs without a PIN", async () => {
    const { card, state, client, agent, ctx } = await launch()
    const count = ctx.pages().length
    card.verified = true
    assert.equal((await request(client, agent, state.packet))[0], 14)
    card.verified = false
    card.policy = [1, 1]
    assert.equal((await request(client, agent, state.packet))[0], 14)
    assert.equal(card.attempts, 0)
    assert.equal(ctx.pages().length, count)
})

test("retired slots require the upstream issuer, slot 9a accepts other issuers", async () => {
    const { slots, setup, select, client, agent, objects } = await launch(false)
    const other = key()
    const issuer = other.certificate.indexOf("yubikey-agent")
    assert(issuer > 0)
    other.certificate[issuer] = 88
    slots.set(0x1e, other)
    slots.set(5, other)
    const settings = await setup()
    assert.equal(await settings.getByRole("checkbox", { name: "PIV 93" }).count(), 0)
    assert.equal(objects.has(10), false)
    await select(settings, "9a", true)
    const keys = await request(client, agent, [11])
    assert.deepEqual(read(Buffer.from(keys.slice(5)))[0], other.blob)
})

test("manual reset ends card verification and reports reset failures", async () => {
    const { card, setup, unlock } = await launch()
    await unlock()
    const settings = await setup()
    const reset = settings.getByRole("button", { name: "Reset card" })
    await reset.click()
    await settings.getByText("Card reset requested.").waitFor()
    assert.equal(card.verified, false)
    await unlock()
    card.failReset = true
    await reset.click()
    await settings.getByText("Could not reset the YubiKey.").waitFor()
})

test("select a duplicate by slot and list it only once", async () => {
    const { card, selected, slots, signed, client, agent, setup, select, prompt } = await launch(false)
    slots.set(0x1e, selected)
    const settings = await setup()
    await select(settings, "95", true)
    assert.equal((await prompt("654321"))[0], 14)
    assert.deepEqual(signed, [0x95])
    await select(settings, "93", true)
    const keys = await request(client, agent, [11])
    assert.deepEqual(keys.slice(0, 5), [12, 0, 0, 0, 1])
    assert.equal(read(read(Buffer.from(keys.slice(5)))[1])[0].toString(), "PIV 93")
    assert.equal(card.held, false)
})

test("an OTP followed by Enter does not spend a PIN attempt", async () => {
    const { card, ctx, client, agent, state } = await launch()
    const opened = ctx.waitForEvent("page")
    const response = request(client, agent, state.packet)
    const page = await opened
    await page.bringToFront()
    await page.locator("#pin").pressSequentially("c".repeat(44))
    await page.keyboard.press("Enter")
    await page.getByText("Use 6 to 8 PIN bytes.").waitFor()
    assert.equal(card.tries, 3)
    await page.close()
    assert.deepEqual(await response, [5])
})

test("screen lock during transaction start resets the card before disconnect", async () => {
    const { card, state, worker, agent, client, unlock } = await launch()
    await unlock()
    card.onBegin = () => lockScreen(worker)
    assert.deepEqual(await request(client, agent, state.packet), [5])
    assert.equal(card.verified, false)
    assert.equal(card.held, false)
})

test("a missing reader reply times out and its late completion is ignored", async () => {
    const { worker, client, agent, unlock } = await launch()
    await worker.evaluate(() => {
        const api = GoogleSmartCard.PcscLiteClient.API.prototype
        const readers = Object.getOwnPropertyDescriptor(api, "SCardListReaders")
        if (!readers) throw Error("Missing reader API.")
        const held = Promise.withResolvers<never>()
        const timer = globalThis.setTimeout
        let expire: () => void
        Object.assign(globalThis, {
            setTimeout(fn: () => void, delay: number, ...args: unknown[]) {
                if (delay === 75_000) expire = fn
                return timer(fn, delay, ...args)
            },
            release: () => { held.reject(Error("Late reader reply")) },
        })
        api.SCardListReaders = () => {
            Object.defineProperty(api, "SCardListReaders", readers)
            globalThis.setTimeout = timer
            expire()
            return held.promise
        }
    })
    assert.deepEqual(await request(client, agent, [11]), [5])
    assert.equal((await request(client, agent, [11]))[0], 12)
    await worker.evaluate(() => { (globalThis as typeof globalThis & { release: () => void }).release() })
    await unlock()
})

test("a failed Wasm start or panic allows the next request", async () => {
    const { worker, client, agent, setup } = await launch(false)
    await worker.evaluate(() => {
        const instantiate = WebAssembly.instantiateStreaming
        WebAssembly.instantiateStreaming = () => {
            WebAssembly.instantiateStreaming = instantiate
            throw Error("Failed to load Wasm.")
        }
    })
    assert.deepEqual(await request(client, agent, [11]), [5])
    await worker.evaluate(() => {
        const host = globalThis as typeof globalThis & {
            Go: { prototype: { run: (instance: WebAssembly.Instance) => Promise<void> } }
            runAgent: () => void
        }
        const { run } = host.Go.prototype
        host.Go.prototype.run = function (instance) {
            host.Go.prototype.run = run
            const running = run.call(this, instance)
            const invoke = host.runAgent
            // Omit all arguments to trigger a panic in the Go callback.
            host.runAgent = () => { invoke() }
            return running
        }
    })
    assert.deepEqual(await request(client, agent, [11]), [5])
    await setup()
})
