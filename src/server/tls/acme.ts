import { createHash, createPublicKey, sign, type KeyObject } from "node:crypto";
import { isIP } from "node:net";
import { createCsr, keyToPem, newPrivateKey } from "./x509.ts";

// A small ACME client (RFC 8555, IP addresses: RFC 8738) for certificates from Let's Encrypt, proven with HTTP-01:
// Let's Encrypt asks http://<host>/.well-known/acme-challenge/<token> on port 80.
// An IP address gets a "shortlived" certificate (about 6 days; Let's Encrypt gives no other kind for IP addresses), a
// domain the normal one. The certificate manager (manager.ts) renews both long before they end.

type Directory = {
  newNonce: string;
  newAccount: string;
  newOrder: string;
  meta?: { profiles?: Record<string, string>; termsOfService?: string };
};
type Problem = { type?: string; detail?: string; subproblems?: { detail?: string }[] };
type Order = { status: string; authorizations: string[]; finalize: string; certificate?: string; error?: Problem };
type Authorization = { status: string; challenges: { type: string; url: string; token: string; status: string; error?: Problem }[] };
type Answer = { status: number; headers: Headers; text: string };

const REQUEST_TIMEOUT = 30_000;
const POLL_TIMEOUT = 120_000;
const MAX_ANSWER = 1024 * 1024;

// where the answers to the checks are put (the HTTP server reads them)
export type Challenges = Map<string, string>;

function base64url(content: string | Uint8Array): string {
  return Buffer.from(content).toString("base64url");
}

function describe(problem: Problem | undefined): string {
  const details = [problem?.detail, ...(problem?.subproblems ?? []).map((subproblem) => subproblem.detail)];
  return details.filter((detail) => detail).join("; ") || problem?.type || "no reason given";
}

export class AcmeClient {
  private readonly directoryUrl: string;
  private readonly accountKey: KeyObject;
  private readonly jwk: { crv: string; kty: string; x: string; y: string };
  private directory: Directory | undefined;
  private accountUrl: string | undefined;
  private nonce: string | undefined;

  constructor(directoryUrl: string, accountKey: KeyObject) {
    this.directoryUrl = directoryUrl;
    this.accountKey = accountKey;
    const { crv, kty, x, y } = createPublicKey(accountKey).export({ format: "jwk" });
    // (RFC 7638: exactly these members in this order give the thumbprint)
    this.jwk = { crv: crv!, kty: kty!, x: x!, y: y! };
  }

  private async fetch(url: string, init: RequestInit): Promise<Answer> {
    let response: Response;
    try {
      response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT) });
    } catch (error) {
      const cause = (error as { cause?: { message?: string } }).cause?.message;
      throw new Error(`the certificate authority cannot be reached: ${cause ?? (error as Error).message}`);
    }
    const text = await response.text();
    if (text.length > MAX_ANSWER) throw new Error("the certificate authority sent too much data");
    this.nonce = response.headers.get("replay-nonce") ?? this.nonce;
    return { status: response.status, headers: response.headers, text };
  }

  private async getDirectory(): Promise<Directory> {
    if (!this.directory) {
      const answer = await this.fetch(this.directoryUrl, {});
      if (answer.status !== 200) throw new Error(`the certificate authority answered with HTTP ${answer.status}`);
      this.directory = JSON.parse(answer.text) as Directory;
    }
    return this.directory;
  }

  // a signed request; payload undefined: a read (POST-as-GET)
  private async post(url: string, payload: unknown, withJwk = false): Promise<Answer> {
    for (let attempt = 1; ; attempt += 1) {
      if (!this.nonce) await this.fetch((await this.getDirectory()).newNonce, { method: "HEAD" });
      const nonce = this.nonce;
      if (!nonce) throw new Error("the certificate authority gave no nonce");
      this.nonce = undefined; // (each is used once)
      const protectedHeader = base64url(JSON.stringify({
        alg: "ES256", nonce, url, ...(withJwk ? { jwk: this.jwk } : { kid: this.accountUrl }),
      }));
      const body = payload === undefined ? "" : base64url(JSON.stringify(payload));
      const signature = sign("sha256", Buffer.from(`${protectedHeader}.${body}`), { key: this.accountKey, dsaEncoding: "ieee-p1363" });
      const answer = await this.fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/jose+json" },
        body: JSON.stringify({ protected: protectedHeader, payload: body, signature: base64url(signature) }),
      });
      if (answer.status < 400) return answer;
      let problem: Problem | undefined;
      try {
        problem = JSON.parse(answer.text) as Problem;
      } catch {
        // (not a problem document)
      }
      // (the nonce was too old: the answer brought a new one)
      if (problem?.type === "urn:ietf:params:acme:error:badNonce" && attempt < 4) continue;
      throw new Error(`the certificate authority refused (HTTP ${answer.status}): ${describe(problem)}`);
    }
  }

  private async signIn(): Promise<void> {
    if (this.accountUrl) return;
    const { newAccount } = await this.getDirectory();
    // (an account that exists already is returned instead of a new one; no email: Let's Encrypt sends none any more)
    const answer = await this.post(newAccount, { termsOfServiceAgreed: true }, true);
    const url = answer.headers.get("location");
    if (!url) throw new Error("the certificate authority gave no account");
    this.accountUrl = url;
  }

  // asks again until `done` says so
  private async poll<Resource extends { status: string }>(url: string, done: (resource: Resource) => boolean): Promise<Resource> {
    const deadline = Date.now() + POLL_TIMEOUT;
    for (;;) {
      const answer = await this.post(url, undefined);
      const resource = JSON.parse(answer.text) as Resource;
      if (done(resource)) return resource;
      if (Date.now() >= deadline) throw new Error(`the certificate authority did not finish in time (status "${resource.status}")`);
      const wait = Number(answer.headers.get("retry-after"));
      await new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(Number.isFinite(wait) ? wait : 0, 1), 15) * 1000));
    }
  }

  // gets a certificate for one IP address or domain; the HTTP server must serve `challenges` meanwhile
  async issue(host: string, challenges: Challenges): Promise<{ certificate: string; key: string }> {
    const directory = await this.getDirectory();
    const ip = isIP(host) !== 0;
    const request: Record<string, unknown> = { identifiers: [{ type: ip ? "ip" : "dns", value: host }] };
    if (ip) {
      // (the value is only a description, which may be empty)
      if (directory.meta?.profiles?.shortlived === undefined) {
        throw new Error('this certificate authority has no "shortlived" profile, which an IP address needs');
      }
      request.profile = "shortlived";
    }
    await this.signIn();
    const created = await this.post(directory.newOrder, request);
    const orderUrl = created.headers.get("location");
    if (!orderUrl) throw new Error("the certificate authority gave no order");
    let order = JSON.parse(created.text) as Order;

    for (const url of order.authorizations) await this.authorize(url, challenges);
    order = await this.poll<Order>(orderUrl, ({ status }) => status !== "pending");

    const key = newPrivateKey();
    if (order.status === "ready") {
      await this.post(order.finalize, { csr: base64url(createCsr([host], key)) });
      order = await this.poll<Order>(orderUrl, ({ status }) => status !== "processing" && status !== "ready");
    }
    if (order.status !== "valid" || !order.certificate) {
      throw new Error(`the certificate authority gave no certificate (status "${order.status}"): ${describe(order.error)}`);
    }
    const certificate = await this.post(order.certificate, undefined);
    return { certificate: certificate.text, key: keyToPem(key) };
  }

  private async authorize(url: string, challenges: Challenges): Promise<void> {
    const authorization = JSON.parse((await this.post(url, undefined)).text) as Authorization;
    if (authorization.status === "valid") return; // (proven a short while ago)
    const challenge = authorization.challenges.find(({ type }) => type === "http-01");
    if (!challenge || !/^[A-Za-z0-9_-]{1,200}$/.test(challenge.token)) throw new Error("the certificate authority offers no HTTP-01 check");
    const thumbprint = createHash("sha256").update(JSON.stringify(this.jwk)).digest("base64url");
    challenges.set(challenge.token, `${challenge.token}.${thumbprint}`);
    try {
      await this.post(challenge.url, {});
      const result = await this.poll<Authorization>(url, ({ status }) => status !== "pending");
      if (result.status !== "valid") {
        const failed = result.challenges.find(({ type }) => type === "http-01");
        throw new Error(`the check failed: ${describe(failed?.error)}`);
      }
    } finally {
      challenges.delete(challenge.token);
    }
  }
}
