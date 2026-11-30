import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { init } from "../src/cli/project.ts";
import { ROOT, TestDeneb, tempFolder } from "./helper.ts";

// test/luau/sdk.luau: the Luau package against a real Deneb. Needs Lune (rokit install)

function hasLune(): boolean {
  try {
    execFileSync("lune", ["--version"], { cwd: ROOT, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => {
    server.close(resolve);
  });
  return port;
}

test("the Luau package works with a real Deneb", { skip: hasLune() ? false : "Lune is not installed", timeout: 120_000 }, async () => {
  const game = tempFolder();
  const server = await new TestDeneb({ syncSeconds: 2 }).startWithOwner();
  // (one in HTTPS mode: its plain HTTP port refuses game servers)
  const httpsOnly = await new TestDeneb({ mode: "tls" }).start();
  try {
    await init(game);
    const { id, serverKey } = await server.createGame("Game");
    const deadPort = await unusedPort();
    const limited = await server.panel("POST", `/api/games/${id}/keys`, { kind: "server", label: "Studio", environment: "dev" });
    const output = await new Promise<string>((resolve, reject) => {
      execFile("lune", ["run", join(ROOT, "test", "luau", "sdk.luau"), join(game, "src", "Deneb").replaceAll("\\", "/"),
        `http://127.0.0.1:${server.deneb.port}`, id, serverKey, server.cookie, `http://127.0.0.1:${deadPort}`, limited.body.token,
        `http://127.0.0.1:${httpsOnly.deneb.httpPort}`],
      { cwd: ROOT }, (error, stdout, stderr) => (error ? reject(new Error(`${stdout}\n${stderr}`)) : resolve(stdout)));
    });
    assert.match(output, /checks passed/);
  } finally {
    await server.stop();
    await httpsOnly.stop();
    rmSync(game, { recursive: true });
  }
});
