package main

import (
	"bytes"
	"syscall/js"
	"testing"

	"filippo.io/yubikey-agent/internal/fakeyk"
	"filippo.io/yubikey-agent/internal/piv"
	"golang.org/x/crypto/ssh"
)

func TestBrowserHybrid(t *testing.T) {
	for _, tc := range []struct {
		firmware *fakeyk.Firmware
		kind     keyKind
	}{
		{fakeyk.Firmware571, kindMLDSA87P384},
		{fakeyk.Firmware571, kindMLDSA44Ed25519},
		{fakeyk.Firmware600Beta, kindMLDSA44Ed25519Card},
	} {
		t.Run(tc.kind.sshType+"/"+tc.kind.inSlot, func(t *testing.T) {
			e := newEnv(t, tc.firmware)
			key := e.addKey(0x95, tc.kind, piv.PINPolicyOnce)
			ids := js.ValueOf([]any{"95/" + ssh.FingerprintSHA256(key)})
			exchange := func(packet []byte, reply any) {
				t.Helper()
				in := js.Global().Get("Uint8Array").New(len(packet))
				js.CopyBytesToJS(in, packet)
				var out []byte
				done := js.FuncOf(func(_ js.Value, args []js.Value) any {
					if message := args[1].String(); message != "" {
						t.Error(message)
						return nil
					}
					out = make([]byte, args[0].Length())
					js.CopyBytesToGo(out, args[0])
					return nil
				})
				defer done.Release()
				(&request{Agent: e.agent}).handle(in, ids, done.Value)
				if err := ssh.Unmarshal(out, reply); err != nil {
					t.Fatal(err)
				}
			}

			var list struct {
				Count   uint32 `sshtype:"12"`
				Key     []byte
				Comment string
			}
			exchange([]byte{11}, &list)
			if list.Count != 1 || !bytes.Equal(list.Key, key.Marshal()) {
				t.Fatal("Expected the selected hybrid key.")
			}
			data := []byte("test")
			packet := ssh.Marshal(struct {
				Key   []byte `sshtype:"13"`
				Data  []byte
				Flags uint32
			}{Key: list.Key, Data: data})
			var reply struct {
				Signature []byte `sshtype:"14"`
			}
			exchange(packet, &reply)
			var sig ssh.Signature
			if err := ssh.Unmarshal(reply.Signature, &sig); err != nil {
				t.Fatal(err)
			}
			if err := key.Verify(data, &sig); err != nil {
				t.Fatal(err)
			}
		})
	}
}
