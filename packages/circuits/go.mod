module github.com/0xjimmy/nanofetch/packages/circuits

go 1.26.0

require github.com/0xjimmy/nanofetch/packages/tee v0.0.0

require (
	github.com/fxamacker/cbor/v2 v2.10.0 // indirect
	github.com/x448/float16 v0.8.4 // indirect
	golang.org/x/net v0.62.0 // indirect
	golang.org/x/text v0.43.0 // indirect
)

replace github.com/0xjimmy/nanofetch/packages/tee => ../tee
