import { useState } from "preact/hooks";
import type { Game, LiveServer, PlayerName } from "../src/sdk.ts";
import type { Toast } from "./main.tsx";
import { describeError, request } from "./ui/api.ts";
import { count, formatAgo, formatDate, formatNumber, t } from "./ui/i18n.ts";
import { ActionButton, ConfirmDialog, CopyBox, Dialog, Field, usePolling } from "./ui/parts.tsx";

// A game's own page: its live servers, how to connect it, its keys, its modules, and deleting things

export type GameState = {
  game: Game;
  modules: { id: string; name: string; enabled: boolean; running: boolean; web?: string; style?: string }[];
  servers: LiveServer[];
  syncSeconds: number;
};
type Key = {
  id: string;
  kind: "server" | "access" | "ai";
  label: string;
  environment: string | null; // the only one a server key works in or an AI key may change (null: all)
  createdAt: number;
  usedAt: number | null;
  servers: number; // live servers that use it now
};

export function NewGameDialog({ onClose }: { onClose: (id?: string) => void }) {
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [created, setCreated] = useState<{ game: Game; serverKey: string }>();
  if (created) {
    return (
      <Dialog
        wide
        title={t(`Dodano grę ${created.game.name}`, `${created.game.name} was added`)}
        onClose={() => onClose(created.game.id)}
        actions={<button type="button" class="primary" onClick={() => onClose(created.game.id)}>{t("Gotowe", "Done")}</button>}
      >
        <h3>{t("Klucz sync dla opublikowanej gry: do sekretu deneb_key w Robloxie", "Sync key for the published game: for the secret deneb_key in Roblox")}</h3>
        <CopyBox text={created.serverKey} />
        <p class="note">
          {t("Nie dawaj go innym. Na następnej stronie dodasz ludzi do panelu i klucze do testów w Studio: każdy dostanie własny, który można odebrać osobno.",
            "Do not give it to others. On the next page you can add people to the panel and keys for tests in Studio: everybody gets their own, which can be taken away alone.")}
        </p>
        <p class="muted">
          {t("Klucz jest zapisany zaszyfrowany. Możesz go pokazać ponownie po podaniu hasła.",
            "The key is stored encrypted. You can show it again with your password.")}
        </p>
      </Dialog>
    );
  }
  return (
    <Dialog
      title={t("Nowa gra", "New game")}
      onClose={() => onClose()}
      actions={(
        <>
          <button type="button" onClick={() => onClose()}>{t("Anuluj", "Cancel")}</button>
          <ActionButton
            kind="primary"
            disabled={name.trim() === ""}
            work={async () => setCreated(await request("POST", "/api/games", { name }))}
            onError={setError}
          >
            {t("Dodaj grę", "Add the game")}
          </ActionButton>
        </>
      )}
    >
      <Field label={t("Nazwa gry", "Name of the game")}>
        <input autofocus maxLength={60} value={name} onInput={(event) => setName(event.currentTarget.value)} />
      </Field>
      {error && <p class="problem" role="alert">{error}</p>}
    </Dialog>
  );
}

function Servers({ state }: { state: GameState }) {
  const { servers, syncSeconds } = state;
  const players = servers.reduce((sum, server) => sum + server.players, 0);
  return (
    <section class="card">
      <div class="row spread">
        <h2>{t("Działające serwery", "Live servers")}</h2>
        <span class={servers.length > 0 ? "badge good" : "badge"}>
          {count(servers.length, ["serwer", "serwery", "serwerów"], ["server", "servers"])}, {count(players, ["gracz", "graczy", "graczy"], ["player", "players"])}
        </span>
      </div>
      {servers.length === 0 ? (
        <p class="muted">
          {t(`Żaden serwer gry się teraz nie zgłasza. Połączone zgłaszają się co ${syncSeconds} s.`,
            `No game server calls right now. Connected ones call every ${syncSeconds} s.`)}
        </p>
      ) : (
        <div class="table-scroll">
          <table>
            <thead>
              <tr>
                <th>{t("Środowisko", "Environment")}</th>
                <th class="number">Place ID</th>
                <th class="number">{t("Wersja", "Version")}</th>
                <th class="number">{t("Poziom API", "API level")}</th>
                <th class="number">{t("Gracze", "Players")}</th>
                <th>{t("Działa", "Running")}</th>
                <th>{t("Klucz sync", "Sync key")}</th>
                <th>Job ID</th>
              </tr>
            </thead>
            <tbody>
              {servers.slice(0, 100).map((server) => (
                <tr key={`${server.environment}/${server.jobId}`}>
                  <td>{server.environment}</td>
                  <td class="number">{server.placeId}</td>
                  <td class="number">{server.placeVersion}</td>
                  <td class="number">{server.apiLevel}</td>
                  <td class="number">{server.players}</td>
                  <td>{formatAgo(server.startedAt)}</td>
                  <td>{server.key}</td>
                  <td><code>{server.jobId.slice(0, 13)}</code></td>
                </tr>
              ))}
            </tbody>
          </table>
          {servers.length > 100 && <p class="muted">{t(`I ${formatNumber(servers.length - 100)} kolejnych.`, `And ${formatNumber(servers.length - 100)} more.`)}</p>}
        </div>
      )}
    </section>
  );
}

function Connect({ owner }: { owner: boolean }) {
  const host = location.hostname;
  return (
    <section class="card">
      <h2>{t("Podłącz grę", "Connect the game")}</h2>
      <ol class="steps">
        <li>
          {t("W folderze projektu gry uruchom ", "In the game's project folder run ")}<code>deneb init</code>
          {t(" (doda moduł Luau, config i kontrolery).", " (adds the Luau module, a config and the controllers).")}
        </li>
        <li>
          {t("W DenebConfig wpisz adres: ", "In DenebConfig enter the address: ")}<code>host = "{location.origin}"</code>
          {t(" i ID place'ów.", " and the place IDs.")}
        </li>
        <li>
          {t("W Creator Dashboard dodaj sekret ", "In the Creator Dashboard add the secret ")}<code>deneb_key</code>
          {t(", domena ", ", domain ")}<code>{host}</code>
          {t(", wartość: klucz sync gry.", ", value: the game's sync key.")}
          {owner ? t(" Do testów w Studio każdy dev dodaje Local Secret o tej samej nazwie, z własnym kluczem sync tylko dla dev.", " For tests in Studio every developer adds a Local Secret with the same name and their own sync key for dev only.")
            : t(" Do testów w Studio poproś właściciela o własny klucz sync tylko dla dev i dodaj go jako Local Secret o tej samej nazwie.", " For tests in Studio ask the owner for your own sync key for dev only, and add it as a Local Secret with the same name.")}
        </li>
        <li>{t("Włącz Allow HTTP Requests w ustawieniach gry.", "Switch on Allow HTTP Requests in the experience settings.")}</li>
      </ol>
    </section>
  );
}

const ALL = "*"; // the choice "every environment"
const OTHER = "?"; // the choice to enter one

type KindTexts = { title: string; add: string; about: string; empty: string; nameHint: string; whereHint: string; allHint: string };

function textsOf(kind: Key["kind"]): KindTexts {
  switch (kind) {
    case "access":
      return {
        title: t("Ludzie z dostępem do tej gry", "People with access to this game"),
        add: t("Dodaj osobę", "Add a person"),
        about: t("Każda osoba loguje się własnym kluczem i widzi tylko tę grę. Gdy odbierzesz komuś dostęp, od razu go traci, a pozostali mają go dalej.",
          "Everybody signs in with a key of their own and sees only this game. When you take somebody's access away, they lose it at once, and the others keep theirs."),
        empty: t("Dostęp ma teraz tylko właściciel.", "Only the owner has access now."),
        nameHint: t("Dla każdej osoby osobno. Tę nazwę zobaczysz w dzienniku przy jej zmianach.", "One for each person. The log shows this name next to their changes."),
        whereHint: "",
        allHint: "",
      };
    case "ai":
      return {
        title: t("Klucze AI", "AI keys"),
        add: t("Nowy klucz AI", "New AI key"),
        about: t("Dla agentów AI (Claude Code, Cursor, Codex…) w projekcie gry. AI czyta configi tej gry i zmienia je tylko tam, gdzie pozwala klucz. Nie wejdzie do panelu, kluczy ani innych gier. W dzienniku jest jako „AI: nazwa”.",
          "For AI agents (Claude Code, Cursor, Codex, ...) in the game's project. The AI reads this game's configs and changes them only where its key allows. It cannot use the panel, keys or other games. The log calls it “AI: name”."),
        empty: t("AI nie ma teraz dostępu do tej gry.", "AI agents have no access to this game now."),
        nameHint: t("Osobny klucz dla każdej osoby, która używa AI, np. „Claude Jana”.", "One for each person who uses an AI agent, such as “Jan's Claude”."),
        whereHint: t("W innych środowiskach AI może tylko czytać configi. Na produkcję zmiany przenosi człowiek (Scal lub nadpisz).",
          "In other environments the AI can only read the configs. A person brings the changes to production (Merge or overwrite)."),
        allHint: t("AI będzie mogła publikować też na produkcji. Bezpieczniej zostawić tylko dev.", "The AI will be able to publish in production too. Dev only is safer."),
      };
    case "server":
      return {
        title: t("Klucze sync (serwery gry i Studio)", "Sync keys (game servers and Studio)"),
        add: t("Nowy klucz sync", "New sync key"),
        about: t("Nimi łączą się z Denebem serwery gry. Opublikowana gra ma swój klucz, a każdy dev swój, do testów w Studio. Klucz tylko dla dev nie działa na produkcji.",
          "Game servers connect to Deneb with them. The published game has its key, and every developer has one for tests in Studio. A key for dev only does not work in production."),
        empty: t("Bez klucza żaden serwer gry się nie połączy.", "Without a key no game server can connect."),
        nameHint: t("Komu albo czemu służy, np. „Jan, Studio” albo „Gra produkcyjna”.", "Whose it is or what it is for, such as “Jan, Studio” or “Production game”."),
        whereHint: t("W innych środowiskach Deneb go odrzuci. To pole environment z DenebConfig.", "Deneb refuses it in other environments. It is the environment in DenebConfig."),
        allHint: t("Ten klucz działa też na produkcji. Nie dawaj go do testów w Studio.", "This key also works in production. Do not give it out for tests in Studio."),
      };
  }
}

// One kind of key: who may change this game (access), which AI agents may (ai), or what may sync with it (server).
// Everybody has a key of their own, so one can be taken away without touching the others
function Keys({ kind, keys, game, environments, toast, reload }: {
  kind: Key["kind"];
  keys: Key[];
  game: Game;
  environments: string[];
  toast: Toast;
  reload: () => Promise<void>;
}) {
  const people = kind === "access";
  const texts = textsOf(kind);
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState("");
  const [choice, setChoice] = useState("dev");
  const [other, setOther] = useState("");
  const [addError, setAddError] = useState("");
  const [shown, setShown] = useState<{ label: string; environment: string | null; token: string }>();
  const [revealing, setRevealing] = useState<Key>();
  const [revoking, setRevoking] = useState<Key>();
  const own = keys.filter((key) => key.kind === kind);

  const add = async (): Promise<void> => {
    setAddError("");
    const environment = people || choice === ALL ? null : choice === OTHER ? other.trim() : choice;
    const { token } = await request<{ token: string }>("POST", `/api/games/${game.id}/keys`, { kind, label, environment });
    setAdding(false);
    setShown({ label: label.trim(), environment, token });
    setLabel("");
    await reload();
  };

  return (
    <section class="card">
      <div class="row spread">
        <h2>{texts.title}</h2>
        <button
          type="button"
          onClick={() => {
            setAddError("");
            setAdding(true);
          }}
        >
          {texts.add}
        </button>
      </div>
      <p class="muted">
        {texts.about}
      </p>
      {own.length === 0 ? (
        <p class="empty">{texts.empty}</p>
      ) : (
        <div class="table-scroll">
          <table>
            <thead>
              <tr>
                <th>{people ? t("Osoba", "Person") : t("Klucz", "Key")}</th>
                {!people && <th>{kind === "ai" ? t("Może zmieniać", "May change") : t("Działa w", "Works in")}</th>}
                <th>{t("Dodany", "Added")}</th>
                <th>{people ? t("Ostatnio w panelu", "Last in the panel") : t("Ostatnio użyty", "Last used")}</th>
                {kind === "server" && <th class="number">{t("Serwery teraz", "Servers now")}</th>}
                <th />
              </tr>
            </thead>
            <tbody>
              {own.map((key) => (
                <tr key={key.id}>
                  <td>{key.label}</td>
                  {!people && (
                    <td>{key.environment === null ? <span class="badge warn">{t("wszystkie środowiska", "every environment")}</span> : <span class="badge">{key.environment}</span>}</td>
                  )}
                  <td>{formatDate(key.createdAt)}</td>
                  <td>{key.usedAt === null ? t("nigdy", "never") : formatAgo(key.usedAt)}</td>
                  {kind === "server" && <td class="number">{key.servers}</td>}
                  <td class="actions">
                    <button type="button" onClick={() => setRevealing(key)}>{t("Pokaż klucz", "Show the key")}</button>
                    <button type="button" class="danger" onClick={() => setRevoking(key)}>{people ? t("Odbierz dostęp", "Take access away") : t("Odbierz klucz", "Revoke")}</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {adding && (
        <Dialog
          title={texts.add}
          onClose={() => setAdding(false)}
          actions={(
            <>
              <button type="button" onClick={() => setAdding(false)}>{t("Anuluj", "Cancel")}</button>
              <ActionButton
                kind="primary"
                disabled={label.trim() === "" || (!people && choice === OTHER && other.trim() === "")}
                work={add}
                onError={setAddError}
              >
                {t("Utwórz klucz", "Create the key")}
              </ActionButton>
            </>
          )}
        >
          <Field
            label={people ? t("Imię albo nick", "Name or nickname") : t("Nazwa", "Name")}
            hint={texts.nameHint}
          >
            <input autofocus maxLength={60} value={label} onInput={(event) => setLabel(event.currentTarget.value)} />
          </Field>
          {!people && (
            <Field
              label={kind === "ai" ? t("Może zmieniać", "May change") : t("Działa w", "Works in")}
              hint={choice === ALL ? texts.allHint : texts.whereHint}
            >
              <select value={choice} onChange={(event) => setChoice(event.currentTarget.value)}>
                {environments.map((environment) => <option key={environment} value={environment}>{t(`tylko ${environment}`, `${environment} only`)}</option>)}
                <option value={OTHER}>{t("tylko inne środowisko…", "another environment only…")}</option>
                <option value={ALL}>{t("wszystkie środowiska", "every environment")}</option>
              </select>
            </Field>
          )}
          {!people && choice === OTHER && (
            <Field label={t("Środowisko", "Environment")}>
              <input class="mono" maxLength={32} placeholder="test" value={other} onInput={(event) => setOther(event.currentTarget.value)} />
            </Field>
          )}
          {addError && <p class="problem" role="alert">{addError}</p>}
        </Dialog>
      )}
      {shown && (
        <Dialog
          wide
          title={people ? t(`Dostęp dla: ${shown.label}`, `Access for ${shown.label}`) : shown.label}
          onClose={() => setShown(undefined)}
          actions={<button type="button" class="primary" onClick={() => setShown(undefined)}>{t("Gotowe", "Done")}</button>}
        >
          {people && (
            <>
              <h3>{t("Adres panelu", "Address of the panel")}</h3>
              <CopyBox text={location.origin} />
              <h3>{t("Klucz (wpisuje się go przy logowaniu zamiast hasła)", "Key (to sign in with, instead of a password)")}</h3>
            </>
          )}
          {kind === "ai" && (
            <>
              <h3>{t("1. W folderze gry (z plikiem deneb.toml) uruchom w terminalu", "1. In the game's folder (with deneb.toml) run in a terminal")}</h3>
              <CopyBox text={`deneb login ${location.origin}`} />
              <h3>{t("2. Gdy narzędzie o to poprosi, wklej ten klucz", "2. When the tool asks for it, paste this key")}</h3>
            </>
          )}
          {kind === "server" && (
            <p>
              {shown.environment === null
                ? t("Wartość sekretu deneb_key. Działa we wszystkich środowiskach, też na produkcji.", "The value of the secret deneb_key. It works in every environment, production included.")
                : t(`Wartość sekretu deneb_key (w Studio: Local Secret). Działa tylko w ${shown.environment}.`, `The value of the secret deneb_key (in Studio: a Local Secret). It works in ${shown.environment} only.`)}
            </p>
          )}
          <CopyBox text={shown.token} />
          <p class="note">
            {kind === "ai"
              ? t("Nie wklejaj klucza do czatu z AI ani do plików gry. Narzędzie zapisze go w folderze użytkownika, poza projektem. Jeśli wycieknie, odbierz go i utwórz nowy.",
                "Never paste the key into the chat with the AI or into the game's files. The tool keeps it in the user's own folder, outside the project. If it leaks, revoke it and create a new one.")
              : t("Wyślij ten klucz tylko tej osobie i nie na wspólnym kanale. Jeśli wycieknie, odbierz go i utwórz nowy.",
                "Send this key only to the one it is for, and not in a shared channel. If it leaks, revoke it and create a new one.")}
          </p>
        </Dialog>
      )}
      {revealing && (
        <ConfirmDialog
          password
          title={t(`Pokaż klucz: ${revealing.label}`, `Show the key: ${revealing.label}`)}
          text={t("Pokazanie klucza trafi do dziennika.", "Showing the key is noted in the log.")}
          action={t("Pokaż klucz", "Show the key")}
          onConfirm={async (password) => {
            const { token } = await request<{ token: string }>("POST", `/api/games/${game.id}/keys/${revealing.id}/reveal`, { password });
            setShown({ label: revealing.label, environment: revealing.environment, token });
          }}
          onClose={() => setRevealing(undefined)}
        />
      )}
      {revoking && (
        <ConfirmDialog
          title={people ? t(`Odebrać dostęp: ${revoking.label}?`, `Take access away from ${revoking.label}?`) : t(`Odebrać klucz: ${revoking.label}?`, `Revoke the key ${revoking.label}?`)}
          text={people
            ? t("Ten klucz od razu przestanie działać i wyloguje tę osobę na wszystkich urządzeniach. Inne klucze działają dalej. Zmiany, które ta osoba zapisała, zostają.",
              "This key stops working at once, and the person is signed out on every device. Other keys keep working. The changes this person saved stay.")
            : `${t("Ten klucz od razu przestanie działać. Inne klucze działają dalej.", "This key stops working at once. Other keys keep working.")} ${
              revoking.servers > 0 ? t(`Serwery, które teraz stracą połączenie: ${revoking.servers}. Żeby nie było przerwy, najpierw podmień sekret w grze na nowy klucz.`,
                `Servers that lose their connection now: ${revoking.servers}. To avoid a break, first put a new key into the game's secret.`) : ""}`}
          action={people ? t("Odbierz dostęp", "Take access away") : t("Odbierz klucz", "Revoke the key")}
          onConfirm={async () => {
            await request("DELETE", `/api/games/${game.id}/keys/${revoking.id}`);
            toast(t(`Klucz już nie działa: ${revoking.label}`, `The key no longer works: ${revoking.label}`));
            await reload();
          }}
          onClose={() => setRevoking(undefined)}
        />
      )}
    </section>
  );
}

function AllKeys({ state, toast }: { state: GameState; toast: Toast }) {
  const { game } = state;
  const [keys, setKeys] = useState<Key[]>();
  const [error, setError] = useState("");
  const load = async (): Promise<void> => {
    try {
      setKeys((await request<{ keys: Key[] }>("GET", `/api/games/${game.id}/keys`)).keys);
      setError("");
    } catch (cause) {
      setError(describeError(cause));
    }
  };
  usePolling(load, 10, [game.id]);
  if (!keys) return error ? <p class="problem" role="alert">{error}</p> : null;

  const known = [...state.servers.map((server) => server.environment), ...keys.flatMap((key) => key.environment ?? [])];
  const environments = [...new Set(["dev", "production", ...known])];
  return (
    <>
      {error && <p class="problem" role="alert">{error}</p>}
      <Keys kind="access" keys={keys} game={game} environments={environments} toast={toast} reload={load} />
      <Keys kind="ai" keys={keys} game={game} environments={environments} toast={toast} reload={load} />
      <Keys kind="server" keys={keys} game={game} environments={environments} toast={toast} reload={load} />
    </>
  );
}

function Players({ game, toast }: { game: Game; toast: Toast }) {
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<PlayerName[]>();
  const [deleting, setDeleting] = useState<{ userId: number; name: string }>();
  const asId = /^\d+$/.test(query.trim()) ? Number(query.trim()) : undefined;
  return (
    <section class="card">
      <h2>{t("Dane gracza", "A player's data")}</h2>
      <p class="muted">
        {t("Usuwa dane gracza z wszystkich modułów tej gry, np. na jego prośbę (RODO, Right to Erasure). Zapisów w DataStore gry to nie dotyczy.",
          "Deletes a player's data from all modules of this game, for example when they ask for it (GDPR, Right to Erasure). It does not touch the game's DataStores.")}
      </p>
      <form
        class="row"
        onSubmit={async (event) => {
          event.preventDefault();
          try {
            setFound((await request<{ players: PlayerName[] }>("GET", `/api/games/${game.id}/players?q=${encodeURIComponent(query)}`)).players);
          } catch (cause) {
            toast(describeError(cause), "bad");
          }
        }}
      >
        <input
          aria-label={t("Nazwa gracza albo User ID", "Player name or user ID")}
          placeholder={t("Nazwa albo User ID", "Name or user ID")}
          value={query}
          onInput={(event) => setQuery(event.currentTarget.value)}
        />
        <button type="submit">{t("Szukaj", "Search")}</button>
      </form>
      {found && (
        <table>
          <tbody>
            {asId !== undefined && !found.some((player) => player.userId === asId) && (
              <tr>
                <td colSpan={2}>User ID {asId}</td>
                <td class="actions"><button type="button" class="danger" onClick={() => setDeleting({ userId: asId, name: String(asId) })}>{t("Usuń dane", "Delete the data")}</button></td>
              </tr>
            )}
            {found.map((player) => (
              <tr key={player.userId}>
                <td>{player.displayName} <span class="muted">@{player.name}</span></td>
                <td class="number">{player.userId}</td>
                <td class="actions"><button type="button" class="danger" onClick={() => setDeleting(player)}>{t("Usuń dane", "Delete the data")}</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {found?.length === 0 && asId === undefined && <p class="muted">{t("Nikogo nie znaleziono.", "Nobody was found.")}</p>}
      {deleting && (
        <ConfirmDialog
          title={t(`Usunąć dane gracza ${deleting.name}?`, `Delete the data of ${deleting.name}?`)}
          text={t("Tego nie można cofnąć. Kopie zapasowe z ostatnich 14 dni nadal będą je mieć, aż same się usuną.",
            "This cannot be undone. The backups of the last 14 days still have them until they are deleted on their own.")}
          action={t("Usuń dane", "Delete the data")}
          onConfirm={async () => {
            const { failed } = await request<{ failed: string[] }>("DELETE", `/api/games/${game.id}/players/${deleting.userId}`);
            setFound(undefined);
            if (failed.length === 0) toast(t("Dane gracza usunięte.", "The player's data was deleted."));
            else toast(t(`Te moduły nie usunęły danych: ${failed.join(", ")}`, `These modules did not delete the data: ${failed.join(", ")}`), "bad");
          }}
          onClose={() => setDeleting(undefined)}
        />
      )}
    </section>
  );
}

export function GamePage({ state, owner, toast, reload, reloadAll }: {
  state: GameState;
  owner: boolean;
  toast: Toast;
  reload: () => Promise<void>;
  reloadAll: () => Promise<void>;
}) {
  const { game, modules } = state;
  const [name, setName] = useState(game.name);
  const [deleting, setDeleting] = useState(false);
  const onError = (message: string): void => toast(message, "bad");
  return (
    <div class="page" key={game.id}>
      <header><h1>{game.name}</h1></header>
      <Servers state={state} />
      <Connect owner={owner} />
      {owner && <AllKeys state={state} toast={toast} />}
      {owner && (
        <section class="card">
          <h2>{t("Moduły tej gry", "Modules of this game")}</h2>
          {modules.map((module) => (
            <label class="check" key={module.id}>
              <input
                type="checkbox"
                checked={module.enabled}
                onChange={async (event) => {
                  try {
                    await request("PUT", `/api/games/${game.id}/modules/${module.id}`, { enabled: event.currentTarget.checked });
                  } catch (error) {
                    onError(describeError(error));
                  }
                  await reload();
                }}
              />
              <span>
                {module.name} <code class="muted">{module.id}</code>
                {!module.running && <> <span class="badge bad">{t("nie działa", "not running")}</span></>}
              </span>
            </label>
          ))}
        </section>
      )}
      <Players game={game} toast={toast} />
      {owner && (
        <section class="card">
          <h2>{t("Nazwa i usuwanie gry", "Name and deletion")}</h2>
          <div class="row">
            <input aria-label={t("Nazwa gry", "Name of the game")} maxLength={60} value={name} onInput={(event) => setName(event.currentTarget.value)} />
            <ActionButton
              disabled={name.trim() === "" || name === game.name}
              work={async () => {
                await request("PATCH", `/api/games/${game.id}`, { name });
                await Promise.all([reload(), reloadAll()]);
              }}
              onError={onError}
            >
              {t("Zmień nazwę", "Rename")}
            </ActionButton>
            <button type="button" class="danger" onClick={() => setDeleting(true)}>{t("Usuń grę", "Delete the game")}</button>
          </div>
        </section>
      )}
      {deleting && (
        <ConfirmDialog
          password
          title={t(`Usunąć grę ${game.name}?`, `Delete ${game.name}?`)}
          text={t("Znikną jej klucze, configi, rankingi i dane innych modułów. Tego nie można cofnąć z panelu.",
            "Its keys, configs, leaderboards and other modules' data go. This cannot be undone in the panel.")}
          action={t("Usuń grę", "Delete the game")}
          onConfirm={async (password) => {
            await request("DELETE", `/api/games/${game.id}`, { password });
            location.hash = "#/";
            await reloadAll();
          }}
          onClose={() => setDeleting(false)}
        />
      )}
    </div>
  );
}
