import { resolve } from "node:path";
import { addressList } from "./http.ts";

// How Deneb runs (environment variables, see .env.example). Everything else is set in the panel.

export type Options = {
  dataDir: string;
  // tls: Deneb answers HTTPS itself and looks after its certificates. proxy: plain HTTP behind a reverse proxy on the
  // same machine (Caddy, nginx), or on this computer only
  mode: "tls" | "proxy";
  host: string;
  httpsPort: number;
  publicPort: number | undefined; // the HTTPS port people use, when it is another one (Docker, port forwarding)
  // tls: redirects to HTTPS and answers the certificate checks (they always come to port 80 of the address);
  // proxy: the port Deneb answers on
  httpPort: number;
  // false: the HTTP port is open only while a certificate is being checked (another program needs port 80 too)
  httpAlways: boolean;
  // true: the panel, its API and AI agents only work from allowedIps (game servers always work; they have their keys)
  onlyAllowedIps: boolean;
  allowedIps: string[];
  addresses: string[]; // the first addresses to get certificates for (used once, on the first start)
  acmeDirectory: string;
  masterKey: string | undefined;
  syncSeconds: number; // how often game servers call
};

export const LETS_ENCRYPT = "https://acme-v02.api.letsencrypt.org/directory";

type Environment = Record<string, string | undefined>;

function wholeNumber(environment: Environment, name: string, fallback: number, minimum: number, maximum: number): number {
  const raw = environment[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be a whole number from ${minimum} to ${maximum}`);
  }
  return value;
}

function flag(environment: Environment, name: string, fallback: boolean): boolean {
  const raw = environment[name]?.trim();
  if (!raw) return fallback;
  if (raw !== "0" && raw !== "1") throw new Error(`${name} must be 0 or 1`);
  return raw === "1";
}

function list(environment: Environment, name: string): string[] {
  return (environment[name] ?? "").split(",").map((entry) => entry.trim()).filter((entry) => entry !== "");
}

// local: for this computer only (npm run local), whatever the settings say about the mode and the network interface
export function readOptions(environment: Environment, local = false): Options {
  const mode = local ? "proxy" : environment.DENEB_MODE?.trim() || "tls";
  if (mode !== "tls" && mode !== "proxy") throw new Error("DENEB_MODE must be tls or proxy");
  const acmeDirectory = environment.DENEB_ACME_DIRECTORY?.trim() || LETS_ENCRYPT;
  if (!/^https:\/\/\S+$/.test(acmeDirectory)) throw new Error("DENEB_ACME_DIRECTORY must start with https://");
  const onlyAllowedIps = flag(environment, "DENEB_ONLY_ALLOWED_IPS", false);
  const allowedIps = list(environment, "DENEB_ALLOWED_IPS");
  if (onlyAllowedIps) {
    // (never open to everybody because of a mistake, and never closed to everybody without saying so)
    if (allowedIps.length === 0) throw new Error("DENEB_ONLY_ALLOWED_IPS is 1, but DENEB_ALLOWED_IPS is empty: nobody could open the panel");
    try {
      addressList(allowedIps);
    } catch (error) {
      throw new Error(`DENEB_ALLOWED_IPS: ${(error as Error).message}`);
    }
  }
  return {
    onlyAllowedIps,
    allowedIps,
    dataDir: resolve(environment.DENEB_DATA?.trim() || "data"),
    mode,
    // (behind a proxy only this machine may connect, unless DENEB_HOST says otherwise)
    host: (local ? undefined : environment.DENEB_HOST?.trim()) || (mode === "proxy" ? "127.0.0.1" : "0.0.0.0"),
    httpsPort: wholeNumber(environment, "DENEB_HTTPS_PORT", 8443, 1, 65_535),
    publicPort: environment.DENEB_PUBLIC_PORT?.trim() ? wholeNumber(environment, "DENEB_PUBLIC_PORT", 443, 1, 65_535) : undefined,
    httpPort: wholeNumber(environment, "DENEB_HTTP_PORT", 8080, 1, 65_535),
    httpAlways: flag(environment, "DENEB_HTTP_ALWAYS", true),
    addresses: list(environment, "DENEB_ADDRESSES"),
    acmeDirectory,
    masterKey: environment.DENEB_MASTER_KEY?.trim() || undefined,
    syncSeconds: wholeNumber(environment, "DENEB_SYNC_SECONDS", 10, 2, 120),
  };
}
