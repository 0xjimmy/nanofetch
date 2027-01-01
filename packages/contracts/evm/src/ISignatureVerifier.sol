// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

interface ISignatureVerifier {
    function verify(bytes32 digest, bytes calldata signature, bytes calldata publicKey) external view;
}
