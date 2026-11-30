import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Person } from "../sdk.ts";
import { ClientError } from "./errors.ts";
import { header, type Origin } from "./http.ts";
import { hashPassword, newToken, sameText, verifyPassword } from "./secrets.ts";
import type { Store } from "./store.ts";

// Who uses the panel. The owner signs in with a password and may do everything; anybody else signs in with a game's
// access key and may change that one game. Sessions are kept as digests only.
// An AI agent (the deneb tool: `deneb mcp`, `deneb ai`) sends its own key with every request instead. It cannot sign in
// to the panel, and may only use what is meant for agents (app.ts, the routes of modules with `ai`).

export type Actor = { kind: "owner" } | { kind: "key" | "ai"; gameId: string; label: string; environment: string | null };

const SESSION_MS = 7 * 86_400_000;
const MIN_PASSWORD = 12;
const MAX_PASSWORD = 200;
const FAILURES = 10; // wrong tries per address...
const FAILURES_MS = 15 * 60_000; // ...within this time
const MAX_HASHING = 4; // passwords checked at the same time (each takes memory and a processor)

export function personOf(actor: Actor): Person {
  return actor.kind === "owner" ? { kind: "owner", label: "owner", environment: null }
    : { kind: actor.kind, label: actor.label, environment: actor.environment };
}

function checkNewPassword(value: unknown): string {
  if (typeof value !== "string" || Array.from(value).length < MIN_PASSWORD || value.length > MAX_PASSWORD) {
    throw new ClientError(400, "weak_password", `The password needs at least ${MIN_PASSWORD} characters`);
  }
  return value;
}

export class Auth {
  private readonly store: Store;
  private readonly failures = new Map<string, { count: number; since: number }>();
  private hashing = 0;

  constructor(store: Store) {
    this.store = store;
  }

  get hasOwner(): boolean {
    return this.store.setting("owner-password") !== undefined;
  }

  // Before there is an owner, whoever knows this code becomes the owner. It is printed on the server only, and every
  // start makes a new one
  newSetupCode(): string {
    const code = randomBytes(12).toString("hex").replace(/(.{6})(?=.)/g, "$1-");
    this.store.setSetting("setup-code", this.store.secrets.digest(code));
    return code;
  }

  async setUp(origin: Origin, code: unknown, password: unknown): Promise<string> {
    if (this.hasOwner) throw new ClientError(409, "already_set_up", "Deneb already has an owner");
    this.checkFailures(origin);
    const expected = this.store.setting("setup-code");
    if (typeof code !== "string" || !expected || !sameText(this.store.secrets.digest(code.trim().toLowerCase()), expected)) {
      this.noteFailure(origin);
      throw new ClientError(403, "wrong_code", "The setup code is wrong");
    }
    const hash = await this.limited(() => hashPassword(checkNewPassword(password)));
    if (this.hasOwner) throw new ClientError(409, "already_set_up", "Deneb already has an owner"); // (a second request was faster)
    this.store.db.transaction(() => {
      this.store.setSetting("owner-password", hash);
      this.store.setSetting("setup-code", undefined);
    });
    this.store.audit(null, "owner", "setup");
    return this.createSession(null);
  }

  // secret: the owner's password or a game's access key
  async logIn(origin: Origin, secret: unknown): Promise<string> {
    this.checkFailures(origin);
    if (typeof secret !== "string" || secret === "" || secret.length > MAX_PASSWORD) throw new ClientError(400, "invalid_login", "Invalid login");
    const key = this.store.findKey(secret.trim(), "access");
    if (key) return this.createSession(key.id);
    if (secret.startsWith("dnb_") || !await this.isOwnerPassword(secret)) {
      this.noteFailure(origin);
      throw new ClientError(403, "wrong_login", "Wrong password or key");
    }
    return this.createSession(null);
  }

  // asks for the password again before something sensitive
  async confirmOwner(origin: Origin, password: unknown): Promise<void> {
    this.checkFailures(origin);
    if (typeof password !== "string" || password.length > MAX_PASSWORD || !await this.isOwnerPassword(password)) {
      this.noteFailure(origin);
      throw new ClientError(403, "wrong_password", "Wrong password");
    }
  }

  // every other session of the owner ends; returns a new one
  async changePassword(origin: Origin, current: unknown, next: unknown): Promise<string> {
    const password = checkNewPassword(next);
    await this.confirmOwner(origin, current);
    const hash = await this.limited(() => hashPassword(password));
    this.store.db.transaction(() => {
      this.store.setSetting("owner-password", hash);
      this.store.db.run("DELETE FROM sessions WHERE key_id IS NULL");
    });
    this.store.audit(null, "owner", "password");
    return this.createSession(null);
  }

  // (the command on the server: the next start prints a new setup code)
  resetOwner(): void {
    this.store.db.transaction(() => {
      this.store.setSetting("owner-password", undefined);
      this.store.db.run("DELETE FROM sessions");
    });
  }

  private async isOwnerPassword(password: string): Promise<boolean> {
    const stored = this.store.setting("owner-password");
    return stored !== undefined && await this.limited(() => verifyPassword(password, stored));
  }

  private async limited<Result>(work: () => Promise<Result>): Promise<Result> {
    if (this.hashing >= MAX_HASHING) throw new ClientError(429, "busy", "Too many logins at once, try again in a moment");
    this.hashing += 1;
    try {
      return await work();
    } finally {
      this.hashing -= 1;
    }
  }

  private checkFailures(origin: Origin): void {
    const entry = this.failures.get(origin.address);
    if (!entry) return;
    if (Date.now() - entry.since >= FAILURES_MS) this.failures.delete(origin.address);
    else if (entry.count >= FAILURES) throw new ClientError(429, "too_many_tries", "Too many wrong tries, wait 15 minutes");
  }

  private noteFailure(origin: Origin): void {
    const now = Date.now();
    if (this.failures.size > 10_000) {
      for (const [address, entry] of this.failures) if (now - entry.since >= FAILURES_MS) this.failures.delete(address);
    }
    const entry = this.failures.get(origin.address);
    if (entry) entry.count += 1;
    else this.failures.set(origin.address, { count: 1, since: now });
  }

  // --- sessions ---

  private createSession(keyId: string | null): string {
    const token = newToken("");
    const now = Date.now();
    this.store.db.run("INSERT INTO sessions (digest, key_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
      this.store.secrets.digest(token), keyId, now, now + SESSION_MS);
    return token;
  }

  actorOf(request: IncomingMessage): Actor | undefined {
    // (a request with a key is never more than that key allows, whatever session comes with it)
    const sent = header(request, "x-deneb-key");
    if (sent !== undefined) {
      const key = this.store.findKey(sent, "ai");
      return key && { kind: "ai", gameId: key.game_id, label: `AI: ${key.label}`, environment: key.environment };
    }
    const token = sessionToken(request);
    if (!token) return undefined;
    const row = this.store.db.get<{ key_id: string | null }>("SELECT key_id FROM sessions WHERE digest = ? AND expires_at > ?",
      this.store.secrets.digest(token), Date.now());
    if (!row) return undefined;
    if (row.key_id === null) return { kind: "owner" };
    const key = this.store.keyById(row.key_id);
    if (!key) return undefined;
    this.store.noteKeyUse(key); // (not only signing in: the owner sees when somebody was last here)
    return { kind: "key", gameId: key.game_id, label: key.label, environment: null };
  }

  logOut(request: IncomingMessage): void {
    const token = sessionToken(request);
    if (token) this.store.db.run("DELETE FROM sessions WHERE digest = ?", this.store.secrets.digest(token));
  }
}

// (over HTTPS the name makes browsers insist on Secure, this host only and Path=/; plain HTTP is only possible on the
// same computer)
function cookieName(secure: boolean): string {
  return secure ? "__Host-deneb" : "deneb-local";
}

function sessionToken(request: IncomingMessage): string | undefined {
  for (const pair of (request.headers.cookie ?? "").split(";")) {
    const [name, value] = pair.trim().split("=");
    if ((name === cookieName(true) || name === cookieName(false)) && value && value.length <= 200) return value;
  }
  return undefined;
}

// token undefined: signs out
export function setSessionCookie(response: ServerResponse, origin: Origin, token: string | undefined): void {
  const parts = [
    `${cookieName(origin.secure)}=${token ?? ""}`, "Path=/", "HttpOnly", "SameSite=Strict",
    `Max-Age=${token === undefined ? 0 : SESSION_MS / 1000}`,
  ];
  if (origin.secure) parts.push("Secure");
  response.setHeader("Set-Cookie", parts.join("; "));
}
