import { createHash, X509Certificate } from "node:crypto";

const CAEXTRACT_INDEX_URL = "https://curl.se/docs/caextract.html";
const CA_BASE_URL = "https://curl.se/ca";

const PEM_CERT_RE = /-----BEGIN CERTIFICATE-----[\r\n]+[\s\S]+?-----END CERTIFICATE-----/g;

function isBundleDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const time = Date.parse(date + "T00:00:00Z");
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date;
}

function parseLatestCaDate(html: string): string {
  let latest = "";
  for (const match of html.matchAll(/cacert-(\d{4}-\d{2}-\d{2})\.pem/g)) {
    const date = match[1]!;
    if (date > latest && isBundleDate(date)) latest = date;
  }
  if (!latest) throw new Error("No dated CA bundles found on curl.se");
  return latest;
}

function validatePemBundle(pemBytes: Uint8Array): void {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(pemBytes);
  const beginCount = (text.match(/-----BEGIN [^-]+-----/g) ?? []).length;
  const endCount = (text.match(/-----END [^-]+-----/g) ?? []).length;
  const blocks = text.match(PEM_CERT_RE) ?? [];
  if (blocks.length === 0 || blocks.length !== beginCount || beginCount !== endCount) {
    throw new Error("Invalid PEM bundle: missing or malformed certificate block");
  }
  for (const block of blocks) {
    new X509Certificate(block);
  }
}

function parseChecksumFile(text: string): string {
  const match = /\b([0-9a-fA-F]{64})\b/.exec(text.trim());
  if (!match) {
    throw new Error("Checksum file did not contain a 64-char SHA-256 hex digest");
  }
  return match[1]!.toLowerCase();
}

async function download(url: string): Promise<Response> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
  return response;
}

export async function fetchCaBundle(date: string) {
  if (date === "latest") {
    const index = await download(CAEXTRACT_INDEX_URL);
    date = parseLatestCaDate(await index.text());
  } else if (!isBundleDate(date)) {
    throw new Error("Invalid calendar date. Use YYYY-MM-DD or latest.");
  }
  const url = `${CA_BASE_URL}/cacert-${date}.pem`;
  const [bundle, checksum] = await Promise.all([download(url), download(url + ".sha256")]);
  const pem = new Uint8Array(await bundle.arrayBuffer());
  const sha256 = createHash("sha256").update(pem).digest("hex");
  if (sha256 !== parseChecksumFile(await checksum.text())) {
    throw new Error("CA bundle checksum mismatch");
  }
  validatePemBundle(pem);
  return { date, sha256, pem };
}

async function main(): Promise<void> {
  const date = process.argv[2];
  if (!date || process.argv.length !== 3) throw new Error("Usage: ca <latest|YYYY-MM-DD>");
  const bundle = await fetchCaBundle(date);
  console.error(bundle.date, bundle.sha256);
  process.stdout.write(bundle.pem);
}

if (process.argv[1] === import.meta.filename) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
