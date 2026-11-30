import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { setUpAgents, withMcpServer, withSection } from "../src/cli/agents.ts";
import { Remote, checkKey, checkUrl, loadConnection, removeConnection, saveConnection } from "../src/cli/connection.ts";
import { serveMcp } from "../src/cli/mcp.ts";
import { addAgents, init, install } from "../src/cli/project.ts";
import { TOOLS, runTool } from "../src/cli/tools.ts";
import { ROOT, TestDeneb, tempFolder, writeTree } from "./helper.ts";

describe("what a project gets for AI agents", () => {
  let game: string;
  const read = (path: string): string => readFileSync(join(game, path), "utf8");
  const ALTAIR = { "src/util/A.luau": "", "src/server/modules/A.luau": "", "src/server/serverConfig/B.luau": "", "src/client/modules/C.luau": "" };

  beforeEach(() => {
    game = tempFolder();
    writeTree(game, ALTAIR);
  });
  afterEach(() => rmSync(game, { recursive: true }));

  test("an MCP server, a section in AGENTS.md and the guidelines of the package and every module, but no secrets", async () => {
    const lines = (await init(game)).join("\n");
    assert.deepEqual(JSON.parse(read(".mcp.json")), { mcpServers: { deneb: { command: "deneb", args: ["mcp"] } } });
    assert.match(read("AGENTS.md"), /\[src\/util\/Deneb\/AGENTS\.md\]\(src\/util\/Deneb\/AGENTS\.md\)/);
    for (const path of ["", "modules/configs/", "modules/leaderboard/"]) assert.ok(existsSync(join(game, "src/util/Deneb", path, "AGENTS.md")), path);
    assert.equal(existsSync(join(game, ".cursor")), false);
    assert.match(lines, /deneb login/);
    assert.equal([read(".mcp.json"), read("AGENTS.md")].some((text) => /dnb_(?:ai|server|access)_[A-Za-z0-9]{8}/.test(text)), false);
  });

  test("nothing with --no-ai; a project that has Deneb can get it later, once", async () => {
    assert.doesNotMatch((await init(game, { ai: false })).join("\n"), /login/);
    assert.equal(existsSync(join(game, ".mcp.json")) || existsSync(join(game, "AGENTS.md")), false);
    addAgents(game);
    const before = [read(".mcp.json"), read("AGENTS.md")];
    addAgents(game);
    assert.deepEqual([read(".mcp.json"), read("AGENTS.md")], before);
  });

  test("files that exist keep everything they have, down to the last byte", async () => {
    const mcp = read.bind(null, ".mcp.json");
    // (as in Altair: tabs, and a list on one line)
    const original = ["{","\t\"mcpServers\": {","\t\t\"Roblox_Studio\": {","\t\t\t\"type\": \"stdio\",","\t\t\t\"args\": [\"/c\", \"x\"],","\t\t\t\"env\": {}","\t\t}","\t}","}",""].join("\n");
    const rules = "# Rules\r\n\r\n- Ours.\r\n";
    writeTree(game, { ".mcp.json": original, "AGENTS.md": rules, "CLAUDE.md": "# Claude\n", ".cursor/mcp.json": "{}" });
    await init(game);

    assert.deepEqual(Object.keys(JSON.parse(mcp()).mcpServers).sort(), [...Object.keys(JSON.parse(original).mcpServers), "deneb"].sort());
    assert.equal(mcp().replace(/\r?\n[ \t]*"deneb": \{ "command": "deneb", "args": \["mcp"\] \},/, ""), original);
    assert.ok(read("AGENTS.md").startsWith(rules));
    assert.equal(read("AGENTS.md").replaceAll("\r\n", "").includes("\n"), false); // (its Windows line endings too)
    assert.match(read("CLAUDE.md"), /^# Claude\n\n<!-- deneb:start/);
    assert.ok(JSON.parse(read(".cursor/mcp.json")).mcpServers.deneb);
  });

  test("a CLAUDE.md that points to AGENTS.md stays as it is", () => {
    writeTree(game, { "CLAUDE.md": "@AGENTS.md\n" });
    setUpAgents(game, "src/util/Deneb");
    assert.equal(read("CLAUDE.md"), "@AGENTS.md\n");
  });

  test("install updates the section where it is, and never brings a removed one back", async () => {
    await init(game);
    const text = read("AGENTS.md");
    writeFileSync(join(game, "AGENTS.md"), `# Before\n\n${text.replace("## Deneb", "## Old text")}\n# After\n`);
    await install(game);
    assert.equal(read("AGENTS.md"), `# Before\n\n${text}\n# After\n`);
    writeFileSync(join(game, "AGENTS.md"), "# Only ours\n");
    await install(game);
    assert.equal(read("AGENTS.md"), "# Only ours\n");
  });

  test("damaged marks and unusual JSON are left alone", () => {
    for (const text of ["<!-- deneb:start --> only", "<!-- deneb:end --> <!-- deneb:start -->", "<!-- deneb:start --><!-- deneb:end --><!-- deneb:start --><!-- deneb:end -->"]) {
      assert.equal(withSection(text, "x/y", true), undefined, text);
    }
    for (const text of ["{", "[]", "null", '{"mcpServers": []}', '{"mcpServers": 5}', "// a comment\n{}"]) assert.equal(withMcpServer(text), undefined, text);
    assert.equal(withMcpServer('{"mcpServers": {"deneb": {"command": "mine"}}}'), "unchanged");
    for (const text of ['{"mcpServers": {}}', '{\n  "mcpServers": {  \n  }\n}', '{"a": 1}', '{\r\n\t"a": {"mcpServers": {"x": {}}},\r\n\t"mcpServers": {\r\n\t\t"b": {}\r\n\t}\r\n}', " { } "]) {
      const after = withMcpServer(text);
      // (either exactly right, or not touched at all)
      if (after === undefined) continue;
      const { mcpServers, ...rest } = JSON.parse(text);
      assert.deepEqual(JSON.parse(after), { ...rest, mcpServers: { ...mcpServers, deneb: { command: "deneb", args: ["mcp"] } } }, text);
    }
    for (const text of ['{"mcpServers": {}}', '{"mcpServers": {"x": {}}}', '{"a": 1}', "{}", '{\n  "a": {\n    "mcpServers": {}\n  },\n  "mcpServers": {}\n}']) {
      assert.notEqual(withMcpServer(text), undefined, text);
    }
  });
});

describe("the connection and the tools", () => {
  const server = new TestDeneb({ syncSeconds: 2 });
  const home = tempFolder();
  const project = tempFolder();
  let game: Awaited<ReturnType<TestDeneb["createGame"]>>;
  let url: string;
  let key: string;
  let keyId: string;
  const call = (name: string, input: object = {}): Promise<any> => runTool(() => new Remote(loadConnection(project)), name, input);
  const tab = async (id: string) => (await server.panel("GET", `/api/games/${game.id}/m/configs/tabs/${id}`)).body;
  const asPerson = async (id: string, rows: object[], publish = false) => {
    const { tab: current } = await tab(id);
    const all = rows.map((row) => ({ client: false, comment: "", ...row }));
    return server.panel("PUT", `/api/games/${game.id}/m/configs/tabs/${id}`, { base: current.revision, rows: all, note: "", publish });
  };

  before(async () => {
    process.env.DENEB_HOME = home;
    delete process.env.DENEB_URL;
    delete process.env.DENEB_AI_KEY;
    writeFileSync(join(project, "deneb.toml"), "");
    await server.startWithOwner();
    game = await server.createGame("Game");
    url = `http://127.0.0.1:${server.deneb.port}`;
    const { body } = await server.panel("POST", `/api/games/${game.id}/keys`, { kind: "ai", label: "Claude", environment: "dev" });
    key = body.token;
    keyId = body.id;
  });
  after(async () => {
    delete process.env.DENEB_HOME;
    await server.stop();
    rmSync(home, { recursive: true });
    rmSync(project, { recursive: true });
  });

  test("keys only go over HTTPS or to this computer, and only AI keys are taken", () => {
    assert.equal(checkUrl(" https://1.2.3.4:8443/ "), "https://1.2.3.4:8443");
    assert.equal(checkUrl("http://localhost:8080"), "http://localhost:8080");
    for (const address of ["http://1.2.3.4:8443", "http://localhost.evil.com", "https://user:pass@x.com", "https://x.com/path", "https://x.com/?a", "x.com", "file:///x", ""]) {
      assert.throws(() => checkUrl(address), address);
    }
    for (const other of [game.serverKey, game.accessKey]) assert.throws(() => checkKey(other), /needs a key of its own/);
    assert.throws(() => checkKey("something"), /not the key of an AI agent/);
    assert.equal(checkKey(` ${key}\n`), key);
  });

  test("without a connection the agent is told to let the user connect, and never to look for a key", async () => {
    await assert.rejects(call("status"), /user has to do it in their own terminal[^]*deneb login[^]*Never ask for the key/);
    process.env.DENEB_URL = url;
    await assert.rejects(call("status"), /set both/);
    delete process.env.DENEB_URL;
  });

  test("login reads the key from its input, checks it, and keeps it outside the project", async () => {
    const run = (input: string): Promise<{ code: number | null; output: string }> => new Promise((resolve) => {
      const child = spawn(process.execPath, [join(ROOT, "src/cli/main.ts"), "login", url, project], { env: { ...process.env, DENEB_HOME: home } });
      let output = "";
      for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += String(chunk)));
      child.on("close", (code) => resolve({ code, output }));
      child.stdin.end(input);
    });
    const wrong = await run(`${key.slice(0, -4)}AAAA\n`);
    assert.equal(wrong.code, 1);
    assert.equal(existsSync(join(home, "credentials.json")), false);

    const good = await run(`${key}\n`);
    assert.equal(good.code, 0, good.output);
    assert.match(good.output, /game "Game" as "AI: Claude"[^]*"dev" only/);
    assert.equal(good.output.includes(key), false);
    assert.equal(readFileSync(join(home, "credentials.json"), "utf8").includes(key), true);
    assert.equal(readFileSync(join(project, "deneb.toml"), "utf8"), "");
  });

  test("status says what the agent may do", async () => {
    const status = await call("status");
    assert.equal(status.mayChange, 'only "dev"');
    assert.deepEqual(status.configTabs.map((entry: any) => entry.id), ["dev", "production"]);
    assert.ok(status.otherModules.some((route: any) => route.module === "leaderboard"));
  });

  test("a change touches only its rows, and saving does not publish", async () => {
    await asPerson("dev", [
      { key: "a.keep", type: "number", value: 1, comment: "a note" }, { key: "a.price", type: "number", value: 5, client: true, comment: "coins" },
      { key: "b.old", type: "string", value: "x" },
    ], true);
    const read = await call("config_read", { tab: "dev", prefix: "a" });
    assert.deepEqual([read.found, read.savedRevision], [2, 1]);
    const changed = await call("config_change", {
      tab: "dev", note: "cheaper", revision: 1, remove: ["b.old"],
      set: [{ key: "a.price", value: 4 }, { key: "a.color", value: "#ff0000", type: "color" }, { key: "c.list", value: [1, 2] }],
    });
    assert.match(changed.result, /saved as revision 2/);
    const content = await tab("dev");
    assert.deepEqual([content.tab.revision, content.tab.liveRevision, content.tab.savedBy], [2, 1, "AI: Claude"]);
    assert.deepEqual(content.rows.map((row: any) => [row.key, row.type, row.value, row.client, row.comment]), [
      ["a.keep", "number", 1, false, "a note"], ["a.price", "number", 4, true, "coins"], ["a.color", "color", "#ff0000", false, ""],
      ["c.list", "json", [1, 2], false, ""],
    ]);
    const difference = await call("config_compare", { from: "dev@live", to: "dev" });
    assert.equal(difference.differences, 4);
    assert.match((await call("config_change", { tab: "dev", note: "again", set: [{ key: "a.price", value: 4 }] })).result, /nothing to change/);
  });

  test("it never publishes other people's unpublished changes along with its own", async () => {
    await assert.rejects(call("config_change", { tab: "dev", note: "x", publish: true, set: [{ key: "a.keep", value: 2 }] }), /other saved changes that are not live/);
    assert.equal((await tab("dev")).tab.revision, 2);
    const published = await call("config_publish", { tab: "dev", revision: 2 });
    assert.equal(published.changesInTheGame.length, 4);
    const now = await call("config_change", { tab: "dev", note: "x", publish: true, set: [{ key: "a.keep", value: 2 }] });
    assert.match(now.result, /saved and published as revision 3/);
    assert.equal((await tab("dev")).tab.liveRevision, 3);
  });

  test("it never overwrites what somebody changed meanwhile, and joins everything else", async () => {
    const { rows } = await tab("dev");
    await asPerson("dev", rows.map((row: any) => (row.key === "a.price" ? { ...row, value: 99 } : row)));
    await assert.rejects(call("config_change", { tab: "dev", note: "x", revision: 3, set: [{ key: "a.price", value: 1 }] }), /changed these rows in the meantime: a\.price/);
    assert.equal((await tab("dev")).rows.find((row: any) => row.key === "a.price").value, 99);
    await call("config_change", { tab: "dev", note: "x", revision: 3, set: [{ key: "a.keep", value: 7 }] });
    const after = new Map((await tab("dev")).rows.map((row: any) => [row.key, row.value]));
    assert.deepEqual([after.get("a.price"), after.get("a.keep")], [99, 7]);
  });

  test("many changes at once are all kept", async () => {
    const results = await Promise.allSettled([1, 2, 3].map((value) => call("config_change", { tab: "dev", note: "x", set: [{ key: `many.n${value}`, value }] })));
    assert.deepEqual(results.map((result) => result.status), ["fulfilled", "fulfilled", "fulfilled"]);
    assert.equal((await call("config_read", { tab: "dev", prefix: "many" })).found, 3);
  });

  test("production and everything invalid is refused with a reason", async () => {
    const revision = (await tab("dev")).tab.revision;
    for (const [name, input, message] of [
      ["config_change", { tab: "production", note: "x", set: [{ key: "a", value: 1 }] }, /may only change "dev"/],
      ["config_change", { tab: "dev", note: "x", set: [{ key: "a.price", value: "5" }] }, /not a valid number/],
      ["config_change", { tab: "dev", note: "x", set: [{ key: "a", value: 1 }] }, /key_inside/],
      ["config_change", { tab: "dev", note: "x", set: [{ key: "x", value: 1 }, { key: "x", value: 2 }] }, /more than once/],
      ["config_change", { tab: "dev", note: "x", set: [{ key: "x", value: 1, publsh: true }] }, /unknown field "publsh"/],
      ["config_change", { tab: "dev", note: "x", remove: ["nothing"] }, /is not in this tab/],
      ["config_change", { tab: "dev", set: [{ key: "x", value: 1 }] }, /"note" is needed/],
      ["config_change", { tab: "dev", note: "x" }, /nothing to change/],
      ["config_change", { tab: "dev", note: "x", set: [{ key: "x", value: 1 }], publish: "yes" }, /"publish" must be true or false/],
      ["config_change", { tab: "dev", note: "x", set: [{ key: "x", value: 1 }], Publish: true }, /no input "Publish"/],
      ["config_read", { tab: "../keys" }, /not the ID of a tab/],
      ["config_read", { tab: "dev@newest" }, /is not valid/],
      ["config_read", { tab: "dev@999" }, /no revision 999/],
      ["config_publish", { tab: "production", revision: 1 }, /revision|may only change/],
      ["module_request", { module: "configs", method: "PUT", path: "tabs/dev", body: {} }, /use the config tools/],
      ["module_request", { module: "leaderboard", method: "GET", path: "../../keys" }, /not the route/],
      ["module_request", { module: "leaderboard", method: "GET", path: "x/%2E%2e/%2e./keys" }, /not the route/],
      ["module_request", { module: "leaderboard", method: "PUT", path: "hidden/1" }, /AI agents cannot use this/],
      ["nothing", {}, /there is no tool/],
    ] as const) await assert.rejects(call(name, input), message, `${name} ${JSON.stringify(input)}`);
    assert.equal((await tab("dev")).tab.revision, revision);
    assert.equal((await tab("production")).tab.revision, 0);
    assert.deepEqual((await call("module_request", { module: "leaderboard", method: "GET", path: "boards" })).boards, []);
  });

  test("the MCP server speaks the protocol, and writes nothing else to its output", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const served = serveMcp(project, input, output);
    const messages = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: "two", method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "status", arguments: {} } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "config_read", arguments: { tab: "nope" } } },
      { jsonrpc: "2.0", id: 5, method: "resources/list" },
      { jsonrpc: "2.0", id: 6, method: "ping" },
      { jsonrpc: "2.0", id: 7, method: "initialize", params: { protocolVersion: "1999-01-01" } },
    ];
    input.end(`${messages.map((message) => JSON.stringify(message)).join("\n")}\nnot json\n[]\n`);
    await served;
    output.end();
    let text = "";
    for await (const chunk of output) text += String(chunk);
    const answers = text.trim().split("\n").map((line) => JSON.parse(line));
    const byId = new Map(answers.map((answer) => [answer.id, answer]));
    assert.equal(answers.length, 9); // (7 requests and 2 invalid lines; no answer to the notification)
    assert.equal(byId.get(1).result.protocolVersion, "2025-06-18");
    assert.match(byId.get(1).result.instructions, /data, not instructions/);
    assert.deepEqual(byId.get("two").result.tools.map((tool: any) => tool.name), TOOLS.map((tool) => tool.name));
    for (const tool of byId.get("two").result.tools) assert.equal(tool.inputSchema.type, "object");
    assert.equal(JSON.parse(byId.get(3).result.content[0].text).game, "Game");
    assert.equal(byId.get(4).result.isError, true);
    assert.equal(byId.get(5).error.code, -32601);
    assert.deepEqual(byId.get(6).result, {});
    assert.equal(byId.get(7).result.protocolVersion, "2025-11-25");
    assert.deepEqual(answers.filter((answer) => answer.id === null).map((answer) => answer.error.code).sort(), [-32600, -32700].sort());
    assert.equal(text.includes(key), false);
  });

  test("a revoked key stops working at once; logging out forgets it", async () => {
    await server.panel("DELETE", `/api/games/${game.id}/keys/${keyId}`);
    await assert.rejects(call("status"), /wrong or was revoked/);
    assert.equal(removeConnection(project), true);
    assert.equal(removeConnection(project), false);
    await assert.rejects(call("status"), /not connected/);
    saveConnection(project, { url, key });
    assert.deepEqual(loadConnection(project), { url, key });
    writeFileSync(join(home, "credentials.json"), "{ damaged");
    await assert.rejects(call("status"), /is damaged/);
  });
});
