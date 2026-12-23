import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { build } from "esbuild"
import manifest from "./extension/manifest.json" with { type: "json" }
import pkg from "./package.json" with { type: "json" }

if (manifest.version !== pkg.version) throw Error("Version mismatch.")
const { GSC_AGENT: agent, GSC_CLIENT: client, GSC_LICENSE: license } = process.env
if (!agent || !client || !license) throw Error("Run the build inside nix develop.")
const notices = ["LICENSE", "lib/LICENSE", agent + "/agent.txt", license].map(path => readFileSync(path, "utf8"))

const out = "dist"
rmSync(out, { recursive: true, force: true })
mkdirSync(out)
for (const file of ["index.html", "style.css", "icon.png"]) copyFileSync("extension/" + file, out + "/" + file)
for (const file of ["agent.wasm", "wasm_exec.js"]) copyFileSync(agent + "/" + file, out + "/" + file)
writeFileSync(out + "/connector.js", readFileSync(client))
writeFileSync(out + "/licenses.txt", notices.join("\n"))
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
