// Copyright 2018 The ChromiumOS Authors
// Adapted from ChromiumOS Secure Shell's lib_credential_cache.js. See lib/LICENSE.
import type { Bytes } from "./piv.js"

export interface Binding {
    reader: string
    serial?: number
    slot: number
    certificateId: string
    policy?: string
}

export function deadline(ms: number) {
    const wall = Date.now() + ms
    const elapsed = performance.now() + ms
    return () => Date.now() >= wall || performance.now() >= elapsed
}

export async function protect(binding: Binding, documentId: string, tab: number, attempts: number, pin: Bytes) {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 128 }, false, ["encrypt", "decrypt"])
    const algorithm = { name: "AES-GCM", iv: crypto.getRandomValues(new Uint8Array(12)) }
    const data = await crypto.subtle.encrypt(algorithm, key, pin)
    const expired = deadline(15 * 60_000)
    async function decrypt() {
        if (expired()) throw Error("PIN reuse unavailable.")
        return { pin: new Uint8Array(await crypto.subtle.decrypt(algorithm, key, data)), expired }
    }
    return { binding, documentId, tab, attempts, decrypt, expired }
}

export type Entry = Awaited<ReturnType<typeof protect>>

export function sameCard(a: Binding, b: Binding) {
    return a.reader === b.reader && a.serial === b.serial
}

export function sameKey(a: Binding, b: Binding) {
    return sameCard(a, b) && a.slot === b.slot &&
        a.certificateId === b.certificateId && a.policy === b.policy
}
