// Copyright 2017 The ChromiumOS Authors
// Adapted from ChromiumOS Secure Shell. See lib/LICENSE.
import { ECDSASigValue } from "@peculiar/asn1-ecc"
import { AsnParser } from "@peculiar/asn1-schema"
import { concatToUint8Array, hex, int, uint } from "@peculiar/utils"
import type { Bytes, Key } from "./piv.js"

function join(...parts: Uint8Array[]) {
    return concatToUint8Array(parts) as Bytes
}

function uint32(n: number) {
    return uint.encode(n, { length: 4 })
}

function field(value: string | Bytes) {
    const data = typeof value === "string" ? new TextEncoder().encode(value) : value
    return join(uint32(data.length), data)
}

function mpint(value: Bytes) {
    let i = 0
    while (i < value.length && !value[i]) i++
    const data = value.subarray(i)
    return field(data[0] & 128 ? join(Uint8Array.of(0), data) : data)
}

function curveName(key: Key) {
    return key.curve === "P-384" ? "nistp384" : "nistp256"
}

export function encodeKey(key: Key) {
    if (!key.point) return join(field("ssh-rsa"), mpint(key.e), mpint(key.n))
    const curve = curveName(key)
    return join(field("ecdsa-sha2-" + curve), field(curve), field(key.point))
}

export function identities(keys: { blob: Bytes, label: { slot: string } }[]) {
    return join(Uint8Array.of(12), uint32(keys.length),
        ...keys.map(k => join(field(k.blob), field("PIV " + k.label.slot))))
}

export function parseSign(packet: Bytes) {
    let offset = 1
    const view = new DataView(packet.buffer, packet.byteOffset, packet.length)
    function read() {
        const length = view.getUint32(offset)
        offset += 4
        const start = offset
        offset += length
        if (offset > packet.length) throw Error("Truncated SSH request.")
        return packet.slice(start, offset)
    }
    const blob = read()
    const data = read()
    if (offset + 4 !== packet.length) throw Error("Invalid SSH request.")
    return { blob, data, flags: view.getUint32(offset) }
}

function rsaInput(hash: Bytes) {
    const prefix = hex.decode(hash.length === 32
        ? "3031300d060960864801650304020105000420"
        : "3051300d060960864801650304020305000440")
    const padding = new Uint8Array(256 - 3 - prefix.length - hash.length).fill(0xff)
    return join(Uint8Array.of(0, 1), padding, Uint8Array.of(0), prefix, hash)
}

function ecdsa(raw: Bytes, length: number) {
    const { r, s } = AsnParser.parse(raw, ECDSASigValue)
    const padded = (n: ArrayBuffer) => uint.encode(int.decodeBigInt(n), { length })
    return join(padded(r), padded(s))
}

export async function prepare(key: Key, request: ReturnType<typeof parseSign>) {
    const { flags, data } = request
    const rsa = !key.point
    if (rsa ? flags !== 2 && flags !== 4 : flags !== 0) throw Error("Unsupported signature flags.")
    const size = key.curve === "P-384" ? 48 : 32
    const hash = rsa ? (flags === 2 ? "SHA-256" : "SHA-512") : (size === 48 ? "SHA-384" : "SHA-256")
    const digest = new Uint8Array(await crypto.subtle.digest(hash, data))
    const algorithm = rsa ? { name: "RSASSA-PKCS1-v1_5", hash } :
        { name: "ECDSA", namedCurve: key.curve, hash }
    const publicKey = await crypto.subtle.importKey("spki", key.spki, algorithm, false, ["verify"])
    const input = rsa ? rsaInput(digest) : digest
    async function finish(raw: Bytes) {
        const signature = rsa ? raw : ecdsa(raw, size)
        if (!await crypto.subtle.verify(algorithm, publicKey, signature, data)) throw Error("Invalid PIV signature.")
        const name = rsa ? (flags === 2 ? "rsa-sha2-256" : "rsa-sha2-512") :
            "ecdsa-sha2-" + curveName(key)
        const value = rsa ? signature : join(mpint(signature.subarray(0, size)), mpint(signature.subarray(size)))
        return join(Uint8Array.of(14), field(join(field(name), field(value))))
    }
    return { input, finish }
}
