import { createPrivateKey } from "node:crypto";
import { BlockList, isIP, isIPv4 } from "node:net";
import { createSecureContext, type SecureContext, type SecureContextOptions } from "node:tls";
import type { AddressInfo, CertificateInfo, CertificateSource } from "../../api.ts";
import { ClientError, messageOf } from "../errors.ts";
import type { Store } from "../store.ts";
import { AcmeClient, type Challenges } from "./acme.ts";
import {
  certificateInfo, checkCertificate, createSelfSigned, keyToPem, newPrivateKey, normalizeHost,
} from "./x509.ts";

// The certificates of Deneb's addresses. There can be several at once: a move from the IP address to a domain adds the
// domain first, the games switch over, then the IP address goes, with nothing interrupted in between.
//
//   acme         from Let's Encrypt, renewed by itself (IP addresses and domains)
//   custom       your own certificate and key (renewed by you)
//   self-signed  made here; only the stand-in until there is a real one (browsers warn, Roblox refuses it)
//
// Clients that call a domain name it (SNI) and get its certificate; clients that call an IP address name nothing and
// get the default one, which is the first IP address's. New certificates are used at once, without a restart, and a
// failed renewal never takes the current one away.

type Row = {
  host: string;
  source: CertificateSource;
  certificate: string | null;
  sealed_key: string | null;
  created_at: number;
  failures: number;
  retry_at: number;
  error: string | null;
};

const CHECK_MS = 60_000;
const SELF_SIGNED = "self-signed"; // (its row's host: no real host is called this)
const SELF_SIGNED_DAYS = 90;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// after a failure; Let's Encrypt allows 5 failed checks per host and hour
const RETRY_MS = [5 * 60_000, 30 * 60_000, HOUR, 3 * HOUR, 6 * HOUR];

// what Let's Encrypt can never reach
const notPublic = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) notPublic.addSubnet(network, prefix, "ipv4");

function isPublicIp(address: string): boolean {
  if (isIPv4(address)) return !notPublic.check(address, "ipv4");
  return /^[23]/.test(address) && !address.startsWith("2001:db8:"); // (2000::/3, without the documentation range)
}

// short certificates (an IP address: about 6 days) are renewed after half of their time, others after two thirds
export function renewalTime({ validFrom, validTo }: CertificateInfo): number {
  const lifetime = validTo - validFrom;
  return Math.floor(validFrom + (lifetime < 10 * DAY ? lifetime / 2 : (lifetime * 2) / 3));
}

// what the panel or DENEB_ADDRESSES may ask for
export function checkHost(input: unknown, source: "acme" | "custom"): string {
  if (typeof input !== "string" || input.length > 260) throw new ClientError(400, "invalid_host", "Enter an IP address or a domain");
  const host = normalizeHost(input);
  if (isIP(host)) {
    if (source === "acme" && !isPublicIp(host)) {
      throw new ClientError(400, "private_address", `${host} is not a public address: Let's Encrypt cannot check it`);
    }
    return host;
  }
  const isDomain = host.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(host);
  if (!isDomain) throw new ClientError(400, "invalid_host", "Enter an IP address (1.2.3.4) or a domain (deneb.example.com), without https:// or a port");
  return host;
}

export class CertificateManager {
  readonly challenges: Challenges = new Map();
  // called around every check by the authority, so that the HTTP port can be opened just for it
  onCheck: { open(): Promise<void>; close(): Promise<void> } = { open: async () => undefined, close: async () => undefined };
  // the default certificate changed (the HTTPS server needs it apart from SNI)
  onDefaultChanged: (options: SecureContextOptions) => void = () => undefined;

  private readonly store: Store;
  private readonly directoryUrl: string;
  private readonly contexts = new Map<string, SecureContext>();
  private client: AcmeClient | undefined;
  private timer: NodeJS.Timeout | undefined;
  private working: Promise<void> | undefined;
  private again = false;
  private stopped = false;

  constructor(store: Store, directoryUrl: string) {
    this.store = store;
    this.directoryUrl = directoryUrl;
  }

  private rows(): Row[] {
    return this.store.db.all<Row>("SELECT * FROM certificates WHERE source <> 'self-signed' ORDER BY created_at, host");
  }

  private row(host: string): Row | undefined {
    return this.store.db.get<Row>("SELECT * FROM certificates WHERE host = ?", host);
  }

  private keyOf(row: Row): string {
    return this.store.secrets.open(row.sealed_key!, `certificate:${row.host}`);
  }

  private save(host: string, certificate: string, key: string): void {
    this.store.db.run("UPDATE certificates SET certificate = ?, sealed_key = ?, failures = 0, retry_at = 0, error = NULL WHERE host = ?",
      certificate, this.store.secrets.seal(key, `certificate:${host}`), host);
  }

  // prepares what the HTTPS server needs at its start; `addresses` count only while nothing is set up
  prepare(addresses: readonly string[]): SecureContextOptions {
    if (addresses.length > 0 && this.store.setting("addresses-seeded") === undefined) {
      for (const address of addresses) this.insert(checkHost(address, "acme"), "acme");
      this.store.setSetting("addresses-seeded", "1");
    }
    return this.refreshContexts();
  }

  start(): void {
    this.timer = setInterval(() => this.check(), CHECK_MS);
    this.timer.unref();
    this.check();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
  }

  contextFor(serverName: string): SecureContext | undefined {
    return this.contexts.get(normalizeHost(serverName));
  }

  // --- the panel ---

  list(): AddressInfo[] {
    const now = Date.now();
    return this.rows().map((row) => {
      const certificate = row.certificate === null ? null : certificateInfo(row.certificate);
      let status: AddressInfo["status"] = row.error === null ? "waiting" : "failing";
      if (certificate) status = certificate.validTo <= now ? "expired" : "active";
      return {
        host: row.host,
        source: row.source,
        status,
        certificate,
        renewAt: certificate && row.source === "acme" ? renewalTime(certificate) : null,
        error: row.error,
        retryAt: row.error !== null && row.retry_at > now ? row.retry_at : null,
      };
    });
  }

  private insert(host: string, source: "acme" | "custom"): void {
    this.store.db.run("INSERT INTO certificates (host, source, created_at) VALUES (?, ?, ?) ON CONFLICT (host) DO NOTHING", host, source, Date.now());
  }

  addAutomatic(input: unknown): string {
    const host = checkHost(input, "acme");
    if (this.row(host)) throw new ClientError(409, "host_exists", `${host} is already in the list`);
    this.insert(host, "acme");
    this.check();
    return host;
  }

  // adds or replaces your own certificate
  addCustom(input: unknown, certificate: unknown, key: unknown): string {
    const host = checkHost(input, "custom");
    if (typeof certificate !== "string" || typeof key !== "string") throw new ClientError(400, "invalid_certificate", "A certificate and its key are needed");
    try {
      checkCertificate(host, certificate, key);
      createSecureContext({ cert: certificate, key });
    } catch (error) {
      throw new ClientError(400, "invalid_certificate", messageOf(error));
    }
    if (this.row(host)?.source === "acme") throw new ClientError(409, "host_exists", `${host} has an automatic certificate: remove it first`);
    this.store.db.transaction(() => {
      this.insert(host, "custom");
      this.save(host, certificate, key);
    });
    this.refreshContexts();
    return host;
  }

  remove(input: string): void {
    const host = normalizeHost(input);
    if (host === SELF_SIGNED || this.store.db.run("DELETE FROM certificates WHERE host = ?", host) === 0) {
      throw new ClientError(404, "unknown_host", `${host} is not in the list`);
    }
    this.refreshContexts();
  }

  // tries again now (after the port or the DNS was fixed), or renews early
  renew(input: string): void {
    const host = normalizeHost(input);
    const row = this.row(host);
    if (row?.source !== "acme") throw new ClientError(404, "unknown_host", `${host} has no automatic certificate`);
    this.store.db.run("UPDATE certificates SET retry_at = 1 WHERE host = ?", host);
    this.check();
  }

  // --- the work ---

  private refreshContexts(): SecureContextOptions {
    this.contexts.clear();
    let chosen: SecureContextOptions | undefined;
    let chosenIsIp = false;
    for (const row of this.rows()) {
      if (row.certificate === null || row.sealed_key === null) continue;
      try {
        const options: SecureContextOptions = { cert: row.certificate, key: this.keyOf(row), minVersion: "TLSv1.2" };
        this.contexts.set(row.host, createSecureContext(options));
        const ip = isIP(row.host) !== 0;
        if (!chosen || (ip && !chosenIsIp)) {
          chosen = options;
          chosenIsIp = ip;
        }
      } catch (error) {
        console.error(`The certificate of ${row.host} cannot be used:`, messageOf(error));
      }
    }
    chosen ??= this.selfSigned();
    this.onDefaultChanged(chosen);
    return chosen;
  }

  private selfSigned(): SecureContextOptions {
    const row = this.row(SELF_SIGNED);
    if (row?.certificate && certificateInfo(row.certificate).validTo - Date.now() > 30 * DAY) {
      return { cert: row.certificate, key: this.keyOf(row), minVersion: "TLSv1.2" };
    }
    const made = createSelfSigned(["localhost", "127.0.0.1", "::1"], SELF_SIGNED_DAYS);
    this.store.db.run("INSERT INTO certificates (host, source, created_at) VALUES (?, 'self-signed', ?) ON CONFLICT (host) DO NOTHING", SELF_SIGNED, Date.now());
    this.save(SELF_SIGNED, made.certificate, made.key);
    return { cert: made.certificate, key: made.key, minVersion: "TLSv1.2" };
  }

  // looks for certificates to get or renew; one round at a time
  private check(): void {
    if (this.stopped) return;
    if (this.working) {
      this.again = true;
      return;
    }
    this.working = this.work()
      .catch((error: unknown) => console.error("Checking the certificates failed:", error))
      .finally(() => {
        this.working = undefined;
        if (this.again) {
          this.again = false;
          this.check();
        }
      });
  }

  private async work(): Promise<void> {
    if (this.contexts.size === 0) this.refreshContexts(); // (a new self-signed one when it gets old)
    for (const { host } of this.rows()) {
      if (this.stopped) return;
      const row = this.row(host); // (it may have changed while another one was made)
      if (row?.source === "acme" && this.isDue(row)) await this.issue(row);
    }
  }

  private isDue(row: Row): boolean {
    const now = Date.now();
    if (row.retry_at === 1) return true; // (asked for in the panel)
    if (row.retry_at > now) return false;
    return row.certificate === null || renewalTime(certificateInfo(row.certificate)) <= now;
  }

  private async issue(row: Row): Promise<void> {
    const { host } = row;
    console.log(`Getting a certificate for ${host}`);
    try {
      this.client ??= new AcmeClient(this.directoryUrl, this.accountKey());
      await this.onCheck.open();
      let made: { certificate: string; key: string };
      try {
        made = await this.client.issue(host, this.challenges);
      } finally {
        await this.onCheck.close();
      }
      const info = checkCertificate(host, made.certificate, made.key);
      this.save(host, made.certificate, made.key);
      this.refreshContexts();
      console.log(`The certificate for ${host} is valid until ${new Date(info.validTo).toISOString()}`);
    } catch (error) {
      const failures = row.failures + 1;
      const wait = RETRY_MS[Math.min(failures, RETRY_MS.length) - 1]!;
      this.store.db.run("UPDATE certificates SET failures = ?, retry_at = ?, error = ? WHERE host = ?",
        failures, Date.now() + wait, messageOf(error).slice(0, 1_000), host);
      console.error(`No certificate for ${host} (next try in ${wait / 60_000} min): ${messageOf(error)}`);
    }
  }

  // the key of the account at the certificate authority (made once)
  private accountKey(): ReturnType<typeof newPrivateKey> {
    const sealed = this.store.setting("acme-account");
    if (sealed !== undefined) return createPrivateKey(this.store.secrets.open(sealed, "acme-account"));
    const key = newPrivateKey();
    this.store.setSetting("acme-account", this.store.secrets.seal(keyToPem(key), "acme-account"));
    return key;
  }
}
