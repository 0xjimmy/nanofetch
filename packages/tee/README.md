# NanoFetch V1 collector

The Rust enclave checks the HTTPS response and signs each observation with a session key.
The EC2 parent relays encrypted traffic. A separate prover creates one registration proof per session.

The proxy checks the service token before it forwards requests to private IP addresses.
Prover requests also require a ticket from the fleet controller.

Run `pnpm --dir packages/tee check` from the repository root to check both Lambda handlers.

Build the enclave and parent separately. See the [Nitro operations guide](../../docs/nitro-operations.md)
for the build and host setup. To test each target, run these commands from `packages/tee`.

```sh
cargo test --locked --no-default-features --features parent
cargo test --locked --no-default-features --features enclave
```
