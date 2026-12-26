#!/usr/bin/env bash
set -euo pipefail

awk 'length > 80 { print FILENAME ":" FNR ": over 80 characters"; bad=1 }
     END { exit bad }' README.md SECURITY.md
version=$(jq -er .version extension/manifest.json)
if [[ ${GITHUB_REF:-} == refs/tags/* && $GITHUB_REF != "refs/tags/v$version" ]]; then
    echo "Expected tag v$version" >&2
    exit 1
fi

pnpm install --frozen-lockfile --ignore-scripts

if [[ ${GITHUB_EVENT_NAME:-} == schedule || ${GITHUB_EVENT_NAME:-} == workflow_dispatch ]]; then
    pnpm audit
    latest=$(curl -fsSL https://proxy.golang.org/filippo.io/yubikey-agent/@latest | jq -er .Version)
    if [[ $latest != "v$LATCH_AGENT_VERSION" ]]; then
        echo "Review yubikey-agent $latest and update wasm/default.nix." >&2
        exit 1
    fi
    repo=$(jq -er .connector.repo package.json)
    pinned=$(jq -er .connector.version package.json)
    latest=$(curl -fsSIL -o /dev/null -w '%{url_effective}' "https://github.com/$repo/releases/latest")
    if [[ $latest != "https://github.com/$repo/releases/tag/$pinned" ]]; then
        echo "Review Connector $latest and update package.json." >&2
        exit 1
    fi
fi

pnpm run lint
states=$(mktemp -d)
trap 'rm -rf "$states"' EXIT
tlc -workers 1 -metadir "$states" model/Relay.tla
bash store.sh

if [[ -n ${GITHUB_OUTPUT:-} ]]; then
    artifact="latch-v${version}-${GITHUB_SHA:0:12}-${GITHUB_RUN_NUMBER}"
    mv latch.zip "$artifact.zip"
    mv latch-store.zip "$artifact-store.zip"
    echo "artifact=$artifact" >> "$GITHUB_OUTPUT"
fi
