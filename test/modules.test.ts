import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { buildIndex } from "../src/registry/build.ts";
import type { FetchBytes } from "../src/registry/source.ts";
import { ROOT, TestDeneb, tempFolder, writeTree } from "./helper.ts";

const manifest = (id: string, version = "1.0.0", extra: object = {}): string => JSON.stringify({
  id, name: id, version, description: "A test module", author: "Test", api: 1, server: "server.ts", ...extra,
});

// Like the private modules Deneb is meant to carry: clans with money, and a world that needs the clans
const CLANS = `
import { bonus } from "./bonus.ts";
type Body = { actionId: string; transferId: string; amount: number };
export default {
  migrations: ["CREATE TABLE clans (game TEXT, environment TEXT, money INTEGER, PRIMARY KEY (game, environment)) STRICT;"],
  setup(context: any) {
    const { db } = context;
    const money = (game: string, environment: string): number =>
      db.get("SELECT money FROM clans WHERE game = ? AND environment = ?", game, environment)?.money ?? 0;
    const deposit = (request: any) => {
      const body = request.body as Body;
      return context.once(request, ["action:" + body.actionId, "transfer:" + body.transferId], () => {
        db.run("INSERT INTO clans VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET money = money + excluded.money",
          request.game.id, request.server.environment, body.amount + bonus);
        if (body.amount > 1000) context.fail(409, "too_much");
        return { money: money(request.game.id, request.server.environment) };
      });
    };
    return {
      game: [
        { method: "POST", path: "deposit", handle: deposit },
        { method: "POST", path: "broken", handle: () => { throw new Error("a bug"); } },
        { method: "POST", path: "async", handle: (request: any) => context.once(request, "async", async () => 1) },
      ],
      sync: ({ game, server, data }: any) => {
        if (data.crash) throw new Error("a bug in sync");
        return { money: money(game.id, server.environment), apiLevel: server.apiLevel };
      },
      api: { money },
    };
  },
};`;
const WORLD = `
export default {
  setup(context: any) {
    const clans = context.use("clans");
    return {
      sync: ({ game, server }: any) => ({ tax: clans.money(game.id, server.environment) / 10 }),
      onPlayerDelete() { throw new Error("cannot"); },
    };
  },
};`;

describe("modules of your own", () => {
  const server = new TestDeneb();
  let game: Awaited<ReturnType<TestDeneb["createGame"]>>;
  const local = (path: string): string => join(server.dataDir, "modules", path);
  const sync = async (modules: object) => (await server.gameServer(game.serverKey)("POST", "/v1/sync", { modules })).body;
  const deposit = async (actionId: string, transferId: string, amount: number, environment = "dev") =>
    server.gameServer(game.serverKey, environment)("POST", "/v1/m/clans/deposit", { actionId, transferId, amount });
  const reload = async () => (await server.panel("POST", "/api/modules/reload")).body;

  before(async () => {
    await server.startWithOwner();
    game = await server.createGame("Game");
    writeTree(local("a-world"), { "deneb.module.json": manifest("world", "1.0.0", { dependencies: { clans: "1.2.0" } }), "server.ts": WORLD });
  });
  after(() => server.stop());

  test("a module waits for what it needs, then both run without a restart", async () => {
    let { modules } = await reload();
    assert.match(modules.find((module: any) => module.id === "world").error, /needs the module "clans"/);
    writeTree(local("z-clans"), { "deneb.module.json": manifest("clans", "1.3.0"), "server.ts": CLANS, "bonus.ts": "export const bonus: number = 0;" });
    ({ modules } = await reload());
    assert.deepEqual(modules.filter((module: any) => module.error !== undefined), []);
  });

  test("it is off until a game uses it", async () => {
    assert.equal((await sync({ clans: {} })).errors.clans, "module_not_enabled");
    assert.equal((await deposit("a0", "t0", 1)).status, 404);
    for (const id of ["clans", "world"]) await server.panel("PUT", `/api/games/${game.id}/modules/${id}`, { enabled: true });
    assert.deepEqual((await sync({ clans: {}, world: {} })).modules, { clans: { money: 0, apiLevel: 1 }, world: { tax: 0 } });
  });

  test("a retried action gets its first answer and counts once, also with a new action ID", async () => {
    assert.deepEqual((await deposit("a1", "t1", 100)).body, { result: { money: 100 }, replayed: false });
    assert.deepEqual((await deposit("a1", "t1", 100)).body, { result: { money: 100 }, replayed: true });
    assert.deepEqual((await deposit("a2", "t1", 100)).body, { result: { money: 100 }, replayed: true });
    assert.deepEqual((await deposit("a3", "t3", 50)).body, { result: { money: 150 }, replayed: false });
    // (keys count per environment)
    assert.deepEqual((await deposit("a1", "t1", 7, "production")).body, { result: { money: 7 }, replayed: false });
    assert.deepEqual((await sync({ world: {} })).modules.world, { tax: 15 });
  });

  test("a refused action changes nothing and may be tried again", async () => {
    const refused = await deposit("a4", "t4", 2000);
    assert.deepEqual([refused.status, refused.body.code], [409, "too_much"]);
    assert.deepEqual((await deposit("a4", "t4", 10)).body, { result: { money: 160 }, replayed: false });
    assert.equal((await deposit("", "t", 1)).status, 200); // ("action:" + "" is still a key)
    assert.equal((await server.gameServer(game.serverKey)("POST", "/v1/m/clans/async", {})).status, 500);
  });

  test("a module that fails does not stop the others", async () => {
    assert.equal((await server.gameServer(game.serverKey)("POST", "/v1/m/clans/broken", {})).body.error, "Internal error");
    const answer = await sync({ clans: { crash: true }, world: {}, configs: {} });
    assert.equal(answer.errors.clans, "internal");
    assert.deepEqual(Object.keys(answer.modules).sort(), ["configs", "world"]);
    assert.deepEqual((await server.panel("DELETE", `/api/games/${game.id}/players/5`)).body.failed, ["world"]);
  });

  test("a changed file, also one that is only imported, works after a reload; the data stays", async () => {
    writeTree(local("z-clans"), { "bonus.ts": "export const bonus: number = 1000;" });
    await reload();
    const answer = await deposit("a9", "t9", 1);
    assert.equal(answer.body.result.money > 1000, true);
    // (the world restarted with it and uses the new one)
    assert.equal((await sync({ world: {} })).modules.world.tax, answer.body.result.money / 10);
  });

  test("broken folders are reported, and cannot take over a built-in module", async () => {
    writeTree(local("bad-json"), { "deneb.module.json": "{" });
    writeTree(local("fake"), { "deneb.module.json": manifest("configs"), "server.ts": "export default {}" });
    writeTree(local("no-setup"), { "deneb.module.json": manifest("no-setup"), "server.ts": "export default {}" });
    writeTree(local("bad-sql"), { "deneb.module.json": manifest("bad-sql"), "server.ts": "export default { migrations: ['CREATE'], setup: () => ({}) }" });
    const { modules, problems } = await reload();
    assert.deepEqual(problems.map((problem: any) => problem.folder).sort(), ["local: bad-json", "local: fake"]);
    assert.match(modules.find((module: any) => module.id === "no-setup").error, /setup/);
    assert.ok(modules.find((module: any) => module.id === "bad-sql").error);
    assert.equal(modules.find((module: any) => module.id === "configs").origin, "built-in");
    assert.ok((await sync({ configs: {} })).modules.configs);
  });

  test("a module that is gone takes the ones that need it out", async () => {
    rmSync(local("z-clans"), { recursive: true });
    const { modules } = await reload();
    assert.match(modules.find((module: any) => module.id === "world").error, /not installed/);
    assert.equal((await sync({ world: {} })).errors.world, "module_not_running");
  });
});

describe("modules from an index", () => {
  const index = tempFolder();
  let tamper = false;
  const read: FetchBytes = async (url, maximum) => {
    const content = readFileSync(join(index, url.replace("https://index.test/", "")));
    if (content.length > maximum) throw new Error("too large");
    return tamper && url.endsWith("server.ts") ? Buffer.from(content.toString().replace("5", "6")) : content;
  };
  const server = new TestDeneb({}, { mainIndex: { name: "main", url: "https://index.test/" }, fetchBytes: read });
  let game: Awaited<ReturnType<TestDeneb["createGame"]>>;

  const release = (version: string, code: string): void => {
    writeTree(join(index, "plugins", "shop", version), {
      "deneb.module.json": manifest("shop", version, { web: "web/index.ts" }),
      "server.ts": code,
      "web/index.ts": "export const mount = (root: HTMLElement): (() => void) => { root.textContent = 'shop'; return () => undefined; };",
    });
    writeTree(index, { "index.json": buildIndex(index) });
  };
  const good = (answer: number, migrations: string): string =>
    `export default { migrations: ${migrations}, setup: ({ db }: any) => ({ sync: () => ({ answer: ${answer}, rows: db.all("SELECT name FROM items").length }) }) };`;
  const install = (version: string) => server.panel("POST", "/api/indexes/install", { index: "main", id: "shop", version });
  const sync = async () => (await server.gameServer(game.serverKey)("POST", "/v1/sync", { modules: { shop: {} } })).body;
  const create = "CREATE TABLE items (name TEXT); INSERT INTO items VALUES ('one');";

  before(async () => {
    mkdirSync(join(index, "plugins"));
    release("1.0.0", good(5, `["${create}"]`));
    await server.startWithOwner();
    game = await server.createGame("Game");
  });
  after(async () => {
    await server.stop();
    rmSync(index, { recursive: true });
  });

  test("files that do not match the index are refused", async () => {
    tamper = true;
    const answer = await install("1.0.0");
    tamper = false;
    assert.equal(answer.status, 422);
    assert.match(answer.body.error, /does not match the hash/);
    assert.equal((await server.panel("GET", "/api/modules")).body.modules.some((module: any) => module.id === "shop"), false);
  });

  test("a module is installed, switched on and used at once", async () => {
    assert.equal((await server.panel("GET", "/api/indexes")).body.offers[0].action, "install");
    assert.equal((await install("1.0.0")).status, 200);
    await server.panel("PUT", `/api/games/${game.id}/modules/shop`, { enabled: true });
    assert.deepEqual((await sync()).modules.shop, { answer: 5, rows: 1 });
  });

  test("the panel half is served without its types, and nothing else of the module", async () => {
    const { body } = await server.panel("GET", `/api/games/${game.id}`);
    const { web } = body.modules.find((module: any) => module.id === "shop");
    const file = await server.panel("GET", web);
    assert.equal(file.headers.get("content-type"), "text/javascript; charset=utf-8");
    assert.equal(file.body.includes("HTMLElement"), false);
    assert.equal((await server.panel("GET", web.replace("web/index.ts", "server.ts"))).status, 404);
    assert.equal((await server.panel("GET", web.replace("web/index.ts", "web%2f..%2fserver.ts"))).status, 404);
    assert.equal((await server.request("GET", web)).status, 401);
  });

  test("an update that does not start brings the old version and its data back", async () => {
    release("1.1.0", `export default { migrations: ["${create}", "DELETE FROM items;"], setup: () => { throw new Error("cannot start"); } };`);
    assert.equal((await server.panel("GET", "/api/indexes?fresh=1")).body.offers[0].action, "update");
    const answer = await install("1.1.0");
    assert.equal(answer.body.code, "update_failed");
    assert.match(answer.body.error, /cannot start/);
    assert.deepEqual((await sync()).modules.shop, { answer: 5, rows: 1 });
    assert.equal((await server.panel("GET", "/api/modules")).body.modules.find((module: any) => module.id === "shop").version, "1.0.0");
  });

  test("a good update keeps the data, also after a restart", async () => {
    release("1.2.0", good(7, `["${create}", "INSERT INTO items VALUES ('two');"]`));
    await server.panel("GET", "/api/indexes?fresh=1");
    assert.equal((await install("1.2.0")).status, 200);
    assert.deepEqual((await sync()).modules.shop, { answer: 7, rows: 2 });
    await server.restart();
    assert.deepEqual((await sync()).modules.shop, { answer: 7, rows: 2 });
  });

  test("a removed module keeps its data unless it is deleted too", async () => {
    assert.equal((await server.panel("DELETE", "/api/modules/configs")).body.code, "not_removable");
    await server.panel("DELETE", "/api/modules/shop");
    assert.equal((await sync()).errors.shop, "module_not_enabled");
    await install("1.2.0");
    assert.equal((await sync()).modules.shop.rows, 2);
    await server.panel("DELETE", "/api/modules/shop?data=1");
    await install("1.0.0");
    assert.equal((await sync()).modules.shop.rows, 1);
  });
});

test("the example from the main index works", async () => {
  const read: FetchBytes = async (url) => readFileSync(join(ROOT, "plugin-index", url.replace("https://index.test/", "")));
  const server = await new TestDeneb({}, { mainIndex: { name: "main", url: "https://index.test/" }, fetchBytes: read }).startWithOwner();
  try {
    const game = await server.createGame("Game");
    const path = `/api/games/${game.id}/m/announcements/messages`;
    const sync = async (data: object, job = "job-1", environment = "production") =>
      (await server.gameServer(game.serverKey, environment, job)("POST", "/v1/sync", { modules: { announcements: data } })).body.modules.announcements;
    assert.equal((await server.panel("POST", "/api/indexes/install", { index: "main", id: "announcements", version: "1.0.0" })).status, 200);
    await server.panel("PUT", `/api/games/${game.id}/modules/announcements`, { enabled: true });

    const { last } = await sync({ started: false });
    assert.equal((await server.panel("POST", path, { environment: "production", text: "  ", seconds: 5 })).body.code, "invalid_text");
    assert.equal((await server.panel("POST", path, { environment: "production", text: "Update soon!", seconds: 5 })).body.servers, 1);
    const answer = await sync({ last, started: true });
    assert.deepEqual(answer.messages, [{ text: "Update soon!", seconds: 5 }]);
    // each server gets it once, new servers and other environments do not
    assert.deepEqual((await sync({ last: answer.last, started: true })).messages, []);
    assert.deepEqual((await sync({ started: false }, "job-2")).messages, []);
    assert.deepEqual((await sync({ last: 0, started: true }, "job-3", "dev")).messages, []);
    assert.deepEqual((await server.panel("GET", path)).body.environments, ["dev", "production"]);
  } finally {
    await server.stop();
  }
});
