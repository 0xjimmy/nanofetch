// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {BLS12381} from "./BLS12381.sol";
import {ISignatureVerifier} from "./ISignatureVerifier.sol";

contract BLS12381Verifier is ISignatureVerifier {
    function verify(bytes32 digest, bytes calldata signature, bytes calldata publicKey) external view {
        BLS12381.verify(digest, signature, publicKey);
    }
}
