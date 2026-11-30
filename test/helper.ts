import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Options } from "../src/server/options.ts";
import { startDeneb, type Deneb, type Extras } from "../src/server/start.ts";

// Starts a real Deneb (on a free port, with a data folder of its own) and talks to it as the panel and as game servers

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const PASSWORD = "correct horse battery";

export function tempFolder(): string {
  return mkdtempSync(join(tmpdir(), "deneb-test-"));
}

export function writeTree(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

export type Answer = { status: number; body: any; headers: Headers };

export class TestDeneb {
  readonly dataDir: string;
  deneb!: Deneb;
  cookie = "";
  private readonly overrides: Partial<Options>;
  private readonly extras: Extras;

  constructor(overrides: Partial<Options> = {}, extras: Extras = {}) {
    this.dataDir = tempFolder();
    this.overrides = overrides;
    this.extras = extras;
  }

  async start(): Promise<this> {
    const options: Options = {
      dataDir: this.dataDir, mode: "proxy", host: "127.0.0.1", httpsPort: 0, publicPort: undefined, onlyAllowedIps: false, allowedIps: [], httpPort: 0, httpAlways: true, addresses: [],
      acmeDirectory: "https://127.0.0.1:1/", masterKey: undefined, syncSeconds: 10, ...this.overrides,
    };
    this.deneb = await startDeneb(options, { web: join(ROOT, "web"), modules: join(ROOT, "modules") }, "0.0.0-test", this.extras);
    return this;
  }

  // (an owner with a session)
  async startWithOwner(): Promise<this> {
    await this.start();
    const answer = await this.panel("POST", "/api/setup", { code: this.deneb.setupCode, password: PASSWORD });
    if (answer.status !== 200) throw new Error(JSON.stringify(answer.body));
    return this;
  }

  async restart(): Promise<void> {
    await this.deneb.stop();
    await this.start();
  }

  async stop(): Promise<void> {
    await this.deneb.stop();
    rmSync(this.dataDir, { recursive: true, force: true, maxRetries: 5 });
  }

  async request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
    const response = await fetch(`http://127.0.0.1:${this.deneb.port}${path}`, {
      method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // (a page or file)
    }
    return { status: response.status, body: parsed, headers: response.headers };
  }

  // a request of the panel, with this session (and it keeps a new one)
  async panel(method: string, path: string, body?: unknown): Promise<Answer> {
    const answer = await this.request(method, path, body, { "X-Deneb-Panel": "1", Cookie: this.cookie });
    const cookie = answer.headers.get("set-cookie");
    if (cookie) this.cookie = cookie.split(";")[0]!;
    return answer;
  }

  // another person's browser
  async signIn(secret: string): Promise<(method: string, path: string, body?: unknown) => Promise<Answer>> {
    const answer = await this.request("POST", "/api/login", { secret }, { "X-Deneb-Panel": "1" });
    if (answer.status !== 200) throw new Error(`login failed: ${answer.status}`);
    const cookie = answer.headers.get("set-cookie")!.split(";")[0]!;
    return (method, path, body) => this.request(method, path, body, { "X-Deneb-Panel": "1", Cookie: cookie });
  }

  async createGame(name: string): Promise<{ id: string; serverKey: string; accessKey: string }> {
    const { body } = await this.panel("POST", "/api/games", { name });
    const access = await this.panel("POST", `/api/games/${body.game.id}/keys`, { kind: "access", label: "Team" });
    return { id: body.game.id, serverKey: body.serverKey, accessKey: access.body.token };
  }

  gameServer(key: string, environment = "dev", job = "job-1"): (method: string, path: string, body?: unknown) => Promise<Answer> {
    return (method, path, body) => this.request(method, path, body, {
      "X-Deneb-Key": key, "X-Deneb-Job": job, "X-Deneb-Environment": environment, "X-Deneb-Place": "123", "X-Deneb-Place-Version": "7",
    });
  }
}
