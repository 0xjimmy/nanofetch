// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

interface IObservationVerifier {
    function verifyProof(bytes calldata proof, uint256[2] calldata inputs) external view;
}

/// Consumes a policy whose packed result is one big-endian uint128.
contract PriceConsumer {
    error PriceConsumer__Unauthorized();
    error PriceConsumer__InvalidObservation();

    struct Limits {
        bytes32 policyHash;
        bytes32 feedId;
        bytes32 context;
        uint64 caActiveFromMs;
        uint64 caEndMs; // Earliest retirement or distrust time. Zero means open.
        uint64 maxDurationMs;
        uint64 maxAgeMs;
        uint64 maxSkewMs;
        uint64 maxSourceAgeMs;
        bool hasSourceTime;
    }
    uint256 private constant BASE_FIELD = 21888242871839275222246405745257275088696311157297823662689037894645226208583;
    IObservationVerifier public immutable verifier;
    bytes32 public immutable verifierCodeHash;
    address public immutable issuer;
    Limits public limits;
    bytes32 public pendingChallenge;
    uint64 public generation;
    uint64 public latestTimeMs;
    uint128 public latestPrice;

    constructor(IObservationVerifier key, bytes32 expectedCodeHash, Limits memory config) {
        if (address(key).code.length == 0 || address(key).codehash != expectedCodeHash ||
            config.context == 0 || config.maxDurationMs == 0 || config.maxAgeMs == 0) revert PriceConsumer__InvalidObservation();
        verifier=key;
        verifierCodeHash=expectedCodeHash;
        issuer=msg.sender;
        limits=config;
    }

    function issue(bytes32 entropy) external returns (bytes32) {
        if (msg.sender != issuer) revert PriceConsumer__Unauthorized();
        pendingChallenge=sha256(abi.encodePacked("nanofetch:challenge:v3",limits.context,++generation,entropy));
        return pendingChallenge;
    }

    function consume(bytes calldata payload,uint64 validFrom,uint64 validUntil,bytes calldata proof) external {
        Limits memory cfg=limits;
        if (payload.length != 75 || proof.length != 384 || uint16(bytes2(payload[57:59])) != 16 ||
            address(verifier).codehash != verifierCodeHash) revert PriceConsumer__InvalidObservation();
        uint64 start=uint64(bytes8(payload[:8]));
        uint64 observed=uint64(bytes8(payload[8:16]));
        uint64 source=uint64(bytes8(payload[17:25]));
        uint256 nowMs=block.timestamp*1000;
        if (start==0 || start>observed || observed-start>cfg.maxDurationMs || validFrom==0 ||
            validFrom>observed || observed>validUntil || validFrom>nowMs || nowMs>validUntil ||
            start<cfg.caActiveFromMs || nowMs<cfg.caActiveFromMs ||
            (cfg.caEndMs!=0 && (observed>=cfg.caEndMs || nowMs>=cfg.caEndMs)) ||
            !inWindow(observed,nowMs,cfg.maxAgeMs,cfg.maxSkewMs)) revert PriceConsumer__InvalidObservation();
        uint64 effective=observed;
        if (cfg.hasSourceTime) {
            uint64 age=cfg.maxSourceAgeMs==0 || cfg.maxSourceAgeMs>cfg.maxAgeMs ? cfg.maxAgeMs : cfg.maxSourceAgeMs;
            if (payload[16]!=0x01 || source==0 || !inWindow(source,observed,age,cfg.maxSkewMs) ||
                !inWindow(source,nowMs,age,cfg.maxSkewMs)) revert PriceConsumer__InvalidObservation();
            effective=source;
        } else if (payload[16]!=0 || source!=0) revert PriceConsumer__InvalidObservation();
        if (pendingChallenge==0 || bytes32(payload[25:57])!=pendingChallenge || effective<=latestTimeMs) revert PriceConsumer__InvalidObservation();
        bytes32 result=sha256(abi.encodePacked("nanofetch:result:v3",payload));
        bytes32 digest=sha256(abi.encodePacked("nanofetch:stmt:v3",cfg.policyHash,cfg.feedId,result,validFrom,validUntil));
        // Pairing precompiles accept the identity encoding. This profile requires finite points.
        for (uint256 offset;offset<384;) {
            uint256 width=offset==64 ? 128 : 64;
            bool finite;
            for (uint256 i; i<width; i+=32) {
                uint256 coordinate = uint256(bytes32(proof[offset+i:offset+i+32]));
                if (coordinate >= BASE_FIELD) revert PriceConsumer__InvalidObservation();
                if (coordinate != 0) finite = true;
            }
            if(!finite) revert PriceConsumer__InvalidObservation();
            offset+=width;
        }
        verifier.verifyProof(proof,[uint256(digest)>>128,uint256(uint128(uint256(digest)))]);
        delete pendingChallenge;
        latestTimeMs=effective;
        latestPrice=uint128(bytes16(payload[59:75]));
    }

    function inWindow(uint256 value,uint256 clock,uint256 age,uint256 skew) private pure returns (bool) {
        return value>clock ? value-clock<=skew : clock-value<=age;
    }
}
