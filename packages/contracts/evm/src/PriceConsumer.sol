// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {BLS12381Verifier} from "./BLS12381Verifier.sol";
import {ReceiptVerifier} from "./ReceiptVerifier.sol";
import {SessionRegistry} from "./SessionRegistry.sol";

/// Example for the (uint128,uint64) price policy in docs/examples.
contract PriceConsumer is ReceiptVerifier {
    struct Price {
        uint128 price;
        uint64 tradeTimeMs;
        uint64 observedAtMs;
    }

    bytes32 private constant SPEC_ID = 0x2170f2c1af2bd1b08347f089a77b737942c161358910658a9cc61fed4e455776;
    uint64 public immutable initialCutoffMs;
    Price public latest;

    error InvalidPayload();

    constructor(SessionRegistry sessions, KeyBinding binding, uint64 ageMs, uint64 skewMs, uint64 cutoffMs)
        ReceiptVerifier(sessions, new BLS12381Verifier(), binding, SPEC_ID, 10_000, ageMs, skewMs)
    {
        if (cutoffMs >= 1 << 53) revert InvalidLimits();
        initialCutoffMs = cutoffMs;
    }

    function update(bytes calldata data) external {
        // One stream across all keys. The last observation is an exclusive cutoff.
        latest = verifyLive(data, latest.observedAtMs);
    }

    function verifyLive(bytes calldata data, uint64 observedAfterMs) public view returns (Price memory value) {
        if (data.length != payloadOffset + 64) revert InvalidPayload();
        bytes calldata payload = data[payloadOffset:];
        (value.price, value.tradeTimeMs) = abi.decode(payload, (uint128, uint64));
        bytes32 payloadHash = keccak256(payload);
        if (keccak256(abi.encode(value.price, value.tradeTimeMs)) != payloadHash) revert InvalidPayload();
        value.observedAtMs = _verifyLiveWithHash(
            data, observedAfterMs > initialCutoffMs ? observedAfterMs : initialCutoffMs, payloadHash
        );
    }
}
