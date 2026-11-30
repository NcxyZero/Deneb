import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { request } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { connect } from "node:tls";
import { after, before, describe, test } from "node:test";
import { checkHost, renewalTime } from "../src/server/tls/manager.ts";
import { checkCertificate, createCsr, createSelfSigned, ipBytes, newPrivateKey, normalizeHost } from "../src/server/tls/x509.ts";
import { AcmeServer } from "./acme-server.ts";
import { TestDeneb, PASSWORD, tempFolder } from "./helper.ts";

const DAY = 86_400_000;

// the certificate a client gets that names this host (SNI), or none, as clients of an IP address do
function certificateFrom(port: number, serverName?: string): Promise<X509Certificate> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port, servername: serverName ?? "", rejectUnauthorized: false }, () => {
      const certificate = socket.getPeerX509Certificate()!;
      socket.end();
      resolve(certificate);
    });
    socket.on("error", reject);
  });
}

async function until(check: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 300; tries += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`it took too long: ${what}`);
}

describe("certificates and requests", () => {
  test("OpenSSL and Node accept what Deneb makes", () => {
    const folder = tempFolder();
    const { certificate, key } = createSelfSigned(["localhost", "127.0.0.1", "::1"], 90);
    writeFileSync(join(folder, "certificate.pem"), certificate);
    const text = execFileSync("openssl", ["x509", "-in", "certificate.pem", "-noout", "-text"], { cwd: folder, encoding: "utf8" });
    assert.match(text, /DNS:localhost, IP Address:127\.0\.0\.1, IP Address:0:0:0:0:0:0:0:1/);
    assert.match(text, /CA:FALSE/);
    assert.equal(new X509Certificate(certificate).verify(new X509Certificate(certificate).publicKey), true);
    for (const host of ["localhost", "127.0.0.1", "::1"]) checkCertificate(host, certificate, key);
    assert.throws(() => checkCertificate("example.com", certificate, key), /not for example\.com/);
    assert.throws(() => checkCertificate("localhost", certificate, createSelfSigned(["localhost"], 1).key), /does not belong/);
    assert.throws(() => checkCertificate("localhost", certificate, key, Date.now() + 91 * DAY), /expired/);
    assert.throws(() => checkCertificate("localhost", "nothing", key), /PEM/);

    writeFileSync(join(folder, "request.der"), createCsr(["2001:db8::5", "a.example.com"], newPrivateKey()));
    const csr = execFileSync("openssl", ["req", "-inform", "DER", "-in", "request.der", "-noout", "-verify", "-text"], { cwd: folder, encoding: "utf8" });
    assert.match(csr, /IP Address:2001:DB8:0:0:0:0:0:5, DNS:a\.example\.com/);
  });

  test("addresses have one form", () => {
    assert.equal(normalizeHost(" Deneb.Example.COM. "), "deneb.example.com");
    assert.equal(normalizeHost("[2001:0DB8:0:0::5]"), "2001:db8::5");
    assert.equal(ipBytes("1.2.3.255").toString("hex"), "010203ff");
    assert.equal(ipBytes("2001:db8::5").toString("hex"), "20010db8000000000000000000000005");
    assert.equal(ipBytes("::ffff:1.2.3.4").toString("hex"), "00000000000000000000ffff01020304");
    assert.equal(ipBytes("::").length, 16);
    assert.equal(ipBytes("1:2:3:4:5:6:7:8").toString("hex"), "00010002000300040005000600070008");
  });

  test("only addresses that can work are taken", () => {
    assert.equal(checkHost("1.2.3.4", "acme"), "1.2.3.4");
    assert.equal(checkHost("Deneb.Example.com", "acme"), "deneb.example.com");
    assert.equal(checkHost("192.168.1.5", "custom"), "192.168.1.5");
    for (const host of ["10.0.0.1", "127.0.0.1", "192.168.1.5", "::1", "fe80::1", "https://example.com", "example.com:443", "localhost", "*.example.com", "-a.com", "1.2.3", "", 5]) {
      assert.throws(() => checkHost(host, "acme"), String(host));
    }
  });

  test("short certificates are renewed after half of their time, long ones after two thirds", () => {
    const info = { issuer: "", names: "" };
    assert.equal(renewalTime({ ...info, validFrom: 0, validTo: 6 * DAY }), 3 * DAY);
    assert.equal(renewalTime({ ...info, validFrom: 0, validTo: 90 * DAY }), 60 * DAY);
  });
});

describe("automatic certificates", () => {
  const IP = "1.2.3.4";
  const acme = new AcmeServer();
  let server: TestDeneb;
  let cookie = "";
  let blocker: Server;

  const api = (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => new Promise((resolve, reject) => {
    const call = request({
      host: "127.0.0.1", port: server.deneb.port, method, path, rejectUnauthorized: false,
      headers: { "X-Deneb-Panel": "1", Cookie: cookie },
    }, async (response) => {
      let text = "";
      for await (const chunk of response) text += chunk;
      const setCookie = response.headers["set-cookie"]?.[0];
      if (setCookie) {
        assert.match(setCookie, /^__Host-deneb=.*; Secure$/);
        cookie = setCookie.split(";")[0]!;
      }
      resolve({ status: response.statusCode!, body: JSON.parse(text) });
    });
    call.on("error", reject);
    call.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const list = () => server.deneb.certificates!.list();
  const of = (host: string) => list().find((address) => address.host === host)!;

  before(async () => {
    await acme.start();
    // a free port for HTTP that the authority knows; taken at first by another program
    blocker = createServer((_request, response) => response.end("another program"));
    await new Promise<void>((resolve) => {
      blocker.listen(0, "127.0.0.1", resolve);
    });
    acme.challengePort = (blocker.address() as AddressInfo).port;
    server = new TestDeneb({ mode: "tls", httpPort: acme.challengePort, httpAlways: false, addresses: [IP], acmeDirectory: acme.directory });
    await server.start();
  });
  after(async () => {
    await server.stop();
    acme.stop();
    blocker.close();
  });

  test("until there is a certificate Deneb works with a stand-in and says what is wrong", async () => {
    assert.match((await certificateFrom(server.deneb.port)).subject, /self-signed/);
    await until(() => of(IP).status === "failing", "the first try");
    assert.match(of(IP).error!, /port \d+ cannot be used/);
    assert.ok(of(IP).retryAt! > Date.now());
    assert.equal((await api("POST", "/api/setup", { code: server.deneb.setupCode, password: PASSWORD })).status, 200);
    assert.equal((await api("GET", "/api/addresses")).body.addresses[0].status, "failing");
  });

  test("an IP address gets a short certificate, which is used at once", async () => {
    await new Promise((resolve) => {
      blocker.close(resolve);
    });
    acme.failNonces = 2; // (the client tries such requests again)
    assert.equal((await api("POST", `/api/addresses/${IP}/renew`)).status, 200);
    await until(() => of(IP).status === "active", "the certificate");
    assert.deepEqual(acme.problems, []);
    assert.deepEqual([acme.orders[0]!.type, acme.orders[0]!.profile], ["ip", "shortlived"]);
    const certificate = await certificateFrom(server.deneb.port);
    assert.equal(certificate.checkIP(IP), IP);
    assert.equal(of(IP).certificate!.issuer, "Test CA");
    assert.ok(Math.abs(of(IP).renewAt! - Date.now() - 3 * DAY) < DAY / 10);
    // the HTTP port is only open during a check
    await assert.rejects(fetch(`http://127.0.0.1:${acme.challengePort}/`));
  });

  test("a domain works next to the IP address, each with its own certificate", async () => {
    acme.days = 90;
    assert.equal((await api("POST", "/api/addresses", { host: "Deneb.Example.com" })).body.host, "deneb.example.com");
    await until(() => of("deneb.example.com")?.status === "active", "the domain's certificate");
    assert.deepEqual([acme.orders[1]!.type, acme.orders[1]!.profile], ["dns", undefined]);
    assert.equal(acme.accounts.size, 1);
    assert.equal((await certificateFrom(server.deneb.port, "deneb.example.com")).checkHost("deneb.example.com"), "deneb.example.com");
    assert.equal((await certificateFrom(server.deneb.port)).checkIP(IP), IP);
    assert.equal((await certificateFrom(server.deneb.port, "other.example.com")).checkIP(IP), IP);
    assert.equal((await api("POST", "/api/addresses", { host: "deneb.example.com" })).body.code, "host_exists");
  });

  test("a due certificate is renewed by itself; a failed renewal keeps the current one", async () => {
    const before = (await certificateFrom(server.deneb.port)).serialNumber;
    // (an old certificate, made with a key of its own: due for renewal)
    const old = createSelfSigned([IP], 1, Date.now() - 20 * 3_600_000);
    server.deneb.store.db.run("UPDATE certificates SET certificate = ?, sealed_key = ? WHERE host = ?",
      old.certificate, server.deneb.store.secrets.seal(old.key, `certificate:${IP}`), IP);
    acme.offline = true;
    await server.restart();
    await until(() => of(IP).error !== null, "the failed renewal");
    assert.equal(of(IP).status, "active");
    assert.match((await certificateFrom(server.deneb.port)).subject, /self-signed/); // (the old certificate from above)

    acme.offline = false;
    server.deneb.store.db.run("UPDATE certificates SET retry_at = 0");
    await server.restart();
    await until(() => of(IP).error === null && of(IP).certificate!.issuer === "Test CA", "the renewal");
    assert.notEqual((await certificateFrom(server.deneb.port)).serialNumber, before);
    assert.deepEqual(acme.problems, []);
  });

  test("your own certificate is checked, used, and never replaced by an automatic one", async () => {
    const own = createSelfSigned(["own.example.com"], 30);
    const wrong = await api("POST", "/api/addresses", { host: "wrong.example.com", certificate: own.certificate, key: own.key });
    assert.match(wrong.body.error, /not for wrong\.example\.com/);
    assert.equal((await api("POST", "/api/addresses", { host: "own.example.com", certificate: own.certificate, key: own.key })).status, 200);
    assert.equal((await certificateFrom(server.deneb.port, "own.example.com")).serialNumber, new X509Certificate(own.certificate).serialNumber);
    assert.equal(of("own.example.com").renewAt, null);
    assert.equal(acme.requested.includes("own.example.com"), false);
  });

  test("private keys are only stored encrypted", () => {
    const rows = server.deneb.store.db.all<{ sealed_key: string }>("SELECT sealed_key FROM certificates");
    assert.ok(rows.length >= 3);
    for (const row of rows) assert.match(row.sealed_key, /^v1\./);
    assert.equal(readFileSync(join(server.dataDir, "deneb.sqlite")).includes("PRIVATE KEY"), false);
    assert.match(server.deneb.store.setting("acme-account")!, /^v1\./);
  });

  test("without the IP address the domain becomes the default", async () => {
    assert.equal((await api("DELETE", `/api/addresses/${IP}`)).status, 200);
    assert.equal((await certificateFrom(server.deneb.port)).checkHost("deneb.example.com"), "deneb.example.com");
    assert.equal((await api("DELETE", "/api/addresses/self-signed")).status, 404);
  });
});

describe("the HTTP port", () => {
  const server = new TestDeneb({ mode: "tls" });
  before(() => server.start());
  after(() => server.stop());

  test("sends pages to HTTPS, and never takes a key", async () => {
    const base = `http://127.0.0.1:${server.deneb.httpPort}`;
    const page = await fetch(`${base}/some/page`, { redirect: "manual" });
    // (a browser must not remember it)
    assert.deepEqual([page.status, page.headers.get("cache-control")], [307, "no-store"]);
    assert.match(page.headers.get("location")!, /^https:\/\/127\.0\.0\.1:\d+\/$/);
    for (const [method, path] of [["POST", "/v1/sync"], ["GET", "/api/state"], ["GET", "/v1/m/leaderboard/place"]] as const) {
      assert.equal((await fetch(base + path, { method, redirect: "manual" })).status, 403);
    }
    assert.equal((await fetch(`${base}/.well-known/acme-challenge/unknown`)).status, 404);
  });
});
