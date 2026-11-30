import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { newModule } from "../src/cli/author.ts";
import { detectLayout, init, install, search, type Sources } from "../src/cli/project.ts";
import { buildIndex } from "../src/registry/build.ts";
import { tempFolder, writeTree } from "./helper.ts";

describe("deneb in a game's project", () => {
  let folder: string;
  let game: string;
  let index: string;
  let requests: string[];
  const sources: Sources = {
    main: { name: "main", url: "https://index.test/" },
    read: async (url) => {
      requests.push(url);
      return readFileSync(join(index, url.replace("https://index.test/", "")));
    },
  };
  const read = (path: string): string => readFileSync(join(game, path), "utf8");
  const has = (path: string): boolean => existsSync(join(game, path));
  const release = (id: string, version: string, extra: object = {}, luau = `return { id = "${id}" }`): void => {
    writeTree(join(index, "plugins", id, version), {
      "deneb.module.json": JSON.stringify({ id, name: id, version, description: `About ${id}`, author: "a", api: 1, server: "server.ts", roblox: "roblox", ...extra }),
      "server.ts": "export default { setup: () => ({}) };",
      "roblox/init.luau": luau,
    });
    writeTree(index, { "index.json": buildIndex(index) });
  };

  beforeEach(() => {
    folder = tempFolder();
    game = join(folder, "game");
    index = join(folder, "index");
    requests = [];
    writeTree(game, {
      "src/util/Core/Logger.luau": "", "src/server/modules/A.luau": "", "src/server/serverConfig/B.luau": "", "src/client/modules/C.luau": "",
    });
  });
  afterEach(() => rmSync(folder, { recursive: true }));

  test("init works without a network and prepares the game", async () => {
    assert.equal(detectLayout(game), "altair");
    const lines = await init(game, {}, sources);
    assert.deepEqual(requests, []);
    assert.match(lines.join("\n"), /layout: altair/);
    assert.match(read("deneb.toml"), /package = "src\/util\/Deneb"/);
    for (const path of ["init.luau", "Http.luau", "Types.luau", "modules/configs/init.luau", "modules/configs/Values.luau", "modules/leaderboard/init.luau"]) {
      assert.ok(has(`src/util/Deneb/${path}`), path);
    }
    assert.match(read("src/server/serverConfig/DenebConfig.luau"), /require\(ReplicatedStorage\.util\.Deneb\)/);
    assert.ok(has("src/server/modules/DenebController.luau") && has("src/client/modules/DenebClient.luau"));
    // (nothing secret may reach the clients' side)
    assert.equal(read("src/util/Deneb/init.luau").includes("TO_CHANGE"), false);
    await assert.rejects(init(game, {}, sources), /already a deneb\.toml/);
  });

  test("init finds Vega projects and leaves files alone that exist", async () => {
    writeTree(game, { "vega.toml": "", "src/client/controllers/DenebClient.luau": "mine" });
    const lines = await init(game, {}, sources);
    assert.ok(has("src/shared/modules/Deneb/init.luau"));
    assert.ok(has("src/server/controllers/DenebController.luau"));
    assert.equal(read("src/client/controllers/DenebClient.luau"), "mine");
    assert.match(lines.join("\n"), /Kept src\/client\/controllers\/DenebClient\.luau/);
  });

  test("init in any other project installs only the package, and fails cleanly", async () => {
    const other = join(folder, "other");
    writeTree(other, { "src/shared/x.luau": "" });
    await assert.rejects(init(other, { package: "src" }, sources), /--package/);
    await assert.rejects(init(other, { package: "../outside/x" }, sources), /--package/);
    assert.equal(existsSync(join(other, "deneb.toml")), false);
    assert.match((await init(other, {}, sources)).join("\n"), /Start the package yourself/);
    assert.ok(existsSync(join(other, "src/shared/Deneb/init.luau")));
  });

  test("modules come from the index, with their dependencies, and the lock keeps their versions", async () => {
    release("clans", "1.0.0");
    release("world", "1.0.0", { dependencies: { clans: "1.0.0" } });
    await init(game, {}, sources);
    appendFileSync(join(game, "deneb.toml"), 'world = "1.0.0"\n');
    const lines = await install(game, {}, sources);
    assert.match(lines.join("\n"), /clans 1\.0\.0 \(index:main\)[^]*world 1\.0\.0/);
    assert.ok(has("src/util/Deneb/modules/clans/init.luau"));

    release("clans", "1.1.0", {}, "return { id = 'clans', new = true }");
    release("clans", "2.0.0");
    assert.match((await install(game, {}, sources)).join("\n"), /clans 1\.0\.0/);
    assert.match((await install(game, { update: true }, sources)).join("\n"), /clans 1\.1\.0/);
    assert.match(read("src/util/Deneb/modules/clans/init.luau"), /new = true/);

    // a published version that changed is refused
    const file = join(index, "plugins/clans/1.1.0/roblox/init.luau");
    writeFileSync(file, "return { id = 'clans', evil = true }");
    writeTree(index, { "index.json": buildIndex(index) });
    await assert.rejects(install(game, {}, sources), /not the same as when deneb\.lock was made/);
    assert.equal(read("src/util/Deneb/modules/clans/init.luau").includes("evil"), false);
    assert.deepEqual(await search(game, "WORLD", sources), ['world = "1.0.0"  About world']);
  });

  test("a private module is taken from its folder", async () => {
    newModule(join(folder, "deneb-clans"), "clans");
    await init(game, {}, sources);
    appendFileSync(join(game, "deneb.toml"), 'clans = { path = "../deneb-clans" }\n');
    await install(game, {}, sources);
    assert.deepEqual(requests, []);
    assert.match(read("src/util/Deneb/modules/clans/init.luau"), /id = "clans"/);
    // (its changes can be installed at any time)
    writeFileSync(join(folder, "deneb-clans/roblox/init.luau"), 'return { id = "clans", changed = true }\n');
    await install(game, {}, sources);
    assert.match(read("src/util/Deneb/modules/clans/init.luau"), /changed/);
  });

  test("files changed by hand are never lost without --force, and others are never touched", async () => {
    await init(game, {}, sources);
    const http = "src/util/Deneb/Http.luau";
    const original = read(http);
    // (a checkout with Windows line endings is no change)
    writeFileSync(join(game, http), original.replaceAll("\n", "\r\n"));
    await install(game, {}, sources);
    writeFileSync(join(game, http), `${original}-- mine`);
    writeFileSync(join(game, "src/util/Deneb/Mine.luau"), "return 1");
    await assert.rejects(install(game, {}, sources), /changed by hand[^]*Http\.luau/);
    assert.match(read(http), /-- mine/);
    await install(game, { force: true }, sources);
    assert.equal(read(http), original);
    assert.equal(read("src/util/Deneb/Mine.luau"), "return 1");
  });

  test("a module that is no longer wanted is removed with its folder", async () => {
    await init(game, {}, sources);
    writeFileSync(join(game, "deneb.toml"), read("deneb.toml").replace(/^leaderboard = .*$/m, ""));
    await install(game, {}, sources);
    assert.equal(has("src/util/Deneb/modules/leaderboard"), false);
    assert.ok(has("src/util/Deneb/modules/configs/init.luau"));
  });

  test("mistakes in deneb.toml and deneb.lock are explained", async () => {
    await init(game, {}, sources);
    const good = read("deneb.toml");
    for (const [change, message] of [
      ['clans = "latest"', /must be a version/], ['clans = { index = "studio", version = "1.0.0" }', /not under \[indexes\]/],
      ['Clans = "1.0.0"', /not a module ID/], ['clans = { path = "../nothing" }', /does not exist/], ["clans = ", /not valid TOML/],
    ] as const) {
      writeFileSync(join(game, "deneb.toml"), `${good}${change}\n`);
      await assert.rejects(install(game, {}, sources), message);
    }
    writeFileSync(join(game, "deneb.toml"), good);
    writeFileSync(join(game, "deneb.lock"), `${read("deneb.lock")}"../../outside.txt" = "x"\n`);
    await assert.rejects(install(game, {}, sources), /invalid file name/);
  });
});
