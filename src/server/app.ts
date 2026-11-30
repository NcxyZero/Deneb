import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { extname, join } from "node:path";
import type { ModuleFile } from "../api.ts";
import { checkModule, contentHash, type ModuleFiles } from "../registry/files.ts";
import { isSafePath, type Manifest } from "../registry/manifest.ts";
import { MAX_ZIP_BYTES, readZip } from "../registry/zip.ts";
import type { Game, PlayerName } from "../sdk.ts";
import { personOf, setSessionCookie, type Actor, type Auth } from "./auth.ts";
import { ClientError, messageOf } from "./errors.ts";
import { MAX_BODY, Router, SMALL_BODY, asObject, header, isLoopback, originOf, readJson, sendJson, splitPath, type Origin } from "./http.ts";
import type { Indexes } from "./indexes.ts";
import { isEnvironment, type LiveServers } from "./live.ts";
import type { Modules } from "./modules.ts";
import { cleanName, isUserId, type KeyKind, type KeyRow, type Store } from "./store.ts";
import type { CertificateManager } from "./tls/manager.ts";

// Every request:
//   /health     is Deneb up
//   /v1/...     game servers (X-Deneb-Key: the game's server key)
//   /api/...    the panel (a session cookie)
//   /modules/.. the panel halves of modules
//   anything else: the panel itself

export type AppParts = {
  version: string;
  mode: "tls" | "proxy";
  syncSeconds: number;
  webDir: string;
  publicPort: number;
  allowedIps: readonly string[];
  allowsAddress: ((address: string) => boolean) | undefined; // (undefined: the list is switched off)
  store: Store;
  auth: Auth;
  live: LiveServers;
  modules: Modules;
  indexes: Indexes;
  certificates: CertificateManager | undefined; // (a proxy has its own)
  isDraining: () => boolean;
};

type Call = {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  origin: Origin;
  params: Record<string, string>;
};
type Handler = (call: Call) => unknown;

const MAX_SYNC_PLAYERS = 200;
const AUDIT_PAGE = 50;

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".ts": "text/javascript; charset=utf-8", // (sent without its types)
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

const SECURITY_HEADERS: Record<string, string> = {
  // (inline styles: module panels may bring their own; scripts only from here)
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
    "font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

export function createApp(parts: AppParts): (request: IncomingMessage, response: ServerResponse) => void {
  const { store, auth, live, modules, indexes, certificates } = parts;
  const router = new Router<Handler>();

  // --- who is asking ---

  // AI agents are refused everywhere, except where `agents` says otherwise
  const needActor = (call: Call, agents = false): Actor => {
    const actor = auth.actorOf(call.request);
    if (!actor) throw new ClientError(401, "signed_out", "Sign in first (or: the key is wrong or was revoked)");
    if (actor.kind === "ai" && !agents) throw new ClientError(403, "not_for_ai", "AI agents cannot use this");
    return actor;
  };
  const needOwner = (call: Call): void => {
    if (needActor(call).kind !== "owner") throw new ClientError(403, "owner_only", "Only the owner can do this");
  };
  // the game in the address, when this person may change it (another game looks like one that does not exist)
  const needGame = (call: Call, agents = false): { actor: Actor; game: Game } => {
    const actor = needActor(call, agents);
    const game = store.game(call.params.game!);
    if (!game || (actor.kind !== "owner" && actor.gameId !== game.id)) throw new ClientError(404, "unknown_game", "There is no such game");
    return { actor, game };
  };
  const needOwnedGame = (call: Call): Game => {
    needOwner(call);
    return needGame(call).game;
  };
  // a game server's key and its game; a key for one environment is refused everywhere else, before anything happens
  const gameServer = (call: Call): { game: Game; key: KeyRow } => {
    const key = store.findKey(header(call.request, "x-deneb-key") ?? "", "server");
    const game = key && store.game(key.game_id);
    if (!game) throw new ClientError(401, "wrong_key", "The key is missing or wrong");
    if (key.environment !== null && header(call.request, "x-deneb-environment") !== key.environment) {
      throw new ClientError(403, "wrong_environment", `This key only works in the environment "${key.environment}"`);
    }
    return { game, key };
  };
  const body = async (call: Call, maximum = SMALL_BODY): Promise<Record<string, unknown>> => asObject(await readJson(call.request, maximum));
  const needCertificates = (): CertificateManager => {
    if (!certificates) throw new ClientError(409, "proxy_mode", "Deneb runs behind a proxy, which has the certificates");
    return certificates;
  };

  // --- AI agents ---

  // what an agent has to know first: its game, what it may change, and what it can use
  router.add("GET", "/api/agent", (call) => {
    const actor = needActor(call, true);
    const game = actor.kind === "ai" ? store.game(actor.gameId) : undefined;
    if (actor.kind !== "ai" || !game) throw new ClientError(403, "only_for_ai", "This needs the key of an AI agent");
    const servers: Record<string, { servers: number; players: number }> = {};
    for (const server of live.list(game.id)) {
      const entry = servers[server.environment] ??= { servers: 0, players: 0 };
      entry.servers += 1;
      entry.players += server.players;
    }
    return {
      version: parts.version, game, name: actor.label, mayChange: actor.environment, syncSeconds: parts.syncSeconds, liveServers: servers,
      routes: modules.aiRoutes(game.id),
    };
  });

  // --- signing in ---

  router.add("GET", "/api/state", (call) => {
    const found = auth.actorOf(call.request);
    const actor = found?.kind === "ai" ? undefined : found; // (agents have /api/agent)
    return {
      version: parts.version,
      needsSetup: !auth.hasOwner,
      person: actor && personOf(actor),
      games: actor ? store.games().filter((game) => actor.kind === "owner" || actor.gameId === game.id) : [],
    };
  });
  router.add("POST", "/api/setup", async (call) => {
    const data = await body(call);
    setSessionCookie(call.response, call.origin, await auth.setUp(call.origin, data.code, data.password));
  });
  router.add("POST", "/api/login", async (call) => {
    const data = await body(call);
    setSessionCookie(call.response, call.origin, await auth.logIn(call.origin, data.secret));
  });
  router.add("POST", "/api/logout", (call) => {
    auth.logOut(call.request);
    setSessionCookie(call.response, call.origin, undefined);
  });
  router.add("POST", "/api/password", async (call) => {
    needOwner(call);
    const data = await body(call);
    setSessionCookie(call.response, call.origin, await auth.changePassword(call.origin, data.current, data.next));
  });

  // --- games ---

  router.add("POST", "/api/games", async (call) => {
    needOwner(call);
    const name = cleanName((await body(call)).name);
    const created = store.db.transaction(() => {
      const game = store.createGame(name);
      // (no access key: everybody gets one of their own)
      const server = store.createKey(game.id, "server", "Game servers");
      store.audit(game.id, "owner", "game created", { name });
      return { game, serverKey: server.token };
    });
    return created;
  });
  router.add("GET", "/api/games/:game", (call) => {
    const { game } = needGame(call);
    return { game, modules: modules.panels(game.id), servers: live.list(game.id), syncSeconds: parts.syncSeconds };
  });
  router.add("PATCH", "/api/games/:game", async (call) => {
    const game = needOwnedGame(call);
    const name = cleanName((await body(call)).name);
    store.renameGame(game.id, name);
    store.audit(game.id, "owner", "game renamed", { from: game.name, to: name });
  });
  router.add("DELETE", "/api/games/:game", async (call) => {
    const game = needOwnedGame(call);
    await auth.confirmOwner(call.origin, (await body(call)).password);
    const failed = modules.deleteGame(game.id);
    store.audit(null, "owner", "game deleted", { name: game.name, failed });
    return { failed };
  });
  router.add("PUT", "/api/games/:game/modules/:module", async (call) => {
    const game = needOwnedGame(call);
    const { enabled } = await body(call);
    const id = call.params.module!;
    if (typeof enabled !== "boolean" || !modules.installed(id)) throw new ClientError(400, "invalid_module", "There is no such module");
    store.setModuleSwitch(game.id, id, enabled);
    store.audit(game.id, "owner", enabled ? "module switched on" : "module switched off", { module: id });
  });
  router.add("GET", "/api/games/:game/audit", (call) => {
    const { game } = needGame(call);
    return { entries: store.auditEntries(game.id, auditStart(call), AUDIT_PAGE) };
  });
  router.add("GET", "/api/games/:game/players", (call) => {
    const { game } = needGame(call);
    return { players: store.searchPlayers(game.id, call.url.searchParams.get("q") ?? "", 20) };
  });
  router.add("DELETE", "/api/games/:game/players/:user", (call) => {
    const { actor, game } = needGame(call);
    return { failed: modules.deletePlayer(game, actor, userIdParam(call)) };
  });

  // --- keys of a game (the owner only) ---

  router.add("GET", "/api/games/:game/keys", (call) => {
    const game = needOwnedGame(call);
    const liveCounts = live.countByKey(game.id);
    return {
      keys: store.keys(game.id).map(({ id, kind, label, environment, created_at, used_at }) => ({
        id, kind, label, environment, createdAt: created_at, usedAt: used_at, servers: liveCounts.get(id) ?? 0,
      })),
    };
  });
  router.add("POST", "/api/games/:game/keys", async (call) => {
    const game = needOwnedGame(call);
    const data = await body(call);
    if (data.kind !== "server" && data.kind !== "access" && data.kind !== "ai") {
      throw new ClientError(400, "invalid_kind", "A key is for game servers, for people or for AI agents");
    }
    const label = cleanName(data.label);
    const environment = data.environment ?? null;
    if (environment !== null && (data.kind === "access" || !isEnvironment(environment))) {
      throw new ClientError(400, "invalid_environment", "An environment has 1 to 32 lower-case letters, digits or - (not for access keys)");
    }
    const { id, token } = store.createKey(game.id, data.kind satisfies KeyKind, label, environment);
    store.audit(game.id, "owner", "key created", { kind: data.kind, label, environment });
    return { id, token };
  });
  const keyOf = (game: Game, call: Call): NonNullable<ReturnType<Store["key"]>> => {
    const key = store.key(game.id, call.params.key!);
    if (!key) throw new ClientError(404, "unknown_key", "There is no such key");
    return key;
  };
  router.add("POST", "/api/games/:game/keys/:key/reveal", async (call) => {
    const game = needOwnedGame(call);
    const key = keyOf(game, call);
    await auth.confirmOwner(call.origin, (await body(call)).password);
    store.audit(game.id, "owner", "key shown", { kind: key.kind, label: key.label });
    return { token: store.revealKey(key.id) };
  });
  router.add("DELETE", "/api/games/:game/keys/:key", (call) => {
    const game = needOwnedGame(call);
    const key = keyOf(game, call);
    store.deleteKey(key.id);
    live.removeKey(game.id, key.id);
    store.audit(game.id, "owner", "key deleted", { kind: key.kind, label: key.label, environment: key.environment });
  });

  // --- modules (the owner only) ---

  router.add("GET", "/api/modules", (call) => {
    needOwner(call);
    return { modules: modules.list(), problems: modules.problems() };
  });
  router.add("POST", "/api/modules/reload", async (call) => {
    needOwner(call);
    await modules.reload();
    return { modules: modules.list(), problems: modules.problems() };
  });
  router.add("DELETE", "/api/modules/:module", async (call) => {
    needOwner(call);
    const deleteData = call.url.searchParams.get("data") === "1";
    await modules.remove(call.params.module!, deleteData);
    store.audit(null, "owner", "module removed", { module: call.params.module, deleteData });
  });
  // A module from a .zip file: first a look at what is in it, then (with the password again: whoever imports a file runs
  // any code on this server) the import. Both get the same file, as base64
  const moduleFile = (data: Record<string, unknown>): { manifest: Manifest; files: ModuleFiles; info: ModuleFile } => {
    if (typeof data.file !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(data.file)) throw new ClientError(400, "invalid_file", "A .zip file is needed");
    try {
      const files = readZip(Buffer.from(data.file, "base64"));
      const manifest = checkModule(files);
      const { id, name, version, description, author, dependencies } = manifest;
      const info: ModuleFile = {
        id, name, version, description, author, dependencies, sha256: contentHash(files),
        files: [...files].map(([path, content]) => ({ path, size: content.length })).sort((left, right) => (left.path < right.path ? -1 : 1)),
      };
      const installed = modules.installed(id);
      if (installed) info.installed = { version: installed.version, origin: installed.origin };
      return { manifest, files, info };
    } catch (error) {
      throw new ClientError(422, "invalid_module_file", messageOf(error));
    }
  };
  const FILE_BODY = Math.ceil(MAX_ZIP_BYTES / 3) * 4 + 4_096;
  router.add("POST", "/api/modules/file/check", async (call) => {
    needOwner(call);
    return moduleFile(await body(call, FILE_BODY)).info;
  });
  router.add("POST", "/api/modules/file", async (call) => {
    needOwner(call);
    const data = await body(call, FILE_BODY);
    await auth.confirmOwner(call.origin, data.password);
    needOwner(call); // (the session may have ended while the file arrived)
    const { manifest, files, info } = moduleFile(data);
    if (data.sha256 !== info.sha256) throw new ClientError(409, "other_file", "This is not the file that was checked");
    await modules.install(null, manifest, files);
    store.audit(null, "owner", "module imported from a file", { module: info.id, version: info.version, before: info.installed?.version, sha256: info.sha256 });
    return modules.list().find((module) => module.id === info.id);
  });
  router.add("GET", "/api/indexes", (call) => {
    needOwner(call);
    return indexes.offers(call.url.searchParams.get("fresh") === "1");
  });
  router.add("POST", "/api/indexes/install", async (call) => {
    needOwner(call);
    const data = await body(call);
    await indexes.install(data.index, data.id, data.version);
    store.audit(null, "owner", "module installed", { module: data.id, version: data.version, index: data.index });
  });
  router.add("GET", "/api/audit", (call) => {
    needOwner(call);
    return { entries: store.auditEntries(null, auditStart(call), AUDIT_PAGE) };
  });

  // --- addresses and certificates (the owner only) ---

  router.add("GET", "/api/allowed-ips", (call) => {
    needOwner(call);
    return { enabled: parts.allowsAddress !== undefined, allowed: parts.allowedIps, yours: call.origin.address };
  });

  router.add("GET", "/api/addresses", (call) => {
    needOwner(call);
    return { mode: parts.mode, port: parts.publicPort, addresses: certificates?.list() ?? [] };
  });
  router.add("POST", "/api/addresses", async (call) => {
    needOwner(call);
    const data = await body(call, 256 * 1024);
    const manager = needCertificates();
    const custom = data.certificate !== undefined || data.key !== undefined;
    const host = custom ? manager.addCustom(data.host, data.certificate, data.key) : manager.addAutomatic(data.host);
    store.audit(null, "owner", "address added", { host, certificate: custom ? "own" : "Let's Encrypt" });
    return { host };
  });
  router.add("POST", "/api/addresses/:host/renew", (call) => {
    needOwner(call);
    needCertificates().renew(call.params.host!);
  });
  router.add("DELETE", "/api/addresses/:host", (call) => {
    needOwner(call);
    needCertificates().remove(call.params.host!);
    store.audit(null, "owner", "address removed", { host: call.params.host });
  });

  // --- the modules' own routes (the key or session is checked again after the body: it may have been taken away while a
  // slow request arrived) ---

  for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
    router.add(method, "/api/games/:game/m/:module/*", async (call) => {
      const asked = needGame(call, true);
      const { route, params } = modules.findPanelRoute(asked.game, call.params.module!, method, call.params["*"]!);
      if (asked.actor.kind === "ai" && route.ai === undefined) throw new ClientError(403, "not_for_ai", "AI agents cannot use this");
      const data = method === "GET" ? undefined : await readJson(call.request, route.maxBody ?? SMALL_BODY);
      const { actor, game } = needGame(call, route.ai !== undefined);
      return route.handle({ game, person: personOf(actor), params, query: call.url.searchParams, body: data });
    });
    router.add(method, "/v1/m/:module/*", async (call) => {
      const { route, params } = modules.findGameRoute(gameServer(call).game, call.params.module!, method, call.params["*"]!);
      const data = method === "GET" ? undefined : await readJson(call.request, route.maxBody ?? SMALL_BODY);
      const { game, key } = gameServer(call);
      const server = live.note(game.id, call.request, key);
      return route.handle({ game, server, params, query: call.url.searchParams, body: data });
    });
  }

  // --- game servers ---

  // The loop: every few seconds each game server sends what its modules collected and gets what is new for them.
  // "joined": the names of players who joined since the last turn; "closing": the server's last turn
  router.add("POST", "/v1/sync", async (call) => {
    gameServer(call); // (before the body is read...)
    const data = await body(call, MAX_BODY);
    const { game, key } = gameServer(call); // (...and after it: the key may have been deleted meanwhile)
    const players = typeof data.players === "number" && Number.isSafeInteger(data.players) ? Math.min(Math.max(data.players, 0), 1_000) : 0;
    const server = live.note(game.id, call.request, key, players);
    const joined = Array.isArray(data.joined) ? data.joined.slice(0, MAX_SYNC_PLAYERS).filter(isPlayerName) : [];
    if (joined.length > 0) store.savePlayers(game.id, joined);
    // (Luau's empty table arrives as an empty list)
    const collected = data.modules === undefined || Array.isArray(data.modules) ? {} : asObject(data.modules);
    const answers = await modules.sync(game, server, collected);
    if (data.closing === true) live.remove(game.id, server);
    return { interval: parts.syncSeconds, ...answers };
  });
  router.add("DELETE", "/v1/players/:user", (call) => {
    const { game, key } = gameServer(call);
    // (it deletes in every environment)
    if (key.environment !== null) throw new ClientError(403, "limited_key", "Only a key for all environments can delete a player's data");
    live.note(game.id, call.request, key);
    return { failed: modules.deletePlayer(game, null, userIdParam(call)) };
  });

  // --- files ---

  router.add("GET", "/modules/:module/:tag/*", (call) => {
    needActor(call);
    const path = call.params["*"]!;
    const file = isSafePath(path) ? modules.panelFile(call.params.module!, call.params.tag!, path) : undefined;
    if (!file || !sendFile(call, file)) throw new ClientError(404, "not_found", "Not found (the module may have been updated: reload the page)");
    return SENT;
  });

  // everything that can carry a key or a password, by the first part of its path
  const ENCRYPTED: readonly string[] = ["api", "v1", "modules"];

  const handle = async (call: Call): Promise<void> => {
    const { request, response, url, origin } = call;
    const method = request.method ?? "GET";
    const path = splitPath(url.pathname);
    if (!path) throw new ClientError(400, "invalid_address", "Invalid address");
    const area = path[0] ?? "";
    if (area === "health" && path.length === 1) {
      const draining = parts.isDraining();
      sendJson(response, draining ? 503 : 200, { ok: !draining });
      return;
    }
    // (game servers call from Roblox's own, ever changing addresses, so the list cannot be for them: they have their keys)
    if (parts.allowsAddress && area !== "v1" && !parts.allowsAddress(origin.address)) {
      throw new ClientError(403, "address_not_allowed", `Access from this IP address (${origin.address}) is not allowed (DENEB_ALLOWED_IPS)`);
    }
    if (ENCRYPTED.includes(area) && !origin.secure && !isLoopback(origin.address)) {
      throw new ClientError(403, "https_required", "Keys and passwords are accepted over HTTPS only");
    }
    // (a page of another site cannot send this header without permission, which nobody gets)
    if (area === "api" && method !== "GET" && header(request, "x-deneb-panel") !== "1") {
      throw new ClientError(403, "not_the_panel", "The header X-Deneb-Panel is missing");
    }
    const match = router.match(method, path);
    if (match === "method") throw new ClientError(405, "wrong_method", "This address does not accept this method");
    if (match) {
      call.params = match.params;
      const answer = await match.value(call);
      if (answer !== SENT) sendJson(response, 200, answer);
      return;
    }
    if (ENCRYPTED.includes(area) || (method !== "GET" && method !== "HEAD")) throw new ClientError(404, "not_found", "Not found");
    // the panel (its pages are parts of one page)
    const name = path.join("/");
    const file = isSafePath(name) && existsSync(join(parts.webDir, name)) ? name : "index.html";
    if (!sendFile(call, join(parts.webDir, file))) throw new ClientError(404, "not_found", "The panel is missing (npm run build)");
  };

  return (request, response) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.setHeader(name, value);
    if (parts.isDraining()) response.setHeader("Connection", "close");
    const fail = (error: unknown): void => {
      if (error instanceof ClientError) {
        if (error.status === 413) response.setHeader("Connection", "close");
        sendJson(response, error.status, { ...error.details, error: error.message, code: error.code });
        return;
      }
      // (the address without its query; headers and bodies hold keys and never reach the log)
      console.error(`Request failed (${request.method} ${request.url?.split("?")[0]}):`, error);
      sendJson(response, 500, { error: "Internal error", code: "internal" });
    };
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://deneb.invalid");
    } catch {
      fail(new ClientError(400, "invalid_address", "Invalid address"));
      return;
    }
    handle({ request, response, url, origin: originOf(request, parts.mode), params: {} }).catch(fail);
  };
}

const SENT = Symbol("the handler answered by itself");

function auditStart(call: Call): number {
  const before = Number(call.url.searchParams.get("before") ?? "");
  return Number.isSafeInteger(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER;
}

function userIdParam(call: Call): number {
  const userId = Number(call.params.user);
  if (!isUserId(userId)) throw new ClientError(400, "invalid_user", "Invalid user ID");
  return userId;
}

function isPlayerName(value: unknown): value is PlayerName {
  const player = value as Partial<PlayerName> | null;
  const isName = (name: unknown): boolean => typeof name === "string" && name.length >= 1 && name.length <= 100 && !/[\u0000-\u001f\u007f]/.test(name);
  return isUserId(player?.userId) && isName(player.name) && isName(player.displayName);
}

const prepared = new Map<string, { content: Buffer; etag: string }>(); // the files of this run (they never change)

function sendFile({ request, response }: Call, path: string): boolean {
  const type = CONTENT_TYPES[extname(path)];
  if (!type) return false;
  let file = prepared.get(path);
  if (!file) {
    if (!existsSync(path)) return false;
    let content: Buffer = readFileSync(path);
    if (path.endsWith(".ts")) content = Buffer.from(stripTypeScriptTypes(content.toString("utf8")), "utf8");
    file = { content, etag: `"${createHash("sha256").update(content).digest("base64url").slice(0, 27)}"` };
    if (prepared.size > 1_000) prepared.clear();
    prepared.set(path, file);
  }
  const headers = { "Content-Type": type, "Cache-Control": "no-cache", ETag: file.etag };
  if (request.headers["if-none-match"] === file.etag) {
    response.writeHead(304, headers);
    response.end();
  } else {
    response.writeHead(200, headers);
    response.end(request.method === "HEAD" ? undefined : file.content);
  }
  return true;
}
