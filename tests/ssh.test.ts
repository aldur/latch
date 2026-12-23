import { fc, test } from "@fast-check/vitest"
import { expect } from "vitest"
import { encodeKey, identities, parseSign, prepare } from "../lib/ssh.js"
import { certificateKey } from "../lib/piv.js"
import { field, key, read } from "./card.js"

test.prop([fc.uint8Array(), fc.uint8Array(), fc.nat(0xffffffff)])(
    "SSH fields round-trip with the original lengths and flags", (blob, data, flags) => {
        const word = Buffer.alloc(4)
        word.writeUInt32BE(flags)
        const payload = Buffer.concat([field(Buffer.from(blob)), field(Buffer.from(data)), word])
        const packet = Uint8Array.of(13, ...payload)
        expect(parseSign(packet)).toEqual({ blob, data, flags })
        expect(() => parseSign(packet.subarray(0, -1))).toThrow()
        expect(() => parseSign(Uint8Array.of(...packet, 0))).toThrow()
    },
)

test("encode the SSH identity and check signature flags before PIN entry", async () => {
    const pair = key()
    const parsed = certificateKey(pair.certificate.subarray(8, -5))
    if (!parsed) throw Error("Missing key")
    const blob = encodeKey(parsed)
    const list = Buffer.from(identities([{ blob, label: { slot: "95" } }]))
    expect([...list.subarray(0, 5)]).toEqual([12, 0, 0, 0, 1])
    const [identity, comment] = read(list.subarray(5))
    expect(identity).toEqual(pair.blob)
    expect(comment).toEqual(field(Buffer.from("PIV 95")))
    await expect(prepare(parsed, { blob, data: Uint8Array.of(1), flags: 4 })).rejects.toThrow("flags")
})
