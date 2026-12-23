import { Connector } from "../extension/connector.js"

export interface Label {
    slot: string
    algorithm: string
    fingerprint: string
    serial: number
}

interface Client {
    prompt(label: Label, attempts: number, wrong: boolean): Promise<string>
    notify(label: Label, message: string): void
}

type Command = Uint8Array | "discover" | "close"
type CardCall = ["context" | "readers" | "connect" | "begin" | "end" | "transmit" | "disconnect" | "release",
    [number, string | number | Uint8Array]]
type Call = CardCall | ["pin", [Label, number, boolean]] | ["notify", [Label, string]]
type Response = Uint8Array | Label[] | true
declare class Go {
    importObject: WebAssembly.Imports
    run(instance: WebAssembly.Instance): Promise<void>
}
type RunAgent = (command: Command, ids: string[],
    call: (name: string, args: unknown[], done?: (result: unknown) => void) => void,
    done: (reply: Response | null, error: string) => void) => void

function deadline(ms: number) {
    const wall = Date.now() + ms
    const elapsed = performance.now() + ms
    return () => Date.now() >= wall || performance.now() >= elapsed
}

async function start() {
    const go = new Go()
    const { instance } = await WebAssembly.instantiateStreaming(fetch(chrome.runtime.getURL("agent.wasm")), go.importObject)
    void go.run(instance)
    const host = globalThis as typeof globalThis & { runAgent?: RunAgent }
    const runAgent = host.runAgent
    delete host.runAgent
    if (!runAgent) throw Error("Agent startup failed.")
    return runAgent
}

const connector = new Connector()
let runtime: Promise<RunAgent> | undefined
let active: AbortController | undefined
let closing: Promise<void> | undefined

function card(name: string, args: CardCall[1]) {
    return connector.run(name, args, () => {
        if (active) active.abort(Error("Check Smart Card Connector and its permissions."))
        else void reset().catch(() => undefined)
    })
}

async function invoke(command: Command, ids: string[], dispatch: (...call: Call) => Promise<unknown>) {
    const runAgent = await (runtime ??= start())
    return new Promise<Response>((resolve, reject) => {
        runAgent(command, ids, (name, args, done) => {
            void dispatch(...[name, args] as Call).then(done, () => { done?.(null) })
        }, (reply, error) => {
            if (reply && !error) resolve(reply)
            else reject(Error(error || "Agent request failed."))
        })
    })
}

function close() {
    if (!runtime) return
    return closing ??= invoke("close", [], async (...[name, args]) => {
        if (name === "pin" || name === "notify") throw Error("Unexpected prompt.")
        return card(name, args)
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

    async function prompt(label: Label, tries: number, wrong: boolean) {
        if (!client) throw Error("Missing signature request.")
        prompted = true
        const expired = deadline(45_000)
        const timeout = setTimeout(() => { op.abort(Error("Request expired.")) }, 45_000)
        const aborted = Promise.withResolvers<never>()
        const abort = () => { aborted.reject(cancelled.reason) }
        cancelled.addEventListener("abort", abort, { once: true })
        try {
            const answer = await Promise.race([client.prompt(label, tries, wrong), aborted.promise])
            cancelled.throwIfAborted()
            if (expired()) throw Error("Request expired.")
            return answer
        } finally {
            cancelled.removeEventListener("abort", abort)
            clearTimeout(timeout)
        }
    }

    async function dispatch(...[name, args]: Call) {
        if (name !== "end" && name !== "release" && name !== "disconnect") cancelled.throwIfAborted()
        if (name === "notify") return client?.notify(...args)
        try {
            if (name === "pin") return await prompt(...args)
            return await card(name, args)
        } catch (error) {
            // Upstream reconnects a stale handle once before asking for the PIN.
            if (name === "begin" && !prompted) throw error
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
        if (op.signal.aborted) await close()
        throw cancelled.reason ?? error
    } finally {
        clearTimeout(watchdog)
        active = undefined
    }
}

export async function discover(signal: AbortSignal) {
    const keys = await run("discover", signal) as Label[]
    const saved = await chrome.storage.local.get()
    return keys.map(key => {
        const id = key.slot + "/" + key.fingerprint
        return { ...key, id, selected: saved[id] === true }
    })
}

export async function request(packet: Uint8Array, client: Client, signal: AbortSignal) {
    if (packet[0] !== 13 && !(packet.length === 1 && packet[0] === 11)) throw Error("Invalid SSH request.")
    return await run(packet, signal, client) as Uint8Array
}
