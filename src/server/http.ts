import type { IncomingMessage, ServerResponse } from "node:http";
import { BlockList, isIP, isIPv4 } from "node:net";
import type { TLSSocket } from "node:tls";
import { ClientError } from "./errors.ts";

// Small pieces of the HTTP side: routes, bodies, answers, and where a request really comes from

export const SMALL_BODY = 64 * 1024;
export const MAX_BODY = 1024 * 1024; // (Roblox sends at most 1 MB)

const local = new BlockList();
local.addSubnet("127.0.0.0", 8, "ipv4");
local.addAddress("::1", "ipv6");
const privateNetworks = new BlockList();
privateNetworks.addSubnet("10.0.0.0", 8, "ipv4");
privateNetworks.addSubnet("172.16.0.0", 12, "ipv4");
privateNetworks.addSubnet("192.168.0.0", 16, "ipv4");
privateNetworks.addSubnet("fc00::", 7, "ipv6");

function inList(list: BlockList, address: string): boolean {
  try {
    return list.check(address, isIPv4(address) ? "ipv4" : "ipv6");
  } catch {
    return false; // (not an address)
  }
}

export function isLoopback(address: string): boolean {
  return inList(local, address);
}

// "1.2.3.4", "1.2.3.0/24" or IPv6 -> whether an address is one of them. Throws at anything else: a mistake must not
// become a list that lets the wrong people in
export function addressList(entries: readonly string[]): (address: string) => boolean {
  const list = new BlockList();
  for (const entry of entries) {
    const [address = "", prefix, ...rest] = entry.split("/");
    const version = isIP(address);
    const bits = prefix === undefined ? undefined : Number(prefix);
    if (version === 0 || rest.length > 0 || (prefix !== undefined && !(/^\d{1,3}$/.test(prefix) && bits! >= 1 && bits! <= (version === 4 ? 32 : 128)))) {
      throw new Error(`"${entry}" is not an IP address (1.2.3.4) or a range (1.2.3.0/24)`);
    }
    const family = version === 4 ? "ipv4" : "ipv6";
    if (bits === undefined) list.addAddress(address, family);
    else list.addSubnet(address, bits, family);
  }
  return (address) => inList(list, address);
}

function plainAddress(address: string): string {
  return address.startsWith("::ffff:") ? address.slice(7) : address;
}

function lastOf(value: string | string[] | undefined): string | undefined {
  const text = Array.isArray(value) ? value.join(",") : value;
  return text?.split(",").at(-1)?.trim() || undefined;
}

export type Origin = { address: string; secure: boolean };

// Who sent the request, and whether it was encrypted all the way. The headers of a reverse proxy count only in proxy
// mode and only from this machine or its private network, and only the last value: the one the proxy itself added
export function originOf(request: IncomingMessage, mode: "tls" | "proxy"): Origin {
  const peer = plainAddress(request.socket.remoteAddress ?? "");
  if (mode === "tls") return { address: peer, secure: (request.socket as TLSSocket).encrypted === true };
  if (isLoopback(peer) || inList(privateNetworks, peer)) {
    const forwarded = lastOf(request.headers["x-forwarded-for"]);
    if (forwarded) return { address: plainAddress(forwarded), secure: lastOf(request.headers["x-forwarded-proto"]) === "https" };
  }
  return { address: peer, secure: false };
}

export function header(request: IncomingMessage, name: string, maximum = 200): string | undefined {
  const value = request.headers[name];
  return typeof value === "string" && value !== "" && value.length <= maximum ? value : undefined;
}

export async function readJson(request: IncomingMessage, maximum: number): Promise<unknown> {
  const tooLarge = (): ClientError => new ClientError(413, "body_too_large", `The request is larger than ${maximum} bytes`);
  if (Number(request.headers["content-length"] ?? "0") > maximum) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maximum) throw tooLarge();
    chunks.push(chunk);
  }
  if (size === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ClientError(400, "invalid_json", "The request body is not valid JSON");
  }
}

export function asObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ClientError(400, "invalid_body", "The request body must be a JSON object");
  }
  return value as Record<string, unknown>;
}

export function sendJson(response: ServerResponse, status: number, data: unknown): void {
  if (response.headersSent) {
    response.end();
    return;
  }
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(data ?? { ok: true }));
}

// The parts of a path, decoded; undefined when it is not valid. Everything that decides by the path uses these parts,
// the router included: a path that is written in another way ("/%61pi") must not get past a check and still arrive
export function splitPath(path: string): string[] | undefined {
  try {
    return path.split("/").filter((part) => part !== "").map(decodeURIComponent);
  } catch {
    return undefined; // (broken escapes)
  }
}

// routes with ":name" parts (one segment each) and an optional "*" at the end (the rest of the path, in params["*"])
export class Router<Value> {
  private readonly routes: { method: string; segments: string[]; value: Value }[] = [];

  add(method: string, path: string, value: Value): void {
    this.routes.push({ method, segments: path.split("/").filter((segment) => segment !== ""), value });
  }

  // undefined: no such path (404); "method": the path exists for other methods (405)
  match(method: string, parts: readonly string[]): { value: Value; params: Record<string, string> } | "method" | undefined {
    let otherMethod = false;
    for (const route of this.routes) {
      const params = matchSegments(route.segments, parts);
      if (!params) continue;
      if (route.method === method || route.method === "*") return { value: route.value, params };
      otherMethod = true;
    }
    return otherMethod ? "method" : undefined;
  }
}

function matchSegments(segments: readonly string[], parts: readonly string[]): Record<string, string> | undefined {
  const params: Record<string, string> = {};
  const open = segments.at(-1) === "*";
  const fixed = open ? segments.length - 1 : segments.length;
  if (open ? parts.length < fixed : parts.length !== fixed) return undefined;
  for (let index = 0; index < fixed; index += 1) {
    const segment = segments[index]!;
    const part = parts[index]!;
    if (segment.startsWith(":")) params[segment.slice(1)] = part;
    else if (segment !== part) return undefined;
  }
  if (open) params["*"] = parts.slice(fixed).map(encodeURIComponent).join("/");
  return params;
}
