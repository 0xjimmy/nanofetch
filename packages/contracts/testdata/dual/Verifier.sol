
// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

/// @title Groth16 verifier template.
/// @notice Supports verifying Groth16 proofs over BLS12-381 using EIP-2537 precompiles.
contract Verifier {

    /// Some of the provided public input values are larger than the field modulus.
    /// @dev Public input elements are not automatically reduced, as this is can be
    /// a dangerous source of bugs.
    error PublicInputNotInField();

    /// The proof is invalid.
    /// @dev This can mean that provided Groth16 proof points are not on their
    /// curves, that pairing equation fails, or that the proof is not for the
    /// provided public input.
    error ProofInvalid();
    /// The commitment is invalid
    /// @dev This can mean that provided commitment points and/or proof of knowledge are not on their
    /// curves, that pairing equation fails, or that the commitment and/or proof of knowledge is not for the
    /// commitment key.
    error CommitmentInvalid();

    // Addresses of precompiles
    uint256 constant PRECOMPILE_MODEXP = 0x05;
    uint256 constant PRECOMPILE_BLS12_G1MSM = 0x0c;
    uint256 constant PRECOMPILE_BLS12_PAIR = 0x0f;

    // BLS12-381 scalar field Fr order R.
    uint256 constant R = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001;

    // Groth16 alpha point in G1
    uint256 constant ALPHA_X_HI = 21163677138825945737063521426152645521;
    uint256 constant ALPHA_X_LO = 16770249199406390563587136072522885446716763745878037135576584973026781921016;
    uint256 constant ALPHA_Y_HI = 31078613065350184746935013637802460011;
    uint256 constant ALPHA_Y_LO = 95670112165048963197017374146545841596947200118966076064387623515599395079822;

    // Groth16 beta point in G2 (negated)
    uint256 constant BETA_NEG_X_0_HI = 18340679851275728106620900940748810317;
    uint256 constant BETA_NEG_X_0_LO = 17759573053158386266388722758607223776287340605496167882273534968896502564021;
    uint256 constant BETA_NEG_X_1_HI = 23464511810947428068973931482138644588;
    uint256 constant BETA_NEG_X_1_LO = 108391399642775708827045637393463555346911022585634437034654420059170996661342;
    uint256 constant BETA_NEG_Y_0_HI = 25016930294439318298640160143314003273;
    uint256 constant BETA_NEG_Y_0_LO = 98374366837563316479313627182421345070101323153508420753855606543332759405737;
    uint256 constant BETA_NEG_Y_1_HI = 9273492163191672900762374904766880988;
    uint256 constant BETA_NEG_Y_1_LO = 101984593213904881906307736983773770165882676950573420378133866024752316035446;

    // Groth16 gamma point in G2 (negated)
    uint256 constant GAMMA_NEG_X_0_HI = 17735311437631426676787365808788216227;
    uint256 constant GAMMA_NEG_X_0_LO = 34296341272299204881413152722407172693485466096611105651105535222510198064871;
    uint256 constant GAMMA_NEG_X_1_HI = 9543470437395377363702738774637919192;
    uint256 constant GAMMA_NEG_X_1_LO = 53425194705495242374181295768337508235960973737124145169104985179593625898061;
    uint256 constant GAMMA_NEG_Y_0_HI = 34358398251979934193577708991650018641;
    uint256 constant GAMMA_NEG_Y_0_LO = 59562397988521634316873923830726395093551483957086803332324580972125844955689;
    uint256 constant GAMMA_NEG_Y_1_HI = 29743088216582638817374470663377800698;
    uint256 constant GAMMA_NEG_Y_1_LO = 99256272644405202379062121874082544825412873931129650849947844393677036522763;

    // Groth16 delta point in G2 (negated)
    uint256 constant DELTA_NEG_X_0_HI = 5099296529586734634558352633926157636;
    uint256 constant DELTA_NEG_X_0_LO = 19451901338526017060895714378681595538211725652902605389105719372815542675255;
    uint256 constant DELTA_NEG_X_1_HI = 22252082493979747649492015835903347345;
    uint256 constant DELTA_NEG_X_1_LO = 87181976476886273581709320447609219581106378337378575088214247981827698236443;
    uint256 constant DELTA_NEG_Y_0_HI = 10033263246973269526907857409777996186;
    uint256 constant DELTA_NEG_Y_0_LO = 13751689731986480170311381278664289374213731507402009201734725950009075822444;
    uint256 constant DELTA_NEG_Y_1_HI = 22322016559136315874935964887443661726;
    uint256 constant DELTA_NEG_Y_1_LO = 34894676898339792689717567677598269609915102514106348388664573548720994033681;
    // Pedersen G point in G2
    uint256 constant PEDERSEN_G_X_0_HI = 7428627059388587498447740029231149970;
    uint256 constant PEDERSEN_G_X_0_LO = 79225152079811948157411251690491603303660336474181718944596657616628895550494;
    uint256 constant PEDERSEN_G_X_1_HI = 20580627038389640901879977708174617345;
    uint256 constant PEDERSEN_G_X_1_LO = 43003526655558565735221539516802601854509456156987361352787112419080855813989;
    uint256 constant PEDERSEN_G_Y_0_HI = 21647728979245873026729410180116252250;
    uint256 constant PEDERSEN_G_Y_0_LO = 13747669102730435571131038313297826517548142126628777730287213503145511019161;
    uint256 constant PEDERSEN_G_Y_1_HI = 12864607005524434131363145266532385485;
    uint256 constant PEDERSEN_G_Y_1_LO = 75300467319114790146284996131901180568060966112865987287822833257240573941804;

    // Pedersen GSigmaNeg point in G2
    uint256 constant PEDERSEN_GSIGMANEG_X_0_HI = 17649091529663243853080372537401750974;
    uint256 constant PEDERSEN_GSIGMANEG_X_0_LO = 96548507817615680659702225383567148349444662446462199780235830020960036429143;
    uint256 constant PEDERSEN_GSIGMANEG_X_1_HI = 10069242878153126257014270444902106544;
    uint256 constant PEDERSEN_GSIGMANEG_X_1_LO = 109184190944445114198133703321723030353996897256985340611791878705406639565115;
    uint256 constant PEDERSEN_GSIGMANEG_Y_0_HI = 1560852461412995041210497760462488874;
    uint256 constant PEDERSEN_GSIGMANEG_Y_0_LO = 49414671035799204092099980572130582681055451694818571425587626710298368333323;
    uint256 constant PEDERSEN_GSIGMANEG_Y_1_HI = 23991594616450528845175826519875748037;
    uint256 constant PEDERSEN_GSIGMANEG_Y_1_LO = 22259493689126794052806077556499208297069548951161542621608621447372020030313;

    // Constant and public input points
    uint256 constant CONSTANT_X_HI = 15128888973252613405408206803451667681;
    uint256 constant CONSTANT_X_LO = 43146509688166261597601794846307877521535250183346035320750454186073994103210;
    uint256 constant CONSTANT_Y_HI = 27592464068877609855569038149049790897;
    uint256 constant CONSTANT_Y_LO = 101267996527533040225819397294245336269858435269577930243606273186449074310155;
    uint256 constant PUB_0_X_HI = 31653618479615023689703333680477691310;
    uint256 constant PUB_0_X_LO = 3332902702688745176135569804445536974418447654902055670839500404272019040501;
    uint256 constant PUB_0_Y_HI = 15911259579063074705225514033453744902;
    uint256 constant PUB_0_Y_LO = 39953429095005416733860436001380739587123344738070088264026516159631258841213;
    uint256 constant PUB_1_X_HI = 7062203252559638871884971256313609771;
    uint256 constant PUB_1_X_LO = 93346702093998034805342791414077775057396349890055596766277046754944775239948;
    uint256 constant PUB_1_Y_HI = 33688496330930263080520063746133429151;
    uint256 constant PUB_1_Y_LO = 28133608947592436925063735134165573998456316417673102891355164840951628683533;
    uint256 constant PUB_2_X_HI = 25274029562703963016708742924587718692;
    uint256 constant PUB_2_X_LO = 34009796989328103437529739803946794619251845470419760616346172568315042700778;
    uint256 constant PUB_2_Y_HI = 20918966564997776110066835010883932001;
    uint256 constant PUB_2_Y_LO = 86168363625577557977518557242241471053267114039053496943139389753751375254494;

    /// Compute the public input linear combination.
    /// @notice Uses BLS12-381 G1 MSM precompile (EIP-2537) for efficient computation.
    /// @notice Computes the multi-scalar-multiplication of the public input
    /// elements and the verification key including the constant term.
    /// @param input The public inputs. These are elements of the scalar field Fr.
    /// @param publicCommitments public inputs generated from pedersen commitments.
    /// @param commitments The Pedersen commitments from the proof (padded to 128 bytes each).
    /// @return x_hi The high part of the X coordinate of the resulting G1 point.
    /// @return x_lo The low part of the X coordinate.
    /// @return y_hi The high part of the Y coordinate.
    /// @return y_lo The low part of the Y coordinate.
    function publicInputMSM(
        uint256[2] calldata input,
        uint256[1] memory publicCommitments,
        uint256[4] memory commitments
    )
    internal view returns (uint256 x_hi, uint256 x_lo, uint256 y_hi, uint256 y_lo) {
        // BLS12_G1MSM input: k elements of (G1_point[128 bytes] + scalar[32 bytes]) = k * 160 bytes
        // Output: one G1 point (128 bytes)
        bool success = true;
        assembly ("memory-safe") {
            let f := mload(0x40)
            let s
            // Element 0: CONSTANT with scalar 1
            mstore(f, CONSTANT_X_HI)
            mstore(add(f, 0x20), CONSTANT_X_LO)
            mstore(add(f, 0x40), CONSTANT_Y_HI)
            mstore(add(f, 0x60), CONSTANT_Y_LO)
            mstore(add(f, 0x80), 1)
            // Element 1: PUB_0
            mstore(add(f, 0xa0), PUB_0_X_HI)
            mstore(add(f, 0xc0), PUB_0_X_LO)
            mstore(add(f, 0xe0), PUB_0_Y_HI)
            mstore(add(f, 0x100), PUB_0_Y_LO)
            s := calldataload(input)
            mstore(add(f, 0x120), s)
            success := and(success, lt(s, R))
            // Element 2: PUB_1
            mstore(add(f, 0x140), PUB_1_X_HI)
            mstore(add(f, 0x160), PUB_1_X_LO)
            mstore(add(f, 0x180), PUB_1_Y_HI)
            mstore(add(f, 0x1a0), PUB_1_Y_LO)
            s := calldataload(add(input, 0x20))
            mstore(add(f, 0x1c0), s)
            success := and(success, lt(s, R))
            // Element 3: PUB_2
            mstore(add(f, 0x1e0), PUB_2_X_HI)
            mstore(add(f, 0x200), PUB_2_X_LO)
            mstore(add(f, 0x220), PUB_2_Y_HI)
            mstore(add(f, 0x240), PUB_2_Y_LO)
            s := mload(publicCommitments)
            mstore(add(f, 0x260), s)
            success := and(success, lt(s, R))
            // Add commitment G1 points with scalar 1
            // Commitments are stored in memory as padded 128-byte G1 points (4 uint256 each)
            mstore(add(f, 0x280), mload(add(commitments, 0x0)))
            mstore(add(f, 0x2a0), mload(add(commitments, 0x20)))
            mstore(add(f, 0x2c0), mload(add(commitments, 0x40)))
            mstore(add(f, 0x2e0), mload(add(commitments, 0x60)))
            mstore(add(f, 0x300), 1)

            success := and(success, staticcall(gas(), PRECOMPILE_BLS12_G1MSM, f, 0x320, f, 0x80))

            x_hi := mload(f)
            x_lo := mload(add(f, 0x20))
            y_hi := mload(add(f, 0x40))
            y_lo := mload(add(f, 0x60))
        }
        if (!success) {
            // Either Public input not in field, or verification key invalid.
            // We assume the contract is correctly generated, so the verification key is valid.
            revert PublicInputNotInField();
        }
    }

    /// Verify an uncompressed Groth16 proof.
    /// @notice Reverts with InvalidProof if the proof is invalid or
    /// with PublicInputNotInField the public input is not reduced.
    /// @notice There is no return value. If the function does not revert, the
    /// proof was successfully verified.
    /// @param proof the serialized proof, containing Ar (96 bytes G1), Bs (192 bytes G2),
    /// Krs (96 bytes G1) = 384 bytes total.
    /// Followed by commitments (1 × 96 bytes G1) and commitmentPok (96 bytes G1).
    /// @param input the public input field elements in the scalar field Fr.
    /// Elements must be reduced.
    function verifyProof(
        bytes calldata proof,
        uint256[2] calldata input
    ) public view {
        require(proof.length == 576, "invalid proof length");
        // Load commitment points and compute public commitment hashes
        uint256[1] memory publicCommitments;
        uint256[4] memory commitments;

        // Load commitment points from proof (padded to 128 bytes each in memory)
        assembly ("memory-safe") {
            // Commitment 0: load raw 96-byte G1 from calldata, pad to 128 bytes
            mstore(add(commitments, 0x0), 0)
            calldatacopy(add(commitments, 0x10), add(proof.offset, 0x180), 0x30)
            mstore(add(commitments, 0x40), 0)
            calldatacopy(add(commitments, 0x50), add(proof.offset, 0x1b0), 0x30)
        }

        // Compute public commitment hashes
        uint256[] memory publicAndCommitmentCommitted;

        // Hash: keccak256(commitment_raw_bytes || publicAndCommitmentCommitted) % R
        // The commitment raw bytes are 96 bytes from calldata
        {
            bytes memory hashInput = abi.encodePacked(
                proof[384:480],
                publicAndCommitmentCommitted
            );
            publicCommitments[0] = uint256(keccak256(hashInput)) % R;
        }

        // Verify Pedersen commitments
        bool success;
        assembly ("memory-safe") {
            let f := mload(0x40)

            // Pair 0: e(commitment, GSigmaNeg)
            // Load commitment G1 point (already padded in commitments memory)
            mcopy(f, commitments, 0x80)
            // GSigmaNeg G2 point
            mstore(add(f, 0x80), PEDERSEN_GSIGMANEG_X_0_HI)
            mstore(add(f, 0xa0), PEDERSEN_GSIGMANEG_X_0_LO)
            mstore(add(f, 0xc0), PEDERSEN_GSIGMANEG_X_1_HI)
            mstore(add(f, 0xe0), PEDERSEN_GSIGMANEG_X_1_LO)
            mstore(add(f, 0x100), PEDERSEN_GSIGMANEG_Y_0_HI)
            mstore(add(f, 0x120), PEDERSEN_GSIGMANEG_Y_0_LO)
            mstore(add(f, 0x140), PEDERSEN_GSIGMANEG_Y_1_HI)
            mstore(add(f, 0x160), PEDERSEN_GSIGMANEG_Y_1_LO)

            // Pair 1: e(Pok, G)
            // Load PoK from proof calldata (96 bytes at offset after commitments)
            mstore(add(f, 0x180), 0)
            calldatacopy(add(f, 0x190), add(proof.offset, 0x1e0), 0x30)
            mstore(add(f, 0x1c0), 0)
            calldatacopy(add(f, 0x1d0), add(proof.offset, 0x210), 0x30)
            // G point
            mstore(add(f, 0x200), PEDERSEN_G_X_0_HI)
            mstore(add(f, 0x220), PEDERSEN_G_X_0_LO)
            mstore(add(f, 0x240), PEDERSEN_G_X_1_HI)
            mstore(add(f, 0x260), PEDERSEN_G_X_1_LO)
            mstore(add(f, 0x280), PEDERSEN_G_Y_0_HI)
            mstore(add(f, 0x2a0), PEDERSEN_G_Y_0_LO)
            mstore(add(f, 0x2c0), PEDERSEN_G_Y_1_HI)
            mstore(add(f, 0x2e0), PEDERSEN_G_Y_1_LO)

            // BLS12_PAIR: 2 pairs × 384 bytes = 768 bytes
            success := staticcall(gas(), PRECOMPILE_BLS12_PAIR, f, 0x300, f, 0x20)
            success := and(success, mload(f))
        }
        if (!success) {
            revert CommitmentInvalid();
        }

        (uint256 Lx_hi, uint256 Lx_lo, uint256 Ly_hi, uint256 Ly_lo) = publicInputMSM(
            input,
            publicCommitments,
            commitments
        );

        // Verify the Groth16 pairing equation:
        // e(A, B) · e(C, -δ) · e(α, -β) · e(L_pub, -γ) = 1
        //
        // Pairing input: 4 pairs × (G1[128] + G2[256]) = 4 × 384 = 1536 bytes
        assembly ("memory-safe") {
            let f := mload(0x40)

            // Pair 0: e(A, B)
            // A (G1): 96 bytes at proof offset 0x00
            mstore(f, 0)
            calldatacopy(add(f, 0x10), proof.offset, 0x30)
            mstore(add(f, 0x40), 0)
            calldatacopy(add(f, 0x50), add(proof.offset, 0x30), 0x30)
            // B (G2): 192 bytes at proof offset 0x60
            // gnark-crypto serializes G2 as (A1, A0, A1, A0) but EIP-2537 expects (A0, A1, A0, A1)
            // X.A0 (at proof offset 0x90, 2nd component in gnark-crypto serialization)
            mstore(add(f, 0x80), 0)
            calldatacopy(add(f, 0x90), add(proof.offset, 0x90), 0x30)
            // X.A1 (at proof offset 0x60, 1st component in gnark-crypto serialization)
            mstore(add(f, 0xc0), 0)
            calldatacopy(add(f, 0xd0), add(proof.offset, 0x60), 0x30)
            // Y.A0 (at proof offset 0xf0, 4th component in gnark-crypto serialization)
            mstore(add(f, 0x100), 0)
            calldatacopy(add(f, 0x110), add(proof.offset, 0xf0), 0x30)
            // Y.A1 (at proof offset 0xc0, 3rd component in gnark-crypto serialization)
            mstore(add(f, 0x140), 0)
            calldatacopy(add(f, 0x150), add(proof.offset, 0xc0), 0x30)

            // Pair 1: e(C, -δ)
            // C (G1): 96 bytes at proof offset 0x120
            mstore(add(f, 0x180), 0)
            calldatacopy(add(f, 0x190), add(proof.offset, 0x120), 0x30)
            mstore(add(f, 0x1c0), 0)
            calldatacopy(add(f, 0x1d0), add(proof.offset, 0x150), 0x30)
            // -δ (constant G2)
            mstore(add(f, 0x200), DELTA_NEG_X_0_HI)
            mstore(add(f, 0x220), DELTA_NEG_X_0_LO)
            mstore(add(f, 0x240), DELTA_NEG_X_1_HI)
            mstore(add(f, 0x260), DELTA_NEG_X_1_LO)
            mstore(add(f, 0x280), DELTA_NEG_Y_0_HI)
            mstore(add(f, 0x2a0), DELTA_NEG_Y_0_LO)
            mstore(add(f, 0x2c0), DELTA_NEG_Y_1_HI)
            mstore(add(f, 0x2e0), DELTA_NEG_Y_1_LO)

            // Pair 2: e(α, -β)
            mstore(add(f, 0x300), ALPHA_X_HI)
            mstore(add(f, 0x320), ALPHA_X_LO)
            mstore(add(f, 0x340), ALPHA_Y_HI)
            mstore(add(f, 0x360), ALPHA_Y_LO)
            mstore(add(f, 0x380), BETA_NEG_X_0_HI)
            mstore(add(f, 0x3a0), BETA_NEG_X_0_LO)
            mstore(add(f, 0x3c0), BETA_NEG_X_1_HI)
            mstore(add(f, 0x3e0), BETA_NEG_X_1_LO)
            mstore(add(f, 0x400), BETA_NEG_Y_0_HI)
            mstore(add(f, 0x420), BETA_NEG_Y_0_LO)
            mstore(add(f, 0x440), BETA_NEG_Y_1_HI)
            mstore(add(f, 0x460), BETA_NEG_Y_1_LO)

            // Pair 3: e(L_pub, -γ)
            mstore(add(f, 0x480), Lx_hi)
            mstore(add(f, 0x4a0), Lx_lo)
            mstore(add(f, 0x4c0), Ly_hi)
            mstore(add(f, 0x4e0), Ly_lo)
            mstore(add(f, 0x500), GAMMA_NEG_X_0_HI)
            mstore(add(f, 0x520), GAMMA_NEG_X_0_LO)
            mstore(add(f, 0x540), GAMMA_NEG_X_1_HI)
            mstore(add(f, 0x560), GAMMA_NEG_X_1_LO)
            mstore(add(f, 0x580), GAMMA_NEG_Y_0_HI)
            mstore(add(f, 0x5a0), GAMMA_NEG_Y_0_LO)
            mstore(add(f, 0x5c0), GAMMA_NEG_Y_1_HI)
            mstore(add(f, 0x5e0), GAMMA_NEG_Y_1_LO)

            // BLS12_PAIR: 4 pairs × 384 bytes = 1536 bytes
            success := staticcall(gas(), PRECOMPILE_BLS12_PAIR, f, 0x600, f, 0x20)
            success := and(success, mload(f))
        }
        if (!success) {
            // Either proof or verification key invalid.
            // We assume the contract is correctly generated, so the verification key is valid.
            revert ProofInvalid();
        }
    }
}
