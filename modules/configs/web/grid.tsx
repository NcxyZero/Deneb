import type { JSX, TargetedKeyboardEvent } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { t } from "../../../web/ui/i18n.ts";
import { sameRow } from "../shared/merge.ts";
import { ROW_TYPES, guessType, parseValue, type Row } from "../shared/rows.ts";
import { COLUMNS, cellText, parseTsv, pasteColumns, toTsv, type Column, type Draft, type DraftProblem } from "./draft.ts";
import { columnName, describeProblem, typeName } from "./messages.ts";

// The spreadsheet: only the rows on the screen are drawn. It works with the keyboard like Google Sheets: arrows (with
// Shift to select, with Ctrl to jump), typing or Enter to edit, Tab, Delete, and copy, cut and paste from and to other
// spreadsheets. After the last row there is always an empty one for a new row.

export type Selection = { row: number; column: number; anchorRow: number; anchorColumn: number };
export type CellEdit = { row: number; column: Column; text: string };

export function selectCell(row: number, column: number): Selection {
  return { row, column, anchorRow: row, anchorColumn: column };
}

const ROW_HEIGHT = 30;
const OVERSCAN = 8;

type Props = {
  drafts: readonly Draft[]; // the rows that are shown
  problems: ReadonlyMap<number, DraftProblem>;
  saved: ReadonlyMap<string, Row>;
  gameProblems: ReadonlyMap<string, string>; // rows the game servers could not use
  selection: Selection;
  onSelect: (selection: Selection) => void;
  onEdit: (edits: CellEdit[]) => void; // a row after the last one is a new row
  onMenu: (event: MouseEvent) => void;
  onUndo: (direction: "undo" | "redo") => void;
  onLongText: () => void; // the cell holds several lines: edit it in the bar above
  focus: { current: () => void };
};

export function selectedRange(selection: Selection): { top: number; bottom: number; left: number; right: number } {
  return {
    top: Math.min(selection.row, selection.anchorRow),
    bottom: Math.max(selection.row, selection.anchorRow),
    left: Math.min(selection.column, selection.anchorColumn),
    right: Math.max(selection.column, selection.anchorColumn),
  };
}

export function Grid({ drafts, problems, saved, gameProblems, selection, onSelect, onEdit, onMenu, onUndo, onLongText, focus }: Props) {
  const container = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: 600 });
  const [editing, setEditing] = useState<{ row: number; column: number; text: string }>();
  const finished = useRef(false); // the open editor was closed already (its blur must not save again)
  const rowCount = drafts.length + 1;
  const { top, bottom, left, right } = selectedRange(selection);

  focus.current = () => container.current?.focus({ preventScroll: true });

  useLayoutEffect(() => {
    const element = container.current!;
    const update = (): void => setView({ top: element.scrollTop, height: element.clientHeight });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // the active cell stays in view (below the header row)
  useEffect(() => {
    const element = container.current!;
    const start = selection.row * ROW_HEIGHT;
    if (start < element.scrollTop) element.scrollTop = start;
    else if (start + ROW_HEIGHT * 2 > element.scrollTop + element.clientHeight) element.scrollTop = start + ROW_HEIGHT * 2 - element.clientHeight;
  }, [selection.row]);

  const move = (row: number, column: number, extend: boolean): void => {
    const next = { row: Math.min(Math.max(row, 0), rowCount - 1), column: Math.min(Math.max(column, 0), COLUMNS.length - 1) };
    onSelect(extend ? { ...selection, ...next } : selectCell(next.row, next.column));
  };

  const startEditing = (initial?: string): void => {
    const column = COLUMNS[selection.column]!;
    const draft = drafts[selection.row];
    if (column === "type") {
      const select = container.current?.querySelector<HTMLSelectElement>(`[data-type-row="${selection.row}"]`);
      select?.focus();
      select?.showPicker?.();
      return;
    }
    if (column === "client") {
      onEdit([{ row: selection.row, column, text: draft?.client ? "FALSE" : "TRUE" }]);
      return;
    }
    if (column === "value" && draft?.type === "boolean" && initial === undefined) {
      onEdit([{ row: selection.row, column, text: draft.text === "true" ? "false" : "true" }]);
      return;
    }
    const text = initial ?? (draft ? cellText(draft, column) : "");
    if (text.includes("\n")) {
      onLongText();
      return;
    }
    finished.current = false;
    setEditing({ row: selection.row, column: selection.column, text });
  };

  const finishEditing = (save: boolean, rowStep = 0, columnStep = 0): void => {
    if (!editing || finished.current) return;
    finished.current = true;
    const column = COLUMNS[editing.column]!;
    const before = drafts[editing.row];
    if (save && editing.text !== (before ? cellText(before, column) : "")) onEdit([{ row: editing.row, column, text: editing.text }]);
    setEditing(undefined);
    if (rowStep !== 0 || columnStep !== 0) {
      // (a new row may just have been added, so one more row exists than this drawing knows)
      onSelect(selectCell(Math.max(editing.row + rowStep, 0), Math.min(Math.max(editing.column + columnStep, 0), COLUMNS.length - 1)));
    }
  };

  const clearSelected = (): void => {
    const edits: CellEdit[] = [];
    for (let row = top; row <= Math.min(bottom, drafts.length - 1); row += 1) {
      for (let column = left; column <= right; column += 1) edits.push({ row, column: COLUMNS[column]!, text: "" });
    }
    if (edits.length > 0) onEdit(edits);
  };

  const copySelected = (event: ClipboardEvent): void => {
    if (editing || event.target instanceof HTMLSelectElement) return;
    event.preventDefault();
    const cells: string[][] = [];
    for (let row = top; row <= Math.min(bottom, drafts.length - 1); row += 1) {
      cells.push(COLUMNS.slice(left, right + 1).map((column) => cellText(drafts[row]!, column)));
    }
    event.clipboardData?.setData("text/plain", toTsv(cells));
  };

  const paste = (event: ClipboardEvent): void => {
    if (editing) return;
    event.preventDefault();
    const text = event.clipboardData?.getData("text/plain") ?? "";
    if (text === "") return;
    const start = COLUMNS[left]!;
    // (JSON over several lines is one value, not many rows)
    const isJson = start === "value" && /^\s*[[{]/.test(text) && "value" in parseValue("json", text);
    const cells = isJson ? [[JSON.stringify(JSON.parse(text))]] : parseTsv(text);
    const edits: CellEdit[] = [];
    if (cells.length === 1 && cells[0]!.length === 1) {
      // one value fills the whole selection
      for (let row = top; row <= bottom; row += 1) {
        for (let column = left; column <= right; column += 1) edits.push({ row, column: COLUMNS[column]!, text: cells[0]![0]! });
      }
    } else {
      const columns = pasteColumns(cells, start);
      cells.forEach((row, index) => row.forEach((cell, position) => {
        const column = columns[position];
        if (column) edits.push({ row: top + index, column, text: cell });
      }));
    }
    onEdit(edits);
  };

  const onKeyDown = (event: TargetedKeyboardEvent<HTMLDivElement>): void => {
    if (editing || event.target !== event.currentTarget) return;
    // (the right Alt key, which writes Polish letters, counts as Ctrl + Alt on Windows)
    const command = (event.ctrlKey || event.metaKey) && !event.getModifierState("AltGraph");
    const page = Math.max(1, Math.floor(view.height / ROW_HEIGHT) - 2);
    const { row, column } = selection;
    const extend = event.shiftKey;
    switch (event.key) {
      case "ArrowUp": move(command ? 0 : row - 1, column, extend); break;
      case "ArrowDown": move(command ? rowCount - 1 : row + 1, column, extend); break;
      case "ArrowLeft": move(row, command ? 0 : column - 1, extend); break;
      case "ArrowRight": move(row, command ? COLUMNS.length - 1 : column + 1, extend); break;
      case "PageUp": move(row - page, column, extend); break;
      case "PageDown": move(row + page, column, extend); break;
      case "Home": move(command ? 0 : row, 0, extend); break;
      case "End": move(command ? rowCount - 1 : row, COLUMNS.length - 1, extend); break;
      case "Tab": {
        // (at the ends of the grid Tab goes on to the next control)
        const next = row * COLUMNS.length + column + (extend ? -1 : 1);
        if (next < 0 || next >= rowCount * COLUMNS.length) return;
        move(Math.floor(next / COLUMNS.length), next % COLUMNS.length, false);
        break;
      }
      case "Enter": case "F2": startEditing(); break;
      case "Delete": case "Backspace": clearSelected(); break;
      default:
        if (command && event.key.toLowerCase() === "z") onUndo(extend ? "redo" : "undo");
        else if (command && event.key.toLowerCase() === "y") onUndo("redo");
        else if (command && event.key.toLowerCase() === "a") onSelect({ row: 0, column: 0, anchorRow: rowCount - 1, anchorColumn: COLUMNS.length - 1 });
        else if (!command && event.key === " " && COLUMNS[column] === "client") startEditing();
        else if (!command && event.key.length === 1 && COLUMNS[column] !== "type" && COLUMNS[column] !== "client") startEditing(event.key);
        else return;
    }
    event.preventDefault();
  };

  const first = Math.max(0, Math.floor(view.top / ROW_HEIGHT) - OVERSCAN);
  const last = Math.min(rowCount - 1, Math.ceil((view.top + view.height) / ROW_HEIGHT) + OVERSCAN);
  const rows: JSX.Element[] = [];
  for (let row = first; row <= last; row += 1) {
    const draft = drafts[row];
    const problem = draft && problems.get(draft.id);
    const known = draft && saved.get(draft.key);
    const isNew = draft !== undefined && draft.key !== "" && !known;
    const gameProblem = draft && gameProblems.get(draft.key);
    rows.push(
      <div
        key={draft?.id ?? "new"}
        role="row"
        aria-rowindex={row + 2}
        class={`grid-row${isNew ? " added" : ""}${draft ? "" : " blank"}`}
        style={{ top: `${row * ROW_HEIGHT}px` }}
      >
        <div
          role="rowheader"
          class={`row-number${row >= top && row <= bottom ? " selected" : ""}`}
          onPointerDown={(event) => {
            if (event.button === 2 && row >= top && row <= bottom) return; // (the menu is for the whole selection)
            onSelect({ row, column: 0, anchorRow: event.shiftKey ? selection.anchorRow : row, anchorColumn: COLUMNS.length - 1 });
          }}
          onContextMenu={onMenu}
        >
          {draft ? row + 1 : "+"}
        </div>
        {COLUMNS.map((column, index) => {
          const active = row === selection.row && index === selection.column;
          const selected = row >= top && row <= bottom && index >= left && index <= right;
          const broken = problem?.column === column;
          const changed = draft !== undefined && known !== undefined && cellChanged(draft, known, column);
          const isEditing = editing?.row === row && editing.column === index;
          const classes = ["cell", column];
          if (selected) classes.push("selected");
          if (active) classes.push("active");
          if (changed) classes.push("changed");
          if (broken) classes.push("broken");
          const title = broken ? describeProblem(problem.problem)
            : column === "value" && gameProblem !== undefined ? `${t("Gra nie użyła tego wiersza: ", "The game did not use this row: ")}${gameProblem}`
              : draft ? cellText(draft, column) : undefined;
          return (
            <div
              key={column}
              id={active ? "active-cell" : undefined}
              role="gridcell"
              aria-colindex={index + 2}
              aria-selected={selected}
              aria-invalid={broken || undefined}
              class={classes.join(" ")}
              title={isEditing ? undefined : title}
              onPointerDown={(event) => {
                if (isEditing || event.button !== 0) return;
                onSelect(event.shiftKey ? { ...selection, row, column: index } : selectCell(row, index));
              }}
              onPointerEnter={(event) => {
                if (event.buttons === 1 && event.pointerType === "mouse" && !editing) onSelect({ ...selection, row, column: index });
              }}
              onDblClick={() => {
                if (!isEditing && column !== "type" && column !== "client") startEditing();
              }}
              onContextMenu={(event) => {
                if (isEditing) return;
                if (!selected) onSelect(selectCell(row, index));
                onMenu(event);
              }}
            >
              {isEditing ? (
                <input
                  class="cell-editor"
                  aria-label={columnName(column)}
                  spellcheck={false}
                  value={editing.text}
                  ref={(input) => {
                    if (input && document.activeElement !== input) {
                      input.focus();
                      input.setSelectionRange(input.value.length, input.value.length);
                    }
                  }}
                  onInput={(event) => setEditing({ ...editing, text: event.currentTarget.value })}
                  onBlur={() => finishEditing(true)}
                  onKeyDown={(event) => {
                    event.stopPropagation();
                    if (event.isComposing) return;
                    if (event.key === "Enter") finishEditing(true, event.shiftKey ? -1 : 1);
                    else if (event.key === "Tab") finishEditing(true, 0, event.shiftKey ? -1 : 1);
                    else if (event.key === "Escape") finishEditing(false);
                    else return;
                    event.preventDefault();
                    focus.current();
                  }}
                />
              ) : (
                <CellContent
                  draft={draft}
                  row={row}
                  column={column}
                  warning={column === "value" && gameProblem !== undefined}
                  onEdit={(text) => {
                    onEdit([{ row, column, text }]);
                    focus.current();
                  }}
                />
              )}
            </div>
          );
        })}
      </div>,
    );
  }

  return (
    <div
      ref={container}
      class="grid"
      role="grid"
      tabIndex={0}
      aria-label={t("Wiersze configu", "Config rows")}
      aria-rowcount={rowCount + 1}
      aria-colcount={COLUMNS.length + 1}
      aria-multiselectable="true"
      aria-activedescendant="active-cell"
      onScroll={(event) => setView({ top: event.currentTarget.scrollTop, height: event.currentTarget.clientHeight })}
      onKeyDown={onKeyDown}
      onCopy={copySelected}
      onCut={(event) => {
        copySelected(event);
        if (event.defaultPrevented) clearSelected();
      }}
      onPaste={paste}
    >
      <div class="grid-head" role="row" aria-rowindex={1}>
        <div class="row-number" role="columnheader" aria-label={t("Numer", "Number")} />
        {COLUMNS.map((column) => (
          <div
            key={column}
            role="columnheader"
            title={column === "client" ? t("Zaznaczone wiersze dostają też klienci graczy, więc może je zobaczyć każdy gracz.", "Checked rows also go to the players' clients, so every player can see them.") : undefined}
          >
            {columnName(column)}
          </div>
        ))}
      </div>
      <div class="grid-body" role="rowgroup" style={{ height: `${rowCount * ROW_HEIGHT}px` }}>{rows}</div>
    </div>
  );
}

function cellChanged(draft: Draft, saved: Row, column: Column): boolean {
  switch (column) {
    case "key": return false; // (another key is another row)
    case "type": return (draft.type || guessType(draft.text)) !== saved.type;
    case "client": return draft.client !== saved.client;
    case "comment": return draft.comment !== saved.comment;
    case "value": {
      const parsed = parseValue(saved.type, draft.text);
      return "problem" in parsed || !sameRow({ ...saved, value: parsed.value }, saved);
    }
  }
}

function CellContent({ draft, row, column, warning, onEdit }: {
  draft: Draft | undefined;
  row: number;
  column: Column;
  warning: boolean;
  onEdit: (text: string) => void;
}) {
  if (!draft) return column === "key" ? <span class="hint">{t("nowy klucz", "new key")}</span> : null;
  if (column === "type") {
    return (
      <select
        tabIndex={-1}
        data-type-row={row}
        aria-label={columnName(column)}
        value={draft.type}
        onChange={(event) => onEdit(event.currentTarget.value)}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Escape") (event.currentTarget.closest(".grid") as HTMLElement).focus();
        }}
      >
        {draft.type === "" && <option value="">{typeName("")}</option>}
        {ROW_TYPES.map((type) => <option key={type} value={type}>{typeName(type)}</option>)}
      </select>
    );
  }
  if (column === "client") {
    return (
      <input
        type="checkbox"
        tabIndex={-1}
        aria-label={columnName(column)}
        checked={draft.client}
        onChange={(event) => onEdit(event.currentTarget.checked ? "TRUE" : "FALSE")}
      />
    );
  }
  const isColor = column === "value" && draft.type === "color" && "value" in parseValue("color", draft.text);
  return (
    <>
      {warning && <span class="warning" aria-label={t("Gra nie użyła tego wiersza", "The game did not use this row")}>!</span>}
      {isColor && <span class="swatch" style={{ background: draft.text.trim() }} />}
      <span class="text">{cellText(draft, column)}</span>
    </>
  );
}
