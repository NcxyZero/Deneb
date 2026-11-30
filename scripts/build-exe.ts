import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// npm run build:exe: dist/bin/deneb(.exe), the command line tool as one program that needs nothing installed (a "single
// executable application" of Node). It is for the system it is built on; .github/workflows/release.yml builds it for
// Windows, Linux and macOS, with the archive names Rokit looks for.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bin = join(root, "dist", "bin");
const windows = process.platform === "win32";
const mac = process.platform === "darwin";
const program = join(bin, windows ? "deneb.exe" : "deneb");
const config = join(bin, "sea.json");
const blob = join(bin, "deneb.blob");
const FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

rmSync(bin, { recursive: true, force: true });
mkdirSync(bin, { recursive: true });

// (Node does not take the #! line inside a program)
const script = join(bin, "deneb.cjs");
writeFileSync(script, readFileSync(join(root, "dist", "cli", "deneb.cjs"), "utf8").replace(/^#!.*\n/, ""));
writeFileSync(config, JSON.stringify({ main: script, output: blob, disableExperimentalSEAWarning: true }));
execFileSync(process.execPath, ["--experimental-sea-config", config], { stdio: "inherit" });

copyFileSync(process.execPath, program);
chmodSync(program, 0o755);
if (mac) execFileSync("codesign", ["--remove-signature", program], { stdio: "inherit" });
execFileSync(process.execPath, [
  join(root, "node_modules", "postject", "dist", "cli.js"), program, "NODE_SEA_BLOB", blob, "--sentinel-fuse", FUSE,
  ...(mac ? ["--macho-segment-name", "NODE_SEA"] : []),
], { stdio: "inherit" });
if (mac) execFileSync("codesign", ["--sign", "-", program], { stdio: "inherit" });
for (const file of [script, config, blob]) rmSync(file);

console.log(`Built ${execFileSync(program, ["--version"], { encoding: "utf8" }).trim()}: ${program}`);
