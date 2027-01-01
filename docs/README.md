# NanoFetch specification

NanoFetch signs the result of a public HTTPS request. A consumer specifies the request, the calculation and the result type.
**One Nitro session serves many policies.** The enclave generates BLS12-381 and ML-DSA-65 keys. It signs each new observation with both keys.
A separate prover runs once per session. Consumers reuse the same Groth16 registration proof on every supported chain.

Start with the [implementation sequence](implementation.md#implementation-sequence) and [renewal flow](gateway.md#session-renewal).
Aim for [five seconds at p95](research/README.md#timing-contract) to prove and verify registration on a ready prover.
Missing this target alone does not delay release.
The [measurements](research/proving.md#what-the-timers-measure) show which parts still need tests.

Track implementation in [issue #27](https://github.com/0xjimmy/nanofetch/issues/27). Target implementation pull requests at `v1`.
Keep the running service on `main` until both chains pass the release tests.

## Reading order

| Document | What to review |
| --- | --- |
| [Architecture](architecture.md) | One collection, component boundaries and failure cases |
| [Protocol](protocol.md) | Session lifetime, proof inputs, signed bytes and verification |
| [Policy](policy.md) | HTTPS, [array operations](policy.md#bounded-array-operations), [find_index and computed indexes](policy.md#computed-array-indexes), checked arithmetic, limits and ABI |
| [HTTP API](api.md) | Live results, history, public data and payment |
| [Gateway and fleet](gateway.md) | Sharing, storage, scheduling and recovery |
| [Implementation plan](implementation.md) | File tree, configuration, CLI and consistency tests |
| [Nitro operations](nitro-operations.md) | Build checks, stage isolation, renewal and rollback |
| [Research](research/README.md) | Measurements, cost assumptions and later experiments |

## Review one example

1. Read the [price policy](examples/policy.json). The origin returns `"4.00000100"`.
2. Check the [request and observation](examples/observation.json). The signed `observedAtMs` must exceed
   the requested `observedAfterMs`. The ABI price is `400000100`. The [trade time guards](policy.md#source-freshness) accept the 400 ms delay.
3. Look up the [session](examples/registration.json) by key hash. Verify the receipt signature.
4. Reject the session for production use. The example has a real signature and synthetic inputs. It omits the Nitro proof.

## Design decisions

- Use Rust `blst` for signatures and Go gnark for Groth16 on BLS12-381.
  Verify the [Filecoin phase one transcript](research/backends.md#ceremony-options) before the NanoFetch phase two ceremony.
- Keep one small collector ready. Start a separate prover for boot and renewal.
  Start with native gnark on CPU. Use the [fastest verified runner](research/hosting.md#selection-rule) available for deployment.
- Reach the [collector](architecture.md#collector-network) through API Gateway and the VPC Lambda proxy.
  Keep public IPv4 for outbound requests. Open no public ports on the parent.
  Track [operating costs](research/hosting.md#cost-model) separately from [chain fees](research/signatures.md).
- Request a Spot prover first at renewal. If Spot misses the start deadline or AWS interrupts the prover,
  [try On-Demand once](gateway.md#capacity-loss) by default.
- **Release NanoFetch on the EVM and Solana together.** Both must pass the [release tests](implementation.md#release-tests)
  for session registration and receipt verification with real Nitro evidence.
  On Solana, the application [supplies the payload bytes](protocol.md#solana-payload-transport) and manages any uploads.
