import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInstrumenter } from "istanbul-lib-instrument"
import type { BrowserContext } from "playwright-core"

type Branches = Record<string, number[]>
type Coverage = Record<string, { b: Branches }>
const bundles = new Map<string, { code: string, hits: Branches }>()

export function instrument(app: string) {
    for (const name of ["worker.js", "ui.js"]) {
        const path = join(app, name)
        let bundle = bundles.get(name)
        if (!bundle) {
            const instrumenter = createInstrumenter({ coverageGlobalScope: "globalThis", coverageGlobalScopeFunc: false })
            let code = instrumenter.instrumentSync(readFileSync(path, "utf8"), name)
            if (name === "ui.js") {
                code += '\naddEventListener("pagehide", () => console.debug("Latch coverage " + JSON.stringify(globalThis.__coverage__)))'
            }
            bundle = { code, hits: instrumenter.lastFileCoverage().b }
            bundles.set(name, bundle)
        }
        writeFileSync(path, bundle.code)
    }
}

function collect(data?: Coverage) {
    for (const [name, file] of Object.entries(data ?? {})) {
        const bundle = bundles.get(name)
        if (!bundle) continue
        for (const [id, counts] of Object.entries(file.b)) {
            counts.forEach((n, i) => { bundle.hits[id][i] += n })
        }
    }
}

export function track(ctx: BrowserContext) {
    const prefix = "Latch coverage "
    ctx.on("console", message => {
        if (message.text().startsWith(prefix)) collect(JSON.parse(message.text().slice(prefix.length)) as Coverage)
    })
}

export async function snapshot(ctx: BrowserContext) {
    function read() {
        return (globalThis as typeof globalThis & { __coverage__?: Coverage }).__coverage__
    }
    for (const worker of ctx.serviceWorkers()) collect(await worker.evaluate(read))
    for (const page of ctx.pages()) collect(await page.evaluate(read))
}

export function report() {
    for (const [name, { hits }] of bundles) {
        const counts = Object.values(hits).flat()
        const covered = counts.filter(n => n > 0).length
        const percent = (100 * covered / counts.length).toFixed(1)
        process.stdout.write([name, "branches", covered, "/", counts.length, percent + "%"].join(" ") + "\n")
    }
}
