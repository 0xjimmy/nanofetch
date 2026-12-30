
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
    uint256 constant ALPHA_X_HI = 8093320929240935487987804233731735855;
    uint256 constant ALPHA_X_LO = 80584711290958472115034928958710454354218718707721001059454259014765982809690;
    uint256 constant ALPHA_Y_HI = 246593625293715701060490341266239432;
    uint256 constant ALPHA_Y_LO = 20517280723473950917851147796651112153592091019350971924256115807635223075801;

    // Groth16 beta point in G2 (negated)
    uint256 constant BETA_NEG_X_0_HI = 374799350300776954732979137004108357;
    uint256 constant BETA_NEG_X_0_LO = 5205739810236503847228655958759427026749132542263338188733061263161968269828;
    uint256 constant BETA_NEG_X_1_HI = 17285663636645053225422562088189988328;
    uint256 constant BETA_NEG_X_1_LO = 101246945548920864772907587578550742949800497706865535026408482543680977282671;
    uint256 constant BETA_NEG_Y_0_HI = 10548626797986342931550615750498389204;
    uint256 constant BETA_NEG_Y_0_LO = 12525639847929440583867914931802759256438193012646247360771394453555420374882;
    uint256 constant BETA_NEG_Y_1_HI = 27968905902198816725438564633175068554;
    uint256 constant BETA_NEG_Y_1_LO = 39042950746765137273775716103147958438345417459093741249622812222452833953854;

    // Groth16 gamma point in G2 (negated)
    uint256 constant GAMMA_NEG_X_0_HI = 18147345737476937451360692935874362850;
    uint256 constant GAMMA_NEG_X_0_LO = 64902405601520367539069711791563724249546692002225303172465816930664400533077;
    uint256 constant GAMMA_NEG_X_1_HI = 13907953292334853742297860441708646817;
    uint256 constant GAMMA_NEG_X_1_LO = 77839806515614339127945468859550222532383030867372245351902536725020100235516;
    uint256 constant GAMMA_NEG_Y_0_HI = 10692091213661438249482113069110302980;
    uint256 constant GAMMA_NEG_Y_0_LO = 50601391150712501521936504369280882641018205023280474537964196205970454416445;
    uint256 constant GAMMA_NEG_Y_1_HI = 23401471610182315441217174300890243411;
    uint256 constant GAMMA_NEG_Y_1_LO = 41852395823840845803329757396969408165956838208606278697768629397926540248436;

    // Groth16 delta point in G2 (negated)
    uint256 constant DELTA_NEG_X_0_HI = 28271082798213829338504368168614642474;
    uint256 constant DELTA_NEG_X_0_LO = 45819331652033097390901583047177456496064252518868022223093326051914838663011;
    uint256 constant DELTA_NEG_X_1_HI = 23425961127309476096182437865334360706;
    uint256 constant DELTA_NEG_X_1_LO = 60791075637080425231005855499423114333398211536038131143476962232581704881702;
    uint256 constant DELTA_NEG_Y_0_HI = 24015556613051158035417202495506323138;
    uint256 constant DELTA_NEG_Y_0_LO = 75338185939411086210858852245969553953354805587176246673825310124730764601048;
    uint256 constant DELTA_NEG_Y_1_HI = 14790254235281225538750845658620071613;
    uint256 constant DELTA_NEG_Y_1_LO = 81877607015701019907439266252179839865849608009434723285537500717350595142180;
    // Pedersen G point in G2
    uint256 constant PEDERSEN_G_X_0_HI = 26349085013416516092884468947800136214;
    uint256 constant PEDERSEN_G_X_0_LO = 11235940190303706789472381105210172479261147800785336364790606288582145676998;
    uint256 constant PEDERSEN_G_X_1_HI = 29455659891747174937593019886983143171;
    uint256 constant PEDERSEN_G_X_1_LO = 53550939628354974162744606147227482641179810112180653344602320299245784683084;
    uint256 constant PEDERSEN_G_Y_0_HI = 2488590219894970845673203576274699417;
    uint256 constant PEDERSEN_G_Y_0_LO = 52063382967629445301813437382802725720245423614278496178792438608714262050720;
    uint256 constant PEDERSEN_G_Y_1_HI = 34559051172563969160672932650586028251;
    uint256 constant PEDERSEN_G_Y_1_LO = 19232034919073249469028502171611649698114241965241283343404621952786010122273;

    // Pedersen GSigmaNeg point in G2
    uint256 constant PEDERSEN_GSIGMANEG_X_0_HI = 26506368013751049665069735720146102983;
    uint256 constant PEDERSEN_GSIGMANEG_X_0_LO = 84422147645691898356052831036651625642942657490685044388025940504103909352888;
    uint256 constant PEDERSEN_GSIGMANEG_X_1_HI = 28669030513355774799085286794156817510;
    uint256 constant PEDERSEN_GSIGMANEG_X_1_LO = 102023664832723331661474916153056816378774361403923359441912540477658019148419;
    uint256 constant PEDERSEN_GSIGMANEG_Y_0_HI = 6064923660367248725518454453799127253;
    uint256 constant PEDERSEN_GSIGMANEG_Y_0_LO = 75477237834380470563120796295985932237204147728289149405042717035314100063064;
    uint256 constant PEDERSEN_GSIGMANEG_Y_1_HI = 32788182949336685748326272556627701286;
    uint256 constant PEDERSEN_GSIGMANEG_Y_1_LO = 28124192349744085193558320886822046424680236526125563257096610342776987570025;

    // Constant and public input points
    uint256 constant CONSTANT_X_HI = 4145411429682724407371131134634136319;
    uint256 constant CONSTANT_X_LO = 57332414106829954265602509737699901013126873102630928652007078726947732067242;
    uint256 constant CONSTANT_Y_HI = 19493264468114563922823026576315188976;
    uint256 constant CONSTANT_Y_LO = 45767070851908998925406672183282732458227428592308506017399364990677278671072;
    uint256 constant PUB_0_X_HI = 13620915871658578796597836959855588569;
    uint256 constant PUB_0_X_LO = 942212717964372700129410514339752369455784970495008095807543797545134291858;
    uint256 constant PUB_0_Y_HI = 25327428189871743262313181438343911315;
    uint256 constant PUB_0_Y_LO = 114517829724901988799360556123207089800787538429029953339546092983018996444877;
    uint256 constant PUB_1_X_HI = 22855872475832421349472795651592325385;
    uint256 constant PUB_1_X_LO = 47196476675908204540800748579083742843303321806738760953364004173889551124493;
    uint256 constant PUB_1_Y_HI = 9268466372077214443098416647652791485;
    uint256 constant PUB_1_Y_LO = 4731419251488473451627762246529864951179400574340890474058385996672321901646;
    uint256 constant PUB_2_X_HI = 4462310568076706561946731773513562252;
    uint256 constant PUB_2_X_LO = 54768325505172237593447560775547709118339087376201165236576199715004071320714;
    uint256 constant PUB_2_Y_HI = 788380276611316497372092657774374649;
    uint256 constant PUB_2_Y_LO = 94175073130367936813148308457830521660661562516336841748377418345339017095289;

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
