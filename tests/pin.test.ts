import { afterEach, expect, test, vi } from "vitest"
import { deadline, protect } from "../lib/pin.js"

afterEach(() => { vi.useRealTimers() })

test("a clock rollback cannot extend approval", () => {
    vi.useFakeTimers()
    const expired = deadline(45_000)
    vi.setSystemTime(Date.now() - 3_600_000)
    vi.advanceTimersByTime(45_000)
    expect(expired()).toBe(true)
})

test("clearing the input leaves an encrypted PIN with a fixed deadline", async () => {
    vi.useFakeTimers()
    const binding = { reader: "fixture", serial: 1, slot: 0x95, certificateId: "cert", policy: "0202" }
    const pin = new TextEncoder().encode("654321")
    const entry = await protect(binding, "page", 1, 3, pin)
    pin.fill(0)
    expect((await entry.decrypt()).pin).toEqual(new TextEncoder().encode("654321"))
    vi.setSystemTime(Date.now() + 15 * 60_000)
    await expect(entry.decrypt()).rejects.toThrow()
})
