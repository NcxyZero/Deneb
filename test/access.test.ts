import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { SqliteDatabase } from "../src/server/database.ts";
import { addressList } from "../src/server/http.ts";
import { readOptions } from "../src/server/options.ts";
import { PASSWORD, TestDeneb, type Answer } from "./helper.ts";

const row = (key: string, value: number) => ({ key, type: "number", value, client: false, comment: "" });

// everybody and everything has a key of its own: what each may do, and what is left when one is taken away
describe("a key for everybody", () => {
  const server = new TestDeneb();
  let game: Awaited<ReturnType<TestDeneb["createGame"]>>;
  const keys = async () => (await server.panel("GET", `/api/games/${game.id}/keys`)).body.keys as any[];
  const create = async (kind: string, label: string, environment?: string) =>
    (await server.panel("POST", `/api/games/${game.id}/keys`, { kind, label, environment })).body as { id: string; token: string };
  const revoke = (id: string) => server.panel("DELETE", `/api/games/${game.id}/keys/${id}`);

  before(async () => {
    await server.startWithOwner();
    game = await server.createGame("Game");
  });
  after(() => server.stop());

  test("a new game has a sync key, and no shared key for people", async () => {
    const { body } = await server.panel("POST", "/api/games", { name: "Fresh" });
    assert.deepEqual(Object.keys(body).sort(), ["game", "serverKey"]);
    const list = (await server.panel("GET", `/api/games/${body.game.id}/keys`)).body.keys;
    assert.deepEqual(list.map((key: any) => [key.kind, key.environment]), [["server", null]]);
  });

  test("one person loses access at once, also in an open session, and the others keep theirs", async () => {
    const jan = await create("access", "Jan");
    const ola = await create("access", "Ola");
    const janPanel = await server.signIn(jan.token);
    const olaPanel = await server.signIn(ola.token);
    const tabs = `/api/games/${game.id}/m/configs/tabs`;
    assert.equal((await janPanel("PUT", `${tabs}/dev`, { base: 0, rows: [row("a", 1)], note: "", publish: false })).body.tab.savedBy, "Jan");
    assert.ok((await keys()).find((key) => key.label === "Jan").usedAt > 0);

    assert.equal((await revoke(jan.id)).status, 200);
    for (const [method, path] of [["GET", `/api/games/${game.id}`], ["PUT", `${tabs}/dev`]] as const) {
      assert.equal((await janPanel(method, path, method === "GET" ? undefined : {})).status, 401);
    }
    await assert.rejects(server.signIn(jan.token));
    assert.equal((await olaPanel("GET", `${tabs}/dev`)).body.tab.savedBy, "Jan"); // (what Jan saved stays)
    assert.equal((await server.gameServer(game.serverKey)("POST", "/v1/sync", {})).status, 200);
  });

  test("a request that still arrives when its key is taken away changes nothing", async () => {
    const slow = await create("access", "Slow");
    const login = await server.request("POST", "/api/login", { secret: slow.token }, { "X-Deneb-Panel": "1" });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const body = JSON.stringify({ base: 1, rows: [row("a", 666)], note: "", publish: true });
    const status = await new Promise<number>((resolve, reject) => {
      const call = httpRequest({
        host: "127.0.0.1", port: server.deneb.port, method: "PUT", path: `/api/games/${game.id}/m/configs/tabs/dev`,
        headers: { Cookie: cookie, "X-Deneb-Panel": "1", "Content-Length": Buffer.byteLength(body) },
      }, (response) => {
        response.resume();
        resolve(response.statusCode!);
      });
      call.on("error", reject);
      call.write(body.slice(0, 20));
      setTimeout(() => void revoke(slow.id).then(() => call.end(body.slice(20))), 150);
    });
    assert.equal(status, 401);
    assert.equal((await server.panel("GET", `/api/games/${game.id}/m/configs/tabs/dev`)).body.rows[0].value, 1);
  });

  test("every key has a name that says whose it is", async () => {
    assert.equal((await create("access", " ola ") as any).code, "name_taken");
    assert.ok((await create("ai", "Ola")).token); // (another kind)
    for (const name of ["Owner", "game server", "AI: Ola"]) assert.equal((await create("access", name) as any).code, "reserved_name", name);
    assert.equal((await create("access", "Limited", "dev") as any).code, "invalid_environment");
    assert.equal((await create("server", "Bad", "Not Valid") as any).code, "invalid_environment");
  });

  test("a sync key for dev does nothing in production, and cannot pass as a production server", async () => {
    const studio = await create("server", "Jan, Studio", "dev");
    for (const job of ["job-1"]) await server.gameServer(game.serverKey, "dev", job)("POST", "/v1/sync", { closing: true });
    const production = server.gameServer(game.serverKey, "production", "shared-job");
    await production("POST", "/v1/sync", { players: 5 });

    const asProduction = server.gameServer(studio.token, "production", "shared-job");
    const scores = { modules: { leaderboard: { scores: [{ userId: 1, board: "cash", score: 5, revision: Date.now() }] } } };
    for (const [method, path, body] of [
      ["POST", "/v1/sync", scores], ["GET", "/v1/m/leaderboard/place?board=cash&userId=1", undefined], ["DELETE", "/v1/players/1", undefined],
    ] as const) {
      const answer = await asProduction(method, path, body);
      assert.deepEqual([answer.status, answer.body.code], [403, "wrong_environment"], path);
    }
    assert.deepEqual((await server.panel("GET", `/api/games/${game.id}/m/leaderboard/boards`)).body.boards, []);

    // it works in dev; the same job ID there is another server, and closing it leaves the production one alone
    const dev = server.gameServer(studio.token, "dev", "shared-job");
    assert.equal((await dev("POST", "/v1/sync", { players: 1 })).status, 200);
    assert.equal((await dev("DELETE", "/v1/players/1")).body.code, "limited_key"); // (it would delete in production too)
    const servers = async () => (await server.panel("GET", `/api/games/${game.id}`)).body.servers.map((live: any) => [live.environment, live.key, live.players]);
    assert.deepEqual(await servers(), [["production", "Game servers", 5], ["dev", "Jan, Studio", 1]]);
    assert.equal((await keys()).find((key) => key.id === studio.id).servers, 1);
    await dev("POST", "/v1/sync", { closing: true });
    assert.deepEqual(await servers(), [["production", "Game servers", 5]]);

    // taken away: gone at once, with its servers, and only those
    await dev("POST", "/v1/sync", { players: 1 });
    await revoke(studio.id);
    assert.deepEqual(await servers(), [["production", "Game servers", 5]]);
    assert.equal((await dev("POST", "/v1/sync", {})).status, 401);
    assert.equal((await production("POST", "/v1/sync", {})).status, 200);
  });
});

describe("AI agents", () => {
  const server = new TestDeneb();
  let game: Awaited<ReturnType<TestDeneb["createGame"]>>;
  let other: typeof game;
  let key: { id: string; token: string };
  const agent = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> =>
    server.request(method, path, body, { "X-Deneb-Key": key.token, "X-Deneb-Panel": "1", ...headers });

  before(async () => {
    await server.startWithOwner();
    game = await server.createGame("Game");
    other = await server.createGame("Other");
    key = (await server.panel("POST", `/api/games/${game.id}/keys`, { kind: "ai", label: "Jan's Claude", environment: "dev" })).body;
    assert.match(key.token, /^dnb_ai_/);
  });
  after(() => server.stop());

  test("know their game, what they may change, and what they can use", async () => {
    const { body } = await agent("GET", "/api/agent");
    assert.deepEqual([body.game.name, body.name, body.mayChange], ["Game", "AI: Jan's Claude", "dev"]);
    assert.ok(body.routes.some((route: any) => route.module === "configs" && route.method === "PUT" && route.description));
    assert.equal(body.routes.some((route: any) => route.module === "leaderboard" && route.method !== "GET"), false);
  });

  test("change only their environment, under their own name", async () => {
    const tabs = `/api/games/${game.id}/m/configs/tabs`;
    const saved = await agent("PUT", `${tabs}/dev`, { base: 0, rows: [row("a", 1)], note: "by an agent", publish: true });
    assert.deepEqual([saved.body.tab.savedBy, saved.body.tab.liveRevision], ["AI: Jan's Claude", 1]);
    assert.equal((await agent("GET", `${tabs}/production`)).status, 200);
    for (const [method, path, body] of [
      ["PUT", `${tabs}/production`, { base: 0, rows: [row("a", 1)], note: "", publish: true }], ["POST", `${tabs}/production/publish`, { revision: 1 }],
    ] as const) assert.deepEqual([(await agent(method, path, body)).body.code], ["wrong_environment"]);
    assert.equal((await server.panel("GET", `${tabs}/production`)).body.tab.revision, 0);
  });

  test("are refused everywhere else, also next to the owner's session", async () => {
    const base = `/api/games/${game.id}`;
    for (const [method, path, code] of [
      ["GET", base, "not_for_ai"], ["GET", `${base}/keys`, "not_for_ai"], ["POST", `${base}/keys`, "not_for_ai"], ["DELETE", base, "not_for_ai"],
      ["GET", `${base}/audit`, "not_for_ai"], ["GET", `${base}/players?q=a`, "not_for_ai"], ["DELETE", `${base}/players/1`, "not_for_ai"],
      ["POST", "/api/games", "not_for_ai"], ["GET", "/api/modules", "not_for_ai"], ["POST", "/api/modules/file", "not_for_ai"],
      ["POST", "/api/indexes/install", "not_for_ai"], ["GET", "/api/addresses", "not_for_ai"], ["GET", "/api/allowed-ips", "not_for_ai"],
      ["POST", `${base}/m/configs/tabs`, "not_for_ai"], ["DELETE", `${base}/m/configs/tabs/dev`, "not_for_ai"],
      ["PUT", `${base}/m/leaderboard/hidden/1`, "not_for_ai"], ["GET", `${base}/m/leaderboard/boards/dev/cash`, "not_for_ai"],
      ["GET", `/api/games/${other.id}/m/configs/tabs`, "unknown_game"], ["GET", "/modules/configs/x/web/index.js", "not_for_ai"],
    ] as const) {
      for (const cookie of ["", server.cookie]) {
        const answer = await agent(method, path, method === "GET" ? undefined : {}, cookie ? { Cookie: cookie } : {});
        assert.equal(answer.body.code, code, `${method} ${path} ${cookie ? "with the owner's session" : ""}`);
      }
    }
    assert.equal((await agent("GET", "/api/state")).body.person, undefined);
    assert.equal((await server.request("GET", "/api/agent", undefined, { Cookie: server.cookie })).body.code, "only_for_ai");
  });

  test("cannot sign in or sync with their key, and other keys are no AI keys", async () => {
    await assert.rejects(server.signIn(key.token));
    assert.equal((await server.gameServer(key.token)("POST", "/v1/sync", {})).status, 401);
    for (const token of [game.serverKey, game.accessKey, "dnb_ai_wrong"]) {
      assert.equal((await server.request("GET", "/api/agent", undefined, { "X-Deneb-Key": token, Cookie: server.cookie })).status, 401);
    }
  });

  test("lose access at once", async () => {
    await server.panel("DELETE", `/api/games/${game.id}/keys/${key.id}`);
    assert.equal((await agent("GET", "/api/agent")).status, 401);
    const { body } = await server.panel("GET", `/api/games/${game.id}/audit`);
    assert.ok(body.entries.some((entry: any) => entry.person === "AI: Jan's Claude" && entry.action === "configs: published"));
  });
});

test("a database from before these keys keeps its keys, and a copy is made first", async () => {
  const server = await new TestDeneb().startWithOwner();
  try {
    const game = await server.createGame("Old");
    const person = await server.signIn(game.accessKey);
    await server.deneb.stop();
    const db = new SqliteDatabase(join(server.dataDir, "deneb.sqlite"));
    db.exec("ALTER TABLE keys DROP COLUMN environment; ALTER TABLE keys DROP COLUMN ai; PRAGMA user_version = 1;");
    db.close();
    await server.start();

    assert.equal((await server.panel("GET", "/api/state")).body.person.kind, "owner");
    assert.equal((await person("GET", `/api/games/${game.id}`)).status, 200);
    assert.equal((await server.gameServer(game.serverKey, "production")("POST", "/v1/sync", {})).status, 200);
    const { body } = await server.panel("GET", `/api/games/${game.id}/keys`);
    assert.deepEqual(body.keys.map((key: any) => [key.kind, key.environment]), [["server", null], ["access", null]]);
    const shown = await server.panel("POST", `/api/games/${game.id}/keys/${body.keys[0].id}/reveal`, { password: PASSWORD });
    assert.equal(shown.body.token, game.serverKey);
    assert.equal(readdirSync(join(server.dataDir, "backups")).filter((name) => name.startsWith("before-update-deneb-1-")).length, 1);
  } finally {
    await server.stop();
  }
});

describe("paths and addresses", () => {
  // exactly these bytes as the path (fetch would tidy it up)
  const raw = (port: number, method: string, path: string, headers: Record<string, string>): Promise<string> => new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      const lines = Object.entries({ Host: "x", Connection: "close", "Content-Length": "2", ...headers }).map(([name, value]) => `${name}: ${value}`);
      socket.write(`${method} ${path} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n{}`);
    });
    let text = "";
    socket.on("data", (chunk) => {
      text += String(chunk);
    });
    socket.on("end", () => resolve(text));
    socket.on("error", reject);
  });
  const API = ["/api/login", "/%61pi/login", "//api/login", "/x/..//api/login", "/x/%2e%2e/api/login", "/%61%70%69//login", "/./api/login", "/api//login", "/api/login/"];

  test("a path written in another way does not get past the checks", async () => {
    const server = await new TestDeneb().startWithOwner();
    try {
      for (const path of API) {
        const plain = await raw(server.deneb.port, "POST", path, { "X-Deneb-Panel": "1", "X-Forwarded-For": "8.8.8.8", "X-Forwarded-Proto": "http" });
        assert.doesNotMatch(plain, /wrong_login|invalid_login/, `${path} without HTTPS`);
        const foreign = await raw(server.deneb.port, "POST", path, {});
        assert.doesNotMatch(foreign, /wrong_login|invalid_login/, `${path} from another site`);
      }
      assert.match(await raw(server.deneb.port, "POST", "/%61pi/login", { "X-Deneb-Panel": "1", "X-Forwarded-For": "8.8.8.8", "X-Forwarded-Proto": "http" }), /https_required/);
      assert.match(await raw(server.deneb.port, "POST", "/%61pi/login", {}), /not_the_panel/);
      assert.match(await raw(server.deneb.port, "GET", "/%", {}), /^HTTP\/1.1 400/);
    } finally {
      await server.stop();
    }
  });

  test("with the IP list on, only those addresses reach the panel and AI agents, while game servers always work", async () => {
    const server = new TestDeneb({ onlyAllowedIps: true, allowedIps: ["203.0.113.10", "198.51.100.0/24", "2001:db8::/32"] });
    await server.start();
    try {
      const from = (address: string, method: string, path: string, headers: Record<string, string> = {}): Promise<Answer> =>
        server.request(method, path, undefined, { "X-Forwarded-For": address, "X-Forwarded-Proto": "https", ...headers });
      for (const address of ["203.0.113.10", "198.51.100.77", "2001:db8::5", "::ffff:203.0.113.10"]) {
        assert.equal((await from(address, "GET", "/api/state")).status, 200, address);
      }
      for (const path of ["/", "/app.css", "/api/state", "/api/agent", "/modules/configs/x/web/index.js", "/%61pi/state", "/anything"]) {
        assert.equal((await from("203.0.113.11", "GET", path)).body.code, "address_not_allowed", path);
      }
      for (const path of API) {
        assert.match(await raw(server.deneb.port, "POST", path, { "X-Deneb-Panel": "1", "X-Forwarded-For": "203.0.113.11", "X-Forwarded-Proto": "https" }),
          /address_not_allowed|HTTP\/1.1 404/, path);
      }
      // (only the last address counts: the one the proxy saw. A proxy that sends none is not let in either)
      assert.equal((await from("203.0.113.10, 203.0.113.11", "GET", "/api/state")).status, 403);
      assert.equal((await server.request("GET", "/api/state")).body.code, "address_not_allowed");
      assert.equal((await from("8.8.8.8", "GET", "/health")).status, 200);
      assert.equal((await from("8.8.8.8", "POST", "/v1/sync", { "X-Deneb-Key": "dnb_server_wrong" })).body.code, "wrong_key");
    } finally {
      await server.stop();
    }
  });

  test("the list can be switched off and stays; a mistake in it stops the start", () => {
    const options = (only: string, list: string) => readOptions({ DENEB_ONLY_ALLOWED_IPS: only, DENEB_ALLOWED_IPS: list });
    assert.deepEqual(options("0", "203.0.113.10, 198.51.100.0/24").allowedIps, ["203.0.113.10", "198.51.100.0/24"]);
    assert.equal(options("0", "nonsense").onlyAllowedIps, false);
    assert.equal(options("1", "203.0.113.10").onlyAllowedIps, true);
    assert.equal(readOptions({}).onlyAllowedIps, false);
    for (const list of ["", " , ", "nonsense", "1.2.3", "1.2.3.4/33", "1.2.3.4/0", "1.2.3.4/", "1.2.3.4/8/9", "2001:db8::/129", "203.0.113.10; 1.1.1.1"]) {
      assert.throws(() => options("1", list), /DENEB_ALLOWED_IPS/, JSON.stringify(list));
    }
    assert.throws(() => options("yes", "203.0.113.10"), /DENEB_ONLY_ALLOWED_IPS/);
    assert.equal(addressList(["10.0.0.0/8"])("not an address"), false);
  });

  test("npm run local is for this computer only, whatever the settings say", () => {
    const { mode, host, httpPort } = readOptions({ DENEB_MODE: "tls", DENEB_HOST: "0.0.0.0", DENEB_HTTP_PORT: "8090" }, true);
    assert.deepEqual([mode, host, httpPort], ["proxy", "127.0.0.1", 8090]);
    assert.deepEqual([readOptions({}).mode, readOptions({}).host], ["tls", "0.0.0.0"]);
  });
});
