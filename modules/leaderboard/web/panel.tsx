import { useEffect, useState } from "preact/hooks";
import type { PanelContext } from "../../../src/sdk.ts";
import { describeError } from "../../../web/ui/api.ts";
import { count, formatAgo, formatDate, formatNumber, t } from "../../../web/ui/i18n.ts";
import { ActionButton, ConfirmDialog, Dialog, Field, usePolling } from "../../../web/ui/parts.tsx";
import type { Board, BoardContent, Direction, Entry, HiddenPlayer, Keep } from "../shared/api.ts";

const PAGE_SIZE = 100;

type Open =
  | { kind: "settings" | "reset" | "delete" | "hidden" }
  | { kind: "hide" | "remove"; entry: Entry };

function nameOf(entry: Entry): string {
  return entry.displayName ?? `User ID ${entry.userId}`;
}

function SettingsDialog({ context, board, path, onChanged, onClose }: {
  context: PanelContext;
  board: Board;
  path: string;
  onChanged: () => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState(board.name);
  const [direction, setDirection] = useState(board.direction);
  const [keep, setKeep] = useState(board.keep);
  const [error, setError] = useState("");
  return (
    <Dialog
      title={t(`Ustawienia: ${board.name}`, `Settings: ${board.name}`)}
      onClose={onClose}
      actions={(
        <>
          <button type="button" onClick={onClose}>{t("Anuluj", "Cancel")}</button>
          <ActionButton
            kind="primary"
            disabled={name.trim() === ""}
            work={async () => {
              await context.api("PATCH", path, { name, direction, keep });
              await onChanged();
              onClose();
            }}
            onError={setError}
          >
            {t("Zapisz", "Save")}
          </ActionButton>
        </>
      )}
    >
      <Field label={t("Nazwa w panelu", "Name in the panel")} hint={t(`W kodzie gry: „${board.id}”`, `In the game's code: “${board.id}”`)}>
        <input maxLength={40} value={name} onInput={(event) => setName(event.currentTarget.value)} />
      </Field>
      <Field label={t("Lepszy wynik", "The better score")}>
        <select value={direction} onChange={(event) => setDirection(event.currentTarget.value as Direction)}>
          <option value="desc">{t("wyższy (pieniądze, poziom)", "higher (money, level)")}</option>
          <option value="asc">{t("niższy (czas)", "lower (time)")}</option>
        </select>
      </Field>
      <Field label={t("Liczy się", "What counts")} hint={t("Zmiana działa dla następnych wyników.", "A change applies to the next scores.")}>
        <select value={keep} onChange={(event) => setKeep(event.currentTarget.value as Keep)}>
          <option value="latest">{t("najnowszy wynik gracza", "a player's newest score")}</option>
          <option value="best">{t("najlepszy wynik gracza", "a player's best score")}</option>
        </select>
      </Field>
      {error && <p class="problem" role="alert">{error}</p>}
    </Dialog>
  );
}

function HiddenDialog({ context, onChanged, onClose }: { context: PanelContext; onChanged: () => Promise<void>; onClose: () => void }) {
  const [players, setPlayers] = useState<HiddenPlayer[]>();
  const [error, setError] = useState("");
  const load = async (): Promise<void> => {
    try {
      setPlayers((await context.api<{ players: HiddenPlayer[] }>("GET", "hidden")).players);
    } catch (cause) {
      setError(describeError(cause));
    }
  };
  useEffect(() => void load(), []);
  return (
    <Dialog wide title={t("Ukryci gracze", "Hidden players")} onClose={onClose}>
      <p class="muted">{t("Nie ma ich na żadnej tablicy tej gry, ale ich wyniki nadal się zapisują.", "They are on no board of this game, but their scores are still kept.")}</p>
      {error && <p class="problem" role="alert">{error}</p>}
      {players?.length === 0 && <p class="empty">{t("Nikt nie jest ukryty.", "Nobody is hidden.")}</p>}
      {players && players.length > 0 && (
        <table>
          <tbody>
            {players.map((player) => (
              <tr key={player.userId}>
                <td>{player.name ?? "–"}</td>
                <td class="number">{player.userId}</td>
                <td><small>{player.by}, {formatDate(player.at)}</small></td>
                <td class="actions">
                  <ActionButton
                    work={async () => {
                      await context.api("DELETE", `hidden/${player.userId}`);
                      await Promise.all([load(), onChanged()]);
                    }}
                    onError={setError}
                  >
                    {t("Pokaż znowu", "Show again")}
                  </ActionButton>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Dialog>
  );
}

export function LeaderboardPanel({ context }: { context: PanelContext }) {
  const [boards, setBoards] = useState<Board[]>();
  const [selected, setSelected] = useState("");
  const [content, setContent] = useState<BoardContent>();
  const [offset, setOffset] = useState(0);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState(""); // the search that is shown
  const [open, setOpen] = useState<Open>();
  const [error, setError] = useState("");

  const keyOf = (board: Board): string => `${board.environment}/${board.id}`;
  const board = boards?.find((candidate) => keyOf(candidate) === selected);
  const path = `boards/${selected}`;

  const loadBoards = async (): Promise<void> => {
    try {
      const answer = await context.api<{ boards: Board[] }>("GET", "boards");
      setBoards(answer.boards);
      setError("");
      setSelected((current) => (answer.boards.some((candidate) => keyOf(candidate) === current) ? current : answer.boards[0] ? keyOf(answer.boards[0]) : ""));
    } catch (cause) {
      setError(describeError(cause));
    }
  };
  usePolling(loadBoards, 10, []);

  // (an answer for another board or page that comes late is dropped)
  const address = selected === "" ? "" : `${path}?offset=${offset}&q=${encodeURIComponent(query)}`;
  const [shownAddress, setShownAddress] = useState("");
  const loadBoard = async (): Promise<void> => {
    if (address === "") return;
    try {
      const answer = await context.api<BoardContent>("GET", address);
      setContent(answer);
      setShownAddress(address);
    } catch (cause) {
      setError(describeError(cause));
    }
  };
  usePolling(loadBoard, 10, [address]);
  const entries = content && shownAddress.startsWith(`${path}?`) ? content.entries : undefined;

  const changed = async (): Promise<void> => {
    await Promise.all([loadBoards(), loadBoard()]);
  };

  if (!boards) return <p class={error ? "problem" : "empty"}>{error || t("Wczytuję tablice…", "Loading the boards…")}</p>;
  return (
    <div class="page leaderboard">
      <header>
        <div>
          <h1>Leaderboard</h1>
          <p>{t("Tablica pojawia się z pierwszym wynikiem wysłanym przez grę. Każde środowisko ma swoje.", "A board appears with the first score the game sends. Every environment has its own.")}</p>
        </div>
        <button type="button" onClick={() => setOpen({ kind: "hidden" })}>{t("Ukryci gracze", "Hidden players")}</button>
      </header>
      {error && <p class="problem" role="alert">{error}</p>}
      {boards.length === 0 && (
        <section class="card">
          <p>{t("Nie ma jeszcze żadnej tablicy. Wyślij wynik z serwera gry:", "There is no board yet. Send a score from a game server:")}</p>
          <code>Leaderboard:Set(player, "cash", 1200)</code>
        </section>
      )}
      {board && (
        <section class="card">
          <div class="row spread">
            <select
              aria-label={t("Tablica", "Board")}
              value={selected}
              onChange={(event) => {
                setSelected(event.currentTarget.value);
                setOffset(0);
                setSearch("");
                setQuery("");
              }}
            >
              {[...new Set(boards.map((candidate) => candidate.environment))].map((environment) => (
                <optgroup key={environment} label={environment}>
                  {boards.filter((candidate) => candidate.environment === environment).map((candidate) => (
                    <option key={keyOf(candidate)} value={keyOf(candidate)}>{candidate.name}</option>
                  ))}
                </optgroup>
              ))}
            </select>
            <span class="muted">
              {count(board.players, ["gracz", "graczy", "graczy"], ["player", "players"])},{" "}
              {board.direction === "desc" ? t("wyższy wynik lepszy", "higher is better") : t("niższy wynik lepszy", "lower is better")},{" "}
              {board.keep === "latest" ? t("liczy się najnowszy", "the newest counts") : t("liczy się najlepszy", "the best counts")}
            </span>
            <div class="row">
              <button type="button" onClick={() => setOpen({ kind: "settings" })}>{t("Ustawienia", "Settings")}</button>
              <button type="button" class="danger" onClick={() => setOpen({ kind: "reset" })}>{t("Wyzeruj", "Reset")}</button>
              <button type="button" class="danger" onClick={() => setOpen({ kind: "delete" })}>{t("Usuń", "Delete")}</button>
            </div>
          </div>
          <form
            class="row"
            onSubmit={(event) => {
              event.preventDefault();
              setQuery(search.trim());
              setOffset(0);
            }}
          >
            <input
              type="search"
              aria-label={t("Nazwa gracza albo User ID", "Player name or user ID")}
              placeholder={t("Nazwa albo User ID", "Name or user ID")}
              value={search}
              onInput={(event) => {
                setSearch(event.currentTarget.value);
                if (event.currentTarget.value === "") setQuery("");
              }}
            />
            <button type="submit">{t("Szukaj", "Search")}</button>
          </form>
          {!entries && <p class="muted">{t("Wczytuję…", "Loading…")}</p>}
          {entries?.length === 0 && <p class="empty">{query === "" ? t("Tablica jest pusta.", "The board is empty.") : t("Nikogo nie znaleziono.", "Nobody was found.")}</p>}
          {entries && entries.length > 0 && (
            <div class="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th class="number">{t("Miejsce", "Place")}</th>
                    <th>{t("Gracz", "Player")}</th>
                    <th class="number">User ID</th>
                    <th class="number">{t("Wynik", "Score")}</th>
                    <th>{t("Zmieniony", "Changed")}</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {entries.map((entry) => (
                    <tr key={entry.userId}>
                      <td class="number place">{entry.position ?? <span class="badge">{t("ukryty", "hidden")}</span>}</td>
                      <td>{nameOf(entry)} {entry.name !== null && <span class="muted">@{entry.name}</span>}</td>
                      <td class="number">{entry.userId}</td>
                      <td class="number"><strong>{formatNumber(entry.score)}</strong></td>
                      <td title={formatDate(entry.updatedAt)}>{formatAgo(entry.updatedAt)}</td>
                      <td class="actions">
                        {entry.position !== null && <button type="button" onClick={() => setOpen({ kind: "hide", entry })}>{t("Ukryj", "Hide")}</button>}
                        <button type="button" class="danger" onClick={() => setOpen({ kind: "remove", entry })}>{t("Usuń wynik", "Delete the score")}</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {query === "" && (offset > 0 || content?.more) && (
            <div class="row">
              <button type="button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>{t("Poprzednie 100", "Previous 100")}</button>
              <button type="button" disabled={!content?.more} onClick={() => setOffset(offset + PAGE_SIZE)}>{t("Następne 100", "Next 100")}</button>
            </div>
          )}
        </section>
      )}

      {open?.kind === "settings" && board && (
        <SettingsDialog context={context} board={board} path={path} onChanged={changed} onClose={() => setOpen(undefined)} />
      )}
      {open?.kind === "hidden" && <HiddenDialog context={context} onChanged={changed} onClose={() => setOpen(undefined)} />}
      {(open?.kind === "reset" || open?.kind === "delete") && board && (
        <ConfirmDialog
          title={open.kind === "reset"
            ? t(`Wyzerować ${board.name} (${board.environment})?`, `Reset ${board.name} (${board.environment})?`)
            : t(`Usunąć ${board.name} (${board.environment})?`, `Delete ${board.name} (${board.environment})?`)}
          text={open.kind === "reset"
            ? t("Znikną wszystkie wyniki, ustawienia tablicy zostaną. Tego nie można cofnąć z panelu.", "All scores go, the board's settings stay. This cannot be undone in the panel.")
            : t("Znikną wyniki i ustawienia. Jeśli gra dalej wysyła wyniki, tablica pojawi się od nowa.", "The scores and settings go. If the game still sends scores, the board appears again.")}
          action={open.kind === "reset" ? t("Wyzeruj tablicę", "Reset the board") : t("Usuń tablicę", "Delete the board")}
          onConfirm={async () => {
            await context.api("DELETE", open.kind === "delete" ? `${path}?board=1` : path);
            setOffset(0);
            await changed();
          }}
          onClose={() => setOpen(undefined)}
        />
      )}
      {(open?.kind === "hide" || open?.kind === "remove") && (
        <ConfirmDialog
          title={open.kind === "hide" ? t(`Ukryć gracza ${nameOf(open.entry)}?`, `Hide ${nameOf(open.entry)}?`) : t(`Usunąć wynik gracza ${nameOf(open.entry)}?`, `Delete the score of ${nameOf(open.entry)}?`)}
          text={open.kind === "hide"
            ? t("Zniknie ze wszystkich tablic tej gry. Możesz go pokazać ponownie.", "They disappear from all boards of this game. You can show them again.")
            : t("Zniknie tylko z tej tablicy i wróci z następnym wynikiem, który wyśle gra.", "They disappear from this board only, and come back with the next score the game sends.")}
          action={open.kind === "hide" ? t("Ukryj gracza", "Hide the player") : t("Usuń wynik", "Delete the score")}
          onConfirm={async () => {
            if (open.kind === "hide") await context.api("PUT", `hidden/${open.entry.userId}`);
            else await context.api("DELETE", `${path}/${open.entry.userId}`);
            await changed();
          }}
          onClose={() => setOpen(undefined)}
        />
      )}
    </div>
  );
}
