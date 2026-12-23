import { Agent, type Answer, type Label } from "../lib/agent.js"
import type { Bytes } from "../lib/piv.js"
import { withCard } from "./connector.js"

importScripts("connector.js")

const page = chrome.runtime.getURL("index.html")
const notice = "signature"
const agent = new Agent({
    connect: withCard,
    selection: () => chrome.storage.local.get(),
    locked: async () => await chrome.idle.queryState(60) === "locked",
    canNotify: async () => await chrome.notifications.getPermissionLevel() === "granted",
    checkTab: tab => chrome.tabs.get(tab),
})

function reason(error: unknown) {
    return error instanceof Error ? error.message : "The request failed."
}

void chrome.notifications.clear(notice)
chrome.storage.local.onChanged.addListener(() => { agent.lock() })
chrome.idle.onStateChanged.addListener(state => {
    if (state === "locked") agent.lock()
})

function toolbar(port: chrome.runtime.Port) {
    const connection = new AbortController()
    function send(data: object = {}) {
        if (!connection.signal.aborted) port.postMessage({ ...data, cached: agent.hasPin })
    }
    send()
    port.onDisconnect.addListener(() => { connection.abort() })
    port.onMessage.addListener(message => {
        if (message !== "forget") return
        agent.forget()
        send()
    })
    void agent.discover(connection.signal).then(
        keys => { send({ keys }) },
        (error: unknown) => { send({ error: reason(error) }) },
    )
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

async function relay(packet: Bytes, sender: chrome.runtime.MessageSender, connection: AbortController) {
    const client = sender.id ? "Secure Shell" : "Terminal"
    function notify(id: string, label: Label, action: string) {
        return chrome.notifications.create(id, {
            type: "basic", title: client + " · " + action, iconUrl: "icon.png",
            message: "PIV " + label.slot + " · " + label.fingerprint, requireInteraction: true,
        })
    }
    const ui: { clearPrompt?: () => void, view?: chrome.runtime.Port, url?: string, notifying?: boolean } = {}
    try {
        return await agent.request(packet, {
            documentId: sender.documentId,
            tab: sender.tab?.id,
            prompt(label, attempts, canRemember) {
                const url = page + "#" + crypto.randomUUID()
                ui.url = url
                const answer = Promise.withResolvers<Answer>()
                popup = {
                    url,
                    attach(port) {
                        ui.view = port
                        port.onDisconnect.addListener(() => {
                            ui.view = undefined
                            connection.abort()
                        })
                        port.onMessage.addListener(({ pin, remember }: { pin: unknown, remember: unknown }) => {
                            ui.clearPrompt?.()
                            if (typeof pin !== "string" || pin.length > 8) {
                                answer.reject(Error("Invalid PIN."))
                                return
                            }
                            answer.resolve({ pin: new TextEncoder().encode(pin), remember: remember === true })
                        })
                        port.postMessage({ label, client, attempts, canRemember })
                    },
                }
                const id = crypto.randomUUID()
                const focus = (clicked: string) => {
                    if (clicked !== id) return
                    void windowReady.then(win => {
                        if (ui.clearPrompt && win?.id !== undefined) {
                            return chrome.windows.update(win.id, { focused: true })
                        }
                    }).catch(() => undefined)
                }
                const windowReady = chrome.windows.create({
                    url, type: "popup", width: 440, height: canRemember ? 586 : 480, focused: true,
                })
                void windowReady.catch(answer.reject)
                chrome.notifications.onClicked.addListener(focus)
                const notification = notify(id, label, "Click to enter your PIN").catch(() => undefined)
                ui.clearPrompt = () => {
                    delete ui.clearPrompt
                    chrome.notifications.onClicked.removeListener(focus)
                    void notification.then(created => { if (created) void chrome.notifications.clear(id) })
                }
                return answer.promise
            },
            async notify(label, signal) {
                ui.notifying = true
                signal.addEventListener("abort", () => { void chrome.notifications.clear(notice) }, { once: true })
                const id = await notify(notice, label, "Touch your key to sign")
                if (!id) throw Error("PIN reuse unavailable.")
            },
        }, connection.signal)
    } catch (error) {
        if (!connection.signal.aborted && !(error instanceof DOMException && error.name === "AbortError")) {
            ui.view?.postMessage({ error: reason(error) })
        }
        return Uint8Array.of(5)
    } finally {
        if (popup?.url === ui.url) popup = undefined
        ui.clearPrompt?.()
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
    function reply(data: Bytes) {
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
