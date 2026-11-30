import { useEffect, useState } from "preact/hooks";
import type { ModuleFile, ModuleInfo, Offer } from "../src/api.ts";
import type { Toast } from "./main.tsx";
import { describeError, request } from "./ui/api.ts";
import { count, formatNumber, t } from "./ui/i18n.ts";
import { ActionButton, ConfirmDialog, Dialog, Field } from "./ui/parts.tsx";

// The modules of this server, and the plugin indexes

type Installed = { modules: ModuleInfo[]; problems: { folder: string; error: string }[] };
type Offers = { offers: Offer[]; errors: { index: string; error: string }[] };

function originName(module: ModuleInfo): string {
  if (module.origin === "built-in") return t("wbudowany", "built in");
  if (module.origin === "file") return t("z pliku", "from a file");
  return module.origin === "local" ? t("własny (data/modules)", "your own (data/modules)") : `index: ${module.index ?? "?"}`;
}

// a file as base64 (in pieces: a call takes only so many arguments)
async function toBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text = "";
  for (let start = 0; start < bytes.length; start += 32_768) text += String.fromCharCode(...bytes.subarray(start, start + 32_768));
  return btoa(text);
}

// a private module from a .zip file: choose it, look at what is in it, confirm with the password
function ImportDialog({ onImported, onClose }: { onImported: (module: ModuleInfo) => Promise<void>; onClose: () => void }) {
  const [content, setContent] = useState("");
  const [info, setInfo] = useState<ModuleFile>();
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);

  const choose = async (file: File | undefined): Promise<void> => {
    setInfo(undefined);
    setError("");
    if (!file) return;
    setChecking(true);
    try {
      const base64 = await toBase64(file);
      setInfo(await request<ModuleFile>("POST", "/api/modules/file/check", { file: base64 }));
      setContent(base64);
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setChecking(false);
    }
  };

  const size = info?.files.reduce((sum, file) => sum + file.size, 0) ?? 0;
  return (
    <Dialog
      wide
      title={t("Importuj moduł z pliku", "Import a module from a file")}
      onClose={onClose}
      actions={(
        <>
          <button type="button" onClick={onClose}>{t("Anuluj", "Cancel")}</button>
          <ActionButton
            kind="primary"
            disabled={!info || password === ""}
            work={async () => {
              setError("");
              await onImported(await request<ModuleInfo>("POST", "/api/modules/file", { file: content, sha256: info!.sha256, password }));
            }}
            onError={setError}
          >
            {info?.installed ? t(`Zastąp ${info.installed.version} wersją ${info.version}`, `Replace ${info.installed.version} with ${info.version}`) : t("Importuj", "Import")}
          </ActionButton>
        </>
      )}
    >
      <Field
        label={t("Plik .zip z modułem", "The module's .zip file")}
        hint={t("Spakowany folder modułu (z plikiem deneb.module.json), np. z „deneb module pack”.", "The packed folder of a module (with deneb.module.json), for example from “deneb module pack”.")}
      >
        <input type="file" accept=".zip,application/zip" onChange={(event) => void choose(event.currentTarget.files?.[0])} />
      </Field>
      {checking && <p class="muted">{t("Sprawdzam plik…", "Checking the file…")}</p>}
      {info && (
        <>
          <section class="stack">
            <div>
              <strong>{info.name}</strong> <code class="muted">{info.id}</code> {info.version}
              <span class="details">{info.author}: {info.description}</span>
              {Object.keys(info.dependencies).length > 0 && (
                <span class="details">{t("Potrzebuje: ", "Needs: ")}{Object.entries(info.dependencies).map(([id, version]) => `${id} ${version}`).join(", ")}</span>
              )}
            </div>
            <details>
              <summary>{count(info.files.length, ["plik", "pliki", "plików"], ["file", "files"])}, {formatNumber(Math.ceil(size / 1024))} KB</summary>
              {info.files.map((file) => <span key={file.path} class="details mono">{file.path} ({formatNumber(file.size)} B)</span>)}
            </details>
            <span class="details">SHA-256: <code>{info.sha256}</code></span>
          </section>
          <p class="note">
            {t("Nikt nie sprawdził tego pliku, a moduł działa na serwerze z pełnymi prawami Deneba: widzi klucze i dane wszystkich gier. Importuj tylko pliki od osób, którym ufasz. Jeśli nie masz pewności, porównaj SHA-256 z autorem.",
              "Nobody has reviewed this file, and a module runs on the server with all rights of Deneb: it can see the keys and data of every game. Import only files from people you trust. When in doubt, compare the SHA-256 with the author.")}
          </p>
          <Field label={t("Hasło właściciela", "Owner's password")}>
            <input type="password" autocomplete="current-password" value={password} onInput={(event) => setPassword(event.currentTarget.value)} />
          </Field>
        </>
      )}
      {error && <p class="problem" role="alert">{error}</p>}
    </Dialog>
  );
}

export function ModulesPage({ toast, onChange }: { toast: Toast; onChange: () => Promise<void> }) {
  const [installed, setInstalled] = useState<Installed>();
  const [offers, setOffers] = useState<Offers>();
  const [search, setSearch] = useState("");
  const [importing, setImporting] = useState(false);
  const [installing, setInstalling] = useState<Offer>();
  const [removing, setRemoving] = useState<ModuleInfo>();
  const [deleteData, setDeleteData] = useState(false);
  const onError = (message: string): void => toast(message, "bad");

  const load = async (fresh: boolean): Promise<void> => {
    try {
      setInstalled(await request("GET", "/api/modules"));
      setOffers(await request("GET", `/api/indexes${fresh ? "?fresh=1" : ""}`));
    } catch (error) {
      onError(describeError(error));
    }
  };
  useEffect(() => void load(false), []);

  const changed = async (): Promise<void> => {
    await Promise.all([load(false), onChange()]);
  };
  const words = search.trim().toLowerCase();
  const shown = offers?.offers.filter((offer) =>
    `${offer.id} ${offer.name} ${offer.description} ${offer.author}`.toLowerCase().includes(words)) ?? [];

  return (
    <div class="page">
      <header>
        <div>
          <h1>{t("Moduły", "Modules")}</h1>
          <p>
            {t("Prywatny moduł zaimportuj z pliku .zip albo wrzuć jego folder do data/modules na serwerze i wczytaj ponownie. Nowy moduł włącza się osobno dla każdej gry.",
              "Import a private module from a .zip file, or put its folder into data/modules on the server and reload. A new module is switched on for each game.")}
          </p>
        </div>
        <div class="row">
        <button type="button" class="primary" onClick={() => setImporting(true)}>{t("Importuj z pliku", "Import from a file")}</button>
        <ActionButton
          work={async () => {
            setInstalled(await request("POST", "/api/modules/reload"));
            await changed();
            toast(t("Moduły wczytane ponownie.", "The modules were reloaded."));
          }}
          onError={onError}
        >
          {t("Wczytaj ponownie", "Reload")}
        </ActionButton>
        </div>
      </header>

      <section class="card">
        <h2>{t("Na tym serwerze", "On this server")}</h2>
        {installed?.problems.map((problem) => (
          <p class="problem" key={problem.folder}>{problem.folder}: {problem.error}</p>
        ))}
        <div class="table-scroll">
          <table>
            <thead>
              <tr><th>{t("Moduł", "Module")}</th><th>{t("Wersja", "Version")}</th><th>{t("Skąd", "From")}</th><th>{t("Stan", "State")}</th><th /></tr>
            </thead>
            <tbody>
              {installed?.modules.map((module) => (
                <tr key={module.id}>
                  <td><strong>{module.name}</strong> <code class="muted">{module.id}</code><span class="details">{module.description}</span></td>
                  <td>{module.version}</td>
                  <td>{originName(module)}</td>
                  <td>
                    {module.error === undefined ? <span class="badge good">{t("działa", "running")}</span> : (
                      <><span class="badge bad">{t("nie działa", "not running")}</span><span class="details">{module.error}</span></>
                    )}
                  </td>
                  <td class="actions">
                    {(module.origin === "index" || module.origin === "file") && (
                      <button
                        type="button"
                        class="danger"
                        onClick={() => {
                          setDeleteData(false);
                          setRemoving(module);
                        }}
                      >
                        {t("Usuń", "Remove")}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section class="card">
        <div class="row spread">
          <h2>{t("Z indexu", "From the index")}</h2>
          <div class="row">
            <input
              type="search"
              aria-label={t("Szukaj modułu", "Search for a module")}
              placeholder={t("Szukaj modułu", "Search for a module")}
              value={search}
              onInput={(event) => setSearch(event.currentTarget.value)}
            />
            <ActionButton work={() => load(true)} onError={onError}>{t("Odśwież", "Refresh")}</ActionButton>
          </div>
        </div>
        {offers?.errors.map(({ index, error }) => <p class="problem" key={index}>{index}: {error}</p>)}
        {!offers && <p class="muted">{t("Wczytuję index…", "Loading the index…")}</p>}
        {offers && shown.length === 0 && offers.errors.length === 0 && (
          <p class="muted">{words === "" ? t("W indexie nie ma jeszcze modułów.", "The index has no modules yet.") : t("Nic nie znaleziono.", "Nothing was found.")}</p>
        )}
        {shown.length > 0 && (
          <div class="table-scroll">
            <table>
              <tbody>
                {shown.map((offer) => (
                  <tr key={`${offer.index}/${offer.id}`}>
                    <td>
                      <strong>{offer.name}</strong> <code class="muted">{offer.id}</code>
                      {offer.index !== "main" && <> <span class="badge warn">{offer.index}</span></>}
                      <span class="details">{offer.description}</span>
                    </td>
                    <td>{offer.version}<span class="details">{offer.author}</span></td>
                    <td class="actions">
                      {offer.homepage && <a class="button" href={offer.homepage} target="_blank" rel="noreferrer">{t("Strona", "Page")}</a>}{" "}
                      {offer.action === "none" ? <span class="badge">{t(`jest ${offer.installed}`, `${offer.installed} is here`)}</span> : (
                        <button type="button" onClick={() => setInstalling(offer)}>
                          {offer.action === "install" ? t("Zainstaluj", "Install") : t(`Zaktualizuj z ${offer.installed}`, `Update from ${offer.installed}`)}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {importing && (
        <ImportDialog
          onImported={async (module) => {
            setImporting(false);
            await changed();
            if (module.error === undefined) {
              toast(t(`${module.name} ${module.version} zaimportowany. Włącz go w ustawieniach gry.`, `${module.name} ${module.version} was imported. Switch it on in a game's settings.`));
            } else onError(t(`${module.name} zaimportowany, ale nie działa: ${module.error}`, `${module.name} was imported but does not run: ${module.error}`));
          }}
          onClose={() => setImporting(false)}
        />
      )}
      {installing && (
        <Dialog
          title={`${installing.name} ${installing.version}`}
          onClose={() => setInstalling(undefined)}
          actions={(
            <>
              <button type="button" onClick={() => setInstalling(undefined)}>{t("Anuluj", "Cancel")}</button>
              <ActionButton
                kind="primary"
                work={async () => {
                  const { index, id, version, name } = installing;
                  try {
                    await request("POST", "/api/indexes/install", { index, id, version });
                    toast(t(`${name} ${version} zainstalowany. Włącz go w ustawieniach gry.`, `${name} ${version} is installed. Switch it on in a game's settings.`));
                  } finally {
                    setInstalling(undefined);
                    await changed();
                  }
                }}
                onError={onError}
              >
                {installing.action === "install" ? t("Zainstaluj", "Install") : t("Zaktualizuj", "Update")}
              </ActionButton>
            </>
          )}
        >
          <p>{installing.description}</p>
          <p class="note">
            {t(`Moduł działa na serwerze z pełnymi prawami Deneba: widzi klucze i dane wszystkich gier. Instaluj tylko to, czemu ufasz. Autor: ${installing.author}, index: ${installing.index}.`,
              `A module runs on the server with all rights of Deneb: it can see the keys and data of every game. Install only what you trust. Author: ${installing.author}, index: ${installing.index}.`)}
          </p>
        </Dialog>
      )}
      {removing && (
        <ConfirmDialog
          title={t(`Usunąć moduł ${removing.name}?`, `Remove ${removing.name}?`)}
          text={(
            <label class="check">
              <input type="checkbox" checked={deleteData} onChange={(event) => setDeleteData(event.currentTarget.checked)} />
              <span>{t("Usuń też jego dane ze wszystkich gier (tego nie można cofnąć)", "Also delete its data of all games (this cannot be undone)")}</span>
            </label>
          )}
          action={t("Usuń moduł", "Remove the module")}
          onConfirm={async () => {
            await request("DELETE", `/api/modules/${removing.id}${deleteData ? "?data=1" : ""}`);
            await changed();
          }}
          onClose={() => setRemoving(undefined)}
        />
      )}
    </div>
  );
}
