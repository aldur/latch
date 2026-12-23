No Latch account needed. On ChromeOS, start Smart Card Connector.
Insert a test YubiKey with a PIV key and certificate in slot 9a.
Open Latch, verify its ID and allow access. Select the key. Click Copy.
In Terminal, paste into SSH relay server options. Connect to a server
that accepts the key. Enter the card PIN and touch the key if prompted.
Without Connector, open Latch. Expect a Connector warning. Copy should
still copy the --ssh-agent option.
