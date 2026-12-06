//go:build js && wasm

// The worker fetches the key using an independent SHA-256 pin.
package main

import (
	"github.com/0xjimmy/nanofetch/packages/circuits/proof"
	"syscall/js"
)

func bytesArg(a js.Value, max int) []byte {
	if !a.InstanceOf(js.Global().Get("Uint8Array")) || a.Length() > max {
		return nil
	}
	b := make([]byte, a.Length())
	js.CopyBytesToGo(b, a)
	return b
}
func main() {
	var key *proof.Key
	js.Global().Set("loadNanoFetchKey", js.FuncOf(func(_ js.Value, a []js.Value) any {
		key = nil
		if len(a) != 2 {
			return false
		}
		pin := bytesArg(a[1], 32)
		if len(pin) != 32 {
			return false
		}
		k, err := proof.LoadKey(bytesArg(a[0], 65536), [32]byte(pin))
		if err != nil {
			return false
		}
		key = k
		return true
	}))
	js.Global().Set("verifyNanoFetchProof", js.FuncOf(func(_ js.Value, a []js.Value) any {
		if key == nil || len(a) != 2 {
			return false
		}
		digest := bytesArg(a[1], 32)
		return len(digest) == 32 && key.Check(bytesArg(a[0], 8192), [32]byte(digest)) == nil
	}))
	select {}
}
