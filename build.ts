import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { build } from "esbuild"
import manifest from "./extension/manifest.json" with { type: "json" }
import pkg from "./package.json" with { type: "json" }

const { repo, version } = pkg.connector

async function download(url: string, hash: string) {
    const response = await fetch(url)
    const data = Buffer.from(await response.arrayBuffer())
    if (!response.ok || createHash("sha256").update(data).digest("hex") !== hash) {
        throw Error("Cannot verify " + url)
    }
    return data
}

const client = await download(
    `https://github.com/${repo}/releases/download/${version}/google-smart-card-client-library.js`,
    pkg.connector.clientSha256,
)
const license = await download(
    `https://raw.githubusercontent.com/${repo}/${version}/LICENSE`,
    pkg.connector.licenseSha256,
)
if (manifest.version !== pkg.version) throw Error("Version mismatch.")
const agent = process.env.GSC_AGENT
if (!agent) throw Error("Run the build inside nix develop.")
const notices = ["LICENSE", "lib/LICENSE", agent + "/agent.txt"].map(path => readFileSync(path, "utf8"))

const out = "dist"
rmSync(out, { recursive: true, force: true })
mkdirSync(out)
for (const file of ["index.html", "style.css", "icon.png"]) copyFileSync("extension/" + file, out + "/" + file)
for (const file of ["agent.wasm", "wasm_exec.js"]) copyFileSync(agent + "/" + file, out + "/" + file)
writeFileSync(out + "/connector.js", client)
writeFileSync(out + "/licenses.txt", notices.join("\n") + "\n" + license.toString())
writeFileSync(out + "/manifest.json", JSON.stringify({ ...manifest, $schema: undefined }))
await build({
    entryPoints: ["extension/worker.ts", "extension/ui.ts"],
    outdir: out,
    bundle: true,
    target: "chrome" + manifest.minimum_chrome_version,
    minifySyntax: true,
})

const files = readdirSync(out).sort()
for (const file of files) utimesSync(out + "/" + file, 946684800, 946684800)
rmSync("gsc-384.zip", { force: true })
execFileSync("zip", ["-X9q", "../gsc-384.zip", ...files], { cwd: out, env: { ...process.env, TZ: "UTC" } })
