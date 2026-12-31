import { Connector } from "./connector.js"

export interface Label {
    slot: string
    algorithm: string
    fingerprint: string
    serial: number
}

export interface DiscoveredKey extends Label {
    publicKey: string
}

interface Client {
    prompt(label: Label, attempts: number, wrong: boolean, signal: AbortSignal): Promise<string>
    notify(label: Label, message: string, touch: boolean): void
}

interface Operation extends AbortController {
    resetResult?: PromiseWithResolvers<undefined>
}

type Command = Uint8Array | "discover" | "close"
type CardCall = ["context" | "reader" | "connect" | "begin" | "end" | "transmit" | "disconnect" | "release",
    [number, string | number | Uint8Array]]
type Call = CardCall | ["pin", [Label, number, boolean]] | ["notify", [Label, string, boolean]]
type Response = Uint8Array | DiscoveredKey[] | true
declare class Go {
    importObject: WebAssembly.Imports
    run(instance: WebAssembly.Instance): Promise<void>
}
type RunAgent = (command: Command, ids: string[],
    call: (name: string, args: unknown[], done?: (result: unknown) => void) => void,
    done: (reply: Response | null, error: string) => void) => void

let runtime: RunAgent | undefined
let pending: ((error: Error) => void) | undefined
let active: Operation | undefined
let closing: Promise<void> | undefined
let scan: Promise<Response> | undefined

const connector = new Connector(() => {
    if (active) active.abort(Error("Check Smart Card Connector and its permissions."))
    else void reset().catch(() => undefined)
})

function stop(error: Error) {
    runtime = undefined
    pending?.(error)
    active?.abort(error)
    active?.resetResult?.reject(error)
    connector.close()
}

async function timed<T>(task: () => Promise<T>) {
    const failure = Promise.withResolvers<never>()
    pending = failure.reject
    const watchdog = setTimeout(() => { stop(Error("Card request timed out.")) }, 75_000)
    try {
        return await Promise.race([task(), failure.promise])
    } finally {
        clearTimeout(watchdog)
        pending = undefined
    }
}

async function start(signal: AbortSignal) {
    const go = new Go()
    const { instance } = await WebAssembly.instantiateStreaming(fetch(chrome.runtime.getURL("agent.wasm")), go.importObject)
    signal.throwIfAborted()
    const running = go.run(instance)
    const host = globalThis as typeof globalThis & { runAgent?: RunAgent }
    const runAgent = host.runAgent
    delete host.runAgent
    function stopped() {
        if (!runAgent || runtime !== runAgent) return
        stop(Error("Agent stopped. Try again."))
    }
    void running.then(stopped, stopped)
    runtime = runAgent
}

async function invoke(command: Command, ids: string[], dispatch: (...call: Call) => Promise<unknown>) {
    const runAgent = runtime
    if (!runAgent) throw Error("Agent startup failed.")
    const owner = pending
    const current = () => runtime === runAgent && pending === owner
    return new Promise<Response>((resolve, reject) => {
        runAgent(command, ids, (name, args, done) => {
            if (!current()) return
            const reply = (result: unknown) => { if (current()) done?.(result) }
            void dispatch(...[name, args] as Call).then(reply, () => { reply(null) })
        }, (reply, error) => {
            if (!current()) return
            if (reply && !error) resolve(reply)
            else reject(Error(error || "Agent request failed."))
        })
    })
}

function close() {
    if (!runtime) return
    return closing ??= timed(() => invoke("close", [], async (...[name, args]) => {
        if (name === "pin" || name === "notify") throw Error("Unexpected prompt.")
        return connector.run(name, args)
    })).then(() => undefined).finally(() => {
        connector.close()
        closing = undefined
    })
}

export async function reset() {
    if (active?.resetResult) return active.resetResult.promise
    if (closing) return closing
    if (!active) return close()
    const result = Promise.withResolvers<undefined>()
    active.resetResult = result
    active.abort()
    return result.promise
}

async function run(command: Command, signal: AbortSignal, client?: Client) {
    if (closing) await closing
    signal.throwIfAborted()
    if (active) throw Error("The card is busy. Try again.")
    const op: Operation = new AbortController()
    active = op
    const cancelled = AbortSignal.any([signal, op.signal])
    let prompted = false

    async function dispatch(...[name, args]: Call) {
        if (name !== "end" && name !== "release" && name !== "disconnect") cancelled.throwIfAborted()
        if (name === "notify") return client?.notify(...args)
        try {
            if (name === "pin") {
                if (!client) throw Error("Missing signature request.")
                prompted = true
                return await client.prompt(...args, cancelled)
            }
            // A cancelled begin can make upstream drop the handle before Close.
            if (name === "disconnect" && op.signal.aborted && args[1] === 0) args[1] = 1
            return await connector.run(name, args)
        } catch (error) {
            if (name === "disconnect" && op.signal.aborted) {
                op.resetResult?.reject(Error("Could not reset the YubiKey."))
            }
            // Upstream reconnects a stale handle once before asking for the PIN.
            if (!prompted && (name === "begin" || (name === "disconnect" && args[1] === 0))) throw error
            if (name !== "pin" || !cancelled.aborted) op.abort(error)
            throw error
        }
    }

    try {
        const result = await timed(async () => {
            if (await chrome.idle.queryState(60) === "locked") op.abort(Error("Screen locked."))
            cancelled.throwIfAborted()
            const saved: Record<string, unknown> = command === "discover" ? {} : await chrome.storage.local.get()
            cancelled.throwIfAborted()
            if (!runtime) await start(cancelled)
            cancelled.throwIfAborted()
            return invoke(command, Object.keys(saved).filter(id => saved[id] === true), dispatch)
        })
        cancelled.throwIfAborted()
        return result
    } catch (error) {
        if (op.signal.aborted) {
            try {
                await close()
                op.resetResult?.resolve(undefined)
            } catch (resetError) {
                op.resetResult?.reject(resetError)
            }
        }
        throw cancelled.reason ?? error
    } finally {
        active = undefined
    }
}

export async function discover(signal: AbortSignal) {
    if (scan) throw Error("The card is busy. Try again.")
    scan = run("discover", signal).finally(() => { scan = undefined })
    const keys = await scan as DiscoveredKey[]
    const saved = await chrome.storage.local.get()
    return keys.map(key => {
        const id = key.slot + "/" + key.fingerprint
        return { ...key, id, selected: saved[id] === true }
    })
}

export async function request(packet: Uint8Array, client: Client, signal: AbortSignal) {
    if (packet[0] !== 13 && !(packet.length === 1 && packet[0] === 11)) throw Error("Invalid SSH request.")
    if (scan) await scan.catch(() => undefined)
    return await run(packet, signal, client) as Uint8Array
}
