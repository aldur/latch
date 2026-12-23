import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import { Agent, type Answer, type Client } from "../lib/agent.js"
import { Card } from "../lib/piv.js"
import { field, key, simulateCard } from "./card.js"

afterEach(() => { vi.useRealTimers() })

async function fixture() {
    const sim = simulateCard()
    const saved: Record<string, boolean> = {}
    const reset = vi.fn(() => Promise.resolve())
    const platform = {
        locked: vi.fn(() => Promise.resolve(false)),
        canNotify: vi.fn(() => Promise.resolve(true)),
        checkTab: vi.fn(() => Promise.resolve()),
        selection: () => Promise.resolve(saved),
        async connect<T>(controller: AbortController, work: (card: Card) => Promise<T>) {
            const card = new Card(sim.card.readerName, controller.signal, async command =>
                Uint8Array.from(await sim.transmit(command)))
            try {
                await card.select()
                return await work(card)
            } finally {
                await reset()
            }
        },
    }
    const agent = new Agent(platform)
    onTestFinished(() => { agent.lock() })
    const prompt = vi.fn<Client["prompt"]>(() => Promise.resolve({
        pin: new TextEncoder().encode("654321"), remember: true,
    }))
    const notify = vi.fn<Client["notify"]>(() => Promise.resolve())
    const client = { documentId: "page", tab: 1, prompt, notify }
    const choices = await agent.discover()
    saved[choices[1].id] = true
    const packet = Uint8Array.of(13, ...field(sim.selected.blob), ...field(sim.challenge), 0, 0, 0, 0)
    const sign = (signal?: AbortSignal) => agent.request(packet, client, signal)
    return { ...sim, platform, agent, saved, choices, reset, prompt, notify, client, sign }
}

test.each([true, false])("list and sign only with selected keys with metadata=%s", async metadata => {
    const { card, agent, saved, choices, prompt, client, sign, signed } = await fixture()
    card.metadata = metadata
    expect(choices.map(k => k.slot)).toEqual(["93", "95"])
    const list = Uint8Array.of(11)
    saved[choices[1].id] = false
    expect(await agent.request(list, client)).toEqual(Uint8Array.of(12, 0, 0, 0, 0))
    await expect(sign()).rejects.toThrow("unavailable")
    expect(prompt).not.toHaveBeenCalled()

    saved[choices[1].id] = true
    expect((await agent.request(list, client)).slice(0, 5)).toEqual(Uint8Array.of(12, 0, 0, 0, 1))
    expect((await sign())[0]).toBe(14)
    expect(signed).toEqual([0x95])
    expect(prompt).toHaveBeenCalledOnce()
    expect(agent.hasPin).toBe(true)
})

test("switch cards in the same slot without reopening the toolbar", async () => {
    const { card, slots, selected, agent, saved, client, sign, objects } = await fixture()
    const other = key()
    slots.set(0x20, other)
    card.slotKey = other
    card.serial++
    const list = () => agent.request(Uint8Array.of(11), client)
    expect(await list()).toEqual(Uint8Array.of(12, 0, 0, 0, 0))
    await expect(sign()).rejects.toThrow("unavailable")
    const [, choice] = await agent.discover()
    expect(choice.slot).toBe("95")
    expect(choice.selected).toBe(false)
    saved[choice.id] = true
    objects.clear()
    expect(await list()).toEqual(Uint8Array.of(12, 0, 0, 0, 1, ...field(other.blob), ...field(Buffer.from("PIV 95"))))
    card.serial--
    slots.set(0x20, selected)
    card.slotKey = selected
    expect((await sign())[0]).toBe(14)
    expect([...objects]).toEqual([0x20])
})

test("select duplicate certificates by slot and advertise only one copy", async () => {
    const { slots, selected, agent, saved, client, sign, signed } = await fixture()
    slots.set(0x1e, selected)
    const keys = await agent.discover()
    expect(keys.map(k => [k.slot, k.selected])).toEqual([["93", false], ["95", true]])

    async function check(slot: string) {
        const list = await agent.request(Uint8Array.of(11), client)
        expect(list).toEqual(Uint8Array.of(12, 0, 0, 0, 1, ...field(selected.blob), ...field(Buffer.from("PIV " + slot))))
        await sign()
        expect(signed.at(-1)).toBe(parseInt(slot, 16))
    }
    await check("95")
    saved[keys[0].id] = true
    expect((await agent.discover()).map(k => k.selected)).toEqual([true, true])
    await check("93")
    saved[keys[0].id] = false
    saved[keys[1].id] = false
    expect(await agent.request(Uint8Array.of(11), client)).toEqual(Uint8Array.of(12, 0, 0, 0, 0))
    await expect(sign()).rejects.toThrow("unavailable")
})

test("agents with the same card and client have independent credentials", async () => {
    const { platform, agent, sign, client, prompt } = await fixture()
    const other = new Agent(platform)
    await sign()
    expect(other.hasPin).toBe(false)
    other.lock()
    await sign()
    expect(prompt).toHaveBeenCalledOnce()
    client.documentId = "other"
    await sign()
    client.tab++
    await sign()
    expect(prompt).toHaveBeenCalledTimes(3)
    expect(agent.hasPin).toBe(true)
})

test("ignore a request to cache when reuse is unavailable", async () => {
    const { platform, agent, card, sign, prompt, notify } = await fixture()
    platform.canNotify.mockResolvedValueOnce(false)
    await sign()
    expect(agent.hasPin).toBe(false)
    card.policy = [2, 1]
    await sign()
    expect(agent.hasPin).toBe(false)
    expect(prompt.mock.calls.map(call => call[2])).toEqual([false, false])
    expect(notify).not.toHaveBeenCalled()
})

test.each([1, 2])("a decrease to %i PIN attempts requires new consent", async tries => {
    const { agent, card, sign, prompt } = await fixture()
    await sign()
    card.tries = tries
    await sign()
    expect(prompt).toHaveBeenCalledTimes(2)
    expect(agent.hasPin).toBe(tries > 1)
})

test("restore the PIN only after successful verification and reset", async () => {
    const { reset, sign, agent, prompt, notify } = await fixture()
    await sign()
    reset.mockRejectedValueOnce(Error("Reset failed"))
    await expect(sign()).rejects.toThrow("Reset failed")
    expect(agent.hasPin).toBe(false)
    await sign()
    expect(prompt).toHaveBeenCalledTimes(2)
    expect(notify).toHaveBeenCalledOnce()
})

test("a failed reuse notification prevents PIN verification", async () => {
    const { agent, card, sign, notify } = await fixture()
    await sign()
    notify.mockRejectedValueOnce(Error("Unavailable"))
    await expect(sign()).rejects.toThrow("Unavailable")
    expect(card.attempts).toBe(1)
    expect(agent.hasPin).toBe(false)
})

test("a cancelled scan preserves the PIN and a reader error clears it", async () => {
    const { agent, platform, sign, notify } = await fixture()
    await sign()
    const controller = new AbortController()
    platform.locked.mockImplementationOnce(() => {
        controller.abort()
        return Promise.resolve(false)
    })
    await expect(agent.discover(controller.signal)).rejects.toThrow()
    await sign()
    expect(notify).toHaveBeenCalledOnce()
    platform.connect = () => Promise.reject(Error("No reader"))
    await expect(agent.discover()).rejects.toThrow("No reader")
    expect(agent.hasPin).toBe(false)
})

test("lock cancels the prompt and rejects concurrent requests", async () => {
    const { platform, prompt, agent, card, sign } = await fixture()
    const opened = Promise.withResolvers<undefined>()
    prompt.mockImplementationOnce(() => {
        opened.resolve(undefined)
        return new Promise<Answer>(() => undefined)
    })
    const pending = sign()
    await opened.promise
    await expect(sign()).rejects.toThrow("busy")
    agent.lock()
    await expect(pending).rejects.toThrow()
    platform.locked.mockResolvedValueOnce(true)
    await expect(sign()).rejects.toThrow("locked")
    expect(card.attempts).toBe(0)
    expect(agent.hasPin).toBe(false)
})

test.each(["forget", "lock", "disconnect"])("%s during touch cannot return a signature or restore the PIN", async action => {
    const { agent, card, sign } = await fixture()
    await sign()
    const controller = new AbortController()
    card.waiting = Promise.withResolvers<undefined>()
    card.touch = Promise.withResolvers<undefined>()
    const pending = sign(controller.signal)
    await card.waiting.promise
    if (action === "forget") agent.forget()
    else if (action === "lock") agent.lock()
    else controller.abort()
    card.touch.resolve(undefined)
    await expect(pending).rejects.toThrow()
    expect(agent.hasPin).toBe(false)
})

test("reuse preserves the fixed deadline and tab closure clears the PIN", async () => {
    vi.useFakeTimers()
    const { agent, platform, prompt, sign } = await fixture()
    await sign()
    await vi.advanceTimersByTimeAsync(14 * 60_000)
    await sign()
    expect(prompt).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(agent.hasPin).toBe(false)
    await sign()
    platform.checkTab.mockRejectedValueOnce(Error("Tab closed"))
    await vi.advanceTimersByTimeAsync(20_000)
    expect(agent.hasPin).toBe(false)
})

test("discard a PIN returned after expiry without sending it to the card", async () => {
    vi.useFakeTimers()
    const { agent, prompt, card, sign } = await fixture()
    const opened = Promise.withResolvers<undefined>()
    const late = Promise.withResolvers<Answer>()
    prompt.mockImplementationOnce(() => {
        opened.resolve(undefined)
        return late.promise
    })
    const pending = expect(sign()).rejects.toThrow("expired")
    await opened.promise
    await vi.advanceTimersByTimeAsync(45_000)
    await pending
    const pin = new TextEncoder().encode("654321")
    late.resolve({ pin, remember: true })
    await late.promise
    expect(pin).toEqual(new Uint8Array(6))
    expect(card.attempts).toBe(0)
    expect(agent.hasPin).toBe(false)
})
