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

async function scan(card: Card, saved: Record<string, unknown>, requested?: Bytes) {
    const target = requested && await fingerprint(requested)
    const serial = await card.serial()
    const keys = []
    for (const [slot, object] of slots) {
        const name = slot.toString(16)
        if (target && saved[selectionId(name, target)] !== true) continue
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
    const choices = keys.map(({ label, id, selected }) => ({ ...label, id, selected }))
    // SSH identifies keys by public key. The toolbar must show each slot.
    const seen = new Set<string>()
    const selected = keys.filter(k => {
        if (!k.selected || seen.has(k.label.fingerprint)) return false
        seen.add(k.label.fingerprint)
        return true
    })
    return { selected, choices }
}

type Inventory = Awaited<ReturnType<typeof scan>>
const promptTime = 45_000

interface Platform {
    connect<T>(controller: AbortController, work: (card: Card) => Promise<T>): Promise<T>
    selection(): Promise<Record<string, unknown>>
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

    discover(signal?: AbortSignal) {
        return this.run(signal, (_, keys) => keys.choices)
    }

    async request(packet: Bytes, client: Client, signal?: AbortSignal) {
        if (packet.length === 1 && packet[0] === 11) return this.run(signal, (_, keys) => identities(keys.selected))
        if (packet[0] !== 13) throw Error("Invalid SSH request.")
        const request = parseSign(packet)
        return this.run(signal, (card, keys, op) => this.sign(card, keys, request, client, op), request.blob)
    }

    private async run<T>(signal: AbortSignal | undefined,
        work: (card: Card, keys: Inventory, op: Operation) => Promise<T> | T, requested?: Bytes) {
        signal?.throwIfAborted()
        if (this.active) throw Error("The card is busy. Try again.")
        const controller = new AbortController()
        const op: Operation = { controller, signing: !!requested }
        this.active = op
        const cancelled = Error("Cancelled.")
        const cancel = () => { controller.abort(cancelled) }
        signal?.addEventListener("abort", cancel, { once: true })
        try {
            if (await this.platform.locked()) throw Error("Screen locked.")
            controller.signal.throwIfAborted()
            const result = await this.platform.connect(controller, async card => {
                const keys = await scan(card, await this.platform.selection(), requested)
                const entry = this.cached
                if (!requested && entry && !keys.selected.some(k => sameKey(k.binding, entry.binding))) this.clear()
                controller.signal.throwIfAborted()
                return work(card, keys, op)
            })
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

    private async authorize(op: Operation, client: Client, key: Inventory["selected"][number],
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

    private async sign(card: Card, keys: Inventory, request: ReturnType<typeof parseSign>, client: Client, op: Operation) {
        const key = keys.selected.find(k => equal(k.blob, request.blob))
        if (!key) throw Error("Key unavailable.")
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
