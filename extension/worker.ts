import * as agent from "../lib/agent.js"

importScripts("connector.js", "wasm_exec.js")

const page = chrome.runtime.getURL("index.html")
const notice = "signature"

function reason(error: unknown) {
    return error instanceof Error ? error.message : "The request failed."
}

void chrome.notifications.clear(notice)
chrome.storage.local.onChanged.addListener(changes => {
    if (Object.values(changes).some(change => change.oldValue === true)) void agent.reset().catch(() => undefined)
})
chrome.idle.onStateChanged.addListener(state => {
    if (state === "locked") void agent.reset().catch(() => undefined)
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
        if (message === "reset") void agent.reset().then(() => { send({ reset: true }) }, failed)
    })
    void agent.discover(connection.signal).then(keys => { send({ keys }) }, failed)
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

async function relay(packet: Uint8Array, sender: chrome.runtime.MessageSender, connection: AbortController) {
    const client = sender.id ? "Secure Shell" : "Terminal"
    const ui: { view?: chrome.runtime.Port, url?: string, window?: number, notifying?: boolean, error?: string } = {}
    function notify(label: agent.Label, action: string, id = notice) {
        if (id === notice) ui.notifying = true
        void chrome.notifications.create(id, {
            type: "basic", title: client + " · " + action, iconUrl: "icon.png",
            message: "PIV " + label.slot + " · " + label.fingerprint, requireInteraction: id === notice,
        }).catch(() => undefined)
    }
    function focus(id: string) {
        if (id === notice && ui.window !== undefined) {
            void chrome.windows.update(ui.window, { focused: true }).catch(() => undefined)
        }
    }
    async function prompt(label: agent.Label, attempts: number, wrong: boolean) {
        const answer = Promise.withResolvers<string>()
        function ask(port: chrome.runtime.Port) {
            function submit(pin: unknown) {
                port.onMessage.removeListener(submit)
                void chrome.notifications.clear(notice)
                if (typeof pin === "string" && pin.length >= 6 && pin.length <= 8) answer.resolve(pin)
                else answer.reject(Error("Invalid PIN."))
            }
            port.onMessage.addListener(submit)
            port.postMessage({ label, client, attempts, wrong })
        }
        if (ui.view) ask(ui.view)
        else {
            const url = ui.url = page + "#" + crypto.randomUUID()
            popup = {
                url,
                attach(port) {
                    ui.view = port
                    port.onDisconnect.addListener(() => {
                        ui.view = undefined
                        connection.abort()
                    })
                    ask(port)
                },
            }
            chrome.notifications.onClicked.addListener(focus)
            void chrome.windows.create({ url, type: "popup", width: 440, height: 480, focused: true })
                .then(win => { ui.window = win?.id }, answer.reject)
        }
        notify(label, "Click to enter your PIN")
        return answer.promise
    }
    try {
        return await agent.request(packet, {
            prompt,
            notify(label, message) {
                if (message.startsWith("Waiting for ")) notify(label, message)
                else {
                    ui.error = message
                    notify(label, message, "error")
                }
            },
        }, connection.signal)
    } catch (error) {
        if (!connection.signal.aborted && !(error instanceof DOMException && error.name === "AbortError")) {
            ui.view?.postMessage({ error: ui.error ?? reason(error) })
        }
        return Uint8Array.of(5)
    } finally {
        if (popup?.url === ui.url) popup = undefined
        if (ui.url) chrome.notifications.onClicked.removeListener(focus)
        ui.view?.disconnect()
        if (ui.notifying) void chrome.notifications.clear(notice)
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
