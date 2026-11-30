import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerOptions, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { FetchBytes, IndexSource } from "../registry/source.ts";
import { createApp } from "./app.ts";
import { Auth } from "./auth.ts";
import { messageOf } from "./errors.ts";
import { addressList } from "./http.ts";
import { Indexes } from "./indexes.ts";
import { LiveServers } from "./live.ts";
import { Modules } from "./modules.ts";
import type { Options } from "./options.ts";
import { Secrets, loadMasterKey } from "./secrets.ts";
import { Store } from "./store.ts";
import { CertificateManager } from "./tls/manager.ts";

// Puts Deneb together and starts it. The tests start it the same way

export type Paths = { web: string; modules: string };
export type Deneb = {
  // where it answers (the ports that were really taken; 0 in the options means any free one)
  port: number;
  httpPort: number | undefined;
  setupCode: string | undefined; // until there is an owner
  store: Store;
  certificates: CertificateManager | undefined;
  stop(): Promise<void>;
};
export type Extras = { mainIndex?: IndexSource; fetchBytes?: FetchBytes };

const DRAIN_MS = 3_000; // behind a proxy: /health fails this long before the end, so the proxy stops sending requests
const CLOSE_MS = 10_000;
const HOUR = 3_600_000;
const BACKUP_DAYS = 14;

const SERVER_OPTIONS: ServerOptions = { requestTimeout: 20_000, headersTimeout: 10_000, maxHeaderSize: 16_384, keepAliveTimeout: 65_000 };

function listen(server: Server | HttpsServer, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const failed = (error: Error): void => reject(new Error(`port ${port} cannot be used: ${error.message}`));
    server.once("error", failed);
    server.listen(port, host, () => {
      server.off("error", failed);
      server.on("error", (error) => console.error("Server error:", error));
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function close(server: Server | HttpsServer | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (!server?.listening) {
      resolve();
      return;
    }
    const force = setTimeout(() => server.closeAllConnections(), CLOSE_MS);
    server.close(() => {
      clearTimeout(force);
      resolve();
    });
    server.closeIdleConnections();
  });
}

// data/backups/<day>/<database>.sqlite, the last 14 days. The master key is not in them: keep a copy of it elsewhere
function backUp(dataDir: string, databases: { name: string; db: { backupTo(path: string): void } }[]): void {
  const root = join(dataDir, "backups");
  mkdirSync(root, { recursive: true });
  const day = new Date().toISOString().slice(0, 10);
  for (const { name, db } of databases) {
    const path = join(root, day, `${name}.sqlite`);
    if (existsSync(path)) continue;
    try {
      db.backupTo(path);
    } catch (error) {
      console.error(`The backup of ${name} failed: ${messageOf(error)}`);
    }
  }
  const days = readdirSync(root).filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name)).sort();
  for (const old of days.slice(0, -BACKUP_DAYS)) rmSync(join(root, old), { recursive: true, force: true });
}

export async function startDeneb(options: Options, paths: Paths, version: string, extras: Extras = {}): Promise<Deneb> {
  const store = new Store(options.dataDir, new Secrets(loadMasterKey(options.dataDir, options.masterKey)));
  const auth = new Auth(store);
  const live = new LiveServers(options.syncSeconds);
  const modules = new Modules(store, live, options.dataDir, paths.modules);
  const indexes = new Indexes(store, modules, options.dataDir, extras.mainIndex, extras.fetchBytes);
  const certificates = options.mode === "tls" ? new CertificateManager(store, options.acmeDirectory) : undefined;
  let draining = false;
  await modules.start();

  const app = createApp({
    version, mode: options.mode, syncSeconds: options.syncSeconds, webDir: paths.web, publicPort: options.publicPort ?? options.httpsPort,
    allowedIps: options.allowedIps, allowsAddress: options.onlyAllowedIps ? addressList(options.allowedIps) : undefined,
    store, auth, live, modules, indexes, certificates, isDraining: () => draining,
  });

  let main: Server | HttpsServer;
  let http: Server | undefined; // (tls: the plain HTTP port)
  let port: number;
  let httpPort: number | undefined;
  if (certificates) {
    const server = createHttpsServer({
      ...SERVER_OPTIONS,
      ...certificates.prepare(options.addresses),
      SNICallback: (serverName, done) => done(null, certificates.contextFor(serverName)),
    }, app);
    certificates.onDefaultChanged = (context) => server.setSecureContext(context);
    port = await listen(server, options.httpsPort, options.host);
    main = server;

    // the HTTP port: the authority's checks, and everything else goes to HTTPS
    const openHttp = async (): Promise<void> => {
      if (http?.listening) return;
      http = createHttpServer(SERVER_OPTIONS, (request, response) => answerHttp(request, response, certificates, options.publicPort ?? port));
      httpPort = await listen(http, options.httpPort, options.host);
    };
    if (options.httpAlways) {
      // (not fatal: Deneb works without it until a certificate is due, and then says why there is none)
      await openHttp().catch((error: unknown) => console.error(`HTTP is not available: ${messageOf(error)}`));
    }
    certificates.onCheck = {
      open: openHttp,
      close: async () => {
        if (!options.httpAlways) await close(http);
      },
    };
    certificates.start();
  } else {
    main = createHttpServer(SERVER_OPTIONS, app);
    port = await listen(main, options.httpPort, options.host);
  }

  const maintain = (): void => {
    try {
      store.prune();
      live.prune();
      modules.prune();
      backUp(options.dataDir, [{ name: "deneb", db: store.db }, ...modules.databases()]);
    } catch (error) {
      console.error("Maintenance failed:", error);
    }
  };
  maintain();
  const maintenance = setInterval(maintain, HOUR);
  maintenance.unref();

  const setupCode = auth.hasOwner ? undefined : auth.newSetupCode();

  return {
    port,
    get httpPort() { return httpPort; },
    setupCode,
    store,
    certificates,
    stop: async () => {
      if (draining) return;
      draining = true;
      clearInterval(maintenance);
      certificates?.stop();
      if (options.mode === "proxy" && process.env.NODE_ENV === "production") await new Promise((resolve) => setTimeout(resolve, DRAIN_MS));
      await Promise.all([close(main), close(http)]);
      await modules.stop();
      store.db.close();
    },
  };
}

function answerHttp(request: IncomingMessage, response: ServerResponse, certificates: CertificateManager, httpsPort: number): void {
  const path = request.url ?? "/";
  const token = /^\/\.well-known\/acme-challenge\/([A-Za-z0-9_-]+)$/.exec(path)?.[1];
  if (token !== undefined) {
    const answer = certificates.challenges.get(token);
    response.writeHead(answer === undefined ? 404 : 200, { "Content-Type": "application/octet-stream" });
    response.end(answer ?? "");
    return;
  }
  // only pages are sent on: a game server or script that calls http:// must be fixed, not helped to send its key again
  // unencrypted every time
  const host = /^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::\d+)?$/i.exec(request.headers.host ?? "")?.[1];
  if (request.method !== "GET" || !host || /^\/(?:api|v1)\//.test(path)) {
    response.writeHead(403, { "Content-Type": "application/json; charset=utf-8", Connection: "close" });
    response.end('{"error":"HTTPS only (to test on this computer, start Deneb with: npm run local)","code":"https_required"}');
    return;
  }
  // (never a permanent redirect: browsers remember those, also after Deneb moved or runs with npm run local)
  response.writeHead(307, { Location: `https://${host}${httpsPort === 443 ? "" : `:${httpsPort}`}/`, "Cache-Control": "no-store" });
  response.end();
}
