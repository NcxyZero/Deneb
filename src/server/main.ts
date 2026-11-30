import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Auth } from "./auth.ts";
import { messageOf } from "./errors.ts";
import { readOptions } from "./options.ts";
import { Secrets, loadMasterKey } from "./secrets.ts";
import { startDeneb } from "./start.ts";
import { Store } from "./store.ts";

// node dist/server/main.js               starts Deneb
// node dist/server/main.js local         starts it for this computer only, over http:// (npm run local)
// node dist/server/main.js reset-owner   forgets the owner's password and every session (stop Deneb first); the next
//                                        start prints a new setup code. Games, keys and configs stay

const dist = join(dirname(fileURLToPath(import.meta.url)), ".."); // (this file is dist/server/main.js)

async function main(): Promise<void> {
  const local = process.argv[2] === "local";
  const options = readOptions(process.env, local);
  if (process.argv[2] === "reset-owner") {
    const store = new Store(options.dataDir, new Secrets(loadMasterKey(options.dataDir, options.masterKey)));
    new Auth(store).resetOwner();
    store.db.close();
    console.log("The owner's password was reset. Start Deneb: it prints a new setup code.");
    return;
  }
  if (process.argv[2] !== undefined && !local) throw new Error(`unknown command "${process.argv[2]}" (known: local, reset-owner)`);

  const { version } = JSON.parse(readFileSync(join(dist, "version.json"), "utf8")) as { version: string };
  const deneb = await startDeneb(options, { web: join(dist, "web"), modules: join(dist, "modules") }, version);
  const scheme = options.mode === "tls" ? "https" : "http";
  // (not localhost over http://: a browser may insist on https:// for that name, because of another program there)
  const host = options.mode === "tls" ? (deneb.certificates?.list()[0]?.host ?? "localhost") : "127.0.0.1";
  const address = host.includes(":") ? `[${host}]` : host;
  const port = options.mode === "tls" ? (options.publicPort ?? deneb.port) : deneb.port;
  console.log(`Deneb ${version} is running: ${scheme}://${address}${port === 443 ? "" : `:${port}`}/`);
  if (options.mode === "tls" && deneb.certificates?.list().length === 0) {
    console.log("There is no certificate yet, so Roblox cannot connect. On a server: add its IP address or domain in the panel.\n" +
      "To test on this computer (with Roblox Studio): stop Deneb and start it with: npm run local");
  }
  if (options.onlyAllowedIps) console.log(`The panel and AI agents only work from: ${options.allowedIps.join(", ")}`);
  if (deneb.setupCode) console.log(`\n  There is no owner yet. Open the panel and enter this setup code:\n\n      ${deneb.setupCode}\n`);

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      console.log(`${signal}: stopping`);
      deneb.stop().then(() => process.exit(0), (error: unknown) => {
        console.error("Stopping failed:", error);
        process.exit(1);
      });
    });
  }
}

main().catch((error: unknown) => {
  console.error(`Deneb cannot start: ${messageOf(error)}`);
  process.exit(1);
});
