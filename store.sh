#!/usr/bin/env bash
set -euo pipefail

packet=$(mktemp -d)
trap 'rm -rf "$packet"' EXIT
rm -f latch-store.zip
LATCH_SCREENSHOT="$packet/screenshot.png" pnpm test
test -s "$packet/screenshot.png"
cp latch.zip dist/icon.png store/privacy.md store/submission.md store/review.md "$packet/"
jq -r --rawfile review store/review.md --rawfile description store/description.md \
    --rawfile submission store/submission.md '
  def check($field; $limit):
    if length > $limit then error("\($field): \(length) characters, limit \($limit)") else empty end;
  (.name | check("Name"; 75)),
  (.description | check("Summary"; 132)),
  ($description | check("Detailed description"; 16000)),
  ($review | check("Additional instructions"; 500)),
  ($submission | split("\n## ")[1:][] | split("\n\n") as $section |
    $section[1:] | join("\n\n") | check($section[0]; 1000)),
  (.permissions == ["idle", "notifications", "storage"] or
    error("Review the permission disclosures in store/submission.md"))
' dist/manifest.json >/dev/null
jq -r '"# \(.name)\n\nVersion \(.version) | ChromeOS \(.minimum_chrome_version) or later\n\n\(.description)\n"' \
    dist/manifest.json > "$packet/listing.md"
cat store/description.md >> "$packet/listing.md"
zip -jXq latch-store.zip "$packet"/*
