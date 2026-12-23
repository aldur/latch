import { fc, test } from "@fast-check/vitest"
import { expect, vi } from "vitest"
import { Card, fields } from "../lib/piv.js"

test.prop([fc.uint8Array({ minLength: 1, maxLength: 256 })])(
    "read each PIV field once and reject truncation", data => {
        const length = data.length < 128 ? [data.length] : [0x82, data.length >> 8, data.length & 255]
        const field = Uint8Array.of(0x86, ...length, ...data)
        expect(fields(field).get(0x86)).toEqual(data)
        expect(() => fields(field.subarray(0, -1))).toThrow()
        expect(() => fields(Uint8Array.of(...field, ...field))).toThrow("Duplicate")
    },
)

test("assemble chained replies and stop immediately on cancellation", async () => {
    const op = new AbortController()
    const transmit = vi.fn()
        .mockResolvedValueOnce(Uint8Array.of(0, 0, 0x61, 2))
        .mockResolvedValueOnce(Uint8Array.of(1, 2, 0x90, 0))
    const card = new Card("fixture", op.signal, transmit)
    expect(await card.serial()).toBe(258)
    expect(transmit).toHaveBeenLastCalledWith([0, 0xc0, 0, 0, 0])
    op.abort()
    await expect(card.serial()).rejects.toThrow()
    expect(transmit).toHaveBeenCalledTimes(2)
})

test("clear the PIN and the transmitted command even on verification failure", async () => {
    const pin = new TextEncoder().encode("123456")
    const transmit = vi.fn().mockResolvedValue(Uint8Array.of(0x63, 0xc2))
    const card = new Card("fixture", new AbortController().signal, transmit)
    await expect(card.verify(pin)).rejects.toThrow("Attempts left: 2")
    expect(pin).toEqual(new Uint8Array(6))
    expect(transmit).toHaveBeenCalledWith(new Array<number>(13).fill(0))
})
