package main

import (
	"testing"

	"filippo.io/yubikey-agent/internal/fakeyk"
	"filippo.io/yubikey-agent/internal/piv"
	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
)

func TestBrowserHybrid(t *testing.T) {
	e := newEnv(t, fakeyk.Firmware571)
	key := e.addKey(0x95, kindMLDSA87P384, piv.PINPolicyOnce)
	current = &request{Agent: e.agent, selected: map[string][]string{"95": {ssh.FingerprintSHA256(key)}}}
	defer func() { current = nil }()
	data := []byte("test")
	sig, err := current.SignWithFlags(&agent.Key{Format: key.Type(), Blob: key.Marshal()}, data, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := key.Verify(data, sig); err != nil {
		t.Fatal(err)
	}
}
