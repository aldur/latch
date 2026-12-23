// ChromeOS PC/SC transport for yubikey-agent.
package piv

import (
	"errors"
	"syscall/js"
)

var Dispatch func(string, []any, js.Func)

// BrowserCall returns only after the asynchronous Connector or UI call finishes.
func BrowserCall(name string, args ...any) (js.Value, error) {
	result := make(chan js.Value, 1)
	done := js.FuncOf(func(_ js.Value, values []js.Value) any {
		result <- values[0]
		return nil
	})
	defer done.Release()
	Dispatch(name, args, done)
	v := <-result
	if v.IsNull() {
		return v, errors.New("browser request failed")
	}
	return v, nil
}

type scContext struct{ js.Value }
type scHandle struct{ js.Value }

func newSCContext() (*scContext, error) {
	v, err := BrowserCall("context")
	return &scContext{v}, err
}
func (c *scContext) ListReaders() ([]string, error) {
	readers, err := BrowserCall("readers", c.Value)
	if err != nil {
		return nil, err
	}
	var names []string
	for i := 0; i < readers.Length(); i++ {
		names = append(names, readers.Index(i).String())
	}
	return names, nil
}
func (c *scContext) Connect(name string, mode ShareMode) (*scHandle, error) {
	if mode != Shared {
		return nil, errors.New("expected shared connection")
	}
	h, err := BrowserCall("connect", c.Value, name)
	return &scHandle{h}, err
}
func (c *scContext) Close() error {
	_, err := BrowserCall("release", c.Value)
	return err
}
func (h *scHandle) Begin() error {
	_, err := BrowserCall("begin", h.Value)
	return err
}
func (h *scHandle) End() error {
	_, err := BrowserCall("end", h.Value)
	return err
}
func (h *scHandle) Close(d Disposition) error {
	_, err := BrowserCall("disconnect", h.Value, int(d))
	return err
}
func (h *scHandle) Transmit(cmd []byte) ([]byte, error) {
	data := js.Global().Get("Uint8Array").New(len(cmd))
	js.CopyBytesToJS(data, cmd)
	defer clear(cmd)
	resp, err := BrowserCall("transmit", h.Value, data)
	if err != nil {
		return nil, err
	}
	out := make([]byte, resp.Length())
	js.CopyBytesToGo(out, resp)
	return out, nil
}
