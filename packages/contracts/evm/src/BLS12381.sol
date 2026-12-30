// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

library BLS12381 {
    uint256 private constant P_HI = 0x1a0111ea397fe69a4b1ba7b6434bacd7;
    uint256 private constant P_LO = 0x64774b84f38512bf6730d2a0f6b0f6241eabfffeb153ffffb9feffffffffaaab;

    // RFC 9380 DST_prime includes the one-byte length of the 43-byte domain.
    bytes private constant DST_PRIME = "BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_\x2b";
    // Negative G2 generator in EIP-2537 order (c0, c1).
    bytes private constant NEG_G2 =
        hex"00000000000000000000000000000000024aa2b2f08f0a91260805272dc51051c6e47ad4fa403b02b4510b647ae3d1770bac0326a805bbefd48056c8c121bdb8"
        hex"0000000000000000000000000000000013e02b6052719f607dacd3a088274f65596bd0d09920b61ab5da61bbdc7f5049334cf11213945d57e5ac7d055d042b7e"
        hex"000000000000000000000000000000000d1b3cc2c7027888be51d9ef691d77bcb679afda66c73f17f9ee3837a55024f78c71363275a75d75d86bab79f74782aa"
        hex"0000000000000000000000000000000013fa4d4a0ad8b1ce186ed5061789213d993923066dddaf1040bc3ff59f825c78df74f2d75467e25e0f55f8a00fa030ed";

    error InvalidEncoding();
    error InvalidSignature();
    error PrecompileFailed(address target);

    function checkProofEncoding(bytes calldata proof) internal pure {
        if (proof.length != 576) revert InvalidEncoding();
        _checkPoint(proof[:96], 48);     // Ar
        _checkPoint(proof[96:288], 48);  // Bs in gnark order (c1, c0)
        _checkPoint(proof[288:384], 48); // Krs
        _checkPoint(proof[384:480], 48); // commitment
        _checkPoint(proof[480:], 48);    // proof of knowledge
    }

    function verify(bytes32 message, bytes calldata signature, bytes calldata publicKey) internal view {
        if (signature.length != 128 || publicKey.length != 256) revert InvalidEncoding();
        _checkPoint(signature, 64);
        _checkPoint(publicKey, 64);
        // Pairing checks both groups for curve and subgroup membership.
        bytes memory pairs = abi.encodePacked(signature, NEG_G2, hashToG1(message), publicKey);
        if (bytes32(_call(address(0x0f), pairs, 32)) != bytes32(uint256(1))) revert InvalidSignature();
    }

    function hashToG1(bytes32 message) internal view returns (bytes memory) {
        // expand_message_xmd with SHA-256, 64 zero bytes and len_in_bytes = 128.
        bytes32 b0 = sha(abi.encodePacked(bytes32(0), bytes32(0), message, hex"008000", DST_PRIME));
        bytes32 b1 = sha(abi.encodePacked(b0, hex"01", DST_PRIME));
        bytes32 b2 = sha(abi.encodePacked(b0 ^ b1, hex"02", DST_PRIME));
        bytes32 b3 = sha(abi.encodePacked(b0 ^ b2, hex"03", DST_PRIME));
        bytes32 b4 = sha(abi.encodePacked(b0 ^ b3, hex"04", DST_PRIME));
        return _call(address(0x0b), bytes.concat(_map(b1, b2), _map(b3, b4)), 128);
    }

    function sha(bytes memory data) internal view returns (bytes32) {
        return bytes32(_call(address(2), data, 32));
    }

    // Each coordinate occupies 48 raw bytes or 64 bytes with zero padding.
    // Include the padding in the comparison and reject the all-zero point.
    function _checkPoint(bytes calldata point, uint256 stride) private pure {
        uint256 nonzero;
        for (uint256 i; i < point.length; i += stride) {
            uint256 hi;
            uint256 lo;
            assembly ("memory-safe") {
                let start := add(point.offset, i)
                hi := shr(mul(8, sub(64, stride)), calldataload(start))
                lo := calldataload(add(start, sub(stride, 32)))
            }
            if (hi > P_HI || (hi == P_HI && lo >= P_LO)) revert InvalidEncoding();
            nonzero |= hi | lo;
        }
        if (nonzero == 0) revert InvalidEncoding();
    }

    function _map(bytes32 hi, bytes32 lo) private view returns (bytes memory) {
        // MODEXP computes the 512-bit integer to power one modulo P.
        bytes memory input = abi.encodePacked(uint256(64), uint256(1), uint256(64), hi, lo, hex"01", P_HI, P_LO);
        return _call(address(0x10), _call(address(5), input, 64), 128);
    }

    function _call(address target, bytes memory data, uint256 size) private view returns (bytes memory out) {
        out = new bytes(size);
        bool ok;
        assembly ("memory-safe") {
            ok := staticcall(gas(), target, add(data, 32), mload(data), add(out, 32), size)
            ok := and(ok, eq(returndatasize(), size))
        }
        if (!ok) revert PrecompileFailed(target);
    }
}
