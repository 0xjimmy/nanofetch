// Run bun tooling/dither.ts to bake the two alpha masks. Each sample covers a 2px square.
import { crc32, deflateSync } from "node:zlib";

const bayer = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];

function dot(x: number, y: number, density: number) {
  const threshold = bayer[(y >> 1) % 4]![(x >> 1) % 4]!;
  return density * 16 > threshold + 0.5 ? 255 : 0;
}

function horizon(x: number, y: number) {
  // The survey grid breaks up above a diagonal band of ink.
  const u = (x & ~1) / 1224;
  const v = (y & ~1) / 64;
  const edge = 0.42 - 0.29 * u + 0.065 * Math.cos(13 * u);
  const distance = v - edge;
  const grid = (x % 24 === 0 || y % 12 === 0) && distance > -0.29 && distance < 0.09;
  const ridge = Math.exp(-(((distance - 0.51) * 3.6) ** 2));
  const density = (0.15 + 0.85 * u) * (0.18 + 0.53 * ridge) * Math.min(1, distance * 6 + 0.7);
  return grid ? 140 : dot(x, y, density);
}

function rail(x: number, y: number) {
  // A periodic wave keeps the seam invisible on long pages.
  const phase = Math.PI * 2 * (y & ~1) / 384;
  const across = (x & ~1) / 56;
  const wave = Math.cos(phase + across * 3) + 0.5 * Math.cos(phase * 3 - across * 4);
  return dot(x, y, 0.18 + 0.10 * wave + 0.06 * across);
}

// Encode an 8-bit grayscale + alpha PNG with Bun's built-in zlib.
function chunk(type: string, bytes = Buffer.alloc(0)) {
  const out = Buffer.alloc(bytes.length + 12);
  out.writeUInt32BE(bytes.length);
  out.write(type, 4);
  bytes.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
  return out;
}

async function bake(name: string, width: number, height: number, sample: typeof horizon) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 4], 8);
  const stride = 1 + width * 2;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) pixels[y * stride + 2 + x * 2] = sample(x, y);
  }
  const png = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels, { level: 9 })), chunk("IEND"),
  ]);
  await Bun.write(new URL("../src/ui/styles/" + name + ".png", import.meta.url), png);
}

await bake("horizon", 1224, 64, horizon);
await bake("rail", 56, 384, rail);
