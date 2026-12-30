# Measured HTTPS fetch

## V1 Rust collector

Use the [V1 operator guide](../../docs/nitro-operations.md) to build and check the collector.
The enclave signs observations with a volatile session key. The parent relays encrypted connections.
An external prover registers each session once.

Run the two target checks separately.

```sh
cargo test --locked --no-default-features --features parent
cargo test --locked --no-default-features --features enclave
```

## Beta Go collector

The Go enclave owns the TLS session and executes the feed policy. It reads a start time from Nitro, checks the CA bundle and sends one HTTP request. It uses a private NSM nonce for attestation and includes the caller's independent challenge in the canonical payload. Nitro signs the observation digest. The signed document supplies the observation time.

The EC2 parent forwards the result to a resident proof worker. The operator can use the raw Nitro verifier for fixture checks and diagnosis. Consumers use the [public proof verifier](../circuits/README.md).

### Reproduce the beta release measurements

On a separate x86-64 Linux machine with Docker and the same Nitro CLI and boot files, run these commands from `packages/tee`. Building the image does not require Nitro hardware. Distribute the approved measurements through the same trusted channel as the reviewed code. The consumer can then use an untrusted observation host.

```sh
docker build --platform linux/amd64 -f build/Dockerfile --target enclave -t nanofetch-enclave:demo .
nitro-cli build-enclave --docker-uri nanofetch-enclave:demo --output-file /tmp/nanofetch.eif > /tmp/nanofetch-measurements.json
diff -u measurements.json /tmp/nanofetch-measurements.json
```

### Verify raw hardware evidence

Run `go test ./...` in this directory. Use `go run ./verify --help` for diagnostic input options.
