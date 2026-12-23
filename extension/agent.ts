import { Connector } from "./connector.js"

export interface Label {
    slot: string
    algorithm: string
    fingerprint: string
    serial: number
}

interface Client {
    prompt(label: Label, attempts: number, wrong: boolean, signal: AbortSignal): Promise<string>
    notify(label: Label, message: string, touch: boolean): void
}

type Command = Uint8Array | "discover" | "close"
type CardCall = ["context" | "reader" | "connect" | "begin" | "end" | "transmit" | "disconnect" | "release",
    [number, string | number | Uint8Array]]
type Call = CardCall | ["pin", [Label, number, boolean]] | ["notify", [Label, string, boolean]]
type Response = Uint8Array | Label[] | true
declare class Go {
    importObject: WebAssembly.Imports
    run(instance: WebAssembly.Instance): Promise<void>
}
type RunAgent = (command: Command, ids: string[],
    call: (name: string, args: unknown[], done?: (result: unknown) => void) => void,
    done: (reply: Response | null, error: string) => void) => void

let runtime: RunAgent | undefined
let pending: ((error: Error) => void) | undefined
let active: AbortController | undefined
let closing: Promise<void> | undefined
let scan: Promise<Response> | undefined

const connector = new Connector(() => {
    if (active) active.abort(Error("Check Smart Card Connector and its permissions."))
    else void reset().catch(() => undefined)
})

async function start() {
    const go = new Go()
    const { instance } = await WebAssembly.instantiateStreaming(fetch(chrome.runtime.getURL("agent.wasm")), go.importObject)
    const running = go.run(instance)
    const host = globalThis as typeof globalThis & { runAgent?: RunAgent }
    const runAgent = host.runAgent
    delete host.runAgent
    function stopped() {
        if (!runAgent || runtime !== runAgent) return
        runtime = undefined
        const error = Error("Agent stopped. Try again.")
        pending?.(error)
        active?.abort(error)
        connector.close()
    }
    void running.then(stopped, stopped)
    runtime = runAgent
}

async function invoke(command: Command, ids: string[], dispatch: (...call: Call) => Promise<unknown>) {
    if (!runtime) await start()
    const runAgent = runtime
    if (!runAgent) throw Error("Agent startup failed.")
    try {
        return await new Promise<Response>((resolve, reject) => {
            pending = reject
            runAgent(command, ids, (name, args, done) => {
                const reply = (result: unknown) => { if (runtime === runAgent) done?.(result) }
                void dispatch(...[name, args] as Call).then(reply, () => { reply(null) })
            }, (reply, error) => {
                if (reply && !error) resolve(reply)
                else reject(Error(error || "Agent request failed."))
            })
        })
    } finally {
        pending = undefined
    }
}

function close() {
    if (!runtime) return
    return closing ??= invoke("close", [], async (...[name, args]) => {
        if (name === "pin" || name === "notify") throw Error("Unexpected prompt.")
        return connector.run(name, args)
    }).then(() => undefined).finally(() => {
        connector.close()
        closing = undefined
    })
}

export async function reset() {
    if (active) active.abort()
    else await close()
}

async function run(command: Command, signal: AbortSignal, client?: Client) {
    signal.throwIfAborted()
    if (active) throw Error("The card is busy. Try again.")
    const op = active = new AbortController()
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
            return await connector.run(name, args)
        } catch (error) {
            // Upstream reconnects a stale handle once before asking for the PIN.
            if (!prompted && (name === "begin" || (name === "disconnect" && args[1] === 0))) throw error
            if (name !== "pin" || !cancelled.aborted) op.abort(error)
            throw error
        }
    }

    const watchdog = setTimeout(() => {
        op.abort(Error("Card request timed out."))
        connector.close()
    }, 75_000)
    try {
        if (closing) await closing
        if (await chrome.idle.queryState(60) === "locked") op.abort(Error("Screen locked."))
        cancelled.throwIfAborted()
        const saved: Record<string, unknown> = command === "discover" ? {} : await chrome.storage.local.get()
        cancelled.throwIfAborted()
        const result = await invoke(command, Object.keys(saved).filter(id => saved[id] === true), dispatch)
        cancelled.throwIfAborted()
        return result
    } catch (error) {
        if (op.signal.aborted) await close()?.catch(() => undefined)
        throw cancelled.reason ?? error
    } finally {
        clearTimeout(watchdog)
        active = undefined
    }
}

export async function discover(signal: AbortSignal) {
    if (scan) throw Error("The card is busy. Try again.")
    scan = run("discover", signal).finally(() => { scan = undefined })
    const keys = await scan as Label[]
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
