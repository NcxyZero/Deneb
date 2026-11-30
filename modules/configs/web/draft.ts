import { sameRows } from "../shared/merge.ts";
import {
  MAX_COMMENT, formatValue, guessType, isRowType, keyProblems, parseValue, type Row, type RowProblem, type RowType,
} from "../shared/rows.ts";

// The rows while they are edited: every cell is a text and may be wrong for now

export const COLUMNS = ["key", "type", "value", "client", "comment"] as const;
export type Column = (typeof COLUMNS)[number];

export type Draft = {
  readonly id: number;
  readonly key: string;
  readonly type: RowType | ""; // "": guessed from the value
  readonly text: string;
  readonly client: boolean;
  readonly comment: string;
};

// One tab: `saved` and `live` as the server has them, `drafts` as they are here. Arrays are never changed in place, so
// undo only keeps the old ones
export type Sheet = {
  revision: number; // of `saved`
  saved: Row[];
  live: Row[];
  liveRevision: number | null;
  drafts: readonly Draft[];
  original: readonly Draft[]; // `saved` as drafts
  past: (readonly Draft[])[];
  future: (readonly Draft[])[];
};

export type DraftProblem = { column: Column; problem: RowProblem | "value_missing" };
export type Checked = { rows: Row[]; problems: Map<number, DraftProblem> };

let lastId = 0;

export function newDraft(part: Partial<Omit<Draft, "id">> = {}): Draft {
  lastId += 1;
  return { key: "", type: "", text: "", client: false, comment: "", ...part, id: lastId };
}

export function toDraft(row: Row): Draft {
  return newDraft({ key: row.key, type: row.type, text: formatValue(row.type, row.value), client: row.client, comment: row.comment });
}

export function isBlank(draft: Draft): boolean {
  return draft.key === "" && draft.text === "" && draft.comment === "";
}

const checkedDrafts = new WeakMap<readonly Draft[], Checked>();

// the rows of these drafts (blank ones are left out) and what is wrong, by draft ID; complete without problems only
export function checkDrafts(drafts: readonly Draft[]): Checked {
  const known = checkedDrafts.get(drafts);
  if (known) return known;
  const filled = drafts.filter((draft) => !isBlank(draft));
  const problems: Checked["problems"] = new Map();
  for (const [index, problem] of keyProblems(filled.map((draft) => draft.key))) problems.set(filled[index]!.id, { column: "key", problem });
  const rows: Row[] = [];
  for (const draft of filled) {
    const { id, key, client, comment } = draft;
    if (draft.type === "" && draft.text === "") {
      if (!problems.has(id)) problems.set(id, { column: "value", problem: "value_missing" });
      continue;
    }
    const type = draft.type || guessType(draft.text);
    const parsed = parseValue(type, draft.text);
    if ("problem" in parsed) {
      if (!problems.has(id)) problems.set(id, { column: "value", problem: parsed.problem });
    } else if (!problems.has(id)) rows.push({ key, type, value: parsed.value, client, comment });
  }
  const checked = { rows, problems };
  checkedDrafts.set(drafts, checked);
  return checked;
}

export function isDirty(sheet: Sheet): boolean {
  if (sheet.drafts === sheet.original) return false;
  const { rows, problems } = checkDrafts(sheet.drafts);
  return problems.size > 0 || !sameRows(sheet.saved, rows);
}

export function cellText(draft: Draft, column: Column): string {
  switch (column) {
    case "value": return draft.text;
    case "client": return draft.client ? "TRUE" : "FALSE";
    default: return draft[column];
  }
}

// a draft with one cell changed to a typed or pasted text
export function withCell(draft: Draft, column: Column, text: string): Draft {
  switch (column) {
    case "key": return { ...draft, key: text.replace(/\s+/g, " ").trim() };
    case "type": return isRowType(text) || text === "" ? { ...draft, type: text } : draft;
    case "value": return { ...draft, text, type: draft.type === "" && text !== "" ? guessType(text) : draft.type };
    case "client": return { ...draft, client: /^(?:true|prawda|tak|yes|x|1)$/i.test(text.trim()) };
    case "comment": return { ...draft, comment: text.replace(/\s+/g, " ").trim().slice(0, MAX_COMMENT) };
  }
}

export function sectionOf(key: string): string {
  return key.split(".")[0]!;
}

// --- the clipboard: tab-separated cells, as Google Sheets and Excel write and read them ---

export function toTsv(cells: readonly (readonly string[])[]): string {
  return cells.map((row) => row.map((cell) => (/[\t\n\r"]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell)).join("\t")).join("\n");
}

export function parseTsv(text: string): string[][] {
  const rows: string[][] = [[]];
  const input = text.replaceAll("\r\n", "\n").replace(/\n$/, "");
  let position = 0;
  while (position <= input.length) {
    let cell = "";
    // (a quoted cell; a text that only starts with a quote is a normal one)
    const quoted = /^"((?:[^"]|"")*)"(?=[\t\n]|$)/.exec(input.slice(position));
    if (quoted) {
      cell = quoted[1]!.replaceAll('""', '"');
      position += quoted[0].length;
    } else {
      while (position < input.length && input[position] !== "\t" && input[position] !== "\n") cell += input[position++];
    }
    rows.at(-1)!.push(cell);
    if (position >= input.length) break;
    if (input[position] === "\n") rows.push([]);
    position += 1;
  }
  return rows;
}

// Which columns pasted cells go to. At the key column, "key, value" and "key, value, comment" work too, as people have
// them in other spreadsheets: the second column is the type only when it holds types
export function pasteColumns(cells: readonly (readonly string[])[], start: Column): readonly Column[] {
  const width = Math.max(...cells.map((row) => row.length));
  const hasTypes = cells.every((row) => row[1] === undefined || row[1] === "" || isRowType(row[1]));
  if (start === "key" && !hasTypes && width === 2) return ["key", "value"];
  if (start === "key" && !hasTypes && width === 3) return ["key", "value", "comment"];
  return COLUMNS.slice(COLUMNS.indexOf(start));
}
