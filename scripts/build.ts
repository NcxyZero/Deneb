import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type BuildOptions } from "esbuild";
import { readEmbeddedFiles } from "../src/cli/embedded.ts";
import { checkModule, readFolder } from "../src/registry/files.ts";

// npm run build: everything Deneb needs to run, without node_modules:
//   dist/server/main.js    the server
//   dist/web/              the panel
//   dist/modules/<id>/     the built-in modules, in the same form as any other module
//   dist/cli/deneb.cjs     the command line tool (scripts/build-exe.ts makes an .exe / binary of it)

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };

const node: BuildOptions = { bundle: true, platform: "node", target: "node22", logLevel: "warning", absWorkingDir: root };
const browser: BuildOptions = {
  bundle: true, platform: "browser", target: "es2022", format: "esm", minify: true, jsx: "automatic", jsxImportSource: "preact",
  logLevel: "warning", absWorkingDir: root,
};

// (only what is built here: dist/bin, from scripts/build-exe.ts, stays)
for (const folder of ["server", "web", "modules", "cli"]) rmSync(join(dist, folder), { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
writeFileSync(join(dist, "version.json"), `${JSON.stringify({ version })}\n`);
// (the bundled .js files are ES modules wherever dist is copied to)
writeFileSync(join(dist, "package.json"), '{ "type": "module" }\n');

await build({ ...node, entryPoints: ["src/server/main.ts"], outfile: "dist/server/main.js", format: "esm" });
await build({ ...browser, entryPoints: ["web/main.tsx"], outfile: "dist/web/app.js" });
for (const file of ["index.html", "app.css", "icon.svg"]) cpSync(join(root, "web", file), join(dist, "web", file));

for (const id of readdirSync(join(root, "modules"))) {
  const source = join(root, "modules", id);
  const target = join(dist, "modules", id);
  const manifest = checkModule(readFolder(source));
  if (manifest.id !== id) throw new Error(`modules/${id} holds the module "${manifest.id}"`);
  await build({ ...node, entryPoints: [join(source, manifest.server)], outfile: join(target, "server.js"), format: "esm" });
  if (manifest.web) await build({ ...browser, entryPoints: [join(source, manifest.web)], outfile: join(target, "web/index.js") });
  if (manifest.style) cpSync(join(source, manifest.style), join(target, "web/style.css"));
  if (manifest.roblox) cpSync(join(source, manifest.roblox), join(target, manifest.roblox), { recursive: true });
  const built = { ...manifest, server: "server.js", ...(manifest.web ? { web: "web/index.js" } : {}), ...(manifest.style ? { style: "web/style.css" } : {}) };
  writeFileSync(join(target, "deneb.module.json"), `${JSON.stringify(built, null, 2)}\n`);
  checkModule(readFolder(target));
}

// the tool carries the Luau package, the built-in modules' Luau halves and the module types with it
await build({
  ...node,
  entryPoints: ["src/cli/main.ts"],
  outfile: "dist/cli/deneb.cjs",
  format: "cjs",
  banner: { js: "#!/usr/bin/env node" },
  define: {
    DENEB_EMBEDDED_FILES: JSON.stringify(Object.fromEntries(readEmbeddedFiles(root))),
    DENEB_VERSION: JSON.stringify(version),
  },
  // (only for running from source, which the built tool never does)
  logOverride: { "empty-import-meta": "silent" },
});

console.log(`Built Deneb ${version} into dist/`);
