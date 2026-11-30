import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { tempFolder } from "./helper.ts";

// A small certificate authority with the rules of RFC 8555 and RFC 8738 that matter for a client: every nonce counts
// once, every signature and URL is checked, HTTP-01 is really asked for, an IP address needs the shortlived profile,
// and OpenSSL reads the certificate request and signs the certificate.

type JsonWebKey = { crv?: string; kty?: string; x?: string; y?: string };
type Order = {
  host: string; type: string; profile: string | undefined; status: string; token: string; authorization: string; certificate?: string; error?: object;
};

const openssl = (args: string[], cwd: string): string => execFileSync("openssl", args, { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });

export class AcmeServer {
  readonly folder = tempFolder();
  readonly orders: Order[] = [];
  readonly accounts = new Map<string, JsonWebKey>(); // by URL
  readonly problems: string[] = []; // what a client did wrong
  readonly requested: string[] = []; // the checked hosts
  challengePort = 0;
  days = 6;
  failNonces = 0; // so many requests are refused as "badNonce" although they are right
  offline = false;
  private readonly nonces = new Set<string>();
  private server!: Server;
  private base = "";

  get directory(): string {
    return `${this.base}/directory`;
  }

  async start(): Promise<this> {
    openssl(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.pem",
      "-days", "30", "-subj", "/O=Test CA"], this.folder);
    this.server = createServer((request, response) => {
      this.handle(request, response).catch((error: unknown) => this.refuse(response, 500, "serverInternal", String(error)));
    });
    await new Promise<void>((resolve) => {
      this.server.listen(0, "127.0.0.1", resolve);
    });
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  stop(): void {
    this.server.close();
    this.server.closeAllConnections();
  }

  private nonce(): string {
    const nonce = randomBytes(12).toString("base64url");
    this.nonces.add(nonce);
    return nonce;
  }

  private send(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    response.writeHead(status, { "Replay-Nonce": this.nonce(), "Content-Type": "application/json", ...headers });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  }

  private refuse(response: ServerResponse, status: number, type: string, detail: string): void {
    if (type !== "badNonce") this.problems.push(`${type}: ${detail}`);
    this.send(response, status, { type: `urn:ietf:params:acme:error:${type}`, detail }, { "Content-Type": "application/problem+json" });
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (this.offline) {
      request.socket.destroy();
      return;
    }
    const path = request.url!;
    if (path === "/directory") {
      this.send(response, 200, {
        newNonce: `${this.base}/nonce`, newAccount: `${this.base}/account`, newOrder: `${this.base}/order`,
        meta: { profiles: { classic: "", shortlived: "" } },
      });
      return;
    }
    if (path === "/nonce") {
      this.send(response, 200, "");
      return;
    }

    let text = "";
    for await (const chunk of request) text += chunk;
    const jws = JSON.parse(text) as { protected: string; payload: string; signature: string };
    const header = JSON.parse(Buffer.from(jws.protected, "base64url").toString()) as { alg: string; nonce: string; url: string; jwk?: JsonWebKey; kid?: string };
    if (request.method !== "POST" || request.headers["content-type"] !== "application/jose+json") return this.refuse(response, 400, "malformed", "not a JWS request");
    if (header.url !== `${this.base}${path}`) return this.refuse(response, 400, "unauthorized", `wrong url ${header.url}`);
    if (!this.nonces.delete(header.nonce)) return this.refuse(response, 400, "malformed", "a nonce was used twice or is unknown");
    if (this.failNonces > 0) {
      this.failNonces -= 1;
      return this.refuse(response, 400, "badNonce", "try again");
    }
    const jwk = path === "/account" ? header.jwk : this.accounts.get(header.kid ?? "");
    if (!jwk || (path === "/account") === (header.kid !== undefined)) return this.refuse(response, 400, "accountDoesNotExist", "unknown account");
    const valid = header.alg === "ES256" && verify("sha256", Buffer.from(`${jws.protected}.${jws.payload}`),
      { key: createPublicKey({ key: jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(jws.signature, "base64url"));
    if (!valid) return this.refuse(response, 400, "badSignatureAlgorithm", "wrong signature");
    const payload = jws.payload === "" ? undefined : JSON.parse(Buffer.from(jws.payload, "base64url").toString()) as Record<string, any>;

    if (path === "/account") {
      if (payload?.termsOfServiceAgreed !== true) return this.refuse(response, 403, "userActionRequired", "the terms");
      const known = [...this.accounts].find(([, key]) => key.x === jwk.x);
      const url = known?.[0] ?? `${this.base}/accounts/${this.accounts.size + 1}`;
      this.accounts.set(url, jwk);
      return this.send(response, known ? 200 : 201, { status: "valid" }, { Location: url });
    }
    if (path === "/order") {
      const { type, value } = payload!.identifiers[0];
      if (type === "ip" && payload!.profile !== "shortlived") return this.refuse(response, 400, "rejectedIdentifier", "an IP address needs the shortlived profile");
      const order: Order = { host: value, type, profile: payload!.profile, status: "pending", token: randomBytes(16).toString("base64url"), authorization: "pending" };
      this.orders.push(order);
      return this.sendOrder(response, order, 201);
    }
    const [, kind, number] = /^\/(\w+)\/(\d+)$/.exec(path) ?? [];
    const order = this.orders[Number(number)];
    if (!order) return this.refuse(response, 404, "malformed", path);
    switch (kind) {
      case "orders":
        if (payload !== undefined) return this.refuse(response, 400, "malformed", "a read must be empty");
        if (order.status === "processing") {
          // (the second question gets the answer)
          this.sendOrder(response, order);
          order.status = "valid";
          return;
        }
        return this.sendOrder(response, order);
      case "authorizations":
        return this.send(response, 200, {
          status: order.authorization,
          challenges: [
            { type: "tls-alpn-01", url: `${this.base}/other/${number}`, token: "x", status: "pending" },
            { type: "http-01", url: `${this.base}/challenges/${number}`, token: order.token, status: order.authorization, error: order.error },
          ],
        });
      case "challenges":
        this.send(response, 200, { status: "processing" });
        return void this.checkHttp(order, jwk);
      case "finalize":
        return this.finalize(response, order, Buffer.from(payload!.csr, "base64url"));
      case "certificates":
        return this.send(response, 200, order.certificate!, { "Content-Type": "application/pem-certificate-chain" });
      default:
        return this.refuse(response, 404, "malformed", path);
    }
  }

  private sendOrder(response: ServerResponse, order: Order, status = 200): void {
    const number = this.orders.indexOf(order);
    this.send(response, status, {
      status: order.status, error: order.error, authorizations: [`${this.base}/authorizations/${number}`], finalize: `${this.base}/finalize/${number}`,
      ...(order.status === "valid" ? { certificate: `${this.base}/certificates/${number}` } : {}),
    }, { Location: `${this.base}/orders/${number}`, "Retry-After": "0" });
  }

  // (every host of the tests is this computer)
  private async checkHttp(order: Order, jwk: JsonWebKey): Promise<void> {
    this.requested.push(order.host);
    const thumbprint = createHash("sha256").update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest("base64url");
    let answer = "";
    try {
      answer = await (await fetch(`http://127.0.0.1:${this.challengePort}/.well-known/acme-challenge/${order.token}`)).text();
    } catch {
      // (nothing answers)
    }
    if (answer.trim() === `${order.token}.${thumbprint}`) {
      order.authorization = "valid";
      order.status = "ready";
    } else {
      order.error = { type: "urn:ietf:params:acme:error:connection", detail: `${order.host}: Connection refused` };
      order.authorization = "invalid";
      order.status = "invalid";
    }
  }

  private finalize(response: ServerResponse, order: Order, csr: Buffer): void {
    if (order.status !== "ready") return this.refuse(response, 403, "orderNotReady", order.status);
    writeFileSync(join(this.folder, "request.der"), csr);
    const text = openssl(["req", "-inform", "DER", "-in", "request.der", "-noout", "-verify", "-text"], this.folder);
    const name = order.type === "ip" ? `IP Address:${order.host}` : `DNS:${order.host}`;
    const names = /Subject Alternative Name:\s*\n\s*(.+)/.exec(text)?.[1]?.trim();
    if (names !== name) return this.refuse(response, 400, "badCSR", `the request is for ${names}, not ${name}`);
    if (/Subject:.*CN\s*=/.test(text)) return this.refuse(response, 400, "badCSR", "a common name");
    writeFileSync(join(this.folder, "extensions.txt"), `subjectAltName=${order.type === "ip" ? "IP" : "DNS"}:${order.host}\nextendedKeyUsage=serverAuth\n`);
    openssl(["x509", "-req", "-inform", "DER", "-in", "request.der", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
      "-days", String(this.days), "-extfile", "extensions.txt", "-out", "certificate.pem"], this.folder);
    order.certificate = readFileSync(join(this.folder, "certificate.pem"), "utf8") + readFileSync(join(this.folder, "ca.pem"), "utf8");
    order.status = "processing";
    this.sendOrder(response, order);
  }
}
