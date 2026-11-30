import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { PanelContext } from "../../../src/sdk.ts";
import { describeError, isApiError } from "../../../web/ui/api.ts";
import { formatAgo, t } from "../../../web/ui/i18n.ts";
import { ConfirmDialog, usePolling } from "../../../web/ui/parts.tsx";
import { TAB_COLORS, type SaveConflict, type Tab, type TabColor, type TabContent } from "../shared/api.ts";
import { mergeRows, sameRows, type Conflict } from "../shared/merge.ts";
import { parseValue, type Row } from "../shared/rows.ts";
import { CombineDialog, ConflictDialog, HistoryDialog, ImportDialog, NewTabDialog, RenameDialog, ReviewDialog } from "./dialogs.tsx";
import {
  COLUMNS, cellText, checkDrafts, isBlank, isDirty, newDraft, sectionOf, toDraft, withCell, type Draft, type Sheet,
} from "./draft.ts";
import { Grid, selectCell, selectedRange, type CellEdit, type Selection } from "./grid.tsx";
import { columnName, countChanges, countRows, describeProblem } from "./messages.ts";

// The configs page: the spreadsheet of one tab, the tabs at the bottom, and the way of a change at the top:
// unsaved (only here) -> saved -> in the game

const MAX_UNDO = 100;
const TAB_POLL = 4; // seconds

type Open =
  | { kind: "review" | "history" | "import" | "new" | "copy" | "rename" | "delete" }
  | { kind: "combine"; mode: "merge" | "overwrite" }
  | { kind: "conflict"; conflicts: Conflict[]; merged: Row[]; theirs: Row[]; server: SaveConflict };
type Menu = { kind: "rows" | "tab"; x: number; y: number };

function sheetOf(content: TabContent): Sheet {
  const drafts = content.rows.map(toDraft);
  return {
    revision: content.tab.revision, saved: content.rows, live: content.liveRows, liveRevision: content.tab.liveRevision,
    drafts, original: drafts, past: [], future: [],
  };
}

export function ConfigsPanel({ context }: { context: PanelContext }) {
  const [tabs, setTabs] = useState<Tab[]>();
  const [activeId, setActiveId] = useState("");
  const [sheets, setSheets] = useState<Readonly<Record<string, Sheet>>>({});
  const [selection, setSelection] = useState<Selection>(selectCell(0, 0));
  const [section, setSection] = useState<string>();
  const [search, setSearch] = useState("");
  const [pinned, setPinned] = useState<ReadonlySet<number>>(new Set()); // edited rows stay although the filter hides them
  const [open, setOpen] = useState<Open>();
  const [menu, setMenu] = useState<Menu>();
  const [loadError, setLoadError] = useState("");
  const gridFocus = useRef<() => void>(() => undefined);
  const barInput = useRef<HTMLTextAreaElement>(null);
  const loading = useRef(new Set<string>());
  // (what a late answer must look at: the state of now, not of when the request started)
  const latestSheets = useRef(sheets);
  latestSheets.current = sheets;

  const onError = (message: string): void => context.toast(message, "bad");
  const tab = tabs?.find((candidate) => candidate.id === activeId);
  const sheet = sheets[activeId];
  const dirtyTabs = useMemo(() => new Set(Object.keys(sheets).filter((id) => isDirty(sheets[id]!))), [sheets]);

  useEffect(() => context.setDirty(dirtyTabs.size > 0), [dirtyTabs]);

  // Ctrl+S confirms the changes, wherever the focus is (an open dialog keeps its keys to itself)
  const reviewNow = useRef<() => void>(() => undefined);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== "s") return;
      event.preventDefault();
      (document.activeElement as HTMLElement | null)?.blur(); // (an open cell is taken first...)
      setTimeout(() => reviewNow.current(), 0); // (...and the page is drawn again with it)
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  // back to the sheet when a dialog closes
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) gridFocus.current();
    wasOpen.current = open !== undefined;
  }, [open]);

  const updateSheet = (id: string, change: (sheet: Sheet) => Sheet): void => {
    setSheets((all) => (all[id] ? { ...all, [id]: change(all[id]) } : all));
  };

  // --- loading: never over unsaved changes ---

  const loadSheet = async (id: string): Promise<void> => {
    if (loading.current.has(id)) return;
    loading.current.add(id);
    try {
      const content = await context.api<TabContent>("GET", `tabs/${id}`);
      const known = latestSheets.current[id];
      if (!known || !isDirty(known)) {
        if (!known || known.revision !== content.tab.revision) setSheets((all) => ({ ...all, [id]: sheetOf(content) }));
        else updateSheet(id, (current) => ({ ...current, live: content.liveRows, liveRevision: content.tab.liveRevision }));
      } else if (known.liveRevision !== content.tab.liveRevision) {
        updateSheet(id, (current) => ({ ...current, live: content.liveRows, liveRevision: content.tab.liveRevision }));
      }
    } catch (error) {
      onError(describeError(error));
    } finally {
      loading.current.delete(id);
    }
  };

  const loadTabs = async (): Promise<void> => {
    try {
      const answer = await context.api<{ tabs: Tab[] }>("GET", "tabs");
      setTabs(answer.tabs);
      setLoadError("");
      setActiveId((current) => (answer.tabs.some(({ id }) => id === current) ? current : answer.tabs[0]!.id));
    } catch (error) {
      setLoadError(describeError(error));
    }
  };
  usePolling(loadTabs, TAB_POLL, []);

  useEffect(() => {
    if (!tab) return;
    if (!sheet || sheet.liveRevision !== tab.liveRevision || (sheet.revision !== tab.revision && !dirtyTabs.has(tab.id))) void loadSheet(tab.id);
  }, [tab?.id, tab?.revision, tab?.liveRevision, sheet === undefined, dirtyTabs]);

  const showTab = (id: string): void => {
    setActiveId(id);
    setSelection(selectCell(0, 0));
    setSection(undefined);
    setSearch("");
    setPinned(new Set());
  };

  // --- the rows that are shown ---

  const drafts = sheet?.drafts ?? [];
  const checked = checkDrafts(drafts);
  const savedByKey = useMemo(() => new Map(sheet?.saved.map((row) => [row.key, row])), [sheet?.saved]);
  const gameProblems = useMemo(() => new Map(tab?.problems.map((problem) => [problem.key, problem.message])), [tab?.problems]);
  const words = search.trim().toLowerCase();
  const visible = useMemo(() => drafts.filter((draft) => {
    if (section === undefined && words === "") return true;
    if (pinned.has(draft.id)) return true;
    if (section !== undefined && sectionOf(draft.key) !== section) return false;
    return `${draft.key}\n${draft.text}\n${draft.comment}`.toLowerCase().includes(words);
  }), [drafts, section, words, pinned]);

  const sections = useMemo(() => {
    const counts = new Map<string, number>();
    for (const draft of drafts) if (draft.key !== "") counts.set(sectionOf(draft.key), (counts.get(sectionOf(draft.key)) ?? 0) + 1);
    return [...counts];
  }, [drafts]);

  const changedRows = useMemo(() => {
    const keys = new Set(drafts.map((draft) => draft.key));
    const changed = drafts.filter((draft) => {
      const known = savedByKey.get(draft.key);
      if (isBlank(draft)) return false;
      return !known || known.comment !== draft.comment || known.client !== draft.client || cellDiffers(draft, known);
    });
    return changed.length + [...savedByKey.keys()].filter((key) => !keys.has(key)).length;
  }, [drafts, savedByKey]);

  const row = Math.min(selection.row, visible.length);
  const range = selectedRange({ ...selection, row, anchorRow: Math.min(selection.anchorRow, visible.length) });
  const activeDraft = visible[row];
  const activeColumn = COLUMNS[selection.column]!;

  // --- changing them ---

  const edit = (change: (drafts: readonly Draft[]) => readonly Draft[]): void => {
    updateSheet(activeId, (current) => {
      const next = change(current.drafts);
      if (next === current.drafts) return current;
      return { ...current, drafts: next, past: [...current.past.slice(-MAX_UNDO + 1), current.drafts], future: [] };
    });
  };

  const replaceRows = (rows: readonly Row[]): void => {
    edit(() => rows.map(toDraft));
    setSelection(selectCell(0, 0));
    setPinned(new Set());
  };

  const undo = (direction: "undo" | "redo"): void => {
    updateSheet(activeId, (current) => {
      const from = direction === "undo" ? current.past : current.future;
      const next = from.at(-1);
      if (!next) return current;
      const rest = from.slice(0, -1);
      return direction === "undo"
        ? { ...current, drafts: next, past: rest, future: [...current.future, current.drafts] }
        : { ...current, drafts: next, past: [...current.past, current.drafts], future: rest };
    });
  };

  // new rows go after the last shown row (in a section: to its end)
  const editCells = (edits: readonly CellEdit[]): void => {
    const changed = new Map<number, Draft>();
    const added = new Map<number, Draft>();
    for (const { row: index, column, text } of edits) {
      const known = visible[index];
      if (known) changed.set(known.id, withCell(changed.get(known.id) ?? known, column, text));
      else if (text !== "") added.set(index, withCell(added.get(index) ?? newDraft(), column, text));
    }
    const fresh = [...added].sort(([left], [right]) => left - right).map(([, draft]) => draft)
      .filter((draft) => !isBlank(draft))
      .map((draft) => (section !== undefined && draft.key !== "" && sectionOf(draft.key) !== section ? { ...draft, key: `${section}.${draft.key}` } : draft));
    if (changed.size === 0 && fresh.length === 0) return;
    const last = visible.at(-1)?.id;
    edit((all) => {
      const next = all.map((draft) => changed.get(draft.id) ?? draft);
      const position = last === undefined ? next.length : next.findIndex((draft) => draft.id === last) + 1;
      next.splice(position, 0, ...fresh);
      return next;
    });
    if (section !== undefined || words !== "") setPinned((ids) => new Set([...ids, ...changed.keys(), ...fresh.map((draft) => draft.id)]));
  };

  const insertRow = (where: "above" | "below"): void => {
    const draft = newDraft(section === undefined ? {} : { key: `${section}.` });
    const neighbor = visible[where === "above" ? range.top : Math.min(range.bottom, visible.length - 1)];
    edit((all) => {
      const position = neighbor ? all.findIndex(({ id }) => id === neighbor.id) + (where === "above" ? 0 : 1) : all.length;
      return all.toSpliced(position, 0, draft);
    });
    setPinned((ids) => new Set([...ids, draft.id]));
    setSelection(selectCell(where === "above" ? range.top : Math.min(range.bottom, visible.length - 1) + 1, 0));
    gridFocus.current();
  };

  const duplicateRows = (): void => {
    const originals = visible.slice(range.top, range.bottom + 1);
    if (originals.length === 0) return;
    const keys = new Set(drafts.map((draft) => draft.key));
    const copies = originals.map((draft) => {
      let key = `${draft.key}_copy`;
      for (let number = 2; keys.has(key); number += 1) key = `${draft.key}_copy${number}`;
      keys.add(key);
      return newDraft({ ...draft, key });
    });
    edit((all) => all.toSpliced(all.findIndex(({ id }) => id === originals.at(-1)!.id) + 1, 0, ...copies));
    setPinned((ids) => new Set([...ids, ...copies.map(({ id }) => id)]));
    gridFocus.current();
  };

  const deleteRows = (): void => {
    const ids = new Set(visible.slice(range.top, range.bottom + 1).map((draft) => draft.id));
    if (ids.size === 0) return;
    edit((all) => all.filter((draft) => !ids.has(draft.id)));
    setSelection(selectCell(range.top, selection.column));
    gridFocus.current();
  };

  // --- saving and publishing ---

  const withoutProblems = (next: () => void): void => {
    const [id, problem] = [...checked.problems][0] ?? [];
    if (id === undefined || !problem) {
      next();
      return;
    }
    // (the first wrong cell, also when a filter hides it)
    setSection(undefined);
    setSearch("");
    setSelection(selectCell(drafts.findIndex((draft) => draft.id === id), COLUMNS.indexOf(problem.column)));
    onError(`${t("Najpierw popraw błąd", "First correct the mistake")}: ${describeProblem(problem.problem)}`);
    gridFocus.current();
  };

  const takeContent = (content: TabContent): void => {
    setSheets((all) => ({ ...all, [content.tab.id]: sheetOf(content) }));
    setTabs((all) => all?.map((known) => (known.id === content.tab.id ? content.tab : known)));
    setPinned(new Set());
  };

  const announcePublish = (revision: number | null): void => {
    context.toast(t(`Wersja ${revision} opublikowana. Serwery dostaną ją w następnej pętli.`,
      `Version ${revision} is published. The servers get it with their next loop.`));
  };

  // goes on from what somebody else saved, with both people's changes as unsaved ones
  const continueFrom = (conflict: SaveConflict, rows: Row[]): void => {
    updateSheet(conflict.tab.id, (current) => ({
      ...current, revision: conflict.tab.revision, saved: conflict.rows, original: conflict.rows.map(toDraft),
      drafts: rows.map(toDraft), past: [], future: [],
    }));
    void loadTabs();
  };

  const save = async (note: string, publish: boolean): Promise<void> => {
    if (!tab || !sheet) return;
    const { rows } = checked;
    try {
      const content = sameRows(sheet.saved, rows) && publish && sheet.revision > 0
        ? await context.api<TabContent>("POST", `tabs/${tab.id}/publish`, { revision: sheet.revision })
        : await context.api<TabContent>("PUT", `tabs/${tab.id}`, { base: sheet.revision, rows, note, publish });
      takeContent(content);
      setOpen(undefined);
      if (publish) announcePublish(content.tab.liveRevision);
      else context.toast(t(`Zapisano jako wersję ${content.tab.revision}. Gra się nie zmieniła.`, `Saved as version ${content.tab.revision}. The game did not change.`));
    } catch (error) {
      if (!isApiError(error)) throw error;
      if (error.code === "invalid_rows") {
        throw new Error(`${describeProblem(error.body.problem as Parameters<typeof describeProblem>[0])} ${String(error.body.key ?? "")}`);
      }
      if (error.code !== "conflict") throw error;
      const server = error.body as unknown as SaveConflict;
      const merged = mergeRows(server.baseRows, rows, server.rows);
      if (merged.conflicts.length > 0) {
        setOpen({ kind: "conflict", conflicts: merged.conflicts, merged: merged.rows, theirs: server.rows, server });
        return;
      }
      continueFrom(server, merged.rows);
      setOpen(undefined);
      context.toast(t("Ktoś w międzyczasie zapisał tę zakładkę. Zmiany zostały połączone: sprawdź je i zatwierdź ponownie.",
        "Somebody saved this tab in the meantime. The changes were joined: check them and confirm again."));
    }
  };

  // --- the page ---

  if (!tabs || !tab) return <p class={loadError ? "problem" : "empty"}>{loadError || t("Wczytuję configi…", "Loading the configs…")}</p>;

  const dirty = dirtyTabs.has(tab.id);
  const unpublished = tab.revision > 0 && tab.revision !== tab.liveRevision;
  const review = (): void => {
    if (dirty || unpublished) withoutProblems(() => setOpen({ kind: "review" }));
  };
  reviewNow.current = review;
  const changeTab = async (body: { name?: string; color?: TabColor; move?: 1 | -1 }): Promise<void> => {
    await context.api("PATCH", `tabs/${tab.id}`, body);
    await loadTabs();
  };
  const fromMenu = (action: () => unknown) => (): void => {
    setMenu(undefined);
    void (async () => {
      try {
        await action();
      } catch (error) {
        onError(describeError(error));
      }
    })();
  };
  const openMenu = (kind: Menu["kind"], event: MouseEvent): void => {
    event.preventDefault();
    setMenu({ kind, x: event.clientX, y: event.clientY });
  };

  return (
    <div class="configs">
      <div class="toolbar">
        <ol class="stages" aria-label={t("Gdzie są zmiany", "Where the changes are")}>
          <li class={dirty ? "stage edit" : "stage"}>
            <span>{t("Niezapisane", "Unsaved")}</span>
            <strong>{dirty ? countChanges(Math.max(changedRows, 1)) : t("brak", "none")}</strong>
          </li>
          <li class={unpublished ? "stage saved" : "stage"} title={tab.savedAt === null ? undefined : `${tab.savedBy}, ${formatAgo(tab.savedAt)}`}>
            <span>{t("Zapisane", "Saved")}</span>
            <strong>{tab.revision === 0 ? t("nic", "nothing") : `${t("wersja", "version")} ${tab.revision}`}</strong>
          </li>
          <li class={tab.liveRevision === null ? "stage" : "stage live"} title={tab.liveAt === null ? undefined : `${tab.liveBy}, ${formatAgo(tab.liveAt)}`}>
            <span>{t("W grze", "In the game")}</span>
            <strong>
              {tab.liveRevision === null ? t("z kodu gry", "from its code") : `${t("wersja", "version")} ${tab.liveRevision}`}
              {tab.liveRevision !== null && tab.servers.total > 0 && (
                <span class={tab.servers.current < tab.servers.total ? "servers waiting" : "servers"}>
                  {" "}{t("na serwerach", "on servers")}: {tab.servers.current}/{tab.servers.total}
                </span>
              )}
            </strong>
          </li>
        </ol>
        <div class="row">
          <input
            type="search"
            aria-label={t("Szukaj w configu", "Search the config")}
            placeholder={t("Szukaj", "Search")}
            value={search}
            onInput={(event) => {
              setSearch(event.currentTarget.value);
              setPinned(new Set());
            }}
          />
          <button type="button" disabled={!sheet?.past.length} onClick={() => undo("undo")}>{t("Cofnij", "Undo")}</button>
          <button type="button" disabled={tabs.length < 2} onClick={() => withoutProblems(() => setOpen({ kind: "combine", mode: "merge" }))}>
            {t("Scal lub nadpisz…", "Merge or overwrite…")}
          </button>
          <button type="button" onClick={() => setOpen({ kind: "history" })}>{t("Historia", "History")}</button>
          {dirty || !unpublished ? (
            <button type="button" class="primary" disabled={!dirty} onClick={review}>{t("Zatwierdź zmiany", "Confirm changes")}</button>
          ) : (
            <button type="button" class="publish" onClick={review}>{t(`Publikuj wersję ${tab.revision}`, `Publish version ${tab.revision}`)}</button>
          )}
        </div>
      </div>

      {sheet && dirty && sheet.revision !== tab.revision && (
        <p class="banner">
          {t(`${tab.savedBy} zapisał(a) w międzyczasie wersję ${tab.revision}. Gdy zatwierdzisz zmiany, Deneb je połączy.`,
            `${tab.savedBy} saved version ${tab.revision} in the meantime. When you confirm your changes, Deneb joins them.`)}
        </p>
      )}
      {tab.problems.length > 0 && (
        <p class="banner bad">
          {t("Gra nie użyła niektórych wierszy i ma tam wartości z kodu: ", "The game did not use some rows and has the values from its code there: ")}
          {tab.problems.slice(0, 3).map(({ key, message }) => `${key} (${message})`).join("; ")}
          {tab.problems.length > 3 && t(` i ${tab.problems.length - 3} więcej`, ` and ${tab.problems.length - 3} more`)}
        </p>
      )}

      <FormulaBar
        key={`${activeId}/${activeDraft?.id ?? "new"}/${activeColumn}`}
        input={barInput}
        label={activeDraft ? `${activeDraft.key || t("(bez klucza)", "(no key)")} · ${columnName(activeColumn)}` : t("Nowy wiersz", "New row")}
        text={activeDraft ? cellText(activeDraft, activeColumn) : ""}
        json={activeColumn === "value" && activeDraft?.type === "json"}
        disabled={!sheet || activeColumn === "type" || activeColumn === "client"}
        onSave={(text) => editCells([{ row, column: activeColumn, text }])}
        onDone={() => gridFocus.current()}
      />

      <div class="workspace">
        <nav class="sections" aria-label={t("Sekcje", "Sections")}>
          <button type="button" aria-pressed={section === undefined} onClick={() => { setSection(undefined); setPinned(new Set()); }}>
            <span>{t("Wszystkie", "All")}</span><small>{drafts.length}</small>
          </button>
          {sections.map(([name, size]) => (
            <button
              type="button"
              key={name}
              aria-pressed={section === name}
              onClick={() => {
                setSection(name);
                setPinned(new Set());
                setSelection(selectCell(0, 0));
              }}
            >
              <span>{name}</span><small>{size}</small>
            </button>
          ))}
          <button type="button" class="import" onClick={() => withoutProblems(() => setOpen({ kind: "import" }))}>
            {t("Pobierz z gry…", "Get from the game…")}
          </button>
        </nav>
        {sheet ? (
          <Grid
            drafts={visible}
            problems={checked.problems}
            saved={savedByKey}
            gameProblems={gameProblems}
            selection={{ ...selection, row, anchorRow: Math.min(selection.anchorRow, visible.length) }}
            onSelect={setSelection}
            onEdit={editCells}
            onMenu={(event) => openMenu("rows", event)}
            onUndo={undo}
            onLongText={() => barInput.current?.focus()}
            focus={gridFocus}
          />
        ) : <p class="empty">{t("Wczytuję zakładkę…", "Loading the tab…")}</p>}
      </div>

      <div class="tabs">
        <button type="button" class="quiet" aria-label={t("Nowa zakładka", "New tab")} title={t("Nowa zakładka", "New tab")} onClick={() => setOpen({ kind: "new" })}>+</button>
        <div class="tab-list" role="tablist" aria-label={t("Zakładki configu", "Config tabs")}>
          {tabs.map((candidate) => {
            const active = candidate.id === tab.id;
            const isUnsaved = dirtyTabs.has(candidate.id);
            const isUnpublished = candidate.revision > 0 && candidate.revision !== candidate.liveRevision;
            return (
              <div key={candidate.id} class={`tab color-${candidate.color}${active ? " active" : ""}`}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  title={`ID: ${candidate.id}`}
                  onClick={() => {
                    if (!active) showTab(candidate.id);
                  }}
                  onContextMenu={(event) => {
                    if (!active) showTab(candidate.id);
                    openMenu("tab", event);
                  }}
                >
                  {candidate.name}
                  {isUnsaved ? <span class="dot edit" title={t("Niezapisane zmiany", "Unsaved changes")} />
                    : isUnpublished && <span class="dot saved" title={t("Zapisane, ale nie w grze", "Saved, but not in the game")} />}
                </button>
                {active && (
                  <button
                    type="button"
                    class="caret"
                    aria-label={t("Menu zakładki", "Tab menu")}
                    onClick={(event) => {
                      const box = event.currentTarget.getBoundingClientRect();
                      setMenu({ kind: "tab", x: box.left, y: box.top });
                    }}
                  >
                    ▾
                  </button>
                )}
              </div>
            );
          })}
        </div>
        <span class="muted count">{countRows(visible.length)}</span>
      </div>

      {menu && (
        <PopupMenu menu={menu} onClose={() => setMenu(undefined)}>
          {menu.kind === "rows" ? (
            <>
              <button type="button" role="menuitem" onClick={fromMenu(() => insertRow("above"))}>{t("Wstaw wiersz powyżej", "Insert a row above")}</button>
              <button type="button" role="menuitem" onClick={fromMenu(() => insertRow("below"))}>{t("Wstaw wiersz poniżej", "Insert a row below")}</button>
              <button type="button" role="menuitem" onClick={fromMenu(duplicateRows)}>{t("Powiel wiersze", "Duplicate rows")}</button>
              <button type="button" role="menuitem" class="danger" onClick={fromMenu(deleteRows)}>{t("Usuń wiersze", "Delete rows")}</button>
            </>
          ) : (
            <>
              <button type="button" role="menuitem" disabled={tabs.length < 2} onClick={fromMenu(() => withoutProblems(() => setOpen({ kind: "combine", mode: "merge" })))}>{t("Scal z inną zakładką…", "Merge another tab into it…")}</button>
              <button type="button" role="menuitem" disabled={tabs.length < 2} onClick={fromMenu(() => withoutProblems(() => setOpen({ kind: "combine", mode: "overwrite" })))}>{t("Nadpisz inną zakładką…", "Overwrite it with another tab…")}</button>
              <button type="button" role="menuitem" onClick={fromMenu(() => setOpen({ kind: "copy" }))}>{t("Powiel zakładkę…", "Duplicate…")}</button>
              <button type="button" role="menuitem" onClick={fromMenu(() => setOpen({ kind: "rename" }))}>{t("Zmień nazwę…", "Rename…")}</button>
              <button type="button" role="menuitem" onClick={fromMenu(() => changeTab({ move: -1 }))}>{t("Przesuń w lewo", "Move left")}</button>
              <button type="button" role="menuitem" onClick={fromMenu(() => changeTab({ move: 1 }))}>{t("Przesuń w prawo", "Move right")}</button>
              <div class="colors" role="group" aria-label={t("Kolor zakładki", "Tab color")}>
                {TAB_COLORS.map((color) => (
                  <button
                    type="button"
                    key={color}
                    role="menuitemradio"
                    aria-checked={tab.color === color}
                    aria-label={color}
                    class={`color-${color}`}
                    onClick={fromMenu(() => changeTab({ color }))}
                  />
                ))}
              </div>
              <button type="button" role="menuitem" class="danger" disabled={tabs.length < 2} onClick={fromMenu(() => setOpen({ kind: "delete" }))}>{t("Usuń zakładkę…", "Delete the tab…")}</button>
            </>
          )}
        </PopupMenu>
      )}

      {open?.kind === "review" && sheet && (
        <ReviewDialog tab={tab} saved={sheet.saved} live={sheet.live} rows={checked.rows} seconds={context.syncSeconds} onSave={save} onClose={() => setOpen(undefined)} />
      )}
      {open?.kind === "combine" && (
        <CombineDialog
          context={context}
          tabs={tabs}
          target={tab}
          rows={checked.rows}
          dirtyTabs={dirtyTabs}
          initialMode={open.mode}
          onApply={(rows) => {
            replaceRows(rows);
            setOpen(undefined);
            context.toast(t("Gotowe. Sprawdź arkusz i zatwierdź zmiany.", "Done. Check the sheet and confirm the changes."));
          }}
          onClose={() => setOpen(undefined)}
        />
      )}
      {open?.kind === "conflict" && (
        <ConflictDialog
          conflicts={open.conflicts}
          merged={open.merged}
          theirs={open.theirs}
          onResolve={(rows) => {
            continueFrom(open.server, rows);
            setOpen(undefined);
            context.toast(t("Zmiany połączone: sprawdź je i zatwierdź ponownie.", "The changes were joined: check them and confirm again."));
          }}
          onClose={() => setOpen(undefined)}
        />
      )}
      {open?.kind === "history" && sheet && (
        <HistoryDialog
          context={context}
          tab={tab}
          saved={sheet.saved}
          onLoad={(rows) => {
            replaceRows(rows);
            setOpen(undefined);
          }}
          onPublish={async (revision) => {
            const content = await context.api<TabContent>("POST", `tabs/${tab.id}/publish`, { revision });
            // (unsaved changes stay: only what is in the game changed)
            updateSheet(tab.id, (current) => ({ ...current, live: content.liveRows, liveRevision: content.tab.liveRevision }));
            setTabs((all) => all?.map((known) => (known.id === tab.id ? content.tab : known)));
            setOpen(undefined);
            announcePublish(revision);
          }}
          onClose={() => setOpen(undefined)}
        />
      )}
      {open?.kind === "import" && (
        <ImportDialog
          context={context}
          tab={tab}
          rows={checked.rows}
          onImport={(rows) => {
            edit((all) => [...all.filter((draft) => !isBlank(draft)), ...rows.map(toDraft)]);
            setOpen(undefined);
            context.toast(t(`Dodano ${countRows(rows.length)}. Sprawdź je i zatwierdź zmiany.`, `${countRows(rows.length)} added. Check them and confirm the changes.`));
          }}
          onClose={() => setOpen(undefined)}
        />
      )}
      {(open?.kind === "new" || open?.kind === "copy") && (
        <NewTabDialog
          context={context}
          tabs={tabs}
          from={open.kind === "copy" ? tab.id : ""}
          onCreated={async (id) => {
            setOpen(undefined);
            await loadTabs();
            showTab(id);
          }}
          onClose={() => setOpen(undefined)}
        />
      )}
      {open?.kind === "rename" && (
        <RenameDialog
          tab={tab}
          onRename={async (name) => {
            await changeTab({ name });
            setOpen(undefined);
          }}
          onClose={() => setOpen(undefined)}
        />
      )}
      {open?.kind === "delete" && (
        <ConfirmDialog
          title={t(`Usunąć zakładkę ${tab.name}?`, `Delete the tab ${tab.name}?`)}
          text={t("Znikną jej wiersze i cała historia. Nowe serwery z tym środowiskiem użyją wartości z kodu gry.",
            "Its rows and its whole history go. New servers of this environment use the values from the game's code.")}
          action={t("Usuń zakładkę", "Delete the tab")}
          onConfirm={async () => {
            await context.api("DELETE", `tabs/${tab.id}`);
            setSheets((all) => Object.fromEntries(Object.entries(all).filter(([id]) => id !== tab.id)));
            await loadTabs();
          }}
          onClose={() => setOpen(undefined)}
        />
      )}
    </div>
  );
}

function cellDiffers(draft: Draft, saved: Row): boolean {
  if (draft.type !== saved.type) return true;
  const parsed = parseValue(draft.type, draft.text);
  return "problem" in parsed || JSON.stringify(parsed.value) !== JSON.stringify(saved.value);
}

// the active cell in full, as in Google Sheets; lists and tables are shown over several lines
function FormulaBar({ input, label, text, json, disabled, onSave, onDone }: {
  input: { current: HTMLTextAreaElement | null };
  label: string;
  text: string;
  json: boolean;
  disabled: boolean;
  onSave: (text: string) => void;
  onDone: () => void;
}) {
  const shown = json ? prettyJson(text) : text;
  const [draft, setDraft] = useState<string>();
  const cancelled = useRef(false);
  const value = draft ?? shown;
  return (
    <div class="formula">
      <span class="formula-label" title={label}>{label}</span>
      <textarea
        ref={input}
        aria-label={label}
        disabled={disabled}
        spellcheck={false}
        rows={draft === undefined ? 1 : Math.min(Math.max(value.split("\n").length, 1), 10)}
        value={value}
        onFocus={() => {
          cancelled.current = false;
          setDraft(shown);
        }}
        onInput={(event) => setDraft(event.currentTarget.value)}
        onBlur={() => {
          if (!cancelled.current && draft !== undefined && draft !== shown) onSave(json ? compactJson(draft) : draft);
          setDraft(undefined);
        }}
        onKeyDown={(event) => {
          if (event.isComposing) return;
          if (event.key === "Escape") cancelled.current = true;
          else if (event.key !== "Enter" || event.shiftKey) return;
          event.preventDefault();
          event.currentTarget.blur();
          onDone();
        }}
      />
      {draft !== undefined && <small class="formula-hint">{t("Enter zapisuje, Shift+Enter: nowa linia", "Enter keeps it, Shift+Enter: new line")}</small>}
    </div>
  );
}

function prettyJson(text: string): string {
  try {
    const pretty = JSON.stringify(JSON.parse(text), null, 2);
    return pretty.length <= 80 && !pretty.includes("{") ? pretty.replace(/\s*\n\s*/g, " ") : pretty;
  } catch {
    return text;
  }
}

function compactJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text));
  } catch {
    return text; // (shown as a mistake in the cell)
  }
}

function PopupMenu({ menu, onClose, children }: { menu: Menu; onClose: () => void; children: ComponentChildren }) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ x: menu.x, y: menu.y });
  useEffect(() => {
    const element = ref.current!;
    const box = element.getBoundingClientRect();
    setPosition({
      x: Math.max(8, Math.min(menu.x, window.innerWidth - box.width - 8)),
      y: Math.max(8, Math.min(menu.kind === "tab" ? menu.y - box.height : menu.y, window.innerHeight - box.height - 8)),
    });
    element.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    const outside = (event: Event): void => {
      if (!element.contains(event.target as Node)) onClose();
    };
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("blur", onClose);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("blur", onClose);
    };
  }, [menu]);
  return (
    <div
      ref={ref}
      class="menu"
      role="menu"
      style={{ left: `${position.x}px`, top: `${position.y}px` }}
      onKeyDown={(event) => {
        event.stopPropagation();
        const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        if (event.key === "Escape") onClose();
        else if (event.key === "ArrowDown") items[(index + 1) % items.length]?.focus();
        else if (event.key === "ArrowUp") items[(index - 1 + items.length) % items.length]?.focus();
        else return;
        event.preventDefault();
      }}
    >
      {children}
    </div>
  );
}
