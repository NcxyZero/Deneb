import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

// How AI agents reach Deneb from a game's project. The address and the agent's key are kept per project folder in the
// user's own folder (~/.deneb/credentials.json), never in the project, so a key cannot be committed by accident.
// DENEB_URL and DENEB_AI_KEY together are used instead where there is no such file (CI, agents in the cloud).

export type Connection = { url: string; key: string };
type Credentials = { projects: Record<string, Connection> };

const TIMEOUT = 20_000;
const PROJECT_FILE = "deneb.toml";

// the nearest folder with deneb.toml, from here upwards
export function findProject(start: string): string | undefined {
  for (let folder = resolve(start); ; folder = dirname(folder)) {
    if (existsSync(join(folder, PROJECT_FILE))) return folder;
    if (dirname(folder) === folder) return undefined;
  }
}

export function needProject(start: string): string {
  const project = findProject(start);
  if (!project) throw new Error(`there is no ${PROJECT_FILE} here or above (run: deneb init)`);
  return project;
}

// keys only travel over HTTPS; http:// is for a Deneb on this computer
export function checkUrl(text: string): string {
  let url: URL | undefined;
  try {
    url = new URL(text.trim());
  } catch {
    // (below)
  }
  const local = url?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!url || (url.protocol !== "https:" && !local) || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || url.pathname !== "/") {
    throw new Error(`"${text}" must be the address of Deneb, such as https://1.2.3.4:8443 (http:// only for localhost)`);
  }
  return url.origin;
}

export function checkKey(text: string): string {
  const key = text.trim();
  if (/^dnb_(?:access|server)_/.test(key)) {
    throw new Error("this key is for people or game servers; an AI agent needs a key of its own (panel: Game and connection > AI keys)");
  }
  if (!/^dnb_ai_[A-Za-z0-9_-]{20,180}$/.test(key)) throw new Error("this is not the key of an AI agent (dnb_ai_...)");
  return key;
}

function credentialsFile(): string {
  return join(process.env.DENEB_HOME?.trim() || join(homedir(), ".deneb"), "credentials.json");
}

function readCredentials(): Credentials {
  const file = credentialsFile();
  if (!existsSync(file)) return { projects: {} };
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<Credentials> | null;
    if (typeof value?.projects === "object" && value.projects !== null) return { projects: value.projects };
  } catch {
    // (below)
  }
  throw new Error(`${file} is damaged: delete it and connect again (deneb login)`);
}

function writeCredentials(credentials: Credentials): void {
  const file = credentialsFile();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600); // (also when the file was there already)
}

function projectName(root: string): string {
  return realpathSync.native(root);
}

export function saveConnection(root: string, connection: Connection): void {
  const credentials = readCredentials();
  credentials.projects[projectName(root)] = connection;
  writeCredentials(credentials);
}

export function removeConnection(root: string): boolean {
  const credentials = readCredentials();
  const name = projectName(root);
  if (!Object.hasOwn(credentials.projects, name)) return false;
  delete credentials.projects[name];
  writeCredentials(credentials);
  return true;
}

export function loadConnection(root: string | undefined): Connection {
  const url = process.env.DENEB_URL?.trim();
  const key = process.env.DENEB_AI_KEY?.trim();
  if (url || key) {
    if (!url || !key) throw new Error("set both DENEB_URL and DENEB_AI_KEY, or neither");
    return { url: checkUrl(url), key: checkKey(key) };
  }
  const saved = root === undefined ? undefined : readCredentials().projects[projectName(root)];
  if (!saved) {
    throw new Error("this project is not connected to Deneb yet. The user has to do it in their own terminal, in the project's folder, " +
      "with an AI key from the panel (Game and connection > AI keys): deneb login <address of Deneb>. " +
      "Never ask for the key in the chat, and never look for one in files");
  }
  return { url: checkUrl(saved.url), key: checkKey(saved.key) };
}

export class RemoteError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: Record<string, unknown>;

  constructor(status: number, body: Record<string, unknown>) {
    super(typeof body.error === "string" ? body.error : `Deneb answered with HTTP ${status}`);
    this.status = status;
    this.code = typeof body.code === "string" ? body.code : "";
    this.body = body;
  }
}

export type Agent = {
  version: string;
  game: { id: string; name: string };
  name: string;
  mayChange: string | null; // the only environment (null: every one)
  syncSeconds: number;
  liveServers: Record<string, { servers: number; players: number }>;
  routes: { module: string; method: string; path: string; description: string }[];
};

export class Remote {
  private readonly connection: Connection;

  constructor(connection: Connection) {
    this.connection = connection;
  }

  async request<Answer>(method: string, path: string, body?: unknown): Promise<Answer> {
    let response: Response;
    try {
      response = await fetch(this.connection.url + path, {
        method,
        // (no redirects: the key must not go anywhere else)
        redirect: "error",
        headers: { "X-Deneb-Key": this.connection.key, "X-Deneb-Panel": "1", "Content-Type": "application/json" },
        signal: AbortSignal.timeout(TIMEOUT),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      const cause = (error as { cause?: { message?: string } }).cause?.message;
      throw new Error(`Deneb at ${this.connection.url} cannot be reached: ${cause || (error as Error).message}`);
    }
    let answer: unknown;
    try {
      answer = await response.json();
    } catch {
      throw new Error(`${this.connection.url} did not answer like Deneb (HTTP ${response.status})`);
    }
    if (response.status === 401) throw new Error("Deneb does not know this key: it is wrong or was revoked. The user has to run deneb login again with a new AI key");
    if (!response.ok) throw new RemoteError(response.status, (answer ?? {}) as Record<string, unknown>);
    return answer as Answer;
  }

  agent(): Promise<Agent> {
    return this.request<Agent>("GET", "/api/agent");
  }
}

// asks for a secret: typed or pasted without being shown, or read from a pipe. Never an argument: those end up in the
// shell's history and in the list of processes
export async function readSecret(prompt: string): Promise<string> {
  const { stdin, stderr } = process;
  if (!stdin.isTTY) {
    let text = "";
    for await (const chunk of stdin) text += String(chunk);
    return text.trim();
  }
  stderr.write(prompt);
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.resume();
  try {
    return await new Promise<string>((done, cancel) => {
      let text = "";
      stdin.on("data", (chunk: string) => {
        for (const character of chunk) {
          if (character === "\u0003") cancel(new Error("cancelled"));
          else if (character === "\r" || character === "\n") done(text);
          else if (character === "\u007f" || character === "\b") text = text.slice(0, -1);
          else if (character >= " ") text += character;
        }
      });
    });
  } finally {
    stdin.removeAllListeners("data");
    stdin.setRawMode(false);
    stdin.pause();
    stderr.write("\n");
  }
}

export async function logIn(folder: string, address: string): Promise<string[]> {
  const root = needProject(folder);
  const url = checkUrl(address);
  const key = checkKey(await readSecret("Paste the AI key from the panel (it is not shown) and press Enter: "));
  const agent = await new Remote({ url, key }).agent();
  saveConnection(root, { url, key });
  return [
    `Connected ${root} to the game "${agent.game.name}" as "${agent.name}".`,
    agent.mayChange === null ? "This key may change EVERY environment, production included. A key for dev only is safer."
      : `This key may change "${agent.mayChange}" only.`,
    "The key is kept in your own folder, not in the project. Restart your AI tool so that it starts its Deneb connection.",
  ];
}

export function logOut(folder: string): string[] {
  const removed = removeConnection(needProject(folder));
  return [removed ? "Disconnected. To make the key useless everywhere, revoke it in the panel too." : "This project was not connected."];
}
