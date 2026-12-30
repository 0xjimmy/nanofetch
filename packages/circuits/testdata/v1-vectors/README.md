# Untrusted registration test vectors

Never use these keys in a release. A disposable Groth16 setup produced these
proofs for the small test circuit in [fixture_test.go](../../proof/fixture_test.go).
It checks two private values against the session ID limbs and makes one
Pedersen commitment. It does not check Nitro evidence. The setup kept no proving key.

- [session-valid.json](session-valid.json) uses the [example session](../../../../docs/examples/registration.json).
- [session-rotated.json](session-rotated.json) uses another BLS key on the same deployment. It starts at the first expiry.
- [sessions-negative.json](sessions-negative.json) maps each change to a session that must fail decoding or verification.

[registration.vk](registration.vk) is the gnark verification key.
[Verifier.sol](Verifier.sol), [compact.key](compact.key) and [vk.json](vk.json)
represent the same key. The JSON holds the unpadded points in lowercase hex.
The compact key contains alpha, betaNeg, gammaNeg, deltaNeg, pedersenG,
pedersenGSigmaNeg and K[0..3], in that order. Its G2 coordinates use c0 then c1.
The 576-byte proof uses gnark's c1 then c0 order for Bs.
