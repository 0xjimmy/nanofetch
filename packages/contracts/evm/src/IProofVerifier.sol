// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

interface IProofVerifier {
    /// Revert on failure. Success returns no bytes.
    function verifyRegistration(bytes32 sessionId, bytes calldata proof) external view;
}
