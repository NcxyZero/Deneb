import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { cosignRoot, createRoot, keygen, publish, signIndex, newModule, checkModuleFolder } from "../src/cli/author.ts";
import { buildIndex, checkIndex } from "../src/registry/build.ts";
import { checkFiles, checkModule, normalized, readFolder } from "../src/registry/files.ts";
import { isModuleId, isSafePath, parseManifest } from "../src/registry/manifest.ts";
import { bestVersion, compareVersions, satisfies } from "../src/registry/semver.ts";
import { downloadModule, loadIndex, parseCustomIndex, type FetchBytes } from "../src/registry/source.ts";
import { verifyIndex, type Pins } from "../src/registry/trust.ts";
import { ROOT, tempFolder, writeTree } from "./helper.ts";

describe("versions, manifests and files", () => {
  test("a requirement takes compatible versions only", () => {
    assert.ok(compareVersions("1.10.0", "1.9.9") > 0);
    for (const [version, requirement, expected] of [
      ["1.2.3", "1.2.0", true], ["1.1.9", "1.2.0", false], ["2.0.0", "1.2.0", false], ["0.2.5", "0.2.1", true], ["0.3.0", "0.2.1", false],
      ["0.0.2", "0.0.1", false], ["1.2.3", "=1.2.3", true], ["1.2.4", "=1.2.3", false],
    ] as const) assert.equal(satisfies(version, requirement), expected, `${version} ${requirement}`);
    assert.equal(bestVersion(["1.0.0", "1.4.0", "1.10.0", "2.0.0"], ["1.0.0", "1.2.0"]), "1.10.0");
    assert.equal(bestVersion(["1.0.0"], ["2.0.0"]), undefined);
  });

  test("dangerous file names and module IDs are refused", () => {
    for (const path of ["../x", "a/../b", "/etc/passwd", "C:/x", "a\\b", ".env", "a/.git/x", "con", "a/NUL.txt", "x.", "", "a//b", "ą"]) {
      assert.equal(isSafePath(path), false, path);
    }
    for (const path of ["server.ts", "web/index.ts", "roblox/_Types.luau"]) assert.equal(isSafePath(path), true, path);
    for (const id of ["Clans", "a", "-x-", "a--b", "x/y", "__proto__"]) assert.equal(isModuleId(id), false, id);
    assert.throws(() => checkFiles(new Map([["a.ts", 1], ["A.ts", 1]])), /letter case/);
    assert.throws(() => checkFiles(new Map([["a.ts", 5_000_000]])), /larger/);
  });

  test("a manifest is checked", () => {
    const good = { id: "clans", name: "Clans", version: "1.0.0", description: "d", author: "a", api: 1, server: "server.ts" };
    assert.deepEqual(parseManifest(good).dependencies, {});
    for (const change of [
      { api: 2 }, { server: "../server.ts" }, { server: "server.txt" }, { web: "index.ts" }, { version: "1.0" }, { name: "" },
      { homepage: "javascript:alert(1)" }, { dependencies: { clans: "1.0.0" } }, { dependencies: { other: "latest" } },
    ]) assert.throws(() => parseManifest({ ...good, ...change }), JSON.stringify(change));
  });

  test("line endings of text files do not change their hash", () => {
    assert.equal(normalized("a.ts", Buffer.from("a\r\nb")).toString(), "a\nb");
    assert.equal(normalized("a.png", Buffer.from("a\r\nb")).toString(), "a\r\nb");
  });

  test("the built-in modules and the index of this repository are correct", () => {
    for (const id of ["configs", "leaderboard"]) assert.equal(checkModule(readFolder(join(ROOT, "modules", id))).id, id);
    assert.deepEqual(checkIndex(join(ROOT, "plugin-index")), []);
  });
});

describe("an index", () => {
  const folder = tempFolder();
  const module = join(folder, "my-module");
  const index = join(folder, "index");

  before(() => {
    writeTree(index, { "index.json": buildIndex(index) });
  });
  after(() => rmSync(folder, { recursive: true }));

  test("a new module can be checked and published right away", () => {
    newModule(module, "my-module");
    assert.match(checkModuleFolder(module)[0]!, /my-module 0\.1\.0/);
    assert.equal(readFileSync(join(module, "roblox", "init.luau"), "utf8").includes("__ID__"), false);
    assert.throws(() => newModule(module, "my-module"), /not empty/);
    assert.throws(() => newModule(join(folder, "x"), "configs"), /built into/);
    publish(module, index);
    assert.deepEqual(checkIndex(index), []);
    assert.throws(() => publish(module, index), /already there/);
  });

  test("TypeScript that Node cannot run is found early", () => {
    writeFileSync(join(module, "extra.ts"), "export enum Bad { A }\n");
    assert.throws(() => checkModuleFolder(module), /extra\.ts/);
    rmSync(join(module, "extra.ts"));
  });

  test("a published version can neither change nor disappear", () => {
    const published = readFileSync(join(index, "index.json"), "utf8");
    const server = join(index, "plugins", "my-module", "0.1.0", "server.ts");
    const original = readFileSync(server, "utf8");
    writeFileSync(server, `${original}// changed\n`);
    assert.deepEqual(checkIndex(index), ["index.json is not up to date (run: deneb index build)"]);
    writeTree(index, { "index.json": buildIndex(index) });
    assert.match(checkIndex(index, published).join(), /cannot change/);
    writeFileSync(server, original);
    writeTree(index, { "index.json": buildIndex(index) });
    assert.deepEqual(checkIndex(index, published), []);
    const empty = join(folder, "empty");
    writeTree(empty, { "index.json": buildIndex(empty) });
    assert.match(checkIndex(empty, published).join(), /cannot be removed/);
  });
});

describe("a custom index", () => {
  const folder = tempFolder();
  const index = join(folder, "index");
  const key = (name: string): string => join(folder, `${name}.deneb-key`);
  const publicKeys: Record<string, string> = {};
  let pins: Pins;
  const files = () => ({
    root: readFileSync(join(index, "root.json"), "utf8"),
    snapshot: readFileSync(join(index, "snapshot.json"), "utf8"),
    index: readFileSync(join(index, "index.json")),
  });
  const none = { root: 0, serial: 0 };
  const signRoot = (version: string, days = "90", signer = "signer"): void => {
    createRoot(index, key("root1"), { name: "studio", version, days, signer: publicKeys[signer]! });
  };
  const signSnapshot = (serial: string, signer = "signer"): void => {
    signIndex(index, key(signer), { name: "studio", serial, days: "7" });
  };

  before(() => {
    process.env.DENEB_KEY_PASSPHRASE = "a long test passphrase";
    for (const name of ["root1", "root2", "root3", "signer", "thief"]) publicKeys[name] = /ed25519:\S+/.exec(keygen(key(name)).join("\n"))![0];
    pins = { name: "studio", rootKeys: [publicKeys.root1!, publicKeys.root2!, publicKeys.root3!], threshold: 2 };
    newModule(join(folder, "private-module"), "private-module");
    writeTree(index, { "index.json": buildIndex(index) });
    publish(join(folder, "private-module"), index);
  });
  after(() => {
    delete process.env.DENEB_KEY_PASSPHRASE;
    rmSync(folder, { recursive: true });
  });

  test("the private keys are encrypted and never overwritten", () => {
    assert.match(readFileSync(key("root1"), "utf8"), /BEGIN ENCRYPTED PRIVATE KEY/);
    assert.throws(() => keygen(key("root1")), /EEXIST/);
  });

  test("one root key is not enough, two are", () => {
    signRoot("1");
    signSnapshot("1");
    assert.throws(() => verifyIndex(files(), pins, none), /signed by 1 of the pinned root keys, 2 are needed/);
    assert.throws(() => cosignRoot(index, key("root1")), /already signed/);
    cosignRoot(index, key("root2"));
    assert.deepEqual(verifyIndex(files(), pins, none), { root: 1, serial: 1 });
  });

  test("foreign, copied and swapped signatures do not count", () => {
    const good = files();
    const root = JSON.parse(good.root);
    const twice = { ...root, signatures: [root.signatures[0], root.signatures[0]] };
    assert.throws(() => verifyIndex({ ...good, root: JSON.stringify(twice) }, pins, none), /signed by 1/);
    const foreign = { ...pins, rootKeys: [publicKeys.root1!, publicKeys.root3!, publicKeys.thief!] };
    assert.throws(() => verifyIndex(good, foreign, none), /signed by 1/);
    assert.throws(() => verifyIndex(good, { ...pins, name: "other" }, none), /does not belong/);
    assert.throws(() => verifyIndex({ ...good, snapshot: good.root }, pins, none), /snapshot\.json/);
    assert.throws(() => signSnapshot("2", "thief"), /another signer/);
    assert.throws(() => verifyIndex({ ...good, index: Buffer.from("{}") }, pins, none), /does not match the hash/);
  });

  test("old and expired indexes are refused", () => {
    const good = files();
    assert.throws(() => verifyIndex(good, pins, { root: 1, serial: 2 }), /is older/);
    assert.throws(() => verifyIndex(good, pins, { root: 2, serial: 1 }), /is older/);
    const day = 86_400_000;
    assert.throws(() => verifyIndex(good, pins, none, Date.now() + 8 * day), /snapshot\.json expired/);
    assert.throws(() => verifyIndex(good, pins, none, Date.now() + 91 * day), /root\.json expired/);
    assert.throws(() => verifyIndex(good, pins, none, Date.now() - 10 * day), /more than 14 days/);
    assert.throws(() => signRoot("2", "181"), /--days/);
  });

  test("weak settings are refused", () => {
    const url = "https://example.com/index/";
    const good = { url, rootKeys: [...pins.rootKeys], threshold: 2 };
    assert.equal(parseCustomIndex("studio", good).name, "studio");
    for (const change of [
      { threshold: 1 }, { rootKeys: pins.rootKeys.slice(0, 2) }, { rootKeys: [pins.rootKeys[0], pins.rootKeys[0], pins.rootKeys[1]] },
      { url: "http://example.com/" }, { url: "https://example.com/index" }, { tokenEnv: "lower" }, { rootKeys: undefined },
    ]) assert.throws(() => parseCustomIndex("studio", { ...good, ...change }), JSON.stringify(change));
    assert.throws(() => parseCustomIndex("main", good));
  });

  test("its modules are read with the access token, and every file is checked", async () => {
    const seenTokens = new Set<string | undefined>();
    let tamper = false;
    const read: FetchBytes = async (url, _maximum, token) => {
      seenTokens.add(token);
      const content = readFileSync(join(index, url.replace("https://example.com/index/", "")));
      return tamper && url.endsWith("server.ts") ? Buffer.from(content).fill(32, 0, 5) : content;
    };
    const source = parseCustomIndex("studio", {
      url: "https://example.com/index/", rootKeys: [...pins.rootKeys], threshold: 2, tokenEnv: "DENEB_TEST_TOKEN",
    });
    await assert.rejects(loadIndex(source, none, read), /DENEB_TEST_TOKEN is not set/);
    process.env.DENEB_TEST_TOKEN = "secret";
    const loaded = await loadIndex(source, none, read);
    assert.deepEqual(loaded.seen, { root: 1, serial: 1 });
    assert.equal((await downloadModule(loaded, "private-module", "0.1.0", read)).manifest.id, "private-module");
    assert.deepEqual([...seenTokens], ["secret"]);
    tamper = true;
    await assert.rejects(downloadModule(loaded, "private-module", "0.1.0", read), /does not match the hash/);
    await assert.rejects(loadIndex(source, { root: 1, serial: 5 }, read), /is older/);
    delete process.env.DENEB_TEST_TOKEN;
  });
});
