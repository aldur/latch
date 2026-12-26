import assert from "node:assert/strict"
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import { AsnParser, AsnSerializer, OctetString } from "@peculiar/asn1-schema"
import { Certificate, Extension, Extensions, SubjectPublicKeyInfo } from "@peculiar/asn1-x509"
import type { Page } from "playwright-core"

export function field(data: Buffer) {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    return Buffer.concat([length, data])
}

export function read(data: Buffer) {
    const end = 4 + data.readUInt32BE()
    assert(end <= data.length)
    return [data.subarray(4, end), data.subarray(end)]
}

function tlv(tag: number, data: Buffer) {
    const length = data.length < 128 ? [data.length] : [0x82, data.length >> 8, data.length & 255]
    return Buffer.concat([Buffer.from([tag, ...length]), data])
}

// yubikey-agent 0.2.0 unsigned certificate with an ephemeral public key.
export function key() {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "secp384r1" })
    const spki = publicKey.export({ type: "spki", format: "der" })
    const certificate = Buffer.concat([
        Buffer.from("538201357082012c", "hex"),
        Buffer.from(
            "MIIBKDCCARWgAwIBAgIQQ40egXLB+WQQWdLzRKQT7TAKBggrBgEFBQcGJDAqMRYwFAYDVQQK" +
            "Ew15dWJpa2V5LWFnZW50MRAwDgYDVQQDEwdTU0gga2V5MCAXDTI2MTIyMTE3Mzc0NFoYDzIw" +
            "NjgxMjIxMTczNzQ0WjAqMRYwFAYDVQQKEw15dWJpa2V5LWFnZW50MRAwDgYDVQQDEwdTU0gg" +
            "a2V5", "base64"),
        spki, Buffer.from("300a06082b06010505070624030100710100fe00", "hex"),
    ])
    const blob = Buffer.concat([field(Buffer.from("ecdsa-sha2-nistp384")), field(Buffer.from("nistp384")), field(spki.subarray(-97))])
    return { certificate, blob, publicKey, privateKey }
}

export function rsaKey(template: Buffer<ArrayBuffer>) {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
    const cert = AsnParser.parse(template.subarray(8, -5), Certificate)
    const spki = publicKey.export({ type: "spki", format: "der" })
    cert.tbsCertificate.subjectPublicKeyInfo = AsnParser.parse(spki, SubjectPublicKeyInfo)
    const certificate = tlv(0x53, tlv(0x70, Buffer.from(AsnSerializer.serialize(cert))))
    const jwk = publicKey.export({ format: "jwk" })
    assert(jwk.e && jwk.n)
    const n = Buffer.from(jwk.n, "base64url")
    const e = Buffer.from(jwk.e, "base64url")
    const blob = Buffer.concat([field(Buffer.from("ssh-rsa")), field(e), field(Buffer.from([0, ...n]))])
    return { certificate, blob, publicKey, privateKey }
}

function attest(pair: ReturnType<typeof key>, policy: number[]) {
    const cert = AsnParser.parse(pair.certificate.subarray(8, -5), Certificate)
    cert.tbsCertificate.extensions = new Extensions([new Extension({
        extnID: "1.3.6.1.4.1.41482.3.8", extnValue: new OctetString(policy),
    })])
    return Buffer.from(AsnSerializer.serialize(cert))
}

function simulateCard() {
    const selected = key()
    const slots = new Map([[0x1e, key()], [0x20, selected]])
    const challenge = Buffer.from("Latch test")
    const signed: number[] = []
    const objects = new Set<number>()
    const card = {
        resets: 0, attempts: 0, validPin: "363534333231ffff", tries: 3, serial: 1,
        policy: [2, 2], metadata: true, attestation: true, rsaHash: "",
        malformed: false, verified: false, held: false, connects: 0,
        readers: ["YubiKey"], connectedTo: "",
        removed: false, failReset: false, failEnd: false,
        onBegin: undefined as (() => Promise<void>) | undefined,
        waiting: undefined as PromiseWithResolvers<undefined> | undefined,
        touch: undefined as PromiseWithResolvers<undefined> | undefined,
    }
    function slot(id: number) {
        const pair = slots.get(id === 0x9a ? 5 : id - 0x75)
        assert(pair)
        return pair
    }
    let rest = Buffer.alloc(0)
    let chain = Buffer.alloc(0)
    function transmit(command: number[]) {
        const c = Buffer.from(command)
        let data = Buffer.alloc(0)
        switch (c[1]) {
            case 0xa4: break
            case 0xfd: return [5, card.metadata ? 7 : 2, 1, 144, 0]
            case 0xf8:
                data = Buffer.from([0, 0, 0, card.serial])
                break
            case 0xf7:
                if (!card.metadata) return [0x6d, 0]
                if (c[3] === 0x80) return [6, 2, 3, card.tries, 144, 0]
                slot(c[3])
                data = Buffer.from(card.malformed ? [2, 2, 2] : [2, 2, ...card.policy])
                break
            case 0xf9:
                if (!card.attestation) return [0x6d, 0]
                assert.equal(c[2], 0x95)
                data = card.malformed ? Buffer.from([0x30, 0x82, 1]) : attest(slot(c[2]), card.policy)
                break
            case 0xcb: {
                objects.add(c[9])
                const k = slots.get(c[9])
                if (!k) return [106, 130]
                data = k.certificate
                break
            }
            case 0xc0: data = rest; break
            case 0x20:
                if (c.length === 5) return card.verified ? [144, 0] : [99, 192 + card.tries]
                card.attempts++
                if (c.subarray(5).toString("hex") !== card.validPin) {
                    card.verified = false
                    return [99, 192 + --card.tries]
                }
                card.tries = 3
                card.verified = true
                break
            case 0x87: {
                assert(card.verified || card.policy[0] === 1)
                if (c[0] === 0x10) {
                    assert.equal(c[4], 255)
                    chain = c.subarray(5)
                    break
                }
                const { privateKey } = slot(c[3])
                if (c[2] === 7) {
                    const encoded = Buffer.concat([chain, c.subarray(5, 5 + c[4])])
                    chain = Buffer.alloc(0)
                    assert.equal(encoded.length, 266)
                    const digest = createHash(card.rsaHash).update(challenge).digest()
                    assert.deepEqual(encoded.subarray(-digest.length), digest)
                    data = tlv(0x7c, tlv(0x82, sign(card.rsaHash, challenge, privateKey)))
                    break
                }
                signed.push(c[3])
                assert.equal(c[2], 0x14)
                assert.deepEqual(c.subarray(11, 59), createHash("sha384").update(challenge).digest())
                const signature = sign("sha384", challenge, privateKey)
                data = tlv(0x7c, tlv(0x82, signature))
                break
            }
            default: throw Error("Unexpected card command")
        }
        rest = data.subarray(200)
        return [...data.subarray(0, 200), ...(rest.length ? [97, 0] : [144, 0])]
    }
    return { card, selected, slots, challenge, objects, signed, transmit }
}

export async function connectReader(fixture: Page) {
    const simulation = simulateCard()
    const { card, transmit } = simulation
    await fixture.exposeFunction("transmit", transmit)
    await fixture.exposeFunction("readers", () => card.readers)
    await fixture.exposeFunction("operation", async (op: string, value: number, reader: string, instruction?: number) => {
        switch (op) {
            case "SCardConnect":
                assert.equal(value, 2)
                card.connectedTo = reader
                card.connects++
                break
            case "SCardBeginTransaction":
                if (card.removed) {
                    card.verified = false
                    return false
                }
                assert.equal(card.held, false)
                card.held = true
                await card.onBegin?.()
                break
            case "SCardEndTransaction":
                assert(card.held)
                card.held = false
                if (card.failEnd) return false
                break
            case "SCardDisconnect":
                card.held = false
                if (card.removed) {
                    card.removed = false
                    return false
                }
                if (value === 1) {
                    if (card.failReset) return false
                    card.verified = false
                    card.resets++
                }
                break
            case "SCardTransmit":
                assert(card.held)
                if (instruction === 0x87 && card.waiting && card.touch) {
                    card.waiting.resolve(undefined)
                    await card.touch.promise
                    if (card.removed) {
                        card.verified = false
                        return false
                    }
                }
        }
        return true
    })
    await fixture.evaluate(() => {
        type Method = keyof GoogleSmartCard.PcscLiteClient.API
        interface Call { type: string, data: { request_id: number, payload: { function_name: Method, arguments: [number, number, number[]] } } }
        const card = window as Window & typeof globalThis & {
            transmit: (c: number[]) => Promise<number[]>
            operation: (op: string, value: number, reader: string, instruction?: number) => Promise<boolean>
            readers: () => Promise<string[]>
        }
        chrome.runtime.onConnectExternal.addListener(port => {
            window.addEventListener("disconnectReader", () => { port.disconnect() }, { once: true })
            port.onMessage.addListener(({ type, data }: Call) => {
                if (type === "ping") {
                    port.postMessage({ type: "pong", data: { channel_id: 1 } })
                    return
                }
                const { function_name: name, arguments: args } = data.payload
                const value = name === "SCardConnect" ? Number(args[2]) : args[1]
                const ok = card.operation(name, value, String(args[1]), name === "SCardTransmit" ? args[2][1] : undefined)
                const fail = name === "SCardTransmit" && args[2][1] === 0xf7 && sessionStorage.getItem("failMetadata")
                const calls: Record<Method, () => unknown[] | Promise<unknown[]>> = {
                    SCardEstablishContext: () => [1],
                    SCardListReaders: async () => [await card.readers()],
                    SCardConnect: () => [2, 2],
                    SCardTransmit: async () => [{}, await card.transmit(args[2])],
                    SCardBeginTransaction: () => [],
                    SCardEndTransaction: () => [],
                    SCardDisconnect: () => [],
                    SCardReleaseContext: () => [],
                }
                void ok.then(async success => {
                    const payload = success && !fail ? [0, ...await calls[name]()] : [-2146434967]
                    port.postMessage({ type: "pcsc_lite_function_call::response", data: { request_id: data.request_id, payload } })
                })
            })
        })
    })
    return simulation
}
