// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {BLS12381} from "../src/BLS12381.sol";
import {BLS12381Verifier} from "../src/BLS12381Verifier.sol";
import {ReceiptVerifier} from "../src/ReceiptVerifier.sol";
import {SessionRegistry} from "../src/SessionRegistry.sol";

contract Harness is ReceiptVerifier {
    constructor(SessionRegistry registry, bytes32 specId, uint64 durationMs)
        ReceiptVerifier(registry, new BLS12381Verifier(), KeyBinding.SingleKeccak256, specId, durationMs, 60_000, 1_000)
    {}

    function hashToG1(bytes32 message) external view returns (bytes memory) {
        return BLS12381.hashToG1(message);
    }

    function verify(bytes32 message, bytes calldata signature, bytes calldata key) external view {
        BLS12381.verify(message, signature, key);
    }

    function checkReceipt(bytes calldata data) external view returns (uint64) {
        return _verifyLive(data, 0);
    }
}
