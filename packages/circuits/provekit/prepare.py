"""Build an isolated ProveKit workspace from the observation source."""
import argparse
import hashlib
import json
import shutil
import tomllib
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("destination", type=Path)
templates = parser.add_mutually_exclusive_group()
templates.add_argument("--feed-template", type=Path, help="specialize the feed and result width while accepting new Nitro leaves")
templates.add_argument("--leaf-template", type=Path, help="benchmark a key specialized to this Nitro witness")
parser.add_argument("--bind-policy", action="store_true", help="also specialize the root, policy prefix and packed result size")
args = parser.parse_args()
if args.bind_policy and not args.leaf_template:
    parser.error("--bind-policy requires --leaf-template")
circuits = Path(__file__).resolve().parents[1]
dest = args.destination
dest.mkdir(parents=True, exist_ok=False)
packages = ["observation", "common"]
if not args.leaf_template:
    packages.append("chain")
for package in packages:
    shutil.copytree(circuits / package / "src", dest / package / "src")
    manifest = (circuits / package / "Nargo.toml").read_text().splitlines()
    # The pinned ProveKit executable embeds its own beta.26 compiler.
    (dest / package / "Nargo.toml").write_text("\n".join(line for line in manifest if not line.startswith("compiler_version")) + "\n")

def array(data):
    return "[" + ", ".join(map(str, data)) + "]"


def policy_inputs(witness):
    payload = bytes(witness["canonical_payload"])
    size = witness["payload_len"]
    if not 181 <= size <= len(payload) or int.from_bytes(payload[179:181], "big") != size - 181:
        raise ValueError("invalid canonical payload length")
    return [
        f"    let root = {array(witness['root_hash'])};",
        "    assert_eq(root_hash, root);",
        "    let root_hash = root;",
        f"    assert_eq(payload_len, {size});",
        f"    let payload_len: u32 = {size};",
        f"    let prefix: [u8; 130] = {array(payload[:130])};",
        "    let mut payload = [0_u8; MAX_PAYLOAD_BYTES];",
        "    for i in 0..130 { assert_eq(prefix[i], canonical_payload[i]); payload[i] = prefix[i]; }",
        f"    for i in 130..{size} {{ payload[i] = canonical_payload[i]; }}",
        f"    assert_eq(payload[179], {payload[179]}); payload[179] = {payload[179]};",
        f"    assert_eq(payload[180], {payload[180]}); payload[180] = {payload[180]};",
        "    let canonical_payload = payload;",
    ]


def replace_once(source, before, after):
    if source.count(before) != 1:
        raise ValueError("the circuit source changed; review the specialization")
    return source.replace(before, after)


if args.leaf_template:
    witness = tomllib.loads(args.leaf_template.read_text())
    length = witness["signed_message_len"]
    message = bytes(witness["signed_message"][:length])
    if not 2048 <= length <= len(witness["signed_message"]):
        raise ValueError("invalid Nitro signed message length")
    mutable = []
    for marker, size in [(b"itimestamp\x1b", 8), (b"iuser_data\x58\x20", 32), (b"enonce\x58\x20", 32)]:
        if message.count(marker) != 1:
            raise ValueError("expected one CBOR field for each mutable value")
        offset = message.index(marker) + len(marker)
        if offset + size > length:
            raise ValueError("field exceeds the message")
        mutable.append((offset, size))
    template = bytearray(message)
    for offset, size in mutable:
        template[offset:offset + size] = bytes(size)
    src = dest / "observation/src/main.nr"
    source = src.read_text()
    start = source.index("    let doc = document::read(")
    end = source.index("    let (policy_hash", start)
    # Stop if future changes add a constraint inside the code that this profile replaces.
    original = """    let doc = document::read(signed_message, signed_message_len);
    let leaf_key = Key { x: leaf_key_x, y: leaf_key_y };
    // Every valid Nitro attestation (16x48B PCRs + 5x>=256B certs + CBOR framing) is >= 2048 bytes.
    verify_witness_min::<SIGNED_MESSAGE_MAX, 2048>(
        leaf_key,
        signed_message,
        signed_message_len,
        r,
        s,
    );

"""
    if source[start:end] != original:
        raise ValueError("the observation signature checks changed; review the leaf profile")
    lines = [
        f"    assert_eq(signed_message_len, {length});",
        f"    let mut document: [u8; {length}] = {array(template)};",
    ]
    for offset, size in mutable:
        lines.append(f"    for i in {offset}..{offset+size} {{ document[i] = signed_message[i]; }}")
    lines += [
        f"    for i in 0..{length} {{ assert_eq(signed_message[i], document[i]); }}",
        f"    for i in {length}..SIGNED_MESSAGE_MAX {{ assert_eq(signed_message[i], 0); }}",
        f"    let leaf_key = Key {{ x: {array(witness['leaf_key_x'])}, y: {array(witness['leaf_key_y'])} }};",
        "    assert_eq(leaf_key.x, leaf_key_x);",
        "    assert_eq(leaf_key.y, leaf_key_y);",
        f"    let doc = document::read(document, {length});",
        f"    nitro_common::es384::verify_zeroed(leaf_key, document, {length}, r, s);",
    ]
    if args.bind_policy:
        lines.extend(policy_inputs(witness))
        payload = bytes(witness["canonical_payload"])
        # Match the exact constants above. The three signed values can vary per request.
        digest = hashlib.sha256(
            bytes(witness["root_hash"] + witness["leaf_key_x"] + witness["leaf_key_y"])
            + payload[:130] + payload[179:181] + bytes(template)
        )
        (dest / "selector.json").write_text(json.dumps({
            "offsets": [offset for offset, _ in mutable],
            "sha256": digest.hexdigest(),
        }) + "\n")
    src.write_text(source[:start] + "\n".join(lines) + "\n" + source[end:])
    es384 = dest / "common/src/es384.nr"
    source = es384.read_text()
    old = "let digest = sha512::sha384::sha384_var(BoundedVec::from_parts(data, len));"
    es384.write_text(replace_once(source, old, "assert_eq(len, N);\n    let digest = sha512::sha384::digest(data);"))

elif args.feed_template:
    # Bind the three approved PCRs separately from the rotating leaf public key.
    witness = tomllib.loads(args.feed_template.read_text())
    message = bytes(witness["signed_message"][:witness["signed_message_len"]])
    marker = b"dpcrs\xb0"
    if message.count(marker) != 1:
        raise ValueError("expected the Nitro PCR map")
    offset = message.index(marker) + len(marker)
    src = dest / "observation/src/main.nr"
    source = src.read_text()
    start = source.index("    let (policy_hash, result_hash)")
    guards = policy_inputs(witness)
    for i in range(3):
        if message[offset:offset + 3] != bytes([i, 0x58, 48]):
            raise ValueError("unexpected PCR layout")
        value = message[offset + 3:offset + 51]
        offset += 51
        guards.extend([f"    let pcr{i}: [u8; 48] = {array(value)};", f"    assert_eq(doc.pcr{i}, pcr{i});"])
    tail = source[start:]
    for i in range(3):
        tail = replace_once(tail, f"        doc.pcr{i},", f"        pcr{i},")
    src.write_text(source[:start] + "\n".join(guards) + "\n" + tail)
