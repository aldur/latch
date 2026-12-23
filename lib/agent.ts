// Copyright 2017 The ChromiumOS Authors
// Adapted from ChromiumOS Secure Shell. See lib/LICENSE.
import { base64, equal, hex } from "@peculiar/utils"
import { attestedPolicy, certificateKey, metadata, type Bytes, type Card } from "./piv.js"
import { deadline, protect, sameCard, sameKey, type Binding, type Entry } from "./pin.js"
import { encodeKey, identities, parseSign, prepare } from "./ssh.js"

const slots = [[0x9a, 5], [0x9c, 10], [0x9d, 11], [0x9e, 1]]
for (let i = 0; i < 20; i++) slots.push([0x82 + i, 0x0d + i])

export interface Label {
    slot: string
    algorithm: string
    fingerprint: string
    serial?: number
}

async function fingerprint(blob: Bytes) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", blob))
    return "SHA256:" + base64.encode(digest).replace(/=+$/, "")
}

function selectionId(slot: string, fingerprint: string) {
    return slot + "/" + fingerprint
}

type Selection = Record<string, unknown>

function selectedSlots(saved: Selection, target?: string) {
    if (target) return slots.filter(([slot]) => saved[selectionId(slot.toString(16), target)] === true)
    const names = new Set<string>()
    for (const [id, selected] of Object.entries(saved)) {
        if (selected === true) names.add(id.split("/", 1)[0])
    }
    return slots.filter(([slot]) => names.has(slot.toString(16)))
}

async function scan(card: Card, saved: Selection, candidates: typeof slots, target?: string) {
    const serial = await card.serial()
    const keys = []
    for (const [slot, object] of candidates) {
        const name = slot.toString(16)
        const certificate = await card.certificate(object)
        if (!certificate) continue
        let key, policy, blob, digest
        try {
            key = certificateKey(certificate)
            if (!key) continue
            blob = encodeKey(key)
            digest = await fingerprint(blob)
            policy = await metadata(card, slot, key)
        } catch {
            // A stale certificate must not hide valid keys in other slots.
            card.signal.throwIfAborted()
            continue
        }
        const label = {
            serial,
            slot: name,
            algorithm: key.curve ?? "RSA-2048",
            fingerprint: digest,
        }
        const id = selectionId(name, label.fingerprint)
        const certificateId = hex.encode(await crypto.subtle.digest("SHA-256", certificate))
        const binding = { reader: card.reader, serial, slot, certificateId, policy }
        keys.push({ ...key, blob, slot, object, label, certificate, policy, id, binding, selected: saved[id] === true })
        if (target === label.fingerprint) break
    }
    keys.sort((a, b) => Number(b.curve === "P-384") - Number(a.curve === "P-384"))
    return keys
}

type CardKey = Awaited<ReturnType<typeof scan>>[number]
const promptTime = 45_000

interface Platform {
    connect<T>(controller: AbortController, work: (card: Card) => Promise<T>): Promise<T>
    selection(): Promise<Selection>
    locked(): Promise<boolean>
    canNotify(): Promise<boolean>
    checkTab(tab: number): Promise<unknown>
}

export interface Answer {
    pin: Bytes
    remember: boolean
}

export interface Client {
    documentId?: string
    tab?: number
    prompt(label: Label, attempts: number | null, canRemember: boolean): Promise<Answer>
    notify(label: Label, signal: AbortSignal): Promise<void>
}

interface Operation {
    controller: AbortController
    signing: boolean
    pending?: Entry
}

export class Agent {
    private readonly platform: Platform
    private active?: Operation
    private cached?: Entry
    private timer?: ReturnType<typeof setInterval>

    constructor(platform: Platform) {
        this.platform = platform
    }

    get hasPin() {
        if (this.cached?.expired()) this.clear()
        return !!this.cached || (!!this.active?.pending && !this.active.controller.signal.aborted)
    }

    private clear() {
        this.cached = undefined
        clearInterval(this.timer)
    }

    forget() {
        this.clear()
        if (this.active?.signing) this.active.controller.abort()
    }

    lock() {
        this.clear()
        this.active?.controller.abort()
    }

    private list(mode: "all" | "selected", signal?: AbortSignal) {
        return this.run(signal, "list", async ({ controller }, saved) => {
            const candidates = mode === "all" ? slots : selectedSlots(saved)
            const keys = candidates.length
                ? await this.platform.connect(controller, card => scan(card, saved, candidates))
                : []
            const entry = this.cached
            if (entry && !keys.some(k => k.selected && sameKey(k.binding, entry.binding))) this.clear()
            return keys
        })
    }

    async discover(signal?: AbortSignal) {
        const keys = await this.list("all", signal)
        return keys.map(({ label, id, selected }) => ({ ...label, id, selected }))
    }

    async request(packet: Bytes, client: Client, signal?: AbortSignal) {
        if (packet.length === 1 && packet[0] === 11) {
            const keys = await this.list("selected", signal)
            // SSH identifies keys by public key. Keep the first selected slot.
            const seen = new Set<string>()
            return identities(keys.filter(k => {
                if (!k.selected || seen.has(k.label.fingerprint)) return false
                seen.add(k.label.fingerprint)
                return true
            }))
        }
        if (packet[0] !== 13) throw Error("Invalid SSH request.")
        const request = parseSign(packet)
        return this.run(signal, "sign", async (op, saved) => {
            const target = await fingerprint(request.blob)
            const candidates = selectedSlots(saved, target)
            if (!candidates.length) throw Error("Key unavailable.")
            return this.platform.connect(op.controller, async card => {
                const keys = await scan(card, saved, candidates, target)
                op.controller.signal.throwIfAborted()
                const key = keys.find(k => k.selected && equal(k.blob, request.blob))
                if (!key) throw Error("Key unavailable.")
                return this.sign(card, key, request, client, op)
            })
        })
    }

    private async run<T>(signal: AbortSignal | undefined, action: "list" | "sign",
        work: (op: Operation, saved: Selection) => Promise<T>) {
        signal?.throwIfAborted()
        if (this.active) throw Error("The card is busy. Try again.")
        const controller = new AbortController()
        const op: Operation = { controller, signing: action === "sign" }
        this.active = op
        const cancelled = Error("Cancelled.")
        const cancel = () => { controller.abort(cancelled) }
        signal?.addEventListener("abort", cancel, { once: true })
        try {
            if (await this.platform.locked()) throw Error("Screen locked.")
            controller.signal.throwIfAborted()
            const saved = await this.platform.selection()
            controller.signal.throwIfAborted()
            const result = await work(op, saved)
            // Publish a PIN only after signature verification and a successful card reset.
            controller.signal.throwIfAborted()
            if (op.pending) this.remember(op.pending)
            return result
        } catch (error) {
            if (error !== cancelled) this.clear()
            throw error
        } finally {
            signal?.removeEventListener("abort", cancel)
            this.active = undefined
        }
    }

    private remember(entry: Entry) {
        this.clear()
        if (entry.expired()) return
        this.cached = entry
        // Agent ports close between commits. Check the owning tab while the PIN is in memory.
        this.timer = setInterval(() => {
            if (entry.expired()) {
                this.clear()
                return
            }
            void this.platform.checkTab(entry.tab).catch(() => {
                if (this.cached === entry) this.clear()
            })
        }, 20_000)
    }

    private take(binding: Binding, client: Client, attempts: number | null, safe: boolean) {
        const entry = this.cached
        if (!entry) return
        if (!sameCard(entry.binding, binding) || attempts === null || attempts < entry.attempts || entry.expired()) {
            this.clear()
            return
        }
        entry.attempts = attempts
        if (entry.binding.slot !== binding.slot) return
        if (!safe || !sameKey(entry.binding, binding)) {
            this.clear()
            return
        }
        if (entry.documentId !== client.documentId || entry.tab !== client.tab) return
        this.clear()
        return entry
    }

    private async authorize(op: Operation, client: Client, key: CardKey,
        attempts: number | null, policy?: string) {
        const { signal } = op.controller
        const { tab, documentId } = client
        // Only PIN Once and Touch Always permit reuse.
        const canRemember = !!key.label.serial && policy === "0202" && attempts !== null && attempts > 1 &&
            !!documentId && tab !== undefined && await this.platform.canNotify()
        signal.throwIfAborted()
        const entry = this.take(key.binding, client, attempts, canRemember)
        if (entry) {
            op.pending = entry
            await client.notify(key.label, signal)
            signal.throwIfAborted()
            return entry.decrypt()
        }

        const expired = deadline(promptTime)
        const { pin, remember } = await this.prompt(signal, client, key.label, attempts, canRemember)
        try {
            signal.throwIfAborted()
            if (expired()) throw Error("Request expired.")
            if (remember && canRemember) op.pending = await protect(key.binding, documentId, tab, attempts, pin)
            return { pin, expired }
        } catch (error) {
            pin.fill(0)
            throw error
        }
    }

    private async prompt(signal: AbortSignal, client: Client, label: Label, attempts: number | null, canRemember: boolean) {
        const answer = Promise.withResolvers<Answer>()
        let open = true
        const cancel = () => {
            open = false
            answer.reject(signal.reason)
        }
        signal.addEventListener("abort", cancel, { once: true })
        const timer = setTimeout(() => { answer.reject(Error("Request expired.")) }, promptTime)
        try {
            void client.prompt(label, attempts, canRemember).then(result => {
                if (open) answer.resolve(result)
                else result.pin.fill(0)
            }, answer.reject)
            return await answer.promise
        } finally {
            open = false
            clearTimeout(timer)
            signal.removeEventListener("abort", cancel)
        }
    }

    private async sign(card: Card, key: CardKey, request: ReturnType<typeof parseSign>, client: Client, op: Operation) {
        const { input, finish } = await prepare(key, request)
        const policy = key.policy ?? await attestedPolicy(card, key.slot, key)
        const attempts = await card.attempts()
        if (attempts === 0) throw Error("PIN blocked.")
        const { pin, expired } = await this.authorize(op, client, key, attempts, policy)
        try {
            if (await card.serial() !== key.label.serial ||
                !equal(await card.certificate(key.object) ?? new Uint8Array(), key.certificate) ||
                await metadata(card, key.slot, key) !== key.policy ||
                (key.policy === undefined && await attestedPolicy(card, key.slot, key) !== policy) ||
                await card.attempts() !== attempts) throw Error("PIV state changed.")
        } catch (error) {
            pin.fill(0)
            card.signal.throwIfAborted()
            throw Error("Card or slot changed. Try again.", { cause: error })
        }
        if (expired()) {
            pin.fill(0)
            throw Error("Request expired.")
        }
        await card.verify(pin)
        return finish(await card.sign(key.slot, key.algorithm, input))
    }
}
