import * as agent from "./agent.js"

importScripts("google-smart-card-client.js", "wasm_exec.js")

const page = chrome.runtime.getURL("index.html")
const notice = "signature"
const pinTimeout = 45_000

function reason(error: unknown) {
    return error instanceof Error ? error.message : "The request failed."
}

function resetFailed() {
    void chrome.notifications.create("reset", {
        type: "basic", iconUrl: "icon.png", title: "Could not reset the YubiKey.",
        message: "Unplug the YubiKey to end the session.",
    }).catch(() => undefined)
}

void chrome.notifications.clear(notice)
chrome.storage.local.onChanged.addListener(changes => {
    if (Object.values(changes).some(change => change.oldValue === true)) void agent.reset().catch(resetFailed)
})
chrome.idle.onStateChanged.addListener(state => {
    if (state === "locked") void agent.reset().catch(resetFailed)
})

function toolbar(port: chrome.runtime.Port) {
    const connection = new AbortController()
    function send(data: object) {
        if (!connection.signal.aborted) port.postMessage(data)
    }
    function failed(error: unknown) {
        send({ error: reason(error) })
    }
    port.onDisconnect.addListener(() => { connection.abort() })
    port.onMessage.addListener(message => {
        if (message !== "reset") return
        const result = agent.reset()
        send({ reset: false })
        void result.then(() => { send({ reset: true }) }, (error: unknown) => {
            if (connection.signal.aborted) resetFailed()
            else failed(error)
        })
    })
    void agent.discover(connection.signal).then(keys => { send({ keys }) }, (error: unknown) => {
        if (!(error instanceof DOMException && error.name === "AbortError")) failed(error)
    })
}

let popup: { url: string, attach: (port: chrome.runtime.Port) => void } | undefined

chrome.runtime.onConnect.addListener(port => {
    const url = port.sender?.url
    if (url === page) toolbar(port)
    else if (popup && url === popup.url) {
        const { attach } = popup
        popup = undefined
        attach(port)
    } else port.disconnect()
})

function notify(client: string, message: string, label?: agent.Label, id = notice) {
    void chrome.notifications.create(id, {
        type: "basic", iconUrl: "icon.png", requireInteraction: id === notice,
        title: label ? client + " · " + message : client + " · Signing failed",
        message: label ? "PIV " + label.slot + " · " + label.fingerprint : message,
    }).catch(() => undefined)
}

function pinWindow(client: string, connection: AbortController) {
    let view: chrome.runtime.Port | undefined
    let url: string | undefined
    let windowId: number | undefined
    function focus(id: string) {
        if (id === notice && windowId !== undefined) {
            void chrome.windows.update(windowId, { focused: true }).catch(() => undefined)
        }
    }
    async function prompt(label: agent.Label, attempts: number, wrong: boolean, signal: AbortSignal) {
        const answer = Promise.withResolvers<string>()
        const wall = Date.now() + pinTimeout
        const elapsed = performance.now() + pinTimeout
        function ask(port: chrome.runtime.Port) {
            function submit(pin: unknown) {
                port.onMessage.removeListener(submit)
                void chrome.notifications.clear(notice)
                if (typeof pin === "string") answer.resolve(pin)
                else answer.reject(Error("Invalid PIN."))
            }
            port.onMessage.addListener(submit)
            port.postMessage({ label, client, attempts, wrong })
        }
        if (view) ask(view)
        else {
            url = page + "#" + crypto.randomUUID()
            popup = {
                url,
                attach(port) {
                    view = port
                    port.onDisconnect.addListener(() => {
                        view = undefined
                        connection.abort()
                    })
                    ask(port)
                },
            }
            chrome.notifications.onClicked.addListener(focus)
            void chrome.windows.create({ url, type: "popup", width: 440, height: 480, focused: true })
                .then(win => { windowId = win?.id }, answer.reject)
        }
        notify(client, "Click to enter your PIN", label)
        const abort = () => { answer.reject(signal.reason) }
        signal.addEventListener("abort", abort, { once: true })
        const timeout = setTimeout(() => { answer.reject(Error("Request expired.")) }, pinTimeout)
        try {
            const pin = await answer.promise
            signal.throwIfAborted()
            if (Date.now() >= wall || performance.now() >= elapsed) throw Error("Request expired.")
            return pin
        } finally {
            clearTimeout(timeout)
            signal.removeEventListener("abort", abort)
        }
    }
    function close(error?: string) {
        if (error) view?.postMessage({ error })
        if (popup?.url === url) popup = undefined
        if (url) chrome.notifications.onClicked.removeListener(focus)
        view?.disconnect()
    }
    return {
        prompt, close,
        get opened() { return !!url },
        get connected() { return !!view },
    }
}

async function relay(packet: Uint8Array, sender: chrome.runtime.MessageSender, connection: AbortController) {
    const client = sender.id ? "Secure Shell" : "Terminal"
    const pin = pinWindow(client, connection)
    const status: { touching?: boolean, failure?: string } = {}
    try {
        return await agent.request(packet, {
            prompt: pin.prompt,
            notify(label, message, touch) {
                if (touch) status.touching = true
                else status.failure = message
                notify(client, message, label, touch ? notice : "error")
            },
        }, connection.signal)
    } catch (error) {
        if (!connection.signal.aborted && !(error instanceof DOMException && error.name === "AbortError") && !status.failure) {
            status.failure = reason(error)
            if (!pin.connected && packet[0] === 13) notify(client, status.failure, undefined, "error")
        }
        return Uint8Array.of(5)
    } finally {
        pin.close(status.failure)
        if (pin.opened || status.touching) void chrome.notifications.clear(notice)
    }
}

chrome.runtime.onConnectExternal.addListener(port => {
    const sender = port.sender
    if (!sender) {
        port.disconnect()
        return
    }
    let current: AbortController | undefined
    function cancel() {
        current?.abort()
        current = undefined
    }
    port.onDisconnect.addListener(cancel)
    function reply(data: Uint8Array) {
        port.postMessage({ type: "auth-agent@openssh.com", data: Array.from(data) })
    }
    port.onMessage.addListener((message: unknown) => {
        if (!message || typeof message !== "object" || !("type" in message) ||
            message.type !== "auth-agent@openssh.com" || !("data" in message) ||
            !Array.isArray(message.data) || message.data.length > 262144 ||
            !message.data.every((n: unknown) => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 255) ||
            current) {
            cancel()
            port.disconnect()
            return
        }
        const packet = Uint8Array.from(message.data)
        const op = new AbortController()
        current = op
        void relay(packet, sender, op).then(data => {
            if (current === op) {
                current = undefined
                reply(data)
            }
        })
    })
})
