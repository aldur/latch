
## Detailed description

Use your YubiKey to sign in to SSH servers directly from ChromeOS
Terminal or Secure Shell. Your private keys stay on your YubiKey.
You do not need a Linux guest.

Have several keys on one YubiKey? Check their fingerprints in Latch
and select the ones you want SSH to see. Copy the SSH agent option
into your connection settings. SSH sees only the selected public keys.

We collect no data from Latch and never sell your data. Latch saves
your selections in your local Chrome profile. It never saves your PIN.
You can clear all selections at any time.

You need Smart Card Connector, one YubiKey with a supported PIV key
and certificate, and a server that accepts the matching public key.
Use slot 9a or a key from yubikey-agent in slots 82 through 95.

Latch is experimental. The card controls PIN and touch requirements.
It can sign without a prompt. With agent forwarding, a remote server
can also request signatures. Unplug the YubiKey to end the card session.
