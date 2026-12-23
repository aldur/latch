# Chrome Web Store submission

1. Sign in at https://chrome.google.com/webstore/devconsole with a
   registered developer account. Check the publisher and contact details.
2. Open Latch (ID `emfmloecdlanifhnlagbceeegpgccngi`).
   Upload only `latch.zip`. For an update, check that the version
   number increased.
3. Use `listing.md`, `icon.png` and `screenshot.png`. Select English
   and Developer Tools. The screenshot uses a simulated card.
4. Review and publish `privacy.md` at a public URL. Enter that URL in
   the Privacy tab. Check the disclosures below against this release.
5. Paste all of `review.md` into Additional instructions.
6. Confirm the price, visibility and regions. Suggested settings are
   free and unlisted. Anyone with the link can install an unlisted item.
7. Review the data use certifications and distribution terms before
   you accept them. Preview the listing and submit it for review.

## Single purpose

Use selected YubiKey PIV keys as an SSH agent for ChromeOS Terminal
and Secure Shell.

## idle justification

Request a card reset when the screen locks to clear PIN
verification.

## notifications justification

Show PIN and touch requests, signing errors and
card reset failures. A click on a PIN notification opens the prompt.

## storage justification

Remember selected PIV slots and public key fingerprints
in this Chrome profile.

## Remote code

No. The package includes all JavaScript and WebAssembly. The service
worker loads the local SSH agent from agent.wasm.

## Data use

Review Authentication information for the PIV PIN, public keys and
signatures. Check Personally identifiable information for identifiers
in card certificates and the card serial number. See `privacy.md` for
local storage, transfers to the Connector and SSH clients, and deletion.
