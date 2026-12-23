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
    repo=$(jq -er .connector.repo package.json)
    pinned=$(jq -er .connector.version package.json)
    latest=$(curl -fsSIL -o /dev/null -w '%{url_effective}' "https://github.com/$repo/releases/latest")
    if [[ $latest != "https://github.com/$repo/releases/tag/$pinned" ]]; then
        echo "Review Connector $latest and update package.json." >&2
        exit 1
    fi
fi

pnpm run lint
pnpm test
