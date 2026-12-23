// Copyright 2017 The ChromiumOS Authors
// Adapted from ChromiumOS Secure Shell. See lib/LICENSE.
import { ECParameters, id_ecPublicKey, id_secp256r1, id_secp384r1 } from "@peculiar/asn1-ecc"
import { id_rsaEncryption, RSAPublicKey } from "@peculiar/asn1-rsa"
import { AsnParser, AsnSerializer } from "@peculiar/asn1-schema"
import { Certificate } from "@peculiar/asn1-x509"
import { equal, hex, int, uint } from "@peculiar/utils"

export type Bytes = Uint8Array<ArrayBuffer>

// PIV uses one-byte tags here. Certificates can have trailing metadata.
function value(data: Bytes, tag: number) {
    const size = data[1] < 128 ? 0 : data[1] & 127
    let length = size ? 0 : data[1]
    for (let i = 0; i < size; i++) length = length * 256 + data[2 + i]
    const end = 2 + size + length
    if (data[0] !== tag || data[1] === 128 || size > 2 || !length || end > data.length) throw Error("Invalid PIV data.")
    return data.subarray(2 + size, end)
}

export function fields(data: Bytes) {
    const result = new Map<number, Bytes>()
    while (data.length) {
        const tag = data[0]
        if (result.has(tag)) throw Error("Duplicate PIV field.")
        const bytes = value(data, tag)
        result.set(tag, bytes)
        data = data.subarray(bytes.byteOffset - data.byteOffset + bytes.length)
    }
    return result
}

class Status extends Error {
    readonly code: number
    constructor(code: number) {
        super("PIV error 0x" + code.toString(16))
        this.code = code
    }
}

export class Card {
    readonly reader: string
    readonly signal: AbortSignal
    private readonly transmit: (command: number[]) => Promise<Bytes>

    constructor(reader: string, signal: AbortSignal, transmit: (command: number[]) => Promise<Bytes>) {
        this.reader = reader
        this.signal = signal
        this.transmit = transmit
    }

    async select() {
        await this.exchange([0, 0xa4, 4, 0, 9, 0xa0, 0, 0, 3, 8, 0, 0, 0x10, 0, 0])
    }

    private async exchange(command: number[]): Promise<Bytes> {
        const data: number[] = []
        for (let i = 0; i < 64; i++) {
            this.signal.throwIfAborted()
            const reply = await this.transmit(command)
            this.signal.throwIfAborted()
            if (reply.length < 2 || reply.length > 258) throw Error("Invalid card response.")
            const status = new DataView(reply.buffer).getUint16(reply.length - 2)
            data.push(...reply.subarray(0, -2))
            if (status === 0x9000) return new Uint8Array(data)
            if (status >> 8 !== 0x61) throw new Status(status)
            command = [0, 0xc0, 0, 0, 0]
        }
        throw Error("Card response too long.")
    }

    async certificate(object: number) {
        try {
            const data = await this.exchange([0, 0xcb, 0x3f, 0xff, 5, 0x5c, 3, 0x5f, 0xc1, object, 0])
            return value(value(data, 0x53), 0x70)
        } catch (e) {
            if (e instanceof Status && [0x6a82, 0x6a88].includes(e.code)) return
            throw e
        }
    }

    private async optional(command: number[]) {
        try {
            return await this.exchange(command)
        } catch (e) {
            if (e instanceof Status && (e.code === 0x6d00 || (command[1] === 0xf7 && e.code === 0x6a81))) return
            throw e
        }
    }

    async serial() {
        const data = await this.optional([0, 0xf8, 0, 0, 0])
        if (!data) return
        if (data.length !== 4) throw Error("Invalid card serial number.")
        return new DataView(data.buffer).getUint32(0)
    }

    async metadata(slot: number) {
        const data = await this.optional([0, 0xf7, 0, slot, 0])
        if (data) return fields(data)
    }

    async attest(slot: number) {
        const data = await this.optional([0, 0xf9, slot, 0, 0])
        if (!data) return
        return data[0] === 0x70 ? value(data, 0x70) : data
    }

    async attempts() {
        try {
            await this.exchange([0, 0x20, 0, 0x80])
            return null
        } catch (e) {
            if (e instanceof Status && (e.code & 0xfff0) === 0x63c0) return e.code & 15
            throw e
        }
    }

    async verify(pin: Bytes) {
        const command = [0, 0x20, 0, 0x80, 8, ...pin]
        pin.fill(0)
        try {
            if (command.length < 11 || command.length > 13) throw Error("Use 6 to 8 PIN bytes.")
            while (command.length < 13) command.push(0xff)
            await this.exchange(command)
        } catch (e) {
            if (e instanceof Status && (e.code & 0xfff0) === 0x63c0) {
                throw Error("Incorrect PIN. Attempts left: " + String(e.code & 15), { cause: e })
            }
            throw e
        } finally {
            command.fill(0)
        }
    }

    async sign(slot: number, algorithm: number, input: Bytes) {
        const data = input.length === 256
            ? [0x7c, 0x82, 1, 6, 0x82, 0, 0x81, 0x82, 1, 0, ...input]
            : [0x7c, 4 + input.length, 0x82, 0, 0x81, input.length, ...input]
        if (data.length > 255) {
            await this.exchange([0x10, 0x87, algorithm, slot, 255, ...data.splice(0, 255)])
        }
        const signed = await this.exchange([0, 0x87, algorithm, slot, data.length, ...data, 0])
        return value(value(signed, 0x7c), 0x82)
    }
}

function matches(expected: Bytes, actual?: Bytes) {
    return !!actual && equal(expected, actual)
}

function publicKey(cert: Certificate) {
    const info = cert.tbsCertificate.subjectPublicKeyInfo
    const { algorithm, parameters } = info.algorithm
    const spki = AsnSerializer.serialize(info)
    if (algorithm === id_ecPublicKey && parameters) {
        const oid = AsnParser.parse(parameters, ECParameters).namedCurve
        if (oid !== id_secp384r1 && oid !== id_secp256r1) return
        const large = oid === id_secp384r1
        const point = new Uint8Array(info.subjectPublicKey)
        if (point[0] !== 4 || point.length !== (large ? 97 : 65)) return
        return {
            spki, point, curve: large ? "P-384" : "P-256", algorithm: large ? 0x14 : 0x11,
            matches: (key: Map<number, Bytes>) => matches(point, key.get(0x86)),
        }
    }
    if (algorithm === id_rsaEncryption) {
        const rsa = AsnParser.parse(info.subjectPublicKey, RSAPublicKey)
        const n = new Uint8Array(uint.encode(int.decodeBigInt(rsa.modulus)))
        const e = new Uint8Array(uint.encode(int.decodeBigInt(rsa.publicExponent)))
        if (n.length !== 256) return
        return {
            spki, n, e, algorithm: 7,
            matches: (key: Map<number, Bytes>) => matches(n, key.get(0x81)) && matches(e, key.get(0x82)),
        }
    }
}

export function certificateKey(data: Bytes) {
    return publicKey(AsnParser.parse(data, Certificate))
}

export type Key = NonNullable<ReturnType<typeof publicKey>>

function checkPolicy(policy?: Bytes) {
    if (policy?.length !== 2 || policy[0] < 1 || policy[0] > 5 || policy[1] < 1 || policy[1] > 3) {
        throw Error("Invalid PIV key policy.")
    }
    return hex.encode(policy)
}

export async function metadata(card: Card, slot: number, key: Key) {
    const data = await card.metadata(slot)
    if (!data) return
    const algorithm = data.get(1)
    const raw = data.get(4)
    if (algorithm?.length !== 1 || algorithm[0] !== key.algorithm || !raw || !key.matches(fields(raw))) {
        throw Error("PIV key mismatch.")
    }
    return checkPolicy(data.get(2))
}

// Check consistency with the card. The manufacturer is outside this trust model.
export async function attestedPolicy(card: Card, slot: number, key: Key) {
    const data = await card.attest(slot)
    if (!data) return
    const cert = AsnParser.parse(data, Certificate)
    const attested = publicKey(cert)
    if (!attested || !equal(attested.spki, key.spki)) throw Error("Attested key mismatch.")
    const policy = cert.tbsCertificate.extensions?.filter(ext => ext.extnID === "1.3.6.1.4.1.41482.3.8")
    if (!policy?.length) return
    if (policy.length !== 1) throw Error("Duplicate PIV key policy.")
    return checkPolicy(new Uint8Array(policy[0].extnValue.buffer))
}
