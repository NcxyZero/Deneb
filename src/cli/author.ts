import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join, resolve } from "node:path";
import { BUILT_IN_IDS, buildIndex, checkIndex } from "../registry/build.ts";
import { checkModule, contentHash, readFolder, sha256, writeFiles, type ModuleFiles } from "../registry/files.ts";
import { isModuleId, type Manifest } from "../registry/manifest.ts";
import { writeZip } from "../registry/zip.ts";
import {
  MAX_ROOT_DAYS, MAX_SNAPSHOT_DAYS, encodePayload, fingerprint, generateKey, isPublicKey, openKey, parseSigned, publicKeyOf, readPayload,
  signPayload, type Signed,
} from "../registry/trust.ts";
import { embeddedFiles, embeddedFolder } from "./embedded.ts";

// For people who make modules, and for the people who keep an index

const DAY = 86_400_000;

// --- modules ---

export function newModule(folder: string, id: string): string[] {
  if (!isModuleId(id)) throw new Error(`"${id}" cannot be a module ID (3 to 40 lower-case letters, digits and single "-")`);
  if (BUILT_IN_IDS.includes(id)) throw new Error(`"${id}" is a module that is built into Deneb`);
  if (existsSync(folder) && readdirSync(folder).length > 0) throw new Error(`${folder} is not empty`);
  const files: ModuleFiles = new Map();
  for (const [path, content] of embeddedFolder("template")) {
    files.set(path, Buffer.from(content.toString("utf8").replaceAll("\\_\\_ID\\_\\_", id).replaceAll("__ID__", id), "utf8"));
  }
  files.set("deneb.d.ts", Buffer.from(embeddedFiles().get("deneb.d.ts")!, "utf8"));
  writeFiles(folder, files);
  return [`Created the module "${id}" in ${folder}. Its README.md says how to try it.`];
}

function readModule(folder: string): { manifest: Manifest; files: ModuleFiles } {
  const files = readFolder(folder);
  const manifest = checkModule(files);
  for (const [path, content] of files) {
    if (!path.endsWith(".ts") || path.endsWith(".d.ts")) continue;
    try {
      // (what Deneb does with it: only removes the types, so enum, namespace and the like do not work)
      stripTypeScriptTypes(content.toString("utf8"));
    } catch (error) {
      throw new Error(`${path}: ${(error as Error).message}`);
    }
  }
  return { manifest, files };
}

export function checkModuleFolder(folder: string): string[] {
  const { manifest, files } = readModule(folder);
  const lines = [`${manifest.id} ${manifest.version}: ${files.size} files, everything needed is there`];
  if (BUILT_IN_IDS.includes(manifest.id)) lines.push(`But no index takes it: "${manifest.id}" is a module built into Deneb`);
  return lines;
}

// one file to import in the panel (Modules > Import from a file) and to name in deneb.toml
export function pack(folder: string, out: string | undefined): string[] {
  const { manifest, files } = readModule(folder);
  const file = resolve(out ?? `${manifest.id}-${manifest.version}.zip`);
  writeFileSync(file, writeZip(files));
  return [`Packed ${manifest.id} ${manifest.version} (${files.size} files) into ${file}`, `SHA-256 of its content (the panel shows the same): ${contentHash(files)}`];
}

// puts a module into a copy of the index, ready for a pull request
export function publish(folder: string, index: string): string[] {
  const { manifest, files } = readModule(folder);
  if (!existsSync(join(index, "index.json"))) throw new Error(`${index} is not an index (it has no index.json)`);
  const target = join(index, "plugins", manifest.id, manifest.version);
  if (existsSync(target)) throw new Error(`${manifest.id} ${manifest.version} is already there: raise "version" in deneb.module.json`);
  writeFiles(target, files);
  writeFileSync(join(index, "index.json"), buildIndex(index));
  return [
    `Added ${manifest.id} ${manifest.version} to ${index}.`,
    "Next: commit it on a branch of your fork, push, and open a pull request to the main index.",
  ];
}

// --- indexes ---

export function build(index: string): string[] {
  writeFileSync(join(index, "index.json"), buildIndex(index));
  return [`Wrote ${join(index, "index.json")}`];
}

export function check(index: string, publishedFile: string | undefined): string[] {
  const problems = checkIndex(index, publishedFile === undefined ? undefined : readFileSync(publishedFile, "utf8"));
  if (problems.length > 0) throw new Error(`the index has problems:\n  ${problems.join("\n  ")}`);
  return ["The index is correct."];
}

// --- the signatures of a custom index (docs/CUSTOM_INDEX.md) ---

function passphrase(): string {
  const value = process.env.DENEB_KEY_PASSPHRASE;
  if (!value) throw new Error("set DENEB_KEY_PASSPHRASE to the passphrase of the key");
  return value;
}

function days(value: string, maximum: number): string {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > maximum) throw new Error(`--days must be from 1 to ${maximum}`);
  return new Date(Date.now() + number * DAY).toISOString();
}

function wholeNumber(value: string, name: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`${name} must be a whole number from 1`);
  return number;
}

export function keygen(file: string): string[] {
  const { pem, publicKey } = generateKey(passphrase());
  // ("wx": never over another key)
  writeFileSync(file, pem, { mode: 0o600, flag: "wx" });
  return [`Wrote the private key to ${file}. Keep it offline, and never in a repository.`, `Public key:  ${publicKey}`, `Fingerprint: ${fingerprint(publicKey)}`];
}

function readSigned(file: string): Signed {
  return parseSigned(readFileSync(file, "utf8"), file);
}

function writeSigned(file: string, signed: Signed): void {
  writeFileSync(file, `${JSON.stringify(signed, null, 2)}\n`);
}

// the first root key holder writes root.json...
export function createRoot(index: string, keyFile: string, options: { name: string; version: string; days: string; signer: string }): string[] {
  if (!isPublicKey(options.signer)) throw new Error('--signer must be the public key of the signer ("ed25519:...")');
  const key = openKey(readFileSync(keyFile, "utf8"), passphrase());
  if (publicKeyOf(key) === options.signer) throw new Error("the signer must be another key than the root keys");
  const payload = encodePayload({
    type: "root", index: options.name, version: wholeNumber(options.version, "--version"), expires: days(options.days, MAX_ROOT_DAYS), signer: options.signer,
  });
  writeSigned(join(index, "root.json"), { payload, signatures: [signPayload("root", payload, key)] });
  return ["Wrote root.json with one signature. The other root key holders add theirs with: deneb index cosign"];
}

// ...and the others check it and add their signatures
export function cosignRoot(index: string, keyFile: string): string[] {
  const file = join(index, "root.json");
  const signed = readSigned(file);
  const key = openKey(readFileSync(keyFile, "utf8"), passphrase());
  const publicKey = publicKeyOf(key);
  if (signed.signatures.some((signature) => signature.key === publicKey)) throw new Error("this key has already signed root.json");
  signed.signatures.push(signPayload("root", signed.payload, key));
  writeSigned(file, signed);
  return [`Signed: ${JSON.stringify(readPayload(signed, file))}`, `root.json has ${signed.signatures.length} signatures now.`];
}

export function signIndex(index: string, keyFile: string, options: { name: string; serial: string; days: string }): string[] {
  const problems = checkIndex(index);
  if (problems.length > 0) throw new Error(`the index has problems:\n  ${problems.join("\n  ")}`);
  const key = openKey(readFileSync(keyFile, "utf8"), passphrase());
  const root = readPayload(readSigned(join(index, "root.json")), "root.json");
  if (root.index !== options.name) throw new Error(`root.json is for the index "${String(root.index)}"`);
  if (root.signer !== publicKeyOf(key)) throw new Error("root.json names another signer key than this one");
  const expires = days(options.days, MAX_SNAPSHOT_DAYS);
  const payload = encodePayload({
    type: "snapshot", index: options.name, serial: wholeNumber(options.serial, "--serial"), expires, sha256: sha256(readFileSync(join(index, "index.json"))),
  });
  writeSigned(join(index, "snapshot.json"), { payload, signatures: [signPayload("snapshot", payload, key)] });
  return [`Wrote snapshot.json. Sign again before ${expires}, or everybody's Deneb refuses the index.`];
}
