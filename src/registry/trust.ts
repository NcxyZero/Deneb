import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { sha256 } from "./files.ts";

// Trust for custom indexes (docs/CUSTOM_INDEX.md). Modules run with the full rights of the Deneb server, and nobody
// reviews a custom index, so its content counts only with a fresh chain of signatures, in the style of TUF:
//
//   root keys (pinned in data/indexes.json or deneb.toml; at least 3, at least 2 must sign)
//     -> root.json      which key may sign the index, at most 180 days
//       -> snapshot.json  the hash of index.json and its serial, at most 14 days
//         -> index.json     the hash of every file
//
// One stolen key or a taken-over repository is not enough to ship code, and an old index cannot be served again (the
// serial never goes down, the snapshot expires). The main index needs none of this: its address is part of Deneb.

export const MINIMUM_ROOT_KEYS = 3;
export const MINIMUM_THRESHOLD = 2;
export const MAX_ROOT_DAYS = 180;
export const MAX_SNAPSHOT_DAYS = 14;
const DAY = 86_400_000;

type Purpose = "root" | "snapshot";
export type Signature = { key: string; signature: string };
// payload: the base64 of the signed JSON, kept as exact bytes so that nothing depends on how JSON is written
export type Signed = { payload: string; signatures: Signature[] };
export type RootPayload = { type: "root"; index: string; version: number; expires: string; signer: string };
export type SnapshotPayload = { type: "snapshot"; index: string; serial: number; expires: string; sha256: string };

export type Pins = { name: string; rootKeys: readonly string[]; threshold: number };
// the newest numbers this machine has accepted from an index: lower ones are refused
export type Seen = { root: number; serial: number };

const ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function isPublicKey(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("ed25519:")) return false;
  const raw = Buffer.from(value.slice(8), "base64");
  return raw.length === 32 && raw.toString("base64") === value.slice(8);
}

function publicKeyObject(key: string): KeyObject {
  return createPublicKey({ key: Buffer.concat([ED25519_PREFIX, Buffer.from(key.slice(8), "base64")]), format: "der", type: "spki" });
}

export function publicKeyOf(privateKey: KeyObject): string {
  const der = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return `ed25519:${der.subarray(der.length - 32).toString("base64")}`;
}

// a short name for people to compare over another channel
export function fingerprint(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 32).replace(/(.{4})(?=.)/g, "$1-");
}

export function generateKey(passphrase: string): { pem: string; publicKey: string } {
  if (passphrase.length < 16) throw new Error("the passphrase must have at least 16 characters");
  const { privateKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ format: "pem", type: "pkcs8", cipher: "aes-256-cbc", passphrase }) as string;
  return { pem, publicKey: publicKeyOf(privateKey) };
}

export function openKey(pem: string, passphrase: string): KeyObject {
  try {
    return createPrivateKey({ key: pem, passphrase });
  } catch {
    throw new Error("the key cannot be opened (wrong passphrase or not a key file)");
  }
}

// (the purpose is part of what is signed: a snapshot signature can never pass as a root signature)
function signedBytes(purpose: Purpose, payload: string): Buffer {
  return Buffer.concat([Buffer.from(`deneb-index-${purpose}-v1\n`, "utf8"), Buffer.from(payload, "base64")]);
}

export function encodePayload(payload: RootPayload | SnapshotPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

export function signPayload(purpose: Purpose, payload: string, privateKey: KeyObject): Signature {
  return { key: publicKeyOf(privateKey), signature: sign(null, signedBytes(purpose, payload), privateKey).toString("base64") };
}

export function parseSigned(content: string, file: string): Signed {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new Error(`${file} is not valid JSON`);
  }
  const signed = value as Partial<Signed> | null;
  if (typeof signed?.payload !== "string" || !Array.isArray(signed.signatures) || signed.signatures.length > 32 ||
    !signed.signatures.every((entry) => isPublicKey(entry?.key) && typeof entry.signature === "string")) {
    throw new Error(`${file} is not a signed file`);
  }
  return signed as Signed;
}

// how many of the keys signed the payload (each counts once)
function countSigners(purpose: Purpose, signed: Signed, keys: readonly string[]): number {
  const bytes = signedBytes(purpose, signed.payload);
  const signers = new Set<string>();
  for (const entry of signed.signatures) {
    if (!keys.includes(entry.key) || signers.has(entry.key)) continue;
    if (verify(null, bytes, publicKeyObject(entry.key), Buffer.from(entry.signature, "base64"))) signers.add(entry.key);
  }
  return signers.size;
}

export function readPayload(signed: Signed, file: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(Buffer.from(signed.payload, "base64").toString("utf8"));
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // (below)
  }
  throw new Error(`${file} has no readable payload`);
}

function checkExpiry(value: unknown, maximumDays: number, file: string, now: number): void {
  const expires = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(expires)) throw new Error(`${file} has no expiry date`);
  if (expires <= now) throw new Error(`${file} expired on ${new Date(expires).toISOString()}: the index must be signed again`);
  if (expires > now + maximumDays * DAY + 3_600_000) throw new Error(`${file} is valid for more than ${maximumDays} days`);
}

function checkNumber(value: unknown, known: number, field: string, file: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error(`${file} has no valid ${field}`);
  if (value < known) throw new Error(`${file} is older (${field} ${value}) than one already seen (${known}): refused`);
  return value;
}

export function checkPins(pins: Pins): void {
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(pins.name) || pins.name === "main") throw new Error(`"${pins.name}" cannot be the name of an index`);
  if (!pins.rootKeys.every(isPublicKey)) throw new Error(`index "${pins.name}": every root key must be "ed25519:<base64>"`);
  if (new Set(pins.rootKeys).size !== pins.rootKeys.length) throw new Error(`index "${pins.name}": a root key is listed twice`);
  if (pins.rootKeys.length < MINIMUM_ROOT_KEYS) throw new Error(`index "${pins.name}": at least ${MINIMUM_ROOT_KEYS} root keys are needed`);
  if (!Number.isSafeInteger(pins.threshold) || pins.threshold < MINIMUM_THRESHOLD || pins.threshold > pins.rootKeys.length) {
    throw new Error(`index "${pins.name}": "threshold" must be from ${MINIMUM_THRESHOLD} to the number of root keys`);
  }
}

// checks the whole chain down to the bytes of index.json; returns the numbers to remember as seen
export function verifyIndex(
  files: { root: string; snapshot: string; index: Uint8Array }, pins: Pins, seen: Seen, now: number = Date.now(),
): Seen {
  checkPins(pins);

  const root = parseSigned(files.root, "root.json");
  const signers = countSigners("root", root, pins.rootKeys);
  if (signers < pins.threshold) throw new Error(`root.json is signed by ${signers} of the pinned root keys, ${pins.threshold} are needed`);
  const rootPayload = readPayload(root, "root.json");
  if (rootPayload.type !== "root" || rootPayload.index !== pins.name) throw new Error(`root.json does not belong to the index "${pins.name}"`);
  const rootVersion = checkNumber(rootPayload.version, seen.root, "version", "root.json");
  checkExpiry(rootPayload.expires, MAX_ROOT_DAYS, "root.json", now);
  const signer = rootPayload.signer;
  if (!isPublicKey(signer)) throw new Error("root.json names no valid signer key");
  if (pins.rootKeys.includes(signer)) throw new Error("root.json: the signer must be a key of its own, not a root key");

  const snapshot = parseSigned(files.snapshot, "snapshot.json");
  if (countSigners("snapshot", snapshot, [signer]) !== 1) throw new Error("snapshot.json is not signed by the signer from root.json");
  const snapshotPayload = readPayload(snapshot, "snapshot.json");
  if (snapshotPayload.type !== "snapshot" || snapshotPayload.index !== pins.name) {
    throw new Error(`snapshot.json does not belong to the index "${pins.name}"`);
  }
  const serial = checkNumber(snapshotPayload.serial, seen.serial, "serial", "snapshot.json");
  checkExpiry(snapshotPayload.expires, MAX_SNAPSHOT_DAYS, "snapshot.json", now);
  if (snapshotPayload.sha256 !== sha256(files.index)) throw new Error("index.json does not match the hash in snapshot.json");

  return { root: rootVersion, serial };
}
