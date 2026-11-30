import type { Json, Row } from "./rows.ts";

// Comparing and joining tabs, by key. Used for the review before saving, for merging one tab into another, and when
// two people changed the same tab.

export type Change =
  | { kind: "added"; key: string; after: Row }
  | { kind: "changed"; key: string; before: Row; after: Row }
  | { kind: "removed"; key: string; before: Row };

function sameJson(left: Json, right: Json): boolean {
  if (left === right) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, index) => sameJson(item, right[index]!));
  }
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && sameJson(left[key]!, right[key]!));
}

// the same for the game (a comment changes nothing there)
export function sameValue(left: Row, right: Row): boolean {
  return left.type === right.type && left.client === right.client && sameJson(left.value, right.value);
}

export function sameRow(left: Row | undefined, right: Row | undefined): boolean {
  if (!left || !right) return left === right;
  return left.comment === right.comment && sameValue(left, right);
}

export function sameRows(left: readonly Row[], right: readonly Row[]): boolean {
  return left.length === right.length && left.every((row, index) => row.key === right[index]!.key && sameRow(row, right[index]));
}

function byKey(rows: readonly Row[]): Map<string, Row> {
  return new Map(rows.map((row) => [row.key, row]));
}

// what changes from `before` to `after`, in the order of `after`, removed rows last
export function diffRows(before: readonly Row[], after: readonly Row[]): Change[] {
  const old = byKey(before);
  const now = byKey(after);
  const changes: Change[] = [];
  for (const row of after) {
    const known = old.get(row.key);
    if (!known) changes.push({ kind: "added", key: row.key, after: row });
    else if (!sameRow(known, row)) changes.push({ kind: "changed", key: row.key, before: known, after: row });
  }
  for (const row of before) if (!now.has(row.key)) changes.push({ kind: "removed", key: row.key, before: row });
  return changes;
}

// Applies changes to rows: changed rows stay where they are, and an added row goes after the row it follows in `order`
// (the rows it comes from), so sections stay together
export function applyChanges(rows: readonly Row[], changes: readonly Change[], order: readonly Row[]): Row[] {
  const changeOf = new Map(changes.map((change) => [change.key, change]));
  const result: Row[] = [];
  for (const row of rows) {
    const change = changeOf.get(row.key);
    if (change?.kind === "removed") continue;
    result.push(change ? change.after : row);
  }
  const present = new Set(result.map((row) => row.key));
  let previous: string | undefined;
  for (const { key } of order) {
    const change = changeOf.get(key);
    if (change && change.kind !== "removed" && !present.has(key)) {
      const position = previous === undefined ? 0 : result.findIndex((row) => row.key === previous) + 1;
      result.splice(position, 0, change.after);
      present.add(key);
    }
    if (present.has(key)) previous = key;
  }
  return result;
}

export type Conflict = { key: string; mine: Row | undefined; theirs: Row | undefined };

// Two people changed the same rows (`base` is what both started from): what only one of them changed is taken, what
// both changed differently is a conflict. The result has `mine` in conflicts; resolveConflicts puts `theirs` there
export function mergeRows(base: readonly Row[], mine: readonly Row[], theirs: readonly Row[]): { rows: Row[]; conflicts: Conflict[] } {
  const baseRows = byKey(base);
  const myRows = byKey(mine);
  const conflicts: Conflict[] = [];
  const takeTheirs: Change[] = [];
  for (const change of diffRows(base, theirs)) {
    const { key } = change;
    const my = myRows.get(key);
    const their = change.kind === "removed" ? undefined : change.after;
    if (sameRow(my, their)) continue;
    if (sameRow(my, baseRows.get(key))) takeTheirs.push(change);
    else conflicts.push({ key, mine: my, theirs: their });
  }
  return { rows: applyChanges(mine, takeTheirs, theirs), conflicts };
}

// for these conflicts `theirs` wins
export function resolveConflicts(rows: readonly Row[], conflicts: readonly Conflict[], theirs: readonly Row[]): Row[] {
  const changes = conflicts.map(({ key, mine, theirs: their }): Change => {
    if (!their) return { kind: "removed", key, before: mine! };
    return mine ? { kind: "changed", key, before: mine, after: their } : { kind: "added", key, after: their };
  });
  return applyChanges(rows, changes, theirs);
}

function parentKeys(key: string): string[] {
  const parents: string[] = [];
  for (let dot = key.lastIndexOf("."); dot > 0; dot = key.lastIndexOf(".", dot - 1)) parents.push(key.slice(0, dot));
  return parents;
}

// the rows of `more` whose keys `rows` does not have and that can stand next to them ("a.b" cannot next to "a")
export function missingRows(rows: readonly Row[], more: readonly Row[]): Row[] {
  const known = new Set(rows.map((row) => row.key));
  const tables = new Set(rows.flatMap((row) => parentKeys(row.key)));
  return more.filter(({ key }) => !known.has(key) && !tables.has(key) && !parentKeys(key).some((parent) => known.has(parent)));
}
