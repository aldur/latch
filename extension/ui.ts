import type { Label } from "../lib/agent.js"

function element(selector: string) {
    const node = document.querySelector<HTMLElement>(selector)
    if (!node) throw Error("Missing element " + selector)
    return node
}

interface Choice extends Label {
    id: string
    selected: boolean
}

function showKey(key: Label | Choice) {
    const item = document.createElement("li")
    item.textContent = "PIV " + key.slot + " · " + key.algorithm
    if (key.serial) item.textContent += " · #" + String(key.serial)
    if ("selected" in key) {
        const label = document.createElement("label")
        const box = document.createElement("input")
        box.type = "checkbox"
        box.checked = key.selected
        box.onchange = () => {
            box.disabled = true
            const save = box.checked ? chrome.storage.local.set({ [key.id]: true }) : chrome.storage.local.remove(key.id)
            void save.then(() => { forget.hidden = true }).catch(() => {
                box.checked = !box.checked
                statusLine.textContent = "Could not save your selection. Try again."
            }).finally(() => { box.disabled = false })
        }
        label.append(box, item.textContent)
        item.replaceChildren(label)
    }
    const fingerprint = document.createElement("small")
    fingerprint.textContent = key.fingerprint
    item.append(fingerprint)
    element("section:not([hidden]) ul").append(item)
}

type State = { error: string, cached?: boolean } | { keys: Choice[], cached: boolean } | { cached: boolean }
    | { label: Label, attempts: number | null, client: string, canRemember: boolean }
const port = chrome.runtime.connect()
const statusLine = element("#status")
const input = element("#pin") as HTMLInputElement
const remember = element("#remember") as HTMLInputElement
const forget = element("#forget")
const form = element("form") as HTMLFormElement
let failed = false

if (!location.hash) {
    element("#setup").hidden = false
    element("code").textContent = "--ssh-agent=" + chrome.runtime.id
    statusLine.textContent = "Reading certificates…"
}

port.onMessage.addListener((message: State) => {
    if ("cached" in message) forget.hidden = !message.cached
    if ("error" in message) {
        failed = true
        form.hidden = true
        input.value = ""
        statusLine.textContent = message.error
    } else if ("keys" in message) {
        statusLine.textContent = message.keys.length ? "" : "No supported PIV certificates."
        message.keys.forEach(showKey)
    } else if ("label" in message) {
        document.title = "PIV PIN · GSC 384"
        element("#approval").hidden = false
        element("#client").textContent = message.client + " requested a signature. GSC 384 cannot verify its purpose. Sign only if you started the request."
        showKey(message.label)
        if (message.attempts !== null) element("#attempts").textContent = "Attempts left: " + String(message.attempts)
        element("#cache").hidden = !message.canRemember
        remember.checked = false
        input.focus()
    }
})

port.onDisconnect.addListener(() => {
    input.value = ""
    if (location.hash && !failed) window.close()
})
forget.onclick = () => { port.postMessage("forget") }
element("#forget-all").onclick = () => {
    void chrome.storage.local.clear().then(() => {
        for (const box of document.querySelectorAll<HTMLInputElement>("#setup input")) box.checked = false
        forget.hidden = true
        statusLine.textContent = "All key selections cleared."
    }).catch(() => { statusLine.textContent = "Could not clear key selections. Try again." })
}
element("#cancel").onclick = () => { window.close() }
form.onsubmit = event => {
    event.preventDefault()
    if (!event.isTrusted || document.hidden || !document.hasFocus() || form.hidden) return
    const length = new TextEncoder().encode(input.value).length
    if (length < 6 || length > 8) {
        statusLine.textContent = "Use 6 to 8 PIN bytes."
        return
    }
    port.postMessage({ pin: input.value, remember: remember.checked })
    input.value = ""
    form.hidden = true
    statusLine.textContent = "Touch your key if it flashes."
}
