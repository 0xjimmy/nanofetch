import { sha256Hex } from "../../../src/protocol/policy.ts";

export const CURL_CAEXTRACT_URL = "https://curl.se/docs/caextract.html";
export const MAX_CUSTOM_CA_PEM_BYTES = 384 * 1024;

const PEM_CERT_RE = /-----BEGIN CERTIFICATE-----[\r\n]+[\s\S]+?-----END CERTIFICATE-----/g;

export interface ParsedCustomCa {
  pem: string;
  sha256: string;
  certCount: number;
  bytes: number;
}

export async function parseCustomCaPem(raw: string): Promise<ParsedCustomCa> {
  const pem = raw.replace(/\r\n/g, "\n");
  const bytes = new TextEncoder().encode(pem).byteLength;
  if (bytes === 0) {
    throw new Error("CA bundle PEM is empty.");
  }
  if (bytes > MAX_CUSTOM_CA_PEM_BYTES) {
    throw new Error(`CA bundle exceeds the ${Math.round(MAX_CUSTOM_CA_PEM_BYTES / 1024)} KiB limit.`);
  }
  const beginCount = (pem.match(/-----BEGIN [^-]+-----/g) ?? []).length;
  const endCount = (pem.match(/-----END [^-]+-----/g) ?? []).length;
  const blocks = pem.match(PEM_CERT_RE) ?? [];
  if (blocks.length === 0 || blocks.length !== beginCount || beginCount !== endCount) {
    throw new Error("Expected one or more valid PEM CERTIFICATE blocks (download from curl.se/docs/caextract.html).");
  }
  const sha256 = await sha256Hex(pem);
  return { pem, sha256, certCount: blocks.length, bytes };
}
