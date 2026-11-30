import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { PanelContext } from "../../../src/sdk.ts";
import { describeError } from "../../../web/ui/api.ts";
import { formatAgo, formatDate, t } from "../../../web/ui/i18n.ts";
import { ActionButton, Dialog, Field } from "../../../web/ui/parts.tsx";
import type { Defaults, Revision, Tab } from "../shared/api.ts";
import { applyChanges, diffRows, missingRows, resolveConflicts, sameRows, sameValue, type Change, type Conflict } from "../shared/merge.ts";
import { formatValue, type Row } from "../shared/rows.ts";
import { sectionOf } from "./draft.ts";
import { countChanges, countRows, typeName } from "./messages.ts";

const MAX_SHOWN = 300; // changes drawn in one list

function RowValue({ row, other }: { row: Row | undefined; other?: Row | undefined }) {
  if (!row) return <span class="muted">{t("brak", "none")}</span>;
  return (
    <span class="change-value">
      <code>{formatValue(row.type, row.value)}</code>
      {other && other.type !== row.type && <span class="badge">{typeName(row.type)}</span>}
      {row.client !== (other?.client ?? false) && <span class="badge">{row.client ? t("dla klientów", "for clients") : t("tylko serwer", "server only")}</span>}
      {other && sameValue(row, other) && <small>{row.comment || t("(bez komentarza)", "(no comment)")}</small>}
    </span>
  );
}

// what changes; with `chosen`, every change has a checkbox
function ChangeList({ changes, chosen, onChoose }: {
  changes: readonly Change[];
  chosen?: ReadonlySet<string>;
  onChoose?: (key: string, chosen: boolean) => void;
}) {
  return (
    <div class="changes">
      {changes.slice(0, MAX_SHOWN).map((change) => {
        const before = change.kind === "added" ? undefined : change.before;
        const after = change.kind === "removed" ? undefined : change.after;
        return (
          <label key={change.key} class={`change ${change.kind}`}>
            {chosen && onChoose ? (
              <input type="checkbox" checked={chosen.has(change.key)} onChange={(event) => onChoose(change.key, event.currentTarget.checked)} />
            ) : <span class="sign" aria-hidden="true">{{ added: "+", changed: "~", removed: "−" }[change.kind]}</span>}
            <span class="change-key">
              <code>{change.key}</code>
              <small>{{ added: t("nowy", "new"), changed: t("zmieniony", "changed"), removed: t("znika", "removed") }[change.kind]}</small>
            </span>
            <span class="change-values">
              {before && <RowValue row={before} other={after} />}
              {before && after && <span aria-hidden="true">→</span>}
              {after && <RowValue row={after} other={before} />}
            </span>
          </label>
        );
      })}
      {changes.length > MAX_SHOWN && <p class="muted">{t(`I jeszcze ${countChanges(changes.length - MAX_SHOWN)}.`, `And ${countChanges(changes.length - MAX_SHOWN)} more.`)}</p>}
    </div>
  );
}

// The last step before anything is saved: what changes, and "Save" or "Save and publish". Without unsaved changes it
// publishes what is saved
export function ReviewDialog({ tab, saved, live, rows, seconds, onSave, onClose }: {
  tab: Tab;
  saved: Row[];
  live: Row[];
  rows: Row[];
  seconds: number;
  onSave: (note: string, publish: boolean) => Promise<void>;
  onClose: () => void;
}) {
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const unsaved = !sameRows(saved, rows);
  const changes = unsaved ? diffRows(saved, rows) : diffRows(live, rows);
  const toGame = diffRows(live, rows).length;
  const servers = tab.servers.total;
  return (
    <Dialog
      wide
      title={unsaved ? t(`Zatwierdź zmiany: ${tab.name}`, `Confirm the changes: ${tab.name}`) : t(`Publikuj: ${tab.name}`, `Publish: ${tab.name}`)}
      onClose={onClose}
      actions={(
        <>
          <button type="button" onClick={onClose}>{t("Wróć do edycji", "Back to editing")}</button>
          {unsaved && (
            <ActionButton kind="primary" work={() => onSave(note, false)} onError={setError}>{t("Zapisz", "Save")}</ActionButton>
          )}
          <ActionButton kind="publish" work={() => onSave(note, true)} onError={setError}>
            {unsaved ? t("Zapisz i publikuj", "Save and publish") : t(`Publikuj wersję ${tab.revision}`, `Publish version ${tab.revision}`)}
          </ActionButton>
        </>
      )}
    >
      {changes.length > 0 ? <ChangeList changes={changes} /> : (
        <p class="muted">{unsaved ? t("Zmienia się tylko kolejność wierszy.", "Only the order of the rows changes.") : t("Wartości są takie same jak w grze.", "The values are the same as in the game.")}</p>
      )}
      {unsaved && (
        <Field label={t("Opis zmiany (opcjonalnie)", "What changed (optional)")}>
          <input maxLength={200} value={note} onInput={(event) => setNote(event.currentTarget.value)} />
        </Field>
      )}
      <p class="note">
        {unsaved && t("„Zapisz” nic nie zmienia w grze. ", "“Save” changes nothing in the game. ")}
        {t(`Publikacja a to, co jest teraz w grze: ${countChanges(toGame)}. `,
          `Publishing sends ${countChanges(toGame)} to the game, compared with what is live now. `)}
        {servers > 0
          ? t(`Działające serwery (${servers}) dostaną je w ciągu ok. ${seconds} s, bez restartu.`, `The live servers (${servers}) will get them within about ${seconds} s, without a restart.`)
          : t("Teraz nie działa żaden serwer tej zakładki, więc dostaną je nowe serwery.", "No server of this tab runs now, so new servers will get them.")}
      </p>
      {error && <p class="problem" role="alert">{error}</p>}
    </Dialog>
  );
}

// Takes rows from another tab: merge (choose the changes) or overwrite (becomes the same). The result is an unsaved
// change of this tab, so it goes through the same review as everything else
export function CombineDialog({ context, tabs, target, rows, dirtyTabs, initialMode, onApply, onClose }: {
  context: PanelContext;
  tabs: readonly Tab[];
  target: Tab;
  rows: Row[];
  dirtyTabs: ReadonlySet<string>;
  initialMode: "merge" | "overwrite";
  onApply: (rows: Row[]) => void;
  onClose: () => void;
}) {
  const others = tabs.filter((tab) => tab.id !== target.id);
  const [sourceId, setSourceId] = useState(others[0]?.id ?? "");
  const [mode, setMode] = useState(initialMode);
  const [source, setSource] = useState<Row[]>();
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState("");

  useEffect(() => {
    let current = true;
    setSource(undefined);
    setError("");
    if (sourceId !== "") {
      context.api<{ rows: Row[] }>("GET", `tabs/${sourceId}`).then((content) => {
        if (!current) return;
        setSource(content.rows);
        // (a merge keeps the rows that only this tab has, unless they are chosen)
        setChosen(new Set(diffRows(rows, content.rows).filter((change) => change.kind !== "removed").map((change) => change.key)));
      }, (cause: unknown) => {
        if (current) setError(describeError(cause));
      });
    }
    return () => {
      current = false;
    };
  }, [sourceId]);

  const sourceName = others.find((tab) => tab.id === sourceId)?.name ?? "";
  const changes = source ? diffRows(rows, source) : [];
  const groups = (["changed", "added", "removed"] as const).map((kind) => ({ kind, list: changes.filter((change) => change.kind === kind) }));
  const groupNames = {
    changed: t("Różne w obu zakładkach", "Different in the two tabs"),
    added: t(`Tylko w ${sourceName}`, `Only in ${sourceName}`),
    removed: t(`Tylko w ${target.name} (zaznaczone znikną)`, `Only in ${target.name} (checked ones go)`),
  };
  const same = source !== undefined && (mode === "merge" ? changes.length === 0 : sameRows(rows, source));
  return (
    <Dialog
      wide
      title={t(`Scal lub nadpisz: ${target.name}`, `Merge or overwrite: ${target.name}`)}
      onClose={onClose}
      actions={(
        <>
          <button type="button" onClick={onClose}>{t("Anuluj", "Cancel")}</button>
          <button
            type="button"
            class="primary"
            disabled={!source || same || (mode === "merge" && chosen.size === 0)}
            onClick={() => {
              if (!source) return;
              onApply(mode === "overwrite" ? source : applyChanges(rows, changes.filter((change) => chosen.has(change.key)), source));
            }}
          >
            {mode === "merge" ? t(`Scal (${countChanges(chosen.size)})`, `Merge (${countChanges(chosen.size)})`) : t("Nadpisz", "Overwrite")}
          </button>
        </>
      )}
    >
      <div class="row">
        <label class="row">
          {t("Weź z zakładki", "Take from the tab")}
          <select value={sourceId} onChange={(event) => setSourceId(event.currentTarget.value)}>
            {others.map((tab) => <option key={tab.id} value={tab.id}>{tab.name}</option>)}
          </select>
        </label>
        <label class="check"><input type="radio" checked={mode === "merge"} onChange={() => setMode("merge")} /><span>{t("Scal wybrane zmiany", "Merge chosen changes")}</span></label>
        <label class="check"><input type="radio" checked={mode === "overwrite"} onChange={() => setMode("overwrite")} /><span>{t("Nadpisz całość", "Overwrite everything")}</span></label>
      </div>
      {dirtyTabs.has(sourceId) && (
        <p class="note">{t(`${sourceName} ma niezapisane zmiany. Pod uwagę idzie jej zapisana wersja.`, `${sourceName} has unsaved changes. Its saved version is used.`)}</p>
      )}
      {error && <p class="problem" role="alert">{error}</p>}
      {same && <p class="muted">{t("Obie zakładki są takie same.", "The two tabs are the same.")}</p>}
      {mode === "overwrite" && !same && source && (
        <p class="muted">{t(`${target.name} będzie taka sama jak ${sourceName}: ${countRows(source.length)}.`, `${target.name} becomes the same as ${sourceName}: ${countRows(source.length)}.`)}</p>
      )}
      {groups.filter(({ list }) => list.length > 0).map(({ kind, list }) => (
        <section key={kind} class="stack">
          <div class="row spread">
            <h3>{groupNames[kind]} ({list.length})</h3>
            {mode === "merge" && (
              <label class="check">
                <input
                  type="checkbox"
                  checked={list.every((change) => chosen.has(change.key))}
                  onChange={(event) => {
                    const next = new Set(chosen);
                    for (const { key } of list) if (event.currentTarget.checked) next.add(key); else next.delete(key);
                    setChosen(next);
                  }}
                />
                <span>{t("wszystkie", "all")}</span>
              </label>
            )}
          </div>
          {mode === "overwrite" ? <ChangeList changes={list} /> : (
            <ChangeList
              changes={list}
              chosen={chosen}
              onChoose={(key, value) => {
                const next = new Set(chosen);
                if (value) next.add(key); else next.delete(key);
                setChosen(next);
              }}
            />
          )}
        </section>
      ))}
      <p class="note">{t("Wynik pojawi się w arkuszu jako niezapisana zmiana. Do gry trafi dopiero po zatwierdzeniu i publikacji.", "The result appears in the sheet as an unsaved change. It reaches the game only after you confirm and publish it.")}</p>
    </Dialog>
  );
}

// somebody else saved the same rows: choose for each of them
export function ConflictDialog({ conflicts, merged, theirs, onResolve, onClose }: {
  conflicts: readonly Conflict[];
  merged: Row[]; // both people's changes, with mine in the conflicts
  theirs: Row[];
  onResolve: (rows: Row[]) => void;
  onClose: () => void;
}) {
  const [takeTheirs, setTakeTheirs] = useState<ReadonlySet<string>>(new Set());
  const choose = (key: string, their: boolean): void => {
    const next = new Set(takeTheirs);
    if (their) next.add(key); else next.delete(key);
    setTakeTheirs(next);
  };
  const option = (key: string, their: boolean, label: string, content: ComponentChildren) => (
    <label class="check">
      <input type="radio" name={key} checked={takeTheirs.has(key) === their} onChange={() => choose(key, their)} />
      <span>{label}: {content}</span>
    </label>
  );
  return (
    <Dialog
      wide
      title={t("Ktoś zapisał te same wiersze", "Somebody saved the same rows")}
      onClose={onClose}
      actions={(
        <>
          <button type="button" onClick={onClose}>{t("Anuluj", "Cancel")}</button>
          <button
            type="button"
            class="primary"
            onClick={() => onResolve(resolveConflicts(merged, conflicts.filter(({ key }) => takeTheirs.has(key)), theirs))}
          >
            {t("Połącz", "Join")}
          </button>
        </>
      )}
    >
      <p>{t("Pozostałe zmiany dało się połączyć. Tutaj wybierz, co zostaje.", "The other changes could be joined. Choose what stays here.")}</p>
      {conflicts.map(({ key, mine, theirs: their }) => (
        <section key={key} class="conflict">
          <code>{key}</code>
          {option(key, false, t("moja wersja", "my version"), <RowValue row={mine} other={their} />)}
          {option(key, true, t("zapisana wersja", "saved version"), <RowValue row={their} other={mine} />)}
        </section>
      ))}
    </Dialog>
  );
}

// the saved versions: look at one, take it into the sheet, or make it live again at once (the way back)
export function HistoryDialog({ context, tab, saved, onLoad, onPublish, onClose }: {
  context: PanelContext;
  tab: Tab;
  saved: Row[];
  onLoad: (rows: Row[]) => void;
  onPublish: (revision: number) => Promise<void>;
  onClose: () => void;
}) {
  const [revisions, setRevisions] = useState<Revision[]>();
  const [selected, setSelected] = useState<number>();
  const [rows, setRows] = useState<Row[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    context.api<{ revisions: Revision[] }>("GET", `tabs/${tab.id}/revisions`).then((answer) => {
      setRevisions(answer.revisions);
      setSelected(answer.revisions[0]?.revision);
    }, (cause: unknown) => setError(describeError(cause)));
  }, []);
  useEffect(() => {
    if (selected === undefined) return undefined;
    let current = true;
    setRows(undefined);
    context.api<{ rows: Row[] }>("GET", `tabs/${tab.id}/revisions/${selected}`).then((answer) => {
      if (current) setRows(answer.rows);
    }, (cause: unknown) => setError(describeError(cause)));
    return () => {
      current = false;
    };
  }, [selected]);

  const changes = rows ? diffRows(saved, rows) : [];
  return (
    <Dialog
      wide
      title={t(`Historia: ${tab.name}`, `History: ${tab.name}`)}
      onClose={onClose}
      actions={rows && selected !== undefined && (
        <>
          <button type="button" disabled={changes.length === 0} onClick={() => onLoad(rows)}>
            {t(`Wczytaj wersję ${selected} do arkusza`, `Take version ${selected} into the sheet`)}
          </button>
          <ActionButton kind="publish" disabled={selected === tab.liveRevision} work={() => onPublish(selected)} onError={setError}>
            {t(`Publikuj wersję ${selected}`, `Publish version ${selected}`)}
          </ActionButton>
        </>
      )}
    >
      {error && <p class="problem" role="alert">{error}</p>}
      {revisions?.length === 0 && <p class="muted">{t("Tej zakładki jeszcze nie zapisano.", "This tab was never saved.")}</p>}
      {revisions && revisions.length > 0 && (
        <div class="history">
          <div class="revisions">
            {revisions.map((entry) => (
              <button
                type="button"
                key={entry.revision}
                class="revision"
                aria-pressed={entry.revision === selected}
                onClick={() => setSelected(entry.revision)}
              >
                <span class="row">
                  <strong>{t("Wersja", "Version")} {entry.revision}</strong>
                  {entry.revision === tab.liveRevision && <span class="badge good">{t("w grze", "live")}</span>}
                </span>
                {entry.note && <span>{entry.note}</span>}
                <small title={formatDate(entry.at)}>{entry.by}, {formatAgo(entry.at)}, {countChanges(entry.changes)}</small>
              </button>
            ))}
          </div>
          <div class="stack">
            {rows && changes.length === 0 && <p class="muted">{t("Taka sama jak ostatnia zapisana wersja.", "The same as the newest saved version.")}</p>}
            {changes.length > 0 && (
              <>
                <h3>{t("Różnice względem ostatniej zapisanej wersji", "Differences from the newest saved version")}</h3>
                <ChangeList changes={changes} />
              </>
            )}
          </div>
        </div>
      )}
    </Dialog>
  );
}

// fills the tab with the values from the game's code (the tables bound with Configs:Bind), sent by a live server
export function ImportDialog({ context, tab, rows, onImport, onClose }: {
  context: PanelContext;
  tab: Tab;
  rows: readonly Row[];
  onImport: (rows: Row[]) => void;
  onClose: () => void;
}) {
  const [state, setState] = useState<Defaults>();
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState("");
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    const read = async (method: "GET" | "POST"): Promise<void> => {
      try {
        const answer = await context.api<Defaults>(method, `tabs/${tab.id}/defaults`);
        if (closed) return;
        setState(answer);
        if (answer.waiting) timer = setTimeout(() => void read("GET"), 2_000);
      } catch (cause) {
        if (!closed) setError(describeError(cause));
      }
    };
    void read("POST");
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }, []);

  // only what the tab does not have yet, and what fits next to its rows
  const fitting = missingRows(rows, state?.rows ?? []);
  const sections = new Map<string, Row[]>();
  for (const row of fitting) sections.set(sectionOf(row.key), [...sections.get(sectionOf(row.key)) ?? [], row]);
  return (
    <Dialog
      title={t("Pobierz wartości z gry", "Get the values from the game")}
      onClose={onClose}
      actions={(
        <>
          <button type="button" onClick={onClose}>{t("Anuluj", "Cancel")}</button>
          <button type="button" class="primary" disabled={chosen.size === 0} onClick={() => onImport(fitting.filter((row) => chosen.has(sectionOf(row.key))))}>
            {t("Dodaj do arkusza", "Add to the sheet")}
          </button>
        </>
      )}
    >
      {error && <p class="problem" role="alert">{error}</p>}
      {!error && (!state || state.waiting) && <p>{t("Czekam, aż serwer gry odeśle swoje wartości. Zwykle trwa to do 20 s.", "Waiting for a game server to send its values. This usually takes up to 20 s.")}</p>}
      {state && !state.waiting && state.at === null && <p class="problem">{t("Żaden serwer gry nie odpowiedział.", "No game server answered.")}</p>}
      {state && state.at !== null && state.rows.length === 0 && (
        <p>{t("Gra nie ma podpiętych tabel. Podepnij je w kodzie: ", "The game has no bound tables. Bind them in its code: ")}<code>Configs:Bind("GameConfig", GameConfig)</code></p>
      )}
      {state && state.rows.length > 0 && sections.size === 0 && <p>{t("Ta zakładka ma już wszystkie wartości z gry.", "This tab already has all values of the game.")}</p>}
      {[...sections].map(([section, list]) => (
        <label class="check" key={section}>
          <input
            type="checkbox"
            checked={chosen.has(section)}
            onChange={(event) => {
              const next = new Set(chosen);
              if (event.currentTarget.checked) next.add(section); else next.delete(section);
              setChosen(next);
            }}
          />
          <span><code>{section}</code> {t(`(brakuje: ${countRows(list.length)})`, `(missing: ${countRows(list.length)})`)}</span>
        </label>
      ))}
    </Dialog>
  );
}

function idFromName(name: string): string {
  return name.toLowerCase().replaceAll("ł", "l").normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/^config\s+/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
}

export function NewTabDialog({ context, tabs, from, onCreated, onClose }: {
  context: PanelContext;
  tabs: readonly Tab[];
  from: string; // the tab to copy ("": start empty)
  onCreated: (id: string) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [id, setId] = useState("");
  const [source, setSource] = useState(from);
  const [error, setError] = useState("");
  const finalId = id === "" ? idFromName(name) : id;
  return (
    <Dialog
      title={t("Nowa zakładka", "New tab")}
      onClose={onClose}
      actions={(
        <>
          <button type="button" onClick={onClose}>{t("Anuluj", "Cancel")}</button>
          <ActionButton
            kind="primary"
            disabled={name.trim() === "" || finalId === ""}
            work={async () => {
              const tab = await context.api<Tab>("POST", "tabs", { name, id: finalId, ...(source === "" ? {} : { from: source }) });
              onCreated(tab.id);
            }}
            onError={setError}
          >
            {t("Dodaj zakładkę", "Add the tab")}
          </ActionButton>
        </>
      )}
    >
      <Field label={t("Nazwa", "Name")}>
        <input autofocus maxLength={40} placeholder="config test" value={name} onInput={(event) => setName(event.currentTarget.value)} />
      </Field>
      <Field label="ID" hint={t("Użyją jej serwery gry, które mają takie samo environment w DenebConfig. Później nie można go zmienić.", "Game servers with the same environment in DenebConfig use this tab. It cannot be changed later.")}>
        <input class="mono" maxLength={32} placeholder={idFromName(name)} value={id} onInput={(event) => setId(event.currentTarget.value)} />
      </Field>
      <Field label={t("Zawartość", "Content")}>
        <select value={source} onChange={(event) => setSource(event.currentTarget.value)}>
          <option value="">{t("Pusta", "Empty")}</option>
          {tabs.map((tab) => <option key={tab.id} value={tab.id}>{t(`Kopia: ${tab.name}`, `A copy of ${tab.name}`)}</option>)}
        </select>
      </Field>
      {error && <p class="problem" role="alert">{error}</p>}
    </Dialog>
  );
}

export function RenameDialog({ tab, onRename, onClose }: { tab: Tab; onRename: (name: string) => Promise<void>; onClose: () => void }) {
  const [name, setName] = useState(tab.name);
  const [error, setError] = useState("");
  return (
    <Dialog
      title={t("Zmień nazwę zakładki", "Rename the tab")}
      onClose={onClose}
      actions={(
        <>
          <button type="button" onClick={onClose}>{t("Anuluj", "Cancel")}</button>
          <ActionButton kind="primary" disabled={name.trim() === ""} work={() => onRename(name)} onError={setError}>{t("Zmień nazwę", "Rename")}</ActionButton>
        </>
      )}
    >
      <Field label={t("Nazwa", "Name")} hint={`ID: ${tab.id}`}>
        <input autofocus maxLength={40} value={name} onInput={(event) => setName(event.currentTarget.value)} />
      </Field>
      {error && <p class="problem" role="alert">{error}</p>}
    </Dialog>
  );
}
