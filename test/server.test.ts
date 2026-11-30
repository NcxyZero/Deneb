import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { TestDeneb, PASSWORD } from "./helper.ts";

const row = (key: string, value: unknown, extra: object = {}) => ({ key, type: typeof value, value, client: false, comment: "", ...extra });

describe("signing in and keys", () => {
  const server = new TestDeneb();
  let first: Awaited<ReturnType<TestDeneb["createGame"]>>;
  let second: typeof first;

  before(async () => {
    await server.start();
  });
  after(() => server.stop());

  test("nobody becomes the owner without the setup code", async () => {
    assert.equal((await server.panel("GET", "/api/state")).body.needsSetup, true);
    assert.equal((await server.panel("POST", "/api/setup", { code: "wrong", password: PASSWORD })).status, 403);
    assert.equal((await server.panel("POST", "/api/setup", { code: server.deneb.setupCode, password: "short" })).status, 400);
    const answer = await server.panel("POST", "/api/setup", { code: server.deneb.setupCode, password: PASSWORD });
    assert.equal(answer.status, 200);
    assert.match(answer.headers.get("set-cookie")!, /HttpOnly; SameSite=Strict/);
    assert.equal((await server.panel("POST", "/api/setup", { code: server.deneb.setupCode, password: PASSWORD })).status, 409);
    assert.equal((await server.panel("GET", "/api/state")).body.person.kind, "owner");
  });

  test("the keys are long and only stored encrypted", async () => {
    first = await server.createGame("First");
    second = await server.createGame("Second");
    for (const key of [first.serverKey, first.accessKey]) {
      // (512 random bits)
      assert.equal(Buffer.from(key.replace(/^dnb_(?:server|access)_/, ""), "base64url").length, 64);
    }
    await server.deneb.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    for (const name of readdirSync(server.dataDir).filter((file) => file.startsWith("deneb.sqlite"))) {
      const content = readFileSync(join(server.dataDir, name));
      assert.equal(content.includes(first.serverKey), false);
      assert.equal(content.includes(first.accessKey), false);
    }
  });

  test("a key is shown again only with the owner's password", async () => {
    const { body } = await server.panel("GET", `/api/games/${first.id}/keys`);
    const key = body.keys.find((candidate: any) => candidate.kind === "server");
    assert.equal((await server.panel("POST", `/api/games/${first.id}/keys/${key.id}/reveal`, { password: "wrong password" })).status, 403);
    const shown = await server.panel("POST", `/api/games/${first.id}/keys/${key.id}/reveal`, { password: PASSWORD });
    assert.equal(shown.body.token, first.serverKey);
    // (a key of another game is not found through this one)
    assert.equal((await server.panel("POST", `/api/games/${second.id}/keys/${key.id}/reveal`, { password: PASSWORD })).status, 404);
  });

  test("an access key opens exactly its own game", async () => {
    const person = await server.signIn(first.accessKey);
    const state = await person("GET", "/api/state");
    assert.deepEqual(state.body.games.map((game: any) => game.name), ["First"]);
    assert.equal((await person("GET", `/api/games/${first.id}/m/configs/tabs`)).status, 200);
    assert.equal((await person("GET", `/api/games/${second.id}`)).status, 404);
    assert.equal((await person("GET", `/api/games/${second.id}/m/configs/tabs`)).status, 404);
    for (const [method, path] of [
      ["GET", `/api/games/${first.id}/keys`], ["POST", "/api/games"], ["DELETE", `/api/games/${first.id}`], ["GET", "/api/modules"],
      ["GET", "/api/addresses"], ["POST", "/api/indexes/install"], ["GET", "/api/audit"], ["POST", "/api/password"],
    ] as const) {
      assert.equal((await person(method, path, method === "GET" ? undefined : {})).status, 403, path);
    }
  });

  test("a server key cannot open the panel, and an access key is no server key", async () => {
    await assert.rejects(server.signIn(first.serverKey));
    assert.equal((await server.gameServer(first.accessKey)("POST", "/v1/sync", {})).status, 401);
    assert.equal((await server.gameServer("dnb_server_wrong")("POST", "/v1/sync", {})).status, 401);
    assert.equal((await server.gameServer(first.serverKey)("POST", "/v1/sync", {})).status, 200);
    assert.equal((await server.gameServer(first.serverKey)("GET", `/api/games/${first.id}`)).status, 401);
  });

  test("a deleted key stops working at once, also for open sessions", async () => {
    const { body } = await server.panel("POST", `/api/games/${first.id}/keys`, { kind: "access", label: "Jan" });
    const person = await server.signIn(body.token);
    assert.equal((await person("GET", "/api/state")).body.person.label, "Jan");
    assert.equal((await server.panel("DELETE", `/api/games/${first.id}/keys/${body.id}`)).status, 200);
    assert.equal((await person("GET", `/api/games/${first.id}`)).status, 401);
    await assert.rejects(server.signIn(body.token));
  });

  test("other sites, plain HTTP from elsewhere and odd requests are refused", async () => {
    assert.equal((await server.request("POST", "/api/games", { name: "x" }, { Cookie: server.cookie })).status, 403);
    // (through the proxy without HTTPS)
    const plain = await server.request("GET", "/api/state", undefined, { "X-Forwarded-For": "8.8.8.8", "X-Forwarded-Proto": "http" });
    assert.equal(plain.body.code, "https_required");
    const secure = await server.request("GET", "/api/state", undefined, { "X-Forwarded-For": "8.8.8.8", "X-Forwarded-Proto": "https" });
    assert.equal(secure.status, 200);
    assert.equal((await server.request("GET", "/api/nothing")).status, 404);
    assert.equal((await server.request("DELETE", "/api/state", undefined, { "X-Deneb-Panel": "1" })).status, 405);
    assert.equal((await server.panel("POST", "/api/games", { name: "x".repeat(70_000) })).status, 413);
    assert.equal((await server.request("GET", "/health")).body.ok, true);
    // (the panel for every page, but never a file outside its folder)
    assert.match((await server.request("GET", "/whatever")).body, /<div id="app">/);
    assert.match((await server.request("GET", "/..%2fpackage.json")).body, /<div id="app">/);
  });

  test("wrong passwords lock their address out, and nobody else", async () => {
    const attack = (address: string) => server.request("POST", "/api/login", { secret: "not the password" },
      { "X-Deneb-Panel": "1", "X-Forwarded-For": address, "X-Forwarded-Proto": "https" });
    for (let attempt = 0; attempt < 10; attempt += 1) assert.equal((await attack("9.9.9.9")).status, 403);
    assert.equal((await attack("9.9.9.9")).status, 429);
    assert.equal((await attack("9.9.9.8")).status, 403);
  });

  test("everything is still there after a restart", async () => {
    await server.restart();
    assert.equal((await server.panel("GET", "/api/state")).body.person.kind, "owner");
    assert.equal((await server.gameServer(first.serverKey)("POST", "/v1/sync", {})).status, 200);
  });
});

describe("configs", () => {
  const server = new TestDeneb();
  let game: Awaited<ReturnType<TestDeneb["createGame"]>>;
  let tabs: string;
  const sync = async (data: object = {}, environment = "dev", job = "job-1") => {
    const { body } = await server.gameServer(game.serverKey, environment, job)("POST", "/v1/sync", { players: 3, modules: { configs: data } });
    return body.modules.configs;
  };

  before(async () => {
    await server.startWithOwner();
    game = await server.createGame("Game");
    tabs = `/api/games/${game.id}/m/configs/tabs`;
  });
  after(() => server.stop());

  test("a new game has a dev and a production tab", async () => {
    const { body } = await server.panel("GET", tabs);
    assert.deepEqual(body.tabs.map((tab: any) => [tab.id, tab.name, tab.revision, tab.liveRevision]),
      [["dev", "config dev", 0, null], ["production", "config production", 0, null]]);
    assert.deepEqual(await sync({ version: 0 }), { version: 0 });
  });

  test("saving changes nothing in the game; publishing arrives with the next turn of the loop", async () => {
    const saved = await server.panel("PUT", `${tabs}/dev`, { base: 0, rows: [row("economy.price", 5, { comment: "secret plan" })], note: "", publish: false });
    assert.equal(saved.body.tab.revision, 1);
    assert.equal(saved.body.tab.liveRevision, null);
    assert.equal((await sync({ version: 0 })).rows, undefined);

    const published = await server.panel("POST", `${tabs}/dev/publish`, { revision: 1 });
    assert.equal(published.body.tab.liveRevision, 1);
    const answer = await sync({ version: 0 });
    // (comments never leave Deneb)
    assert.deepEqual(answer.rows, [{ key: "economy.price", type: "number", value: 5, client: false }]);
    assert.ok(Math.abs(answer.version - Date.now()) < 60_000);
    // the same version is sent only once, and production has its own
    assert.deepEqual(await sync({ version: answer.version }), { version: answer.version });
    assert.deepEqual(await sync({ version: 0 }, "production", "job-2"), { version: 0 });
    assert.deepEqual(await sync({ version: 0 }, "unknown", "job-3"), { missing: true });
  });

  test("the panel sees which servers have the published version, and what they could not use", async () => {
    const { version } = await sync({ version: 0 });
    let { body } = await server.panel("GET", `${tabs}/dev`);
    assert.deepEqual(body.tab.servers, { total: 1, current: 0 });
    await sync({ version, problems: [{ key: "economy.price", message: "expects a string" }] });
    ({ body } = await server.panel("GET", `${tabs}/dev`));
    assert.deepEqual(body.tab.servers, { total: 1, current: 1 });
    assert.deepEqual(body.tab.problems, [{ key: "economy.price", message: "expects a string" }]);
  });

  test("going back to an old revision is a new version for the game", async () => {
    const before = (await sync({ version: 0 })).version;
    await server.panel("PUT", `${tabs}/dev`, { base: 1, rows: [row("economy.price", 9)], note: "", publish: true });
    const second = await sync({ version: before });
    assert.equal(second.rows[0].value, 9);
    await server.panel("POST", `${tabs}/dev/publish`, { revision: 1 });
    const back = await sync({ version: second.version });
    assert.equal(back.rows[0].value, 5);
    assert.ok(back.version > second.version);
    const { body } = await server.panel("GET", `${tabs}/dev`);
    assert.deepEqual([body.tab.revision, body.tab.liveRevision, body.rows[0].value, body.liveRows[0].value], [2, 1, 9, 5]);
  });

  test("two people who save the same tab do not overwrite each other", async () => {
    const person = await server.signIn(game.accessKey);
    assert.equal((await person("PUT", `${tabs}/dev`, { base: 2, rows: [row("economy.price", 10)], note: "", publish: false })).status, 200);
    const late = await server.panel("PUT", `${tabs}/dev`, { base: 2, rows: [row("economy.price", 11)], note: "", publish: true });
    assert.equal(late.status, 409);
    assert.equal(late.body.code, "conflict");
    assert.equal(late.body.baseRows[0].value, 9);
    assert.equal(late.body.rows[0].value, 10);
    assert.equal(late.body.tab.savedBy, "Team");
    // (nothing of the refused request happened)
    assert.equal((await server.panel("GET", `${tabs}/dev`)).body.tab.liveRevision, 1);
  });

  test("invalid rows are refused", async () => {
    for (const [rows, problem] of [
      [[row("a", 1), row("a", 2)], "key_twice"],
      [[row("a", 1), row("a.b", 2)], "key_inside"],
      [[row("a..b", 1)], "key_invalid"],
      [[row("a", "x", { type: "number" })], "number"],
      [[row("a", "Enum.KeyCode", { type: "enum" })], "enum"],
      [[{ key: "a" }], "rows"],
      ["nothing", "rows"],
    ] as const) {
      const answer = await server.panel("PUT", `${tabs}/dev`, { base: 3, rows, note: "", publish: false });
      assert.equal(answer.status, 422);
      assert.equal(answer.body.problem, problem);
    }
  });

  test("tabs can be added, copied, changed and deleted, but not while servers use them", async () => {
    const created = await server.panel("POST", tabs, { id: "test", name: "config test", from: "dev" });
    assert.equal(created.body.revision, 1);
    assert.equal((await server.panel("GET", `${tabs}/test`)).body.rows[0].value, 10);
    assert.equal((await server.panel("POST", tabs, { id: "test", name: "again" })).body.code, "tab_exists");
    await server.panel("PATCH", `${tabs}/test`, { name: "Renamed", color: "violet", move: -1 });
    const { body } = await server.panel("GET", tabs);
    assert.deepEqual(body.tabs.map((tab: any) => tab.id), ["dev", "test", "production"]);
    assert.deepEqual([body.tabs[1].name, body.tabs[1].color], ["Renamed", "violet"]);
    assert.equal((await server.panel("DELETE", `${tabs}/dev`)).body.code, "tab_in_use");
    assert.equal((await server.panel("DELETE", `${tabs}/test`)).status, 200);
    assert.equal((await server.panel("GET", `${tabs}/test`)).status, 404);
  });

  test("a game server sends its own values only when it is asked, one server at a time", async () => {
    assert.equal((await server.panel("POST", `${tabs}/production/defaults`)).status, 200);
    const asked = await sync({ version: 0 }, "production", "job-2");
    assert.equal(asked.wantDefaults, true);
    assert.equal((await sync({ version: 0 }, "production", "job-9")).wantDefaults, undefined);
    assert.equal((await server.panel("GET", `${tabs}/production/defaults`)).body.waiting, true);
    await sync({ version: 0, defaults: [{ key: "GameConfig.price", type: "number", value: 3 }] }, "production", "job-2");
    const { body } = await server.panel("GET", `${tabs}/production/defaults`);
    assert.equal(body.waiting, false);
    assert.deepEqual(body.rows, [{ key: "GameConfig.price", type: "number", value: 3, client: false, comment: "" }]);
  });

  test("a server that closes is gone at once", async () => {
    await server.gameServer(game.serverKey, "production", "job-2")("POST", "/v1/sync", { closing: true, modules: [] });
    const { body } = await server.panel("GET", `/api/games/${game.id}`);
    assert.equal(body.servers.some((live: any) => live.jobId === "job-2"), false);
  });

  test("the log says who did what", async () => {
    const { body } = await server.panel("GET", `/api/games/${game.id}/audit`);
    assert.ok(body.entries.some((entry: any) => entry.person === "Team" && entry.action === "configs: saved"));
    assert.ok(body.entries.some((entry: any) => entry.person === "owner" && entry.action === "configs: published"));
  });
});

describe("leaderboard", () => {
  const server = new TestDeneb();
  let game: Awaited<ReturnType<TestDeneb["createGame"]>>;
  let panel: string;
  let revision = Date.now() - 1_000_000;
  const score = (userId: number, value: number, board = "cash") => ({ userId, board, score: value, revision: revision += 1 });
  const sync = async (data: object, environment = "dev") =>
    (await server.gameServer(game.serverKey, environment)("POST", "/v1/sync", {
      joined: [{ userId: 1, name: "jan", displayName: "Jan" }], modules: { leaderboard: data },
    })).body.modules.leaderboard;
  const entries = async () => (await server.panel("GET", `${panel}/boards/dev/cash`)).body.entries.map((entry: any) => [entry.userId, entry.score, entry.position]);

  before(async () => {
    await server.startWithOwner();
    game = await server.createGame("Game");
    panel = `/api/games/${game.id}/m/leaderboard`;
  });
  after(() => server.stop());

  test("scores are ranked with names, and a top is only sent when it changed", async () => {
    const answer = await sync({ scores: [score(1, 50), score(2, 70), score(3, 70), score(4, 1e30)], seen: { cash: "" } });
    assert.deepEqual(answer.boards.cash.entries.map((entry: any) => entry.userId), [4, 2, 3, 1]);
    assert.deepEqual(answer.boards.cash.entries[3], { userId: 1, score: 50, name: "jan", displayName: "Jan" });
    assert.deepEqual((await sync({ scores: [], seen: { cash: answer.boards.cash.version } })).boards, {});
    const place = await server.gameServer(game.serverKey)("GET", "/v1/m/leaderboard/place?board=cash&userId=3");
    assert.deepEqual(place.body, { position: 3, score: 70 });
    assert.deepEqual((await server.gameServer(game.serverKey, "production")("GET", "/v1/m/leaderboard/place?board=cash&userId=3")).body, {});
  });

  test("an older score that comes late changes nothing, and invalid ones are left out", async () => {
    const old = { ...score(2, 1), revision: 5 };
    const future = { ...score(2, 2), revision: Date.now() + 3_600_000 };
    await sync({ scores: [old, future, { userId: "x" }, null, score(5, 10)] });
    assert.deepEqual(await entries(), [[4, 1e30, 1], [2, 70, 2], [3, 70, 3], [1, 50, 4], [5, 10, 5]]);
  });

  test("the lower score can be the better one, and the best one can count", async () => {
    await server.panel("PATCH", `${panel}/boards/dev/cash`, { direction: "asc", keep: "best" });
    assert.deepEqual((await entries()).map(([userId]: number[]) => userId), [5, 1, 2, 3, 4]);
    await sync({ scores: [score(5, 20), score(1, 3)] });
    assert.deepEqual((await entries()).slice(0, 2), [[1, 3, 1], [5, 10, 2]]);
  });

  test("hidden players are nowhere, and deleted players leave nothing", async () => {
    await server.panel("PUT", `${panel}/hidden/1`);
    assert.equal((await entries())[0][0], 5);
    assert.equal((await server.panel("GET", `${panel}/boards/dev/cash?q=ja`)).body.entries[0].position, null);
    assert.deepEqual((await server.gameServer(game.serverKey)("GET", "/v1/m/leaderboard/place?board=cash&userId=1")).body, {});
    assert.deepEqual((await server.panel("DELETE", `/api/games/${game.id}/players/1`)).body.failed, []);
    assert.deepEqual((await server.panel("GET", `${panel}/hidden`)).body.players, []);
    assert.deepEqual((await server.panel("GET", `${panel}/boards/dev/cash?q=1`)).body.entries, []);
    assert.deepEqual((await server.panel("GET", `/api/games/${game.id}/players?q=jan`)).body.players, []);
  });

  test("a module that is switched off does nothing", async () => {
    await server.panel("PUT", `/api/games/${game.id}/modules/leaderboard`, { enabled: false });
    const { body } = await server.gameServer(game.serverKey)("POST", "/v1/sync", { modules: { leaderboard: { scores: [] }, configs: {} } });
    assert.equal(body.errors.leaderboard, "module_not_enabled");
    assert.ok(body.modules.configs);
    assert.equal((await server.panel("GET", `${panel}/boards`)).status, 404);
  });

  test("a deleted game takes everything with it", async () => {
    assert.equal((await server.panel("DELETE", `/api/games/${game.id}`, { password: "wrong" })).status, 403);
    assert.equal((await server.panel("DELETE", `/api/games/${game.id}`, { password: PASSWORD })).status, 200);
    assert.equal((await server.gameServer(game.serverKey)("POST", "/v1/sync", {})).status, 401);
    assert.deepEqual((await server.panel("GET", "/api/state")).body.games, []);
  });
});
