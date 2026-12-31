// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {BLS12381} from "./BLS12381.sol";
import {IProofVerifier} from "./IProofVerifier.sol";

interface IGnarkVerifier {
    function verifyProof(bytes calldata proof, uint256[2] calldata input) external view;
}

contract GnarkGroth16VerifierAdapter is IProofVerifier {
    address public immutable gnark;
    bytes32 public immutable gnarkCodeHash;

    error InvalidVerifier();
    error InvalidProof();

    constructor(address verifier, bytes32 expectedCodeHash) {
        if (verifier.code.length == 0 || verifier.codehash != expectedCodeHash) revert InvalidVerifier();
        gnark = verifier;
        gnarkCodeHash = expectedCodeHash;
    }

    function verifyRegistration(bytes32 sessionId, bytes calldata proof) external view {
        BLS12381.checkProofEncoding(proof);
        uint256 id = uint256(sessionId);
        uint256[2] memory limbs = [id >> 128, id & type(uint128).max];
        if (gnark.codehash != gnarkCodeHash) revert InvalidVerifier();
        (bool ok, bytes memory result) = gnark.staticcall(abi.encodeCall(IGnarkVerifier.verifyProof, (proof, limbs)));
        if (!ok || result.length != 0) revert InvalidProof();
    }
}
