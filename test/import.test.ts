import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { crc32 } from "node:zlib";
import { newModule, pack } from "../src/cli/author.ts";
import { contentHash, readFolder, type ModuleFiles } from "../src/registry/files.ts";
import { MAX_ZIP_BYTES, readZip, writeZip } from "../src/registry/zip.ts";
import { PASSWORD, TestDeneb, tempFolder } from "./helper.ts";

const manifest = (id: string, version = "1.0.0"): string => JSON.stringify({
  id, name: id, version, description: "A private module", author: "Test", api: 1, server: "server.ts",
});
const files = (entries: Record<string, string>): ModuleFiles => new Map(Object.entries(entries).map(([path, text]) => [path, Buffer.from(text)]));
const moduleFiles = (id: string, version = "1.0.0", server = "export default { setup: () => ({ sync: () => ({ version: 1 }) }) };"): ModuleFiles =>
  files({ "deneb.module.json": manifest(id, version), "server.ts": server });

describe(".zip files of modules", () => {
  test("come back as they were, and the same files give the same .zip file", () => {
    const original = new Map([...moduleFiles("clans"), ["web/empty.css", Buffer.alloc(0)], ["web/image.png", Buffer.from([137, 80, 13, 10, 0, 255])]]);
    const zip = writeZip(original);
    assert.deepEqual(readZip(zip), new Map([...original].sort(([left], [right]) => (left < right ? -1 : 1))));
    assert.deepEqual(writeZip(new Map([...original].reverse())), zip);
  });

  test("the folder itself may be inside; hidden files, dependencies and macOS files are left out", () => {
    const inside = [...moduleFiles("clans")].map(([path, content]) => [`my-clans/${path}`, content] as const);
    const extra = files({
      "my-clans/.git/config": "x", "my-clans/.env": "SECRET=1", "my-clans/node_modules/a/index.js": "x", "__MACOSX/my-clans/._server.ts": "x",
    });
    assert.deepEqual([...readZip(writeZip(new Map([...inside, ...extra]))).keys()], ["deneb.module.json", "server.ts"]);
  });

  test("the ones Windows PowerShell makes work (it writes \"\\\" between folders)", { skip: process.platform !== "win32" }, () => {
    const folder = tempFolder();
    newModule(join(folder, "shop"), "shop");
    execFileSync("powershell.exe", ["-NoProfile", "-Command", "Compress-Archive -Path $env:SOURCE -DestinationPath $env:TARGET"], {
      env: { ...process.env, SOURCE: join(folder, "shop"), TARGET: join(folder, "shop.zip") },
    });
    const packed = readZip(readFileSync(join(folder, "shop.zip")));
    assert.equal(contentHash(packed), contentHash(readFolder(join(folder, "shop"))));
    rmSync(folder, { recursive: true });
  });

  test("dangerous, damaged and oversized ones are refused", () => {
    const good = writeZip(moduleFiles("clans"));
    const changed = (change: (zip: Buffer) => void): Buffer => {
      const copy = Buffer.from(good);
      change(copy);
      return copy;
    };
    const central = good.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    const end = good.length - 22;
    // (a file that unpacks to far more than it says)
    const bomb = writeZip(files({ "deneb.module.json": manifest("clans"), "server.ts": " ".repeat(900_000) }));
    const second = bomb.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    bomb.writeUInt32LE(10, second + 24);
    for (const [zip, message] of [
      [Buffer.from("not a zip file at all, only text"), /not a complete/],
      [Buffer.alloc(0), /not a complete/],
      [good.subarray(0, good.length - 5), /not a complete/],
      [changed((copy) => copy.writeUInt16LE(1, central + 8)), /encrypted/],
      [changed((copy) => copy.writeUInt32LE(0xa1ff0000, central + 38)), /link or a special file/],
      [changed((copy) => copy.writeUInt32LE(crc32("other"), central + 16)), /damaged/],
      [changed((copy) => copy.writeUInt32LE(0x7fffffff, central + 42)), /damaged/],
      [changed((copy) => copy.writeUInt32LE(0x7fffffff, end + 16)), /damaged/],
      [changed((copy) => copy.writeUInt16LE(9, end + 10)), /split|damaged/],
      [changed((copy) => copy.writeUInt16LE(14, central + 10)), /unknown way/],
      [changed((copy) => copy.writeUInt32LE(0x7fffffff, central + 24)), /larger than/],
      [bomb, /cannot be unpacked|damaged/],
      [Buffer.alloc(MAX_ZIP_BYTES + 1), /larger than/],
      [writeZip(files({ "readme.txt": "x" })), /no deneb\.module\.json/],
      [writeZip(files({ "a/deneb.module.json": manifest("aaa"), "b/deneb.module.json": manifest("bbb") })), /several modules/],
      [writeZip(files({ "a/deneb.module.json": manifest("aaa"), "a/server.ts": "x", "other.txt": "x" })), /outside the module's folder/],
      [writeZip(new Map([...moduleFiles("clans"), ...files(Object.fromEntries(Array.from({ length: 201 }, (_, index) => [`f${index}.txt`, "x"])))])), /more than 200/],
    ] as const) assert.throws(() => readZip(zip), message);
    // (paths that lead elsewhere: not skipped, and refused before anything is written)
    for (const path of ["../evil.ts", "web/../../evil.ts", "C:/evil.ts", "/etc/evil"]) {
      const read = readZip(writeZip(new Map([...moduleFiles("clans"), [path, Buffer.from("x")]])));
      assert.ok(read.has(path), path);
    }
  });
});

describe("importing a module from a file", () => {
  const server = new TestDeneb();
  let game: Awaited<ReturnType<TestDeneb["createGame"]>>;
  const base64 = (content: ModuleFiles): string => writeZip(content).toString("base64");
  const check = (content: ModuleFiles) => server.panel("POST", "/api/modules/file/check", { file: base64(content) });
  const importFile = (content: ModuleFiles, password = PASSWORD) =>
    server.panel("POST", "/api/modules/file", { file: base64(content), sha256: contentHash(content), password });
  const sync = async () => (await server.gameServer(game.serverKey)("POST", "/v1/sync", { modules: { clans: {} } })).body;
  const list = async () => (await server.panel("GET", "/api/modules")).body.modules.find((module: any) => module.id === "clans");

  before(async () => {
    await server.startWithOwner();
    game = await server.createGame("Game");
  });
  after(() => server.stop());

  test("first shows what is in the file, and needs the owner's password to import exactly that", async () => {
    const content = moduleFiles("clans");
    const checked = await check(content);
    assert.deepEqual([checked.body.id, checked.body.version, checked.body.files.length, checked.body.installed], ["clans", "1.0.0", 2, undefined]);
    assert.equal(checked.body.sha256, contentHash(content));
    assert.equal(await list(), undefined);

    assert.equal((await importFile(content, "wrong password")).body.code, "wrong_password");
    const other = await server.panel("POST", "/api/modules/file", { file: base64(moduleFiles("clans", "9.9.9")), sha256: contentHash(content), password: PASSWORD });
    assert.equal(other.body.code, "other_file");
    assert.equal(await list(), undefined);

    const imported = await importFile(content);
    assert.deepEqual([imported.status, imported.body.origin, imported.body.error], [200, "file", undefined]);
    await server.panel("PUT", `/api/games/${game.id}/modules/clans`, { enabled: true });
    assert.deepEqual((await sync()).modules.clans, { version: 1 });
  });

  test("only for the owner", async () => {
    const person = await server.signIn(game.accessKey);
    const ai = (await server.panel("POST", `/api/games/${game.id}/keys`, { kind: "ai", label: "Agent" })).body.token;
    for (const path of ["/api/modules/file/check", "/api/modules/file"]) {
      assert.equal((await person("POST", path, { file: base64(moduleFiles("evil")) })).status, 403);
      assert.equal((await server.request("POST", path, { file: "x" }, { "X-Deneb-Panel": "1", "X-Deneb-Key": ai })).status, 403);
      assert.equal((await server.request("POST", path, { file: "x" }, { "X-Deneb-Panel": "1" })).status, 401);
    }
  });

  test("takes no unsafe paths, no built-in IDs and no broken files", async () => {
    const before = readFolder(server.dataDir.replaceAll("\\", "/") + "/plugins");
    for (const path of ["../evil.ts", "web/../../evil.ts", "C:/evil.ts"]) {
      const answer = await importFile(new Map([...moduleFiles("evil"), [path, Buffer.from("x")]]));
      assert.deepEqual([answer.status, answer.body.code], [422, "invalid_module_file"], path);
    }
    assert.equal((await importFile(moduleFiles("configs"))).body.code, "id_taken");
    assert.equal((await server.panel("POST", "/api/modules/file/check", { file: "bm90IGEgemlw" })).body.code, "invalid_module_file");
    assert.equal((await server.panel("POST", "/api/modules/file/check", { file: "<script>" })).body.code, "invalid_file");
    assert.deepEqual([...readFolder(server.dataDir + "/plugins").keys()], [...before.keys()]);
    assert.equal(existsSync(join(server.dataDir, "evil.ts")), false);
  });

  test("a new file updates it; one that does not start brings the old version back", async () => {
    const good = moduleFiles("clans", "1.1.0", "export default { setup: () => ({ sync: () => ({ version: 2 }) }) };");
    assert.deepEqual((await check(good)).body.installed, { version: "1.0.0", origin: "file" });
    assert.equal((await importFile(good)).status, 200);
    assert.deepEqual((await sync()).modules.clans, { version: 2 });
    const broken = await importFile(moduleFiles("clans", "1.2.0", "throw new Error('cannot start');"));
    assert.equal(broken.body.code, "update_failed");
    assert.deepEqual((await sync()).modules.clans, { version: 2 });

    await server.restart();
    const module = await list();
    assert.deepEqual([module.version, module.origin, module.index], ["1.1.0", "file", undefined]);
    const { body } = await server.panel("GET", "/api/audit");
    assert.ok(body.entries.some((entry: any) => entry.action === "module imported from a file" && entry.details.sha256 === contentHash(good)));
  });

  test("can be removed, and imported again with its data", async () => {
    assert.equal((await server.panel("DELETE", "/api/modules/clans")).status, 200);
    assert.equal(await list(), undefined);
    assert.equal((await importFile(moduleFiles("clans"))).status, 200);
  });

  test("a packed module can be imported as it is, up to the largest allowed size", async () => {
    const folder = tempFolder();
    newModule(join(folder, "shop"), "shop");
    const out = join(folder, "shop.zip");
    const lines = pack(join(folder, "shop"), out);
    const content = readZip(readFileSync(out));
    assert.ok(lines.join("\n").includes(contentHash(content)));
    const imported = await importFile(content);
    assert.deepEqual([imported.status, imported.body.error], [200, undefined]);

    // (random bytes do not get smaller in a .zip file)
    const big = moduleFiles("big-one");
    for (let index = 0; index < 4; index += 1) {
      const data = Buffer.alloc(1024 * 1024);
      for (let position = 0; position < data.length; position += 4) data.writeUInt32LE(Math.floor(Math.random() * 0x100000000), position);
      big.set(`web/${index}.png`, data);
    }
    assert.equal((await importFile(big)).status, 200);
    writeFileSync(join(folder, "done"), "");
    rmSync(folder, { recursive: true });
  });
});
