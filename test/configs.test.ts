import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { applyChanges, diffRows, mergeRows, missingRows, resolveConflicts, sameRows } from "../modules/configs/shared/merge.ts";
import { checkRows, formatValue, guessType, keyProblems, parseValue, type Json, type Row, type RowType } from "../modules/configs/shared/rows.ts";
import { checkDrafts, isDirty, newDraft, parseTsv, pasteColumns, toDraft, toTsv, withCell } from "../modules/configs/web/draft.ts";

const row = (key: string, value: Json = 1, extra: Partial<Row> = {}): Row => ({
  key, type: (Array.isArray(value) ? "json" : typeof value) as RowType, value, client: false, comment: "", ...extra,
});
const keys = (rows: readonly Row[]): string[] => rows.map(({ key }) => key);

describe("values", () => {
  test("texts become values of their type, or a problem", () => {
    const cases: [RowType, string, Json | "problem"][] = [
      ["number", " 1.5 ", 1.5], ["number", "-2e3", -2000], ["number", "1,5", "problem"], ["number", "", "problem"], ["number", "0x10", "problem"],
      ["number", "1e999", "problem"], ["boolean", "TRUE", true], ["boolean", "no", "problem"], ["string", " kept ", " kept "],
      ["color", "#FF8800", "#ff8800"], ["color", "red", "problem"], ["vector3", "(0, 5, 1.5)", [0, 5, 1.5]], ["vector3", "1, 2", "problem"],
      ["enum", "Enum.KeyCode.F", "Enum.KeyCode.F"], ["enum", "KeyCode.F", "problem"], ["json", '{"a": [1]}', { a: [1] }], ["json", "5", "problem"],
      ["json", "{", "problem"],
    ];
    for (const [type, text, expected] of cases) {
      const parsed = parseValue(type, text);
      if (expected === "problem") assert.ok("problem" in parsed, `${type} ${text}`);
      else {
        assert.deepEqual(parsed, { value: expected }, `${type} ${text}`);
        assert.deepEqual(parseValue(type, formatValue(type, expected)), { value: expected });
      }
    }
  });

  test("the type is guessed from what was typed", () => {
    for (const [text, type] of [
      ["12", "number"], ["true", "boolean"], ["#00ff00", "color"], ["Enum.Material.Neon", "enum"], ["[1]", "json"], ["[not json", "string"],
      ["1,5", "string"], ["hello", "string"],
    ] as const) assert.equal(guessType(text), type, text);
  });

  test("keys are unique and never inside another row", () => {
    assert.deepEqual([...keyProblems(["a", "b.c", "b.c.d", "a", "", "x..y", " z", "b"])],
      [[1, "key_inside"], [2, "key_inside"], [3, "key_twice"], [4, "key_empty"], [5, "key_invalid"], [6, "key_invalid"]]);
    assert.ok("rows" in checkRows([row("Double Cash.price"), row("levels.1.price")]));
    assert.deepEqual(checkRows(Array.from({ length: 40 }, (_, index) => row(`k${index}`, "x".repeat(40_000)))), { problem: "size" });
  });
});

describe("merging", () => {
  test("a difference in one direction leads from one tab to the other", () => {
    const before = [row("a", 1), row("b", 2), row("c", 3)];
    const after = [row("c", 4), row("a", 1, { comment: "note" }), row("d", 5)];
    const changes = diffRows(before, after);
    assert.deepEqual(changes.map(({ kind, key }) => `${kind} ${key}`), ["changed c", "changed a", "added d", "removed b"]);
    assert.deepEqual(keys(applyChanges(before, changes, after)).sort(), ["a", "c", "d"]);
    assert.equal(diffRows(applyChanges(before, changes, after), after).length, 0);
    assert.equal(diffRows([row("a", [1, 2])], [row("a", [1, 2])]).length, 0);
  });

  test("only chosen changes are taken, and new rows stay with their neighbors", () => {
    const target = [row("a.1"), row("a.3"), row("b.1")];
    const source = [row("a.1", 9), row("a.2"), row("a.2b"), row("a.3"), row("c.1")];
    const chosen = diffRows(target, source).filter(({ kind }) => kind === "added");
    const merged = applyChanges(target, chosen, source);
    assert.deepEqual(keys(merged), ["a.1", "a.2", "a.2b", "a.3", "c.1", "b.1"]);
    assert.equal(merged[0]!.value, 1);
  });

  test("two people's changes are joined, and only real conflicts are left", () => {
    const base = [row("a", 1), row("b", 1), row("c", 1), row("d", 1), row("e", 1)];
    const mine = [row("a", 2), row("b", 1), row("c", 5), row("e", 1), row("mine", 1)]; // changed a and c, removed d
    const theirs = [row("a", 1), row("b", 3), row("c", 6), row("d", 4), row("theirs", 1)]; // changed b, c and d, removed e
    const { rows, conflicts } = mergeRows(base, mine, theirs);
    const values = Object.fromEntries(rows.map(({ key, value }) => [key, value]));
    assert.deepEqual(values, { a: 2, b: 3, c: 5, mine: 1, theirs: 1 });
    assert.deepEqual(conflicts.map(({ key }) => key), ["c", "d"]);
    const resolved = resolveConflicts(rows, conflicts, theirs);
    assert.deepEqual(Object.fromEntries(resolved.map(({ key, value }) => [key, value])), { a: 2, b: 3, c: 6, d: 4, mine: 1, theirs: 1 });
    // the same change by both is no conflict
    assert.deepEqual(mergeRows(base, [row("a", 7)], [row("a", 7)]).conflicts, []);
  });

  test("values of the game fill only the gaps that fit", () => {
    assert.deepEqual(keys(missingRows([row("a.b"), row("c")], [row("a"), row("a.b"), row("a.b.c"), row("a.x"), row("c.d"), row("e")])), ["a.x", "e"]);
  });
});

describe("the spreadsheet", () => {
  test("drafts become the same rows again, and blank ones are left out", () => {
    const rows = [row("a", 1.5), row("b", "text\nwith a line"), row("c", [1, 2]), { ...row("d", "#ff0000"), type: "color" as const }];
    const drafts = [...rows.map(toDraft), newDraft()];
    assert.deepEqual(checkDrafts(drafts).rows, rows);
    const sheet = { revision: 1, saved: rows, live: [], liveRevision: null, original: drafts, past: [], future: [] };
    assert.equal(isDirty({ ...sheet, drafts: [...drafts] }), false);
    assert.equal(isDirty({ ...sheet, drafts: drafts.map((draft, index) => (index === 0 ? withCell(draft, "value", "2") : draft)) }), true);
  });

  test("mistakes are found in their cell", () => {
    const wrongNumber = withCell(newDraft({ key: "a", type: "number" }), "value", "x");
    const noValue = newDraft({ key: "b" });
    const noKey = withCell(newDraft(), "value", "5");
    const { problems, rows } = checkDrafts([wrongNumber, noValue, noKey]);
    assert.deepEqual(problems.get(wrongNumber.id), { column: "value", problem: "number" });
    assert.deepEqual(problems.get(noValue.id), { column: "value", problem: "value_missing" });
    assert.deepEqual(problems.get(noKey.id), { column: "key", problem: "key_empty" });
    assert.deepEqual(rows, []);
  });

  test("cells go to and from other spreadsheets", () => {
    const cells = [["a", "plain"], ["b", 'a "quote"\nand a line'], ["c", ""]];
    assert.deepEqual(parseTsv(toTsv(cells)), cells);
    assert.deepEqual(parseTsv("a\t1\r\nb\t2\r\n"), [["a", "1"], ["b", "2"]]);
    assert.deepEqual(parseTsv('"not closed\tx'), [['"not closed', "x"]]);
    assert.deepEqual(pasteColumns([["a", "5"]], "key"), ["key", "value"]);
    assert.deepEqual(pasteColumns([["a", "5", "note"]], "key"), ["key", "value", "comment"]);
    assert.deepEqual(pasteColumns([["a", "number", "5"]], "key").slice(0, 3), ["key", "type", "value"]);
    assert.deepEqual(pasteColumns([["5", "TRUE"]], "value"), ["value", "client", "comment"]);
    assert.equal(sameRows([row("a")], [row("a")]), true);
  });
});
