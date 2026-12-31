# Latch

[![Available in the Chrome Web Store][badge]][cws]

Latch is an experimental SSH agent for ChromeOS Terminal and Secure Shell.
It lets you choose which PIV keys SSH can use. No Linux guest is required.

If your YubiKey has an old key in slot `9a` and a P-384 key in slot `95`,
select only `95`. SSH sees only that public key. When you connect, the
YubiKey signs the request. Latch verifies the signature and returns
it to SSH. The private key stays on the YubiKey.

![Latch demo][demo]

## Connect

You need ChromeOS 140 or later, [Smart Card Connector][gsc] and one
YubiKey with a [supported PIV key and certificate](#key-selection).
If Connector lists multiple readers, exactly one name must contain `YubiKey`.
The server must already accept the matching SSH public key.

1. Install [Latch from the Chrome Web Store][cws], or
   [load an unpacked ZIP](#build-or-verify-the-zip).
2. Start Smart Card Connector, insert the card and open **Latch** in
   the Chrome toolbar. Before you allow access, make sure the ID in
   the Connector prompt matches `emfmloecdlanifhnlagbceeegpgccngi`
   (or the unpacked Latch ID in `chrome://extensions`).
3. Under **PIV keys**, check the fingerprints and select your keys.
   Latch starts with no keys selected.
4. Select **Copy**. Paste the option into **SSH relay server options**
   for your Terminal or Secure Shell connection. Replace any previous
   `--ssh-agent` option. You can now close the popup.
5. Connect. If a PIN window opens, check the client, slot and fingerprint.
   Enter your PIV PIN and select **Sign**. Touch the key if it flashes.

**Cancel unexpected requests.** Latch cannot verify the destination or
purpose of a signature. With agent forwarding, a remote server can also
request signatures.

## Key selection

Latch runs [yubikey-agent v0.2.0][ya] in a Chrome service worker.

- Slot `9a` accepts certificates from other tools.
- Slots `82` through `95` require `yubikey-agent` as the issuer
  organization. This name alone cannot prove origin.
- Slots `9c`, `9d` and `9e` do not appear.

For a new key, follow the [yubikey-agent setup instructions][ya].
RSA signing requires SHA-2. SSH sees each selected key only once.

Open **SSH public key** below a fingerprint. Select **Copy public key**
to copy the OpenSSH line for `authorized_keys`. You can copy a key
with its check box clear.

Chrome remembers the slot and fingerprint. If you replace a key, select
the new one. **Forget all keys** clears selections for all cards in this
profile without changing the cards.

## PIN and touch

The YubiKey controls when you must enter a PIN or touch the key.
For a touch on every signature, use a key with **Touch Always**.

- **PIN Once** lets all allowed clients use a verified card across tabs.
- **PIN Always** requires a PIN for each signature.
- **PIN Never** permits signing without a PIN.

**A key can sign without a prompt or touch if its policies allow it.**
This also applies to forwarded requests. Select keys with care.

Click the PIN notification to focus the prompt. After an incorrect PIN,
check the remaining attempts before you try again. If a signature
takes more than five seconds, look for a touch notification.

## Card access

Latch sends your PIN through Smart Card Connector to the YubiKey.
It keeps a shared connection. The card remembers PIN verification.
Other card apps can use or reset that state.

Select **Reset card** or lock the screen to request a reset. Closing
a tab does not end the session. Unplug the YubiKey to end it reliably.

On older YubiKeys, yubikey-agent can use attestation to read the PIN
policy. This can require a key generated on the card.

[Report a security issue](SECURITY.md)

## Build or verify the ZIP

**Build locally.** On Linux with Nix, run `nix develop -c bash ci.sh`.
This builds `latch.zip` and tests the extension in Chromium with a
simulated card. See [test scope and hardware checks](tests/README.md).

**Verify a download.** Extract the artifact from a tagged GitHub Actions
build. The inner ZIP name includes the version, commit and run number.
Use its filename and the repository and tag you trust.

```sh
gh attestation verify latch-v0.1.0-abcdef123456-42.zip -R OWNER/REPO \
  --source-ref refs/tags/v0.1.0 \
  --signer-workflow OWNER/REPO/.github/workflows/extension.yml
```

**Install unpacked.** Extract the ZIP outside Linux shares. In
`chrome://extensions`, enable **Developer mode** and select
**Load unpacked**. Choose the folder with `manifest.json`.

**Update manually.** Build or verify the new ZIP. Replace the contents
of the same folder and select **Reload** in `chrome://extensions`.

## Chrome Web Store

Latch is published on the [Chrome Web Store][cws] (ID
`emfmloecdlanifhnlagbceeegpgccngi`).

To prepare a store update, run the same CI command. It runs
[store.sh](store.sh) to make `latch-store.zip`. In CI, download the
artifact with the `-store` suffix. Extract the packet and follow
`submission.md`. Upload only the enclosed `latch.zip` to the
[Developer Dashboard](https://chrome.google.com/webstore/devconsole).

The packet includes the listing, icon, screenshot, test instructions and
[privacy policy](store/privacy.md). The screenshot shows simulated keys
and a temporary extension ID. CI does not publish the extension.

## Implementation

Latch adapts the [ChromiumOS Secure Shell backend][src].

[The build](wasm/default.nix) pins yubikey-agent and its Go dependencies.
The agent is a command with an internal PIV package. We compile the
[browser entry point and PIN prompt](wasm/agent.go) and the
[Connector adapter](wasm/pcsc.go) inside that module.

[The patch](wasm/agent.patch) adapts the desktop entry point for Wasm,
filters slots, identifies the selected key and marks touch notifications.
Upstream handles PIN policy, retries, touch reminders and card transactions.

[badge]:
https://github.com/user-attachments/assets/a8c874e1-f8ba-4619-8c47-716457efee2b
[demo]:
https://github.com/user-attachments/assets/5b347e4b-a287-4a2c-a20b-1edb0ab1f51a
[cws]: https://chromewebstore.google.com/detail/emfmloecdlanifhnlagbceeegpgccngi
[ya]: https://github.com/FiloSottile/yubikey-agent/tree/v0.2.0
[gsc]: https://chromewebstore.google.com/detail/khpfeaanjngmcnplbdlpegiifgpfgdco
[src]: https://chromium.googlesource.com/apps/libapps/+/bb9ffdec2c81/nassh/js/
