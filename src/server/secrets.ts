import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Everything secret in the database (game keys, certificate keys) is encrypted with AES-256-GCM under the master key,
// which is not in the database: data/master.key, or DENEB_MASTER_KEY. A stolen database or backup alone shows no key.

const MASTER_BYTES = 32;

export function loadMasterKey(dataDir: string, fromEnvironment: string | undefined): Buffer {
  if (fromEnvironment !== undefined) {
    const key = Buffer.from(fromEnvironment, "base64");
    if (key.length !== MASTER_BYTES) throw new Error("DENEB_MASTER_KEY must be 32 bytes as base64 (openssl rand -base64 32)");
    return key;
  }
  const path = join(dataDir, "master.key");
  if (!existsSync(path)) {
    // (a new key next to an existing database would make every stored secret unreadable)
    if (existsSync(join(dataDir, "deneb.sqlite"))) {
      throw new Error(`${path} is missing but the database exists: put the master key back (from its backup)`);
    }
    mkdirSync(dataDir, { recursive: true });
    // "wx": never overwrites a key
    writeFileSync(path, `${randomBytes(MASTER_BYTES).toString("base64")}\n`, { mode: 0o600, flag: "wx" });
  }
  const key = Buffer.from(readFileSync(path, "utf8").trim(), "base64");
  if (key.length !== MASTER_BYTES) throw new Error(`${path} is damaged: it must hold 32 bytes as base64`);
  return key;
}

export class Secrets {
  private readonly sealingKey: Buffer;
  private readonly digestKey: Buffer;

  constructor(masterKey: Buffer) {
    const derive = (purpose: string): Buffer => Buffer.from(hkdfSync("sha256", masterKey, "deneb", purpose, 32));
    this.sealingKey = derive("sealing");
    this.digestKey = derive("digests");
  }

  // context: what the secret belongs to ("key:<id>"); it opens only with the same one, so encrypted values cannot be
  // swapped between rows
  seal(secret: string, context: string): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.sealingKey, nonce);
    cipher.setAAD(Buffer.from(context, "utf8"));
    const encrypted = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
    return `v1.${Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString("base64url")}`;
  }

  open(sealed: string, context: string): string {
    if (!sealed.startsWith("v1.")) throw new Error("unknown format of an encrypted value");
    const bytes = Buffer.from(sealed.slice(3), "base64url");
    const decipher = createDecipheriv("aes-256-gcm", this.sealingKey, bytes.subarray(0, 12), { authTagLength: 16 });
    decipher.setAAD(Buffer.from(context, "utf8"));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
  }

  // how a token is found in the database without storing it: useless without the master key
  digest(token: string): string {
    return createHmac("sha256", this.digestKey).update(token).digest("hex");
  }
}

// 64 random bytes (512 bits) as text
export function newToken(prefix: string): string {
  return `${prefix}${randomBytes(64).toString("base64url")}`;
}

export function newId(): string {
  return randomBytes(8).toString("hex");
}

export function sameText(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

// scrypt with about 32 MB of memory per try
const SCRYPT = { N: 32_768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };

function derivePassword(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize("NFKC"), salt, 32, SCRYPT, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `scrypt1.${salt.toString("base64url")}.${(await derivePassword(password, salt)).toString("base64url")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [version, salt, hash] = stored.split(".");
  if (version !== "scrypt1" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64url");
  const derived = await derivePassword(password, Buffer.from(salt, "base64url"));
  return expected.length === derived.length && timingSafeEqual(expected, derived);
}
