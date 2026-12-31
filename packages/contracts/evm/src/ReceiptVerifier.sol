// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {BLS12381} from "./BLS12381.sol";
import {ISignatureVerifier} from "./ISignatureVerifier.sol";
import {SessionRegistry} from "./SessionRegistry.sol";

/// Applications must check the payload schema and length before calling _verifyLive.
abstract contract ReceiptVerifier {
    enum KeyBinding { SingleKeccak256, KeysetV1 }

    ISignatureVerifier public immutable signatureVerifier;
    uint256 public immutable payloadOffset;
    SessionRegistry public immutable registry;
    bytes32 public immutable feedId;
    uint64 public immutable maxAgeMs;
    uint64 public immutable maxFutureSkewMs;
    uint64 public immutable maxRequestDurationMs;

    error InvalidLimits();
    error InvalidKey();
    error StaleObservation();
    error InvalidDuration();

    constructor(SessionRegistry sessions, ISignatureVerifier verifier, KeyBinding binding, bytes32 specId, uint64 durationMs, uint64 ageMs, uint64 skewMs) {
        if (durationMs == 0 || specId == 0) revert InvalidLimits();
        registry = sessions;
        if (address(verifier).code.length == 0) revert InvalidLimits();
        signatureVerifier = verifier;
        payloadOffset = binding == KeyBinding.KeysetV1 ? 464 : 432;
        feedId = BLS12381.sha(abi.encodePacked("nanofetch:feed:v1", sessions.deploymentId(), specId));
        maxRequestDurationMs = durationMs;
        maxAgeMs = ageMs;
        maxFutureSkewMs = skewMs;
    }

    /// Input is the 176-byte receipt, the 256-byte key, optional sibling and the exact ABI payload.
    function _verifyLive(bytes calldata data, uint64 observedAfterMs) internal view returns (uint64 observedAtMs) {
        return _verifyLiveWithHash(data, observedAfterMs, keccak256(data[payloadOffset:]));
    }

    /// The caller must compute payloadHash from the exact payload in data[payloadOffset:].
    function _verifyLiveWithHash(bytes calldata data, uint64 observedAfterMs, bytes32 payloadHash)
        internal view returns (uint64 observedAtMs)
    {
        bytes32 keyHash = bytes32(data[:32]);
        uint64 startedAtMs = uint64(bytes8(data[32:40]));
        observedAtMs = uint64(bytes8(data[40:48]));
        bytes calldata publicKey = data[176:432];
        bytes32 bound = payloadOffset == 432 ? keccak256(publicKey) : keccak256(abi.encodePacked(
            "nanofetch:keyset:v1",
            keccak256(abi.encodePacked("nanofetch:key:v1:bls12381-g1-min-sig-v1", publicKey)),
            data[432:464]
        ));
        if (bound != keyHash) revert InvalidKey();
        if (startedAtMs > observedAtMs || observedAtMs - startedAtMs > maxRequestDurationMs) revert InvalidDuration();

        uint256 nowMs = block.timestamp * 1000;
        if (
            observedAtMs <= observedAfterMs || observedAtMs > nowMs + maxFutureSkewMs ||
            nowMs > uint256(observedAtMs) + maxAgeMs
        ) revert StaleObservation();

        bytes32 id = registry.liveSession(keyHash, startedAtMs, observedAtMs);
        bytes32 message = BLS12381.sha(abi.encodePacked(
            "nanofetch:receipt:v1", id, feedId, startedAtMs, observedAtMs, payloadHash
        ));
        signatureVerifier.verify(message, data[48:176], publicKey);
    }
}
