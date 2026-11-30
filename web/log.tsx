import { useEffect, useState } from "preact/hooks";
import { describeError, request } from "./ui/api.ts";
import { formatDate, t } from "./ui/i18n.ts";
import { ActionButton } from "./ui/parts.tsx";

// Who changed what

type Entry = { id: number; at: number; person: string; action: string; details: unknown };

const PAGE = 50;

function describeDetails(details: unknown): string {
  if (typeof details !== "object" || details === null) return details === null ? "" : String(details);
  return Object.entries(details)
    .filter(([, value]) => value !== null && value !== "" && !(Array.isArray(value) && value.length === 0))
    .map(([name, value]) => `${name}: ${typeof value === "object" ? JSON.stringify(value) : String(value)}`)
    .join(" · ");
}

export function LogTable({ path }: { path: string }) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [more, setMore] = useState(true);
  const [error, setError] = useState("");
  const load = async (): Promise<void> => {
    const last = entries.at(-1)?.id;
    const answer = await request<{ entries: Entry[] }>("GET", last === undefined ? path : `${path}?before=${last}`);
    setEntries([...entries, ...answer.entries]);
    setMore(answer.entries.length === PAGE);
  };
  useEffect(() => {
    load().catch((cause: unknown) => setError(describeError(cause)));
  }, []);

  return (
    <>
      {error && <p class="problem" role="alert">{error}</p>}
      <div class="table-scroll">
        <table>
          <thead>
            <tr><th>{t("Kiedy", "When")}</th><th>{t("Kto", "Who")}</th><th>{t("Co", "What")}</th><th>{t("Szczegóły", "Details")}</th></tr>
          </thead>
          <tbody>
            {entries.map((entry) => (
              <tr key={entry.id}>
                <td>{formatDate(entry.at)}</td>
                <td>{entry.person}</td>
                <td>{entry.action}</td>
                <td><span class="details">{describeDetails(entry.details)}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {entries.length === 0 && !more && <p class="empty">{t("Jeszcze nic tu nie ma.", "There is nothing here yet.")}</p>}
      {entries.length > 0 && more && (
        <div><ActionButton work={load} onError={setError}>{t("Pokaż starsze", "Show older")}</ActionButton></div>
      )}
    </>
  );
}

export function LogPage({ title, path }: { title: string; path: string }) {
  return (
    <div class="page">
      <header>
        <div>
          <h1>{t("Dziennik", "Log")}: {title}</h1>
          <p>{t("Kto i co zmienił w tej grze (ostatni rok).", "Who changed what in this game (the last year).")}</p>
        </div>
      </header>
      <section class="card"><LogTable path={path} /></section>
    </div>
  );
}
