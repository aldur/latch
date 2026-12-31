// Built inside the pinned yubikey-agent package. Chrome serializes requests.
package main

import (
	"bytes"
	"encoding/binary"
	"io"
	"log"
	"maps"
	"slices"
	"strings"
	"syscall/js"

	"filippo.io/yubikey-agent/internal/piv"
	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
)

type request struct {
	*Agent
	dispatch js.Value
	discover bool
	selected map[string][]string
	key      *cardKey
	failure  string
}

// Upstream slot lookup and PC/SC calls run inside one serialized request.
var current *request

func (b *request) include(slot piv.Slot) bool {
	if b.key != nil {
		return b.key.slot == slot
	}
	return b.discover || len(b.selected[slot.String()]) > 0
}

func label(k *cardKey, serial uint32) map[string]any {
	name := k.public.Type()
	switch name {
	case ssh.KeyAlgoECDSA384:
		name = "P-384"
	case ssh.KeyAlgoECDSA256:
		name = "P-256"
	}
	return map[string]any{"serial": serial, "slot": k.slot.String(), "algorithm": name, "fingerprint": ssh.FingerprintSHA256(k.public)}
}

func (b *request) List() ([]*agent.Key, error) {
	if len(b.selected) == 0 {
		return nil, nil
	}
	keys, err := b.list(false)
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	var out []*agent.Key
	for _, k := range keys {
		fp := ssh.FingerprintSHA256(k.public)
		if seen[fp] || !slices.Contains(b.selected[k.slot.String()], fp) {
			continue
		}
		seen[fp] = true
		out = append(out, &agent.Key{Format: k.public.Type(), Blob: k.public.Marshal(), Comment: "PIV " + k.slot.String()})
	}
	return out, nil
}

func (b *request) SignWithFlags(key ssh.PublicKey, data []byte, flags agent.SignatureFlags) (*ssh.Signature, error) {
	if key.Type() == ssh.KeyAlgoRSA {
		if flags != agent.SignatureFlagRsaSha256 && flags != agent.SignatureFlagRsaSha512 {
			return nil, errNoMatch
		}
	} else if flags != 0 {
		return nil, errNoMatch
	}
	target := ssh.FingerprintSHA256(key)
	maps.DeleteFunc(b.selected, func(_ string, fingerprints []string) bool {
		return !slices.Contains(fingerprints, target)
	})
	if len(b.selected) == 0 {
		return nil, errNoMatch
	}
	sig, err := b.Agent.SignWithFlags(key, data, flags)
	if err != nil {
		b.failure = "Unable to sign. Check the card and slot."
		return nil, err
	}
	// Upstream matched the exact key blob and parsed composite keys.
	if err := b.key.public.Verify(data, sig); err != nil {
		b.failure = "Invalid card signature."
		return nil, err
	}
	return sig, nil
}

func (b *request) handle(req, ids, done js.Value) {
	b.discover = req.Type() == js.TypeString && req.String() == "discover"
	current = b
	defer func() { current = nil }()
	if req.Type() == js.TypeString {
		if b.discover {
			keys, err := b.list(false)
			if err != nil {
				done.Invoke(nil, "Cannot read the YubiKey.")
				return
			}
			out := []any{}
			for _, k := range keys {
				info := label(k, k.card.serial)
				info["publicKey"] = strings.TrimSuffix(string(ssh.MarshalAuthorizedKey(k.public)), "\n") + " PIV " + k.slot.String()
				out = append(out, info)
			}
			done.Invoke(out, "")
		} else if err := b.Close(); err != nil {
			done.Invoke(nil, "Could not reset the YubiKey.")
		} else {
			done.Invoke(true, "")
		}
		return
	}
	b.selected = make(map[string][]string)
	for i := 0; i < ids.Length(); i++ {
		slot, fp, ok := strings.Cut(ids.Index(i).String(), "/")
		if ok {
			b.selected[slot] = append(b.selected[slot], fp)
		}
	}
	in := make([]byte, 4+req.Length())
	binary.BigEndian.PutUint32(in, uint32(req.Length()))
	js.CopyBytesToGo(in[4:], req)
	var out bytes.Buffer
	rw := struct {
		io.Reader
		io.Writer
	}{bytes.NewReader(in), &out}
	if err := agent.ServeAgent(b, rw); err != io.EOF || out.Len() < 5 {
		done.Invoke(nil, "Invalid agent request.")
		return
	}
	v := js.Global().Get("Uint8Array").New(out.Len() - 4)
	js.CopyBytesToJS(v, out.Bytes()[4:])
	done.Invoke(v, b.failure)
}

func getPIN(serial uint32, tries int, wrong bool) (string, error) {
	pin, err := piv.BrowserCall("pin", label(current.key, serial), tries, wrong)
	if err != nil {
		return "", err
	}
	return pin.String(), nil
}

func (b *request) notify(message string, touch bool) {
	if b != nil && b.key != nil {
		b.dispatch.Invoke("notify", []any{label(b.key, 0), message, touch})
	}
}

func main() {
	log.SetOutput(io.Discard)
	a := &Agent{}
	piv.Dispatch = func(name string, args []any, done js.Func) {
		current.dispatch.Invoke(name, args, done)
	}
	a.notify = func(message string) { current.notify(message, false) }
	js.Global().Set("runAgent", js.FuncOf(func(_ js.Value, args []js.Value) any {
		b := &request{Agent: a, dispatch: args[2]}
		go b.handle(args[0], args[1], args[3])
		return nil
	}))
	select {}
}
