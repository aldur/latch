No Latch account needed. On ChromeOS, start Smart Card Connector.
Insert a YubiKey with a PIV key and certificate in slot 9a.
Open Latch. Allow access for store ID emfmloecdlanifhnlagbceeegpgccngi.
Select the key and click Copy. In Terminal, paste into SSH relay server
options. Connect to a server that accepts the key. Enter the card PIN
and touch the key if prompted.
Without Connector, expect a warning. Copy should still copy the
--ssh-agent option.
