# GSC 384

GSC 384 is an experimental SSH agent for ChromeOS Terminal and Secure
Shell. It uses PIV keys through Smart Card Connector. It needs no open
tab or Linux guest.

## Get the extension

[Build the ZIP locally](#build-and-test) or download the `gsc-384`
artifact from a tagged GitHub Actions build. Extract the artifact and
verify the ZIP inside it with the GitHub CLI. Use the repository and
tag you trust. Stop if verification fails.

```sh
gh attestation verify gsc-384.zip -R OWNER/REPO --source-ref refs/tags/v0.1.0 \
  --signer-workflow OWNER/REPO/.github/workflows/extension.yml
```

## Setup

1. Use ChromeOS 140 or later. Start [Smart Card Connector][gsc] with
   one PIV reader. Disconnect other card clients.
2. Extract `gsc-384.zip` outside guest shares. In `chrome://extensions`,
   enable **Developer mode**. Select **Load unpacked** and the folder
   that contains `manifest.json`.
3. Open **GSC 384** from the toolbar. Check the extension ID before you
   grant access in Smart Card Connector. Check the slot and fingerprint
   of each key. Select only the keys you want to use for SSH.
4. Copy the full `--ssh-agent=…` option into **SSH relay server options**
   in Terminal or Secure Shell. Replace any previous agent option.
5. Connect. Check the client, slot and fingerprint in the PIN window.
   Enter your PIV PIN and select **Sign**. Touch the key if it flashes.

Unpacked extensions do not update automatically. To update, build or
verify a new ZIP. Replace the contents of the same folder and select
**Reload** in `chrome://extensions`.

## Key selection

The agent reads uncompressed PIV certificates from slots 9a,
9c, 9d, 9e and 82 through 95. It supports P-384, P-256 and RSA-2048 with
SHA-2. The toolbar shows each slot. SSH lists each selected public key
once. If several selected slots hold the same key, the agent uses the
first in the order above.

No key is selected by default. Chrome saves the selected slots and public
key fingerprints in the local profile. SSH can list and use only those
keys, with P-384 first. A new key in the same slot needs a new selection.
Select **Forget all keys** to clear the selections for all cards, even
disconnected cards. This does not change the cards.

## Trust and access

Use a trusted copy of GSC 384, Smart Card Connector, reader and card.
The extension handles your PIN and sends it through the Connector and
reader to the card. A compromised component can capture the PIN.

The agent checks the public key and reads the policy from the card's
metadata. On older YubiKeys, it can use attestation when you sign. This
requires a key generated on the card. These checks detect inconsistencies.
The agent does not verify a certificate chain to the manufacturer.

The agent takes exclusive access during each scan or signature request,
including the PIN prompt. It resets the card when it releases the reader.
The prompt expires after 45 seconds.

The prompt identifies the client and key. The agent cannot verify the
destination or purpose of a signature. Sign only if you started the
request. [Report a security issue](SECURITY.md).

## PIN reuse

Select **Remember PIN for 15 minutes** to enter the PIN once. This option
requires notifications, a card serial number and at least two PIN attempts
left. The metadata or attestation must show **PIN Once** and **Touch Always**.

**With agent forwarding, a remote server can request signatures without
another PIN prompt.** On reuse, the agent sends a notification with the
client, slot and fingerprint. Check these before you touch the key.
If you did not start the request, do not touch the key.

The agent keeps one encrypted PIN in memory for the same page, reader,
card, slot and certificate. Signing does not extend the time limit.
Changing the selection, locking the screen or restarting the worker
clears the PIN. The agent also clears it if it detects fewer PIN attempts
left, a card change, card removal or a Connector failure. It cannot detect
removal and reinsertion between requests. To clear the PIN now, select
**Forget PIN** in the toolbar.

## Build and test

On Linux with Nix, run `nix develop -c bash ci.sh`.

For other systems, use Node.js 24, Corepack and Info-ZIP (`zip` and `unzip`).
Corepack reads the pnpm version and hash from [package.json](package.json).
The build downloads the Connector client and license and checks both hashes.

```sh
corepack enable pnpm
pnpm install --frozen-lockfile --ignore-scripts
pnpm run lint
pnpm exec playwright-core install --no-shell chromium
pnpm test
```

Use `pnpm run test:short` to test the agent in Node.js.
`pnpm test` also builds `dist/` and `gsc-384.zip` and runs the extension in
Chromium with a simulated card. It also loads the ZIP without the Connector
and checks the error message. Set `CHROMIUM` to use an installed browser.
For local development, load `dist/` as the unpacked extension.

CI runs `ci.sh` and uploads the ZIP as `gsc-384`.
Weekly and manual runs audit dependencies and check for Connector releases.
Review new releases before you update the version and hashes.

Each `Agent` in `lib/agent.ts` controls one request at a time and owns
its PIN cache. The code in `extension/` connects the agent to Chrome and
Smart Card Connector.

The agent adapts the [ChromiumOS Secure Shell backend][src].

[gsc]: https://chromewebstore.google.com/detail/khpfeaanjngmcnplbdlpegiifgpfgdco
[src]: https://chromium.googlesource.com/apps/libapps/+/bb9ffdec2c81/nassh/js/
