import type { DiscoveredKey, Label } from "./agent.js"

function element(selector: string) {
    const node = document.querySelector<HTMLElement>(selector)
    if (!node) throw Error("Missing element " + selector)
    return node
}

interface Choice extends DiscoveredKey {
    id: string
    selected: boolean
}

function copyButton(button: HTMLElement, text: string, fallback: () => void) {
    const title = button.textContent
    let timer: ReturnType<typeof setTimeout> | undefined
    button.onclick = () => {
        void navigator.clipboard.writeText(text).then(() => {
            clearTimeout(timer)
            button.textContent = "Copied"
            timer = setTimeout(() => { button.textContent = title }, 2000)
        }).catch(fallback)
    }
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
            void save.catch(() => {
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
    if ("selected" in key) {
        const details = document.createElement("details")
        const summary = document.createElement("summary")
        summary.textContent = "SSH public key"
        const field = document.createElement("textarea")
        field.readOnly = true
        field.spellcheck = false
        field.rows = 4
        field.value = key.publicKey
        field.setAttribute("aria-label", "PIV " + key.slot + " public key")
        const copy = document.createElement("button")
        copy.textContent = "Copy public key"
        copy.setAttribute("aria-live", "polite")
        copyButton(copy, key.publicKey, () => {
            field.select()
            statusLine.textContent = "Press Ctrl+C to copy the selected public key."
        })
        details.append(summary, field, copy)
        item.append(details)
    }
    element("section:not([hidden]) ul").append(item)
}

type State = { error: string } | { keys: Choice[] } | { reset: boolean }
    | { label: Label, attempts: number, client: string, wrong: boolean }
const port = chrome.runtime.connect()
const statusLine = element("#status")
const input = element("#pin") as HTMLInputElement
const form = element("form") as HTMLFormElement
let failed = false

if (!location.hash) {
    element("#setup").hidden = false
    const option = "--ssh-agent=" + chrome.runtime.id
    element("code").textContent = option
    copyButton(element("#copy"), option, () => {
        element("#copy-help").textContent = "Select the option and press Ctrl+C to copy it."
    })
    element("#setup ul").after(statusLine)
    statusLine.textContent = "Reading certificates…"
}

port.onMessage.addListener((message: State) => {
    if ("error" in message) {
        failed = true
        form.hidden = true
        input.value = ""
        statusLine.textContent = message.error
    } else if ("keys" in message) {
        statusLine.textContent = message.keys.length ? "" : "No supported PIV certificates."
        message.keys.forEach(showKey)
    } else if ("reset" in message) {
        statusLine.textContent = message.reset ? "Card reset requested." : "Resetting card…"
    } else {
        document.title = "PIV PIN · Latch"
        element("#approval").hidden = false
        element("#client").textContent = message.client + " requested a signature. Latch cannot verify its purpose. Sign only if you started the request."
        element("#approval ul").replaceChildren()
        showKey(message.label)
        element("#attempts").textContent = message.attempts < 0 ? "" : "Attempts left: " + String(message.attempts)
        statusLine.textContent = message.wrong ? "The last PIN was incorrect." : ""
        form.hidden = false
        input.focus()
    }
})

port.onDisconnect.addListener(() => {
    input.value = ""
    if (location.hash && !failed) window.close()
})
element("#reset").onclick = () => { port.postMessage("reset") }
element("#forget-all").onclick = () => {
    void chrome.storage.local.clear().then(() => {
        for (const box of document.querySelectorAll<HTMLInputElement>("#setup input")) box.checked = false
        statusLine.textContent = "All key selections cleared."
    }).catch(() => { statusLine.textContent = "Could not clear key selections. Try again." })
}
element("#cancel").onclick = () => { window.close() }
form.onsubmit = event => {
    event.preventDefault()
    if (!event.isTrusted || document.hidden || !document.hasFocus() || form.hidden) return
    const length = new TextEncoder().encode(input.value).length
    if (length < 6 || length > 8) {
        input.value = ""
        statusLine.textContent = "Use 6 to 8 PIN bytes."
        return
    }
    port.postMessage(input.value)
    input.value = ""
    form.hidden = true
    statusLine.textContent = "Touch your key if it flashes."
}
