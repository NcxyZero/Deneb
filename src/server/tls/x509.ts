import { X509Certificate, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { isIP, isIPv4 } from "node:net";
import type { CertificateInfo } from "../../api.ts";

// The little bit of X.509 that Node cannot write itself: certificate requests (CSR) and self-signed certificates,
// for an IP address or a domain (always as a subject alternative name; an IP address must never be in the subject)

// --- DER ---

function der(tag: number, ...contents: Uint8Array[]): Buffer {
  const content = Buffer.concat(contents);
  let length: Buffer;
  if (content.length < 128) length = Buffer.from([content.length]);
  else {
    const bytes: number[] = [];
    for (let rest = content.length; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
    length = Buffer.from([0x80 | bytes.length, ...bytes]);
  }
  return Buffer.concat([Buffer.from([tag]), length, content]);
}

const sequence = (...contents: Uint8Array[]): Buffer => der(0x30, ...contents);
const set = (...contents: Uint8Array[]): Buffer => der(0x31, ...contents);
const octets = (content: Uint8Array): Buffer => der(0x04, content);
const bits = (content: Uint8Array): Buffer => der(0x03, Buffer.from([0]), content);
const TRUE = der(0x01, Buffer.from([0xff]));

function integer(value: Uint8Array): Buffer {
  // (a first bit of 1 would make it negative)
  return der(0x02, value[0]! >= 0x80 ? Buffer.concat([Buffer.from([0]), value]) : value);
}

function oid(text: string): Buffer {
  const [first, second, ...rest] = text.split(".").map(Number) as [number, number, ...number[]];
  const bytes = [first * 40 + second];
  for (const part of rest) {
    const digits = [part & 0x7f];
    for (let value = Math.floor(part / 128); value > 0; value = Math.floor(value / 128)) digits.unshift((value & 0x7f) | 0x80);
    bytes.push(...digits);
  }
  return der(0x06, Buffer.from(bytes));
}

function utcTime(date: Date): Buffer {
  // YYMMDDHHMMSSZ
  return der(0x17, Buffer.from(`${date.toISOString().replace(/[-:T]/g, "").slice(2, 14)}Z`, "ascii"));
}

const ECDSA_SHA256 = sequence(oid("1.2.840.10045.4.3.2"));
const COMMON_NAME = "2.5.4.3";
const EXTENSION_REQUEST = "1.2.840.113549.1.9.14";
const ALT_NAME = "2.5.29.17";
const BASIC_CONSTRAINTS = "2.5.29.19";
const SERVER_AUTH = "1.3.6.1.5.5.7.3.1";
const EXTENDED_KEY_USAGE = "2.5.29.37";

// --- addresses ---

export function ipBytes(address: string): Buffer {
  if (isIPv4(address)) return Buffer.from(address.split(".").map(Number));
  // the normal form has no IPv4 part: at most one "::" among groups of hex digits
  const [left = "", right] = normalizeHost(address).split("::");
  const groups = (text: string): string[] => (text === "" ? [] : text.split(":"));
  const before = groups(left);
  const after = groups(right ?? "");
  const all = right === undefined ? before : [...before, ...Array<string>(8 - before.length - after.length).fill("0"), ...after];
  return Buffer.from(all.map((group) => group.padStart(4, "0")).join(""), "hex");
}

// the one way to write a host: lower case, IPv6 in its short form without brackets
export function normalizeHost(host: string): string {
  const text = host.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return isIP(text) === 6 ? new URL(`http://[${text}]/`).hostname.slice(1, -1) : text;
}

function altName(host: string): Buffer {
  // [7] iPAddress, [2] dNSName
  return isIP(host) ? der(0x87, ipBytes(host)) : der(0x82, Buffer.from(host, "ascii"));
}

function altNameExtension(hosts: readonly string[], critical: boolean): Buffer {
  return sequence(oid(ALT_NAME), ...(critical ? [TRUE] : []), octets(sequence(...hosts.map(altName))));
}

// --- keys, requests, certificates ---

export function newPrivateKey(): KeyObject {
  return generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
}

export function keyToPem(key: KeyObject): string {
  return key.export({ format: "pem", type: "pkcs8" }) as string;
}

function publicKeyDer(key: KeyObject): Buffer {
  return createPublicKey(key).export({ format: "der", type: "spki" });
}

export function createCsr(hosts: readonly string[], key: KeyObject): Buffer {
  const info = sequence(
    integer(Buffer.from([0])),
    sequence(), // no subject
    publicKeyDer(key),
    der(0xa0, sequence(oid(EXTENSION_REQUEST), set(sequence(altNameExtension(hosts, false))))),
  );
  return sequence(info, ECDSA_SHA256, bits(sign("sha256", info, key)));
}

export function createSelfSigned(hosts: readonly string[], days: number, now = Date.now()): { certificate: string; key: string } {
  const key = newPrivateKey();
  const name = sequence(set(sequence(oid(COMMON_NAME), der(0x0c, Buffer.from("Deneb (self-signed)", "utf8")))));
  const serial = randomBytes(16);
  serial[0] = (serial[0]! & 0x7f) | 0x40;
  const body = sequence(
    der(0xa0, integer(Buffer.from([2]))), // version 3
    integer(serial),
    ECDSA_SHA256,
    name,
    sequence(utcTime(new Date(now - 3_600_000)), utcTime(new Date(now + days * 86_400_000))),
    name,
    publicKeyDer(key),
    der(0xa3, sequence(
      sequence(oid(BASIC_CONSTRAINTS), TRUE, octets(sequence())),
      sequence(oid(EXTENDED_KEY_USAGE), octets(sequence(oid(SERVER_AUTH)))),
      altNameExtension(hosts, false),
    )),
  );
  const certificate = sequence(body, ECDSA_SHA256, bits(sign("sha256", body, key)));
  const lines = certificate.toString("base64").match(/.{1,64}/g)!.join("\n");
  return { certificate: `-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----\n`, key: keyToPem(key) };
}

export function certificateInfo(pem: string): CertificateInfo {
  const certificate = new X509Certificate(pem);
  const issuer = /^O=(.+)$/m.exec(certificate.issuer)?.[1] ?? /^CN=(.+)$/m.exec(certificate.issuer)?.[1] ?? certificate.issuer;
  return {
    validFrom: Date.parse(certificate.validFrom),
    validTo: Date.parse(certificate.validTo),
    issuer,
    names: (certificate.subjectAltName ?? "").replace(/(?:DNS|IP Address):/g, ""),
  };
}

// the certificate (a chain in PEM, its own certificate first) and the key fit together and are for this host
export function checkCertificate(host: string, pem: string, keyPem: string, now = Date.now()): CertificateInfo {
  let certificate: X509Certificate;
  let key: KeyObject;
  try {
    certificate = new X509Certificate(pem);
  } catch {
    throw new Error("the certificate is not in PEM format");
  }
  try {
    key = createPrivateKey(keyPem);
  } catch {
    throw new Error("the private key is not in PEM format (or it has a passphrase)");
  }
  if (!certificate.checkPrivateKey(key)) throw new Error("the private key does not belong to the certificate");
  const matches = isIP(host) ? certificate.checkIP(host) : certificate.checkHost(host, { subject: "never" });
  if (matches === undefined) throw new Error(`the certificate is not for ${host}`);
  const info = certificateInfo(pem);
  if (info.validTo <= now) throw new Error("the certificate has expired");
  return info;
}
