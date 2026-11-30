import { useEffect, useState } from "preact/hooks";
import type { Toast } from "./main.tsx";
import { LogTable } from "./log.tsx";
import { describeError, request } from "./ui/api.ts";
import { t } from "./ui/i18n.ts";
import { ActionButton, Field } from "./ui/parts.tsx";

// Becoming the owner (the first visit), signing in, and the owner's account

export function Gate({ setup, onDone }: { setup: boolean; onDone: () => Promise<void> }) {
  const [code, setCode] = useState("");
  const [secret, setSecret] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (event: Event): Promise<void> => {
    event.preventDefault();
    if (setup && secret !== again) {
      setError(t("Hasła się różnią.", "The passwords differ."));
      return;
    }
    setBusy(true);
    setError("");
    try {
      if (setup) await request("POST", "/api/setup", { code, password: secret });
      else await request("POST", "/api/login", { secret });
      await onDone();
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="gate">
      <form onSubmit={submit}>
        <div class="brand"><img src="/icon.svg" alt="" />Deneb</div>
        {setup && (
          <>
            <p>
              {t("Pierwsze uruchomienie: zostań właścicielem. Kod startowy Deneb wypisał na serwerze, w konsoli albo w logach.",
                "First start: become the owner. Deneb printed the setup code on the server, in its console or log.")}
            </p>
            <Field label={t("Kod startowy", "Setup code")}>
              <input class="mono" required autocomplete="off" value={code} onInput={(event) => setCode(event.currentTarget.value)} />
            </Field>
          </>
        )}
        <Field
          label={setup ? t("Nowe hasło właściciela", "New owner's password") : t("Twój klucz do gry albo hasło właściciela", "Your key to a game, or the owner's password")}
          hint={setup ? t("Co najmniej 12 znaków.", "At least 12 characters.") : undefined}
        >
          <input
            type="password"
            required
            minLength={setup ? 12 : undefined}
            autocomplete={setup ? "new-password" : "current-password"}
            value={secret}
            onInput={(event) => setSecret(event.currentTarget.value)}
          />
        </Field>
        {setup && (
          <Field label={t("Powtórz hasło", "Repeat the password")}>
            <input type="password" required autocomplete="new-password" value={again} onInput={(event) => setAgain(event.currentTarget.value)} />
          </Field>
        )}
        {error && <p class="problem" role="alert">{error}</p>}
        <button type="submit" class="primary" disabled={busy} aria-busy={busy}>
          {setup ? t("Ustaw hasło i wejdź", "Set the password and enter") : t("Zaloguj", "Sign in")}
        </button>
      </form>
    </div>
  );
}

// where the panel can be used from (set on the server, so that nobody locks themselves out with a click)
function AllowedIps() {
  const [state, setState] = useState<{ enabled: boolean; allowed: string[]; yours: string }>();
  const [error, setError] = useState("");
  useEffect(() => {
    request<{ enabled: boolean; allowed: string[]; yours: string }>("GET", "/api/allowed-ips").then(setState, (cause: unknown) => setError(describeError(cause)));
  }, []);
  return (
    <section class="card">
      <div class="row spread">
        <h2>{t("Dostęp tylko z wybranych adresów IP", "Access from chosen IP addresses only")}</h2>
        {state && (state.enabled
          ? <span class="badge good">{t("włączone", "on")}</span>
          : <span class="badge">{t("wyłączone", "off")}</span>)}
      </div>
      {error && <p class="problem" role="alert">{error}</p>}
      {state && (
        <>
          <p>{t("Twój adres teraz: ", "Your address now: ")}<code>{state.yours}</code></p>
          {state.allowed.length > 0 && (
            <p>{state.enabled ? t("Dozwolone: ", "Allowed: ") : t("Na liście (teraz nieużywanej): ", "On the list (not in use now): ")}<code>{state.allowed.join(", ")}</code></p>
          )}
          <p class="muted">
            {t("Włączasz to w ustawieniach na serwerze (.env albo /etc/deneb/deneb.env), potem uruchom Deneba ponownie: ",
              "This is set on the server (.env or /etc/deneb/deneb.env); then restart Deneb: ")}
            <code>DENEB_ONLY_ALLOWED_IPS=1</code>, <code>DENEB_ALLOWED_IPS={state.yours}</code>
            {t(". Dotyczy panelu i AI. Serwery gry działają zawsze, bo chroni je klucz.", ". It is for the panel and AI agents. Game servers always work: their key protects them.")}
          </p>
        </>
      )}
    </section>
  );
}

export function AccountPage({ toast }: { toast: Toast }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [error, setError] = useState("");
  return (
    <div class="page">
      <header><h1>{t("Konto właściciela", "Owner's account")}</h1></header>
      <section class="card">
        <h2>{t("Zmień hasło", "Change the password")}</h2>
        <Field label={t("Obecne hasło", "Current password")}>
          <input type="password" autocomplete="current-password" value={current} onInput={(event) => setCurrent(event.currentTarget.value)} />
        </Field>
        <Field
          label={t("Nowe hasło", "New password")}
          hint={t("Co najmniej 12 znaków. Inne sesje właściciela zostaną wylogowane.", "At least 12 characters. The owner's other sessions are signed out.")}
        >
          <input type="password" autocomplete="new-password" value={next} onInput={(event) => setNext(event.currentTarget.value)} />
        </Field>
        {error && <p class="problem" role="alert">{error}</p>}
        <div>
          <ActionButton
            kind="primary"
            disabled={current === "" || next.length < 12}
            work={async () => {
              setError("");
              await request("POST", "/api/password", { current, next });
              setCurrent("");
              setNext("");
              toast(t("Hasło zmienione.", "The password was changed."));
            }}
            onError={setError}
          >
            {t("Zmień hasło", "Change the password")}
          </ActionButton>
        </div>
      </section>
      <AllowedIps />
      <section class="card">
        <h2>{t("Dziennik serwera", "Server log")}</h2>
        <LogTable path="/api/audit" />
      </section>
    </div>
  );
}
