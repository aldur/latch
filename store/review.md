# Test instructions

Latch has no account or sign-in page. Use ChromeOS Terminal on the
minimum ChromeOS version in the listing or later.

1. Install Smart Card Connector from
   https://chromewebstore.google.com/detail/khpfeaanjngmcnplbdlpegiifgpfgdco
   and start it. Connect one test YubiKey with a PIV key and certificate
   in slot 9a. Use a test SSH server that accepts its public key.
2. Open Latch. Check that the extension ID in the Connector prompt
   matches the Latch ID in chrome://extensions before you allow access.
3. Check that no key is selected in a new profile. Check the fingerprint
   and select the test key. Close Latch and open it again. The selection
   must stay on.
4. Select Copy. In Terminal, paste the option into SSH relay server
   options for the test connection. Replace any previous --ssh-agent
   option. Close Latch and connect.
5. If the PIN window opens, check the client and key. Enter the test
   card PIN and select Sign. Touch the YubiKey if it flashes. Check
   that SSH connects with the selected key.
6. Select Forget all keys. Check that the selection clears. Unplug
   the card.

Without hardware, stop Smart Card Connector and open Latch. Check for
"Check Smart Card Connector and its permissions." Copy must still copy
the --ssh-agent option. A full connection test requires hardware.
