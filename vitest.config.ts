import { defineConfig } from "vitest/config"

export default defineConfig({
    test: {
        projects: [
            { test: { name: "node", include: ["tests/*.test.ts"], exclude: ["tests/browser.test.ts"] } },
            { test: { name: "browser", include: ["tests/browser.test.ts"], testTimeout: 45_000 } },
        ],
    },
})
