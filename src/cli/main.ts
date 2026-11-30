import { join, resolve } from "node:path";
import { parseArgs, type ParseArgsConfig } from "node:util";
import * as author from "./author.ts";
import { toolVersion } from "./embedded.ts";

// The command line tool: `deneb init` in a game's project, like `wally init`

const HELP = `deneb ${toolVersion()}

In a game's project:
  deneb init [folder]             add Deneb: deneb.toml, the Luau package, and starter files (Altair and Vega)
      --layout altair|vega|custom   instead of finding it out
      --package <folder>            where the package goes (layout custom)
      --no-ai                       without the MCP server and the guidelines for AI agents
  deneb install [folder]          install what deneb.toml and deneb.lock say
      --force                       also replace files of the package that were changed by hand
  deneb update [folder]           the same, with the newest versions deneb.toml allows
  deneb search <words>            find modules in the main index

For AI agents (every person uses an AI key of their own from the panel):
  deneb login <address> [folder]  connect this project, such as deneb login https://1.2.3.4:8443
  deneb logout [folder]           forget the connection on this computer
  deneb ai                        the tools, for agents without MCP
  deneb ai <tool> [name=value ...] [--json <file, or - for standard input>]
  deneb ai setup [folder]         add the MCP server and the guidelines to a project that has Deneb already
  deneb mcp                       the MCP server (AI tools start it themselves)

For modules:
  deneb module new <id> [folder]  start a module
  deneb module check [folder]     check a module
  deneb module pack [folder] [--out <file.zip>]
                                  make one file of a module, to import in the panel
  deneb publish [folder] --to <index folder>
                                  put a module into your fork of the main index, for a pull request

For the main index:
  deneb index build [folder]      write index.json
  deneb index check [folder] [--published <old index.json>]

An index of your own needs signatures: docs/CUSTOM_INDEX.md
  deneb index keygen|root|cosign|sign

  deneb --version
`;

type Values = Record<string, string | boolean | undefined>;

// the options a command knows; anything else is an error
function read(args: string[], options: ParseArgsConfig["options"], maximum: number): { values: Values; positionals: string[] } {
  const { values, positionals } = parseArgs({ args, options: options ?? {}, allowPositionals: true, strict: true });
  if (positionals.length > maximum) throw new Error(`unexpected "${positionals[maximum]}" (see: deneb help)`);
  return { values: values as Values, positionals };
}

function need(values: Values, name: string): string {
  const value = values[name];
  if (typeof value !== "string") throw new Error(`--${name} is missing (see: docs/CUSTOM_INDEX.md)`);
  return value;
}

const TEXT = { type: "string" } as const;
const FLAG = { type: "boolean" } as const;

// "name=value ..." (a value is JSON where it can be, otherwise a text) or a whole JSON object
async function readInput(pairs: readonly string[], json: string | undefined): Promise<unknown> {
  if (json !== undefined) {
    if (pairs.length > 0) throw new Error("use either name=value or --json");
    const { readFileSync } = await import("node:fs");
    try {
      // (PowerShell may put a byte order mark first)
      return JSON.parse(readFileSync(json === "-" ? 0 : resolve(json), "utf8").replace(/^\uFEFF/, ""));
    } catch (error) {
      throw new Error(`--json: ${(error as Error).message}`);
    }
  }
  const input: [string, unknown][] = [];
  for (const pair of pairs) {
    const position = pair.indexOf("=");
    if (position < 1) throw new Error(`"${pair}" must be name=value`);
    const value = pair.slice(position + 1);
    try {
      input.push([pair.slice(0, position), JSON.parse(value)]);
    } catch {
      input.push([pair.slice(0, position), value]);
    }
  }
  return Object.fromEntries(input);
}

async function runAi([tool, ...args]: string[]): Promise<string[]> {
  if (tool === "setup") {
    const { needProject } = await import("./connection.ts");
    const { addAgents } = await import("./project.ts");
    return addAgents(needProject(resolve(read(args, {}, 1).positionals[0] ?? ".")));
  }
  const { TOOLS, runTool } = await import("./tools.ts");
  if (tool === undefined) {
    return TOOLS.map(({ name, description, inputSchema }) => `${name}\n  ${description}\n  Input: ${JSON.stringify(inputSchema.properties)}\n`);
  }
  const { values, positionals } = read(args, { json: TEXT }, 50);
  const input = await readInput(positionals, typeof values.json === "string" ? values.json : undefined);
  const { Remote, findProject, loadConnection } = await import("./connection.ts");
  return [JSON.stringify(await runTool(() => new Remote(loadConnection(findProject("."))), tool, input), null, 2)];
}

async function run(args: string[]): Promise<string[]> {
  const [command, ...rest] = args;
  switch (command) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      return [HELP];
    case "version":
    case "--version":
    case "-V":
      return [`deneb ${toolVersion()}`];
    case "init": {
      const { values, positionals } = read(rest, { layout: TEXT, package: TEXT, "no-ai": FLAG }, 1);
      const { init } = await import("./project.ts");
      return init(resolve(positionals[0] ?? "."), {
        ...(typeof values.layout === "string" ? { layout: values.layout } : {}),
        ...(typeof values.package === "string" ? { package: values.package } : {}),
        ai: values["no-ai"] !== true,
      });
    }
    case "install":
    case "update": {
      const { values, positionals } = read(rest, { force: FLAG }, 1);
      const { install } = await import("./project.ts");
      return install(resolve(positionals[0] ?? "."), { update: command === "update", force: values.force === true });
    }
    case "search": {
      const { positionals } = read(rest, {}, 20);
      const { search } = await import("./project.ts");
      return search(resolve("."), positionals.join(" "));
    }
    case "login": {
      const { positionals } = read(rest, {}, 2);
      const [address, folder] = positionals;
      if (address === undefined) throw new Error("which address? (deneb login https://1.2.3.4:8443)");
      const { logIn } = await import("./connection.ts");
      return logIn(resolve(folder ?? "."), address);
    }
    case "logout": {
      const { logOut } = await import("./connection.ts");
      return logOut(resolve(read(rest, {}, 1).positionals[0] ?? "."));
    }
    case "ai":
      return runAi(rest);
    case "mcp": {
      const { serveMcp } = await import("./mcp.ts");
      await serveMcp(resolve(read(rest, {}, 1).positionals[0] ?? "."));
      return [];
    }
    case "publish": {
      const { values, positionals } = read(rest, { to: TEXT }, 1);
      return author.publish(resolve(positionals[0] ?? "."), resolve(need(values, "to")));
    }
    case "module": {
      const [action, ...args] = rest;
      if (action === "new") {
        const { positionals } = read(args, {}, 2);
        const [id, folder] = positionals;
        if (id === undefined) throw new Error("which ID? (deneb module new <id>)");
        return author.newModule(resolve(folder ?? join(".", id)), id);
      }
      if (action === "check") return author.checkModuleFolder(resolve(read(args, {}, 1).positionals[0] ?? "."));
      if (action === "pack") {
        const { values, positionals } = read(args, { out: TEXT }, 1);
        return author.pack(resolve(positionals[0] ?? "."), typeof values.out === "string" ? values.out : undefined);
      }
      throw new Error("deneb module new, check or pack");
    }
    case "index":
      return runIndex(rest);
    default:
      throw new Error(`unknown command "${command}" (see: deneb help)`);
  }
}

function runIndex([action, ...args]: string[]): string[] {
  const options = { published: TEXT, out: TEXT, key: TEXT, name: TEXT, version: TEXT, serial: TEXT, days: TEXT, signer: TEXT };
  const { values, positionals } = read(args, options, 1);
  const index = resolve(positionals[0] ?? ".");
  switch (action) {
    case "build":
      return author.build(index);
    case "check":
      return author.check(index, typeof values.published === "string" ? values.published : undefined);
    case "keygen":
      return author.keygen(need(values, "out"));
    case "root":
      return author.createRoot(index, need(values, "key"), {
        name: need(values, "name"), version: need(values, "version"), days: need(values, "days"), signer: need(values, "signer"),
      });
    case "cosign":
      return author.cosignRoot(index, need(values, "key"));
    case "sign":
      return author.signIndex(index, need(values, "key"), { name: need(values, "name"), serial: need(values, "serial"), days: need(values, "days") });
    default:
      throw new Error("deneb index build, check, keygen, root, cosign or sign");
  }
}

// (the tool only uses parts of Node that its own version has; their "experimental" warnings tell its users nothing)
process.removeAllListeners("warning");
run(process.argv.slice(2)).then((lines) => {
  if (lines.length > 0) console.log(lines.join("\n"));
}, (error: unknown) => {
  console.error(`deneb: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
