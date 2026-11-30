import { render } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { Game, MountPanel, PanelContext, Person } from "../src/sdk.ts";
import { AddressesPage } from "./addresses.tsx";
import { GamePage, NewGameDialog, type GameState } from "./game.tsx";
import { LogPage } from "./log.tsx";
import { ModulesPage } from "./modules.tsx";
import { AccountPage, Gate } from "./account.tsx";
import { describeError, request } from "./ui/api.ts";
import { setLanguage, t, type Language } from "./ui/i18n.ts";
import { usePolling } from "./ui/parts.tsx";

// The panel around the modules: signing in, choosing a game, its modules, and the owner's pages. A page is the part of
// the address after "#": #/games/<id>/<module, "connection" or "log">, #/modules, #/addresses, #/account

export type AppState = { version: string; needsSetup: boolean; person?: Person; games: Game[] };
export type Toast = (message: string, kind?: "good" | "bad") => void;

function storedLanguage(): Language {
  try {
    const stored = localStorage.getItem("deneb-language");
    if (stored === "pl" || stored === "en") return stored;
  } catch {
    // (storage is off)
  }
  return navigator.language.startsWith("pl") ? "pl" : "en";
}

let dirty = false; // a module has unsaved work

function mayLeave(): boolean {
  if (!dirty) return true;
  if (!confirm(t("Masz niezapisane zmiany. Wyjść i je stracić?", "You have unsaved changes. Leave and lose them?"))) return false;
  dirty = false;
  return true;
}

window.addEventListener("beforeunload", (event) => {
  if (dirty) event.preventDefault();
});

// the current page; leaving one with unsaved work asks first (also with the browser's back button)
function usePage(): string[] {
  const [hash, setHash] = useState(location.hash);
  const current = useRef(hash);
  useEffect(() => {
    const onChange = (): void => {
      if (location.hash === current.current) return;
      if (!mayLeave()) {
        history.replaceState(null, "", current.current || "#/");
        return;
      }
      current.current = location.hash;
      setHash(location.hash);
    };
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return hash.replace(/^#\/?/, "").split("/").filter((part) => part !== "").map(decodeURIComponent);
}

// one module's panel half, in its own element
function ModulePanel({ game, module, syncSeconds, owner, language, toast }: {
  game: Game;
  module: GameState["modules"][number];
  syncSeconds: number;
  owner: boolean;
  language: Language;
  toast: Toast;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [error, setError] = useState("");
  // (a module that was updated or restarted meanwhile does not take unsaved work away: its new version comes later)
  const shown = useRef(module);
  if (!dirty) shown.current = module;
  const { web, style } = shown.current;

  useEffect(() => {
    if (!web || !root.current) return undefined;
    // (an element of its own for every mount: a slow old one can never draw into the new one)
    const element = document.createElement("div");
    element.className = "module";
    root.current.replaceChildren(element);
    setError("");
    let closed = false;
    let unmount: (() => void) | undefined;
    const context: PanelContext = {
      game,
      owner,
      language,
      syncSeconds,
      api: (method, path, body) => request(method, `/api/games/${game.id}/m/${module.id}/${path}`, body),
      toast,
      setDirty: (value) => {
        if (!closed) dirty = value;
      },
    };
    void (async () => {
      try {
        if (style) await loadStyle(style);
        const { mount } = await import(web) as { mount: MountPanel<HTMLElement> };
        if (!closed) unmount = mount(element, context);
      } catch (cause) {
        if (!closed) setError(describeError(cause));
      }
    })();
    return () => {
      closed = true;
      dirty = false;
      unmount?.();
    };
  }, [game.id, module.id, web, style, owner, language]);

  if (!web) {
    return <p class="empty">{t("Ten moduł nie ma strony w panelu.", "This module has no page in the panel.")}</p>;
  }
  return (
    <>
      {error && <p class="problem" role="alert">{t("Moduł się nie wczytał: ", "The module did not load: ")}{error}</p>}
      <div class="module" ref={root} />
    </>
  );
}

function loadStyle(href: string): Promise<void> {
  if (document.querySelector(`link[href="${CSS.escape(href)}"]`)) return Promise.resolve();
  return new Promise((resolve) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    link.onload = link.onerror = () => resolve(); // (without its style the module still works)
    document.head.append(link);
  });
}

function App() {
  const [language, setLanguageState] = useState(storedLanguage);
  const [state, setState] = useState<AppState>();
  const [loadError, setLoadError] = useState("");
  const [gameState, setGameState] = useState<GameState>();
  const [creating, setCreating] = useState(false);
  const [toasts, setToasts] = useState<{ id: number; message: string; kind: "good" | "bad" }[]>([]);
  const page = usePage();
  setLanguage(language);
  document.documentElement.lang = language;

  const toast = useCallback<Toast>((message, kind = "good") => {
    const id = Math.random();
    setToasts((list) => [...list, { id, message, kind }]);
    setTimeout(() => setToasts((list) => list.filter((entry) => entry.id !== id)), kind === "bad" ? 8_000 : 4_000);
  }, []);

  const reload = useCallback(async () => {
    try {
      setState(await request<AppState>("GET", "/api/state"));
      setLoadError("");
    } catch (error) {
      setLoadError(describeError(error));
    }
  }, []);
  useEffect(() => void reload(), []);

  const gameId = page[0] === "games" ? page[1] : undefined;
  const game = state?.games.find((candidate) => candidate.id === gameId);
  const loadGame = useCallback(async () => {
    if (!gameId || !state?.person) return;
    try {
      const loaded = await request<GameState>("GET", `/api/games/${gameId}`);
      setGameState((known) => (JSON.stringify(known) === JSON.stringify(loaded) ? known : loaded));
    } catch {
      void reload(); // (signed out, or the game is gone; a short network problem shows nothing)
    }
  }, [gameId, state?.person?.label, state?.person?.kind]);
  usePolling(loadGame, 5, [loadGame]);

  if (!state) {
    return <p class={loadError ? "problem" : "empty"}>{loadError || t("Wczytuję…", "Loading…")}</p>;
  }
  if (state.needsSetup || !state.person) return <Gate setup={state.needsSetup} onDone={reload} />;

  const owner = state.person.kind === "owner";
  const section = page[2] ?? "";
  const shownState = game && gameState?.game.id === game.id ? gameState : undefined;
  const enabled = shownState?.modules.filter((module) => module.enabled) ?? [];
  const module = enabled.find((candidate) => candidate.id === section);
  const pick = (id: string): void => {
    location.hash = `#/games/${id}`;
  };

  let content;
  if (game) {
    if (!shownState) content = <p class="empty">{t("Wczytuję…", "Loading…")}</p>;
    else if (section === "connection") content = <GamePage state={shownState} owner={owner} toast={toast} reload={loadGame} reloadAll={reload} />;
    else if (section === "log") content = <LogPage key={game.id} title={game.name} path={`/api/games/${game.id}/audit`} />;
    else if (module?.running) content = <ModulePanel key={`${game.id}/${module.id}`} game={shownState.game} module={module} syncSeconds={shownState.syncSeconds} owner={owner} language={language} toast={toast} />;
    else if (module) content = <p class="empty">{t("Ten moduł teraz nie działa.", "This module does not run right now.")}</p>;
    else {
      // (the game's first page)
      const first = enabled.find((candidate) => candidate.running && candidate.web)?.id ?? "connection";
      content = <Redirect to={`#/games/${game.id}/${first}`} />;
    }
  } else if (owner && page[0] === "modules") content = <ModulesPage toast={toast} onChange={loadGame} />;
  else if (owner && page[0] === "addresses") content = <AddressesPage toast={toast} />;
  else if (owner && page[0] === "account") content = <AccountPage toast={toast} />;
  else if (state.games.length > 0) content = <Redirect to={`#/games/${state.games[0]!.id}`} />;
  else {
    content = (
      <div class="page">
        <header>
          <div>
            <h1>{t("Dodaj pierwszą grę", "Add your first game")}</h1>
            <p>{t("Każda gra ma własne klucze, configi i rankingi.", "Every game has its own keys, configs and leaderboards.")}</p>
          </div>
          {owner && <button type="button" class="primary" onClick={() => setCreating(true)}>{t("Nowa gra", "New game")}</button>}
        </header>
      </div>
    );
  }

  const link = (hash: string, label: string, current: boolean) => (
    <a href={hash} aria-current={current ? "page" : undefined}>{label}</a>
  );
  return (
    <div class="shell">
      <aside class="rail">
        <div class="brand"><img src="/icon.svg" alt="" />Deneb</div>
        {(owner || state.games.length > 1) && (
          <select
            aria-label={t("Gra", "Game")}
            value={game?.id ?? ""}
            onChange={(event) => {
              const { value } = event.currentTarget;
              event.currentTarget.value = game?.id ?? "";
              if (value === "new") setCreating(true);
              else pick(value);
            }}
          >
            {!game && <option value="" disabled>{t("Wybierz grę", "Choose a game")}</option>}
            {state.games.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            {owner && <option value="new">{t("+ Nowa gra", "+ New game")}</option>}
          </select>
        )}
        {game && (
          <nav aria-label={game.name}>
            {enabled.filter((candidate) => candidate.web || !candidate.running).map(({ id, name }) => link(`#/games/${game.id}/${id}`, name, section === id))}
            {link(`#/games/${game.id}/connection`, t("Gra i połączenie", "Game and connection"), section === "connection")}
            {link(`#/games/${game.id}/log`, t("Dziennik", "Log"), section === "log")}
          </nav>
        )}
        {owner && (
          <nav aria-label="Deneb">
            {link("#/modules", t("Moduły", "Modules"), page[0] === "modules")}
            {link("#/addresses", t("Adresy i certyfikaty", "Addresses and certificates"), page[0] === "addresses")}
            {link("#/account", t("Konto", "Account"), page[0] === "account")}
          </nav>
        )}
        <div class="foot">
          <span>{owner ? t("Właściciel", "Owner") : state.person.label} · {state.version}</span>
          <div class="row">
            <button
              type="button"
              onClick={() => {
                if (!mayLeave()) return;
                const next = language === "pl" ? "en" : "pl";
                try {
                  localStorage.setItem("deneb-language", next);
                } catch {
                  // (only for this visit)
                }
                setLanguageState(next);
              }}
            >
              {language === "pl" ? "English" : "Polski"}
            </button>
            <button
              type="button"
              onClick={async () => {
                if (!mayLeave()) return;
                await request("POST", "/api/logout").catch(() => undefined);
                location.hash = "";
                await reload();
              }}
            >
              {t("Wyloguj", "Sign out")}
            </button>
          </div>
        </div>
      </aside>
      <main>{content}</main>
      {creating && (
        <NewGameDialog
          onClose={async (id) => {
            setCreating(false);
            if (id) {
              await reload();
              pick(`${id}/connection`);
            }
          }}
        />
      )}
      <div class="toasts" role="status" aria-live="polite">
        {toasts.map(({ id, message, kind }) => <div key={id} class={`toast ${kind}`}>{message}</div>)}
      </div>
    </div>
  );
}

function Redirect({ to }: { to: string }) {
  useEffect(() => location.replace(to), [to]);
  return null;
}

render(<App />, document.getElementById("app")!);
