# Verification

Run `nix develop -c bash ci.sh` from the repository root.
CI runs the Chromium tests with a simulated card. The Wasm build runs
`TestBrowserHybrid` in `wasm/agent_test.go`. It lists hybrid keys, requests
signatures and verifies the replies with simulated YubiKeys.

## Branch coverage

After setup, run `nix develop -c pnpm run coverage`. This command measures
the branches in temporary copies of `dist/worker.js` and `dist/ui.js`.
The worker bundle includes the agent and Connector adapter. The report
excludes Wasm, vendor scripts and the release ZIP. A worker that stops
before collection can lose its counts.

## Relay model

CI runs TLC with [Relay.cfg](../model/Relay.cfg). The
[model](../model/Relay.tla) represents the external port in
`extension/worker.ts`. It permits four sequential or interrupted requests.
A new connection can open before an old request finishes.

TLC checks that the relay sends at most one reply per request and no
reply after cancellation. Each request must finish or be cancelled.
This last check assumes that each pending operation eventually finishes.
The model excludes card operations, worker termination and simultaneous
ports. TLC checks the model. The Chromium tests check the implementation.

## Hardware checks

Use a test account, a test YubiKey and a server with the matching public
keys. Record the ChromeOS, client, Connector, Latch and firmware versions.
Record the slot, algorithm, policy and result. Keep PINs out of the log.

1. Load the release ZIP contents. Follow the [setup steps](../README.md).
2. In Terminal and Secure Shell, connect with one selected key. Confirm
   the server accepted the expected fingerprint and signature algorithm.
   Disable fallback authentication for this test account.
3. Repeat with each available hybrid key. Record an unsupported client
   or server algorithm separately from a signing failure.
4. With PIN Once, sign twice. Reset the card and check for a new prompt.
5. Lock the screen during PIN entry. Unlock it and start a new request.
   Check that the old prompt closed and the new request needs a PIN.
6. With Touch Always, remove the card during touch. Check that the
   request fails. Insert the card and check that a new request succeeds.
7. Clear all selections. Confirm that neither client can use the key.
