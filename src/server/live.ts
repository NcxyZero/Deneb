import type { IncomingMessage } from "node:http";
import type { LiveServer } from "../sdk.ts";
import { ClientError } from "./errors.ts";
import { header } from "./http.ts";

// The game servers that call right now. Kept in memory only: after a restart the list is complete again one loop later

const MAX_SERVERS = 20_000; // per game

type Entry = { server: LiveServer; keyId: string };

function numberHeader(request: IncomingMessage, name: string): number {
  const value = Number(header(request, name, 20) ?? "0");
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export class LiveServers {
  // by game, then by environment and job ID: a key that only works in one environment cannot stand in for (or remove)
  // a server of another one
  private readonly games = new Map<string, Map<string, Entry>>();
  private readonly timeout: number;

  constructor(syncSeconds: number) {
    this.timeout = Math.max(45, syncSeconds * 4) * 1000;
  }

  // the server behind a request (the headers Http.luau sends with every request)
  note(gameId: string, request: IncomingMessage, key: { id: string; label: string }, players?: number): LiveServer {
    const jobId = header(request, "x-deneb-job");
    const environment = header(request, "x-deneb-environment");
    if (!jobId || !/^[A-Za-z0-9-]{1,64}$/.test(jobId)) throw new ClientError(400, "invalid_job", "X-Deneb-Job is missing or invalid");
    if (!environment || !isEnvironment(environment)) throw new ClientError(400, "invalid_environment", "X-Deneb-Environment is missing or invalid");
    const now = Date.now();
    const servers = this.games.get(gameId) ?? new Map<string, Entry>();
    this.games.set(gameId, servers);
    const known = servers.get(`${environment}/${jobId}`)?.server;
    if (!known && servers.size >= MAX_SERVERS) {
      this.prune();
      if (servers.size >= MAX_SERVERS) throw new ClientError(429, "too_many_servers", "Too many live servers");
    }
    const server: LiveServer = {
      jobId,
      environment,
      placeId: numberHeader(request, "x-deneb-place"),
      placeVersion: numberHeader(request, "x-deneb-place-version"),
      apiLevel: Math.max(1, numberHeader(request, "x-deneb-api-level")),
      players: players ?? known?.players ?? 0,
      key: key.label,
      startedAt: known && now - known.seenAt <= this.timeout ? known.startedAt : now,
      seenAt: now,
    };
    servers.set(`${environment}/${jobId}`, { server, keyId: key.id });
    return server;
  }

  remove(gameId: string, server: LiveServer): void {
    this.games.get(gameId)?.delete(`${server.environment}/${server.jobId}`);
  }

  // a deleted key: its servers are gone at once
  removeKey(gameId: string, keyId: string): void {
    const servers = this.games.get(gameId);
    for (const [name, entry] of servers ?? []) if (entry.keyId === keyId) servers!.delete(name);
  }

  // how many live servers use each key (by its ID)
  countByKey(gameId: string): Map<string, number> {
    const oldest = Date.now() - this.timeout;
    const counts = new Map<string, number>();
    for (const { server, keyId } of this.games.get(gameId)?.values() ?? []) {
      if (server.seenAt >= oldest) counts.set(keyId, (counts.get(keyId) ?? 0) + 1);
    }
    return counts;
  }

  removeGame(gameId: string): void {
    this.games.delete(gameId);
  }

  list(gameId: string, environment?: string): LiveServer[] {
    const oldest = Date.now() - this.timeout;
    return [...this.games.get(gameId)?.values() ?? []]
      .map(({ server }) => server)
      .filter((server) => server.seenAt >= oldest && (environment === undefined || server.environment === environment))
      .sort((left, right) => left.startedAt - right.startedAt);
  }

  prune(): void {
    const oldest = Date.now() - this.timeout;
    for (const [gameId, servers] of this.games) {
      for (const [name, { server }] of servers) if (server.seenAt < oldest) servers.delete(name);
      if (servers.size === 0) this.games.delete(gameId);
    }
  }
}

// also the form of a config tab's ID
export function isEnvironment(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,31}$/.test(value);
}
