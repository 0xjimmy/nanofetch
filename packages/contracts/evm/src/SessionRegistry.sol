// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {BLS12381} from "./BLS12381.sol";

interface IGnarkVerifier {
    function verifyProof(bytes calldata proof, uint256[2] calldata input) external view;
}

contract SessionRegistry {
    struct Session {
        uint64 issuedAtMs;
        uint64 expiresAtMs;
    }

    uint64 private constant MAX_MS = (1 << 53) - 1;
    bytes32 public immutable deploymentId;
    address public immutable verifier;
    bytes32 public immutable verifierCodeHash;
    uint32 public immutable maxSessionTtlSeconds;
    uint64 public immutable trustedFromMs;
    uint64 public immutable trustedUntilMs;
    address public immutable revoker;

    mapping(bytes32 keyHash => Session) public sessions;
    mapping(bytes32 keyHash => uint64) public keyRevokedAtMs;
    uint64 public deploymentRevokedAtMs;

    event KeyRevoked(bytes32 indexed keyHash, uint64 cutoffMs);
    event DeploymentRevoked(uint64 cutoffMs);

    error InvalidConfiguration();
    error InvalidLifetime();
    error OutsideSession();
    error Untrusted();
    error InvalidRevocation();
    error InvalidVerifier();
    error InvalidProof();
    error SessionConflict();

    constructor(
        bytes32 deployment,
        address gnark,
        bytes32 expectedCodeHash,
        uint32 ttlCapSeconds,
        uint64 fromMs,
        uint64 untilMs,
        address authority
    ) {
        if (
            deployment == 0 || ttlCapSeconds == 0 || fromMs == 0 || fromMs >= untilMs ||
            untilMs > MAX_MS || authority == address(0)
        ) revert InvalidConfiguration();
        if (gnark.code.length == 0 || gnark.codehash != expectedCodeHash) revert InvalidVerifier();
        verifier = gnark;
        verifierCodeHash = expectedCodeHash;
        deploymentId = deployment;
        maxSessionTtlSeconds = ttlCapSeconds;
        trustedFromMs = fromMs;
        trustedUntilMs = untilMs;
        revoker = authority;
    }

    function register(bytes32 keyHash, uint64 issuedAtMs, uint64 expiresAtMs, bytes calldata proof) external {
        if (issuedAtMs == 0 || issuedAtMs >= expiresAtMs || expiresAtMs > MAX_MS) revert InvalidLifetime();
        uint64 ttlMs = expiresAtMs - issuedAtMs;
        if (ttlMs % 1000 != 0 || ttlMs / 1000 > maxSessionTtlSeconds) revert InvalidLifetime();
        _checkLive(keyHash, issuedAtMs, expiresAtMs, block.timestamp * 1000);

        Session memory old = sessions[keyHash];
        if (old.issuedAtMs != 0 && (old.issuedAtMs != issuedAtMs || old.expiresAtMs != expiresAtMs)) {
            revert SessionConflict();
        }

        // Even a concurrent second submission must supply a valid proof.
        BLS12381.checkProofEncoding(proof);
        uint256 id = uint256(_digest(keyHash, issuedAtMs, expiresAtMs));
        uint256[2] memory limbs = [id >> 128, id & type(uint128).max];
        if (verifier.codehash != verifierCodeHash) revert InvalidVerifier();
        (bool ok, bytes memory result) = verifier.staticcall(abi.encodeCall(IGnarkVerifier.verifyProof, (proof, limbs)));
        // The pinned gnark verifier reverts on failure and returns no data on success.
        if (!ok || result.length != 0) revert InvalidProof();
        if (old.issuedAtMs == 0) sessions[keyHash] = Session(issuedAtMs, expiresAtMs);
    }

    function revokeKey(bytes32 keyHash, uint64 cutoffMs) external {
        _checkRevocation(keyRevokedAtMs[keyHash], cutoffMs);
        keyRevokedAtMs[keyHash] = cutoffMs;
        emit KeyRevoked(keyHash, cutoffMs);
    }

    function revokeDeployment(uint64 cutoffMs) external {
        _checkRevocation(deploymentRevokedAtMs, cutoffMs);
        deploymentRevokedAtMs = cutoffMs;
        emit DeploymentRevoked(cutoffMs);
    }

    function liveSession(bytes32 keyHash, uint64 startedAtMs, uint64 observedAtMs) external view returns (bytes32) {
        Session memory s = sessions[keyHash];
        if (startedAtMs < s.issuedAtMs || startedAtMs > observedAtMs || observedAtMs >= s.expiresAtMs) {
            revert OutsideSession();
        }
        uint256 nowMs = block.timestamp * 1000;
        _checkLive(keyHash, s.issuedAtMs, s.expiresAtMs, observedAtMs > nowMs ? observedAtMs : nowMs);
        if (nowMs < s.issuedAtMs) revert OutsideSession();
        return _digest(keyHash, s.issuedAtMs, s.expiresAtMs);
    }

    function _checkRevocation(uint64 old, uint64 cutoffMs) private view {
        if (msg.sender != revoker || cutoffMs == 0 || cutoffMs > MAX_MS || (old != 0 && cutoffMs >= old)) {
            revert InvalidRevocation();
        }
    }

    function _checkLive(bytes32 keyHash, uint64 issued, uint64 expires, uint256 latest) private view {
        if (latest < issued || latest >= expires) revert OutsideSession();
        uint64 keyEnd = keyRevokedAtMs[keyHash];
        uint64 releaseEnd = deploymentRevokedAtMs;
        if (
            issued < trustedFromMs || latest >= trustedUntilMs ||
            (keyEnd != 0 && latest >= keyEnd) || (releaseEnd != 0 && latest >= releaseEnd)
        ) revert Untrusted();
    }

    function _digest(bytes32 keyHash, uint64 issued, uint64 expires) private view returns (bytes32) {
        return BLS12381.sha(abi.encodePacked("nanofetch:register:v1", deploymentId, keyHash, issued, expires));
    }
}
