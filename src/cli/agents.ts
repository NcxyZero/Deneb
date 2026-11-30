import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

// What `deneb init` and `deneb ai setup` add to a project for AI agents: the MCP server in .mcp.json (and for Cursor, when
// the project uses it), and a short section in AGENTS.md that points to the guidelines in the package. Files that exist
// already keep everything they have, down to their formatting: only Deneb's own part is added. It holds no secrets.

const MCP_SERVER = { command: "deneb", args: ["mcp"] };
const START = "<!-- deneb:start (deneb install keeps this section up to date) -->";
const END = "<!-- deneb:end -->";

function eolOf(text: string): string {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function section(packageFolder: string): string {
  return `${START}
## Deneb

This game uses Deneb: live configs, leaderboards and other modules that run on the team's own server.

- Before you work with anything of Deneb (bound config tables, live values, leaderboards, \`deneb.toml\`), read [${packageFolder}/AGENTS.md](${packageFolder}/AGENTS.md) and the \`AGENTS.md\` of the module you use in \`${packageFolder}/modules/\`.
- To read or change live values, use the \`deneb\` MCP server. Without it, use \`deneb ai status\` and the other \`deneb ai\` commands. Work in \`dev\` unless the user explicitly names another environment, and publish only when the user asks for it.
- When Deneb is not connected, the user runs \`deneb login <address>\` in their own terminal. Never ask for a key in the chat, and never read, print or store one.
- Never edit files in \`${packageFolder}\`: \`deneb install\` replaces them.
${END}`;
}

// --- .mcp.json ---

// adds the server to the text of an MCP file; undefined: it cannot be done without touching anything else
export function withMcpServer(text: string): string | "unchanged" | undefined {
  let before: Record<string, unknown>;
  try {
    before = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (typeof before !== "object" || before === null || Array.isArray(before)) return undefined;
  const servers = before.mcpServers ?? {};
  if (typeof servers !== "object" || servers === null || Array.isArray(servers)) return undefined;
  if (Object.hasOwn(servers, "deneb")) return "unchanged";

  const eol = eolOf(text);
  const entry = `"deneb": { "command": "deneb", "args": ["mcp"] }`;
  const isEmpty = Object.keys(servers).length === 0;
  const candidates: string[] = [];
  if (before.mcpServers !== undefined) {
    // (more than one place can look right, for example inside another setting: the check below finds the real one)
    for (const found of text.matchAll(/"mcpServers"\s*:\s*\{/g)) {
      const position = found.index + found[0].length;
      const rest = text.slice(position);
      const line = text.slice(text.lastIndexOf("\n", found.index) + 1, found.index);
      // (on a line of its own: in the same style; in the middle of a line: on that line)
      if (/^[ \t]+$/.test(line)) candidates.push(`${text.slice(0, position)}${eol}${line}${line}${entry}${isEmpty ? eol + line + rest.trimStart() : `,${rest}`}`);
      else candidates.push(`${text.slice(0, position)}${entry}${isEmpty ? rest.trimStart() : `, ${rest.trimStart()}`}`);
    }
  } else if (Object.keys(before).length === 0) {
    candidates.push(`{${eol}  "mcpServers": {${eol}    ${entry}${eol}  }${eol}}${eol}`);
  } else {
    const indent = /^\s*\{[ \t]*\r?\n([ \t]+)/.exec(text)?.[1] ?? "  ";
    candidates.push(text.replace("{", () => `{${eol}${indent}"mcpServers": {${eol}${indent}${indent}${entry}${eol}${indent}},`));
  }

  // only right when it is exactly the old content with the new server
  const expected = { ...before, mcpServers: { ...servers, deneb: MCP_SERVER } };
  return candidates.find((candidate) => {
    try {
      return isDeepStrictEqual(JSON.parse(candidate), expected);
    } catch {
      return false;
    }
  });
}

function addMcpServer(root: string, name: string): string {
  const path = join(root, name);
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, withMcpServer("{}")!);
    return `Created ${name} (the Deneb MCP server for AI tools)`;
  }
  const changed = withMcpServer(readFileSync(path, "utf8"));
  if (changed === "unchanged") return `Kept ${name}, which has a "deneb" server already`;
  if (changed === undefined) return `${name} could not be changed safely. Add this to its "mcpServers" yourself: "deneb": ${JSON.stringify(MCP_SERVER)}`;
  writeFileSync(path, changed);
  return `Added the Deneb MCP server to ${name}`;
}

// --- AGENTS.md ---

// the text with Deneb's section: updated where it is, or added at the end; undefined: its marks are damaged
export function withSection(text: string, packageFolder: string, add: boolean): string | undefined {
  const eol = eolOf(text);
  const wanted = section(packageFolder).replaceAll("\n", eol);
  // (the first mark may be from another version of this tool)
  const starts = [...text.matchAll(/<!-- deneb:start\b[^>]*-->/g)];
  const ends = [...text.matchAll(/<!-- deneb:end -->/g)];
  if (starts.length === 0 && ends.length === 0) {
    if (!add) return text;
    const body = text.trimEnd();
    return `${body}${body === "" ? "" : eol + eol}${wanted}${eol}`;
  }
  const [start] = starts;
  const [end] = ends;
  if (starts.length !== 1 || ends.length !== 1 || !start || !end || end.index < start.index) return undefined;
  return text.slice(0, start.index) + wanted + text.slice(end.index + end[0].length);
}

function writeSection(root: string, name: string, packageFolder: string, add: boolean): string | undefined {
  const path = join(root, name);
  const before = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (before === "" && !add) return undefined;
  const after = withSection(before, packageFolder, add);
  if (after === undefined) return `${name}: the marks around Deneb's section are damaged, so it was left alone (remove them and run: deneb ai setup)`;
  if (after === before) return undefined;
  writeFileSync(path, after);
  return before === "" ? `Created ${name} with Deneb's guidelines for AI agents` : `Updated Deneb's section in ${name}`;
}

// --- both ---

export function setUpAgents(root: string, packageFolder: string): string[] {
  const lines: (string | undefined)[] = [addMcpServer(root, ".mcp.json")];
  const cursor = join(root, ".cursor");
  if (existsSync(cursor) && statSync(cursor).isDirectory()) lines.push(addMcpServer(root, ".cursor/mcp.json"));
  lines.push(writeSection(root, "AGENTS.md", packageFolder, true));
  // (a CLAUDE.md that points to AGENTS.md needs nothing)
  const claude = join(root, "CLAUDE.md");
  if (existsSync(claude) && !readFileSync(claude, "utf8").includes("AGENTS.md")) lines.push(writeSection(root, "CLAUDE.md", packageFolder, true));
  return lines.filter((line) => line !== undefined);
}

// for `deneb install`: only where the section is already (who removed it does not want it)
export function refreshAgents(root: string, packageFolder: string): string[] {
  return ["AGENTS.md", "CLAUDE.md"].map((name) => writeSection(root, name, packageFolder, false)).filter((line) => line !== undefined);
}
