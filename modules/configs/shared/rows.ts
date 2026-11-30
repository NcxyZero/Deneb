// The rows of a config tab, checked the same way in the panel and on the server.
//
// A row's key is a path with dots: "economy.sellMultiplier", "levels.1.price". Its first part is the section. A part
// made only of digits is a number in Luau (levels[1]), unless the game's table has it as a text.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export const ROW_TYPES = ["number", "string", "boolean", "color", "vector3", "enum", "json"] as const;
export type RowType = (typeof ROW_TYPES)[number];
export type Row = {
  key: string;
  type: RowType;
  value: Json; // color: "#rrggbb", vector3: [x, y, z], enum: "Enum.KeyCode.F"
  client: boolean; // players' clients get it too (false: only game servers know it)
  comment: string;
};

export const MAX_ROWS = 5_000;
export const MAX_KEY = 200;
export const MAX_COMMENT = 500;
export const MAX_VALUE = 50_000; // characters of one value as JSON
export const MAX_ROWS_BYTES = 800_000; // of all rows as JSON (a Roblox request or answer holds about 1 MB)

// what is wrong, as a code that the panel puts into words (messages.ts)
export type RowProblem =
  | "key_empty" | "key_invalid" | "key_twice" | "key_inside"
  | "number" | "boolean" | "color" | "vector3" | "enum" | "json" | "too_long" | "comment";

const COLOR = /^#[0-9a-f]{6}$/;
const ENUM = /^Enum\.[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/;
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

export function keyProblem(key: string): RowProblem | undefined {
  if (key === "") return "key_empty";
  if (key.length > MAX_KEY) return "key_invalid";
  for (const part of key.split(".")) {
    if (part === "" || part !== part.trim() || /[\u0000-\u001f\u007f]/.test(part)) return "key_invalid";
  }
  return undefined;
}

export function isRowType(value: unknown): value is RowType {
  return ROW_TYPES.includes(value as RowType);
}

export function valueProblem(type: RowType, value: unknown): RowProblem | undefined {
  switch (type) {
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? undefined : "number";
    case "string":
      if (typeof value !== "string") return "json";
      return value.length <= MAX_VALUE ? undefined : "too_long";
    case "boolean":
      return typeof value === "boolean" ? undefined : "boolean";
    case "color":
      return typeof value === "string" && COLOR.test(value) ? undefined : "color";
    case "vector3":
      return Array.isArray(value) && value.length === 3 && value.every((part) => typeof part === "number" && Number.isFinite(part))
        ? undefined : "vector3";
    case "enum":
      return typeof value === "string" && ENUM.test(value) ? undefined : "enum";
    case "json":
      // (only lists and objects: single values have their own types)
      if (typeof value !== "object" || value === null) return "json";
      return JSON.stringify(value).length <= MAX_VALUE ? undefined : "too_long";
  }
}

// the text of a cell -> its value
export function parseValue(type: RowType, text: string): { value: Json } | { problem: RowProblem } {
  const trimmed = text.trim();
  let value: unknown;
  switch (type) {
    case "number":
      value = NUMBER.test(trimmed) ? Number(trimmed) : undefined;
      break;
    case "string":
      value = text;
      break;
    case "boolean":
      value = { true: true, false: false }[trimmed.toLowerCase()];
      break;
    case "color":
      value = trimmed.toLowerCase();
      break;
    case "vector3": {
      const parts = trimmed.replace(/^[[(]|[\])]$/g, "").split(",").map((part) => part.trim());
      value = parts.every((part) => NUMBER.test(part)) ? parts.map(Number) : undefined;
      break;
    }
    case "enum":
      value = trimmed;
      break;
    case "json":
      try {
        value = JSON.parse(trimmed);
      } catch {
        return { problem: "json" };
      }
      break;
  }
  const problem = valueProblem(type, value);
  return problem ? { problem } : { value: value as Json };
}

export function formatValue(type: RowType, value: Json): string {
  if (type === "vector3" && Array.isArray(value)) return value.join(", ");
  return typeof value === "string" ? value : JSON.stringify(value);
}

// the type a typed or pasted text most likely means
export function guessType(text: string): RowType {
  const trimmed = text.trim();
  if (NUMBER.test(trimmed)) return "number";
  if (/^(?:true|false)$/i.test(trimmed)) return "boolean";
  if (COLOR.test(trimmed.toLowerCase())) return "color";
  if (ENUM.test(trimmed)) return "enum";
  if (/^[[{]/.test(trimmed) && "value" in parseValue("json", trimmed)) return "json";
  return "string";
}

// the rows whose keys are wrong, by index: missing, twice, or inside another row ("a" next to "a.b": "a" cannot be a
// value and a table at once)
export function keyProblems(keys: readonly string[]): Map<number, RowProblem> {
  const problems = new Map<number, RowProblem>();
  const known = new Set(keys);
  const seen = new Set<string>();
  keys.forEach((key, index) => {
    const problem = keyProblem(key);
    if (problem) {
      problems.set(index, problem);
      return;
    }
    if (seen.has(key)) problems.set(index, "key_twice");
    seen.add(key);
    for (let dot = key.lastIndexOf("."); dot > 0; dot = key.lastIndexOf(".", dot - 1)) {
      if (known.has(key.slice(0, dot))) problems.set(index, "key_inside");
    }
  });
  return problems;
}

export type CheckedRows = { rows: Row[] } | { problem: RowProblem | "rows" | "size"; key?: string };

// rows from outside (the panel, a game server)
export function checkRows(input: unknown): CheckedRows {
  if (!Array.isArray(input) || input.length > MAX_ROWS) return { problem: "rows" };
  const rows: Row[] = [];
  for (const item of input as unknown[]) {
    const { key, type, value, client, comment } = (item ?? {}) as Record<string, unknown>;
    if (typeof key !== "string" || !isRowType(type) || typeof client !== "boolean" || typeof comment !== "string") return { problem: "rows" };
    const problem = valueProblem(type, value);
    if (problem) return { problem, key };
    if (comment.length > MAX_COMMENT) return { problem: "comment", key };
    rows.push({ key, type, value: value as Json, client, comment });
  }
  for (const [index, problem] of keyProblems(rows.map((row) => row.key))) return { problem, key: rows[index]!.key };
  if (new TextEncoder().encode(JSON.stringify(rows)).length > MAX_ROWS_BYTES) return { problem: "size" };
  return { rows };
}
