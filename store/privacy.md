# Latch privacy policy

**We collect no data from Latch and never sell your data.** Your
private keys stay on your YubiKey. Latch does not save your PIN.

Latch uses your data only to let you select and use YubiKey PIV keys
for SSH. It does not use your data for advertising, analytics or credit
decisions.

## What Latch saves on your device

Latch reads card information, including the serial number, certificates
and public keys, through Smart Card Connector. Latch saves the slot and
public key fingerprint of each selection in your local Chrome profile.
Select **Forget all keys** to delete these records for all cards.

## What Latch shares with your SSH client

Latch receives requests from ChromeOS Terminal and Secure Shell. It
returns selected public keys and signatures to these clients. The SSH
client can send them to the server. Notifications can show the client,
slot and fingerprint.

## How Latch uses your PIN

Latch sends your PIN and card commands through Smart Card Connector to
your YubiKey. Other applications can use the card's verified state.
Latch asks the card to reset when the screen locks. Unplug the card
to end the session.

## Limited use

Latch follows the Chrome Web Store User Data Policy, including the
Limited Use requirements.
