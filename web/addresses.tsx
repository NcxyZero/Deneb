import { useState } from "preact/hooks";
import type { AddressInfo } from "../src/api.ts";
import type { Toast } from "./main.tsx";
import { describeError, request } from "./ui/api.ts";
import { formatAgo, formatDate, t } from "./ui/i18n.ts";
import { ActionButton, ConfirmDialog, Field, usePolling } from "./ui/parts.tsx";

// The addresses Deneb answers on and their certificates

type Addresses = { mode: "tls" | "proxy"; port: number; addresses: AddressInfo[] };

function StatusBadge({ address }: { address: AddressInfo }) {
  switch (address.status) {
    case "active":
      return address.error === null
        ? <span class="badge good">{t("działa", "active")}</span>
        : <span class="badge warn">{t("działa, ale się nie odnawia", "active, but not renewing")}</span>;
    case "waiting":
      return <span class="badge">{t("czeka na certyfikat", "waiting for its certificate")}</span>;
    case "failing":
      return <span class="badge bad">{t("brak certyfikatu", "no certificate")}</span>;
    case "expired":
      return <span class="badge bad">{t("wygasł", "expired")}</span>;
  }
}

export function AddressesPage({ toast }: { toast: Toast }) {
  const [state, setState] = useState<Addresses>();
  const [host, setHost] = useState(/^[\d.]+$/.test(location.hostname) && location.hostname !== "127.0.0.1" ? location.hostname : "");
  const [own, setOwn] = useState(false);
  const [certificate, setCertificate] = useState("");
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const [removing, setRemoving] = useState<AddressInfo>();
  const onError = (message: string): void => toast(message, "bad");

  const load = async (): Promise<void> => {
    try {
      setState(await request("GET", "/api/addresses"));
    } catch (cause) {
      onError(describeError(cause));
    }
  };
  usePolling(load, 5, []);

  if (!state) return <p class="empty">{t("Wczytuję…", "Loading…")}</p>;
  const port = state.port === 443 ? "" : `:${state.port}`;
  if (state.mode === "proxy") {
    return (
      <div class="page">
        <header><h1>{t("Adresy i certyfikaty", "Addresses and certificates")}</h1></header>
        <p class="note">
          {t("Deneb działa za reverse proxy (DENEB_MODE=proxy), więc adres i certyfikat ustawiasz w proxy.",
            "Deneb runs behind a reverse proxy (DENEB_MODE=proxy), so the address and its certificate are set up there.")}
        </p>
      </div>
    );
  }
  return (
    <div class="page">
      <header>
        <div>
          <h1>{t("Adresy i certyfikaty", "Addresses and certificates")}</h1>
          <p>
            {t("Adres IP dostaje certyfikat Let's Encrypt na ok. 6 dni, domena na dłużej. Oba Deneb odnawia sam, bez restartu.",
              "An IP address gets a Let's Encrypt certificate for about 6 days, a domain for longer. Deneb renews both by itself, without a restart.")}
          </p>
        </div>
      </header>

      <section class="card">
        <h2>{t("Adresy", "Addresses")}</h2>
        {state.addresses.length === 0 ? (
          <p class="muted">
            {t("Nie ma jeszcze adresu, więc działa tylko certyfikat zastępczy (self-signed). Roblox takiego nie przyjmie.",
              "There is no address yet, so only the stand-in certificate (self-signed) is in use. Roblox does not accept it.")}
          </p>
        ) : (
          <div class="table-scroll">
            <table>
              <thead>
                <tr><th>{t("Adres", "Address")}</th><th>{t("Stan", "State")}</th><th>{t("Certyfikat", "Certificate")}</th><th /></tr>
              </thead>
              <tbody>
                {state.addresses.map((address) => (
                  <tr key={address.host}>
                    <td><code>https://{address.host.includes(":") ? `[${address.host}]` : address.host}{port}</code></td>
                    <td>
                      <StatusBadge address={address} />
                      {address.error !== null && (
                        <span class="details">
                          {address.error}{address.retryAt !== null && t(` (następna próba: ${formatDate(address.retryAt)})`, ` (next try: ${formatDate(address.retryAt)})`)}
                        </span>
                      )}
                    </td>
                    <td>
                      {address.certificate ? (
                        <>
                          {address.certificate.issuer}
                          <span class="details">
                            {t("ważny do ", "valid until ")}{formatDate(address.certificate.validTo)}
                            {address.renewAt !== null && t(`, odnowienie ${formatAgo(address.renewAt)}`, `, renews ${formatAgo(address.renewAt)}`)}
                            {address.source === "custom" && t(" (własny, sam się nie odnawia)", " (your own, not renewed automatically)")}
                          </span>
                        </>
                      ) : "–"}
                    </td>
                    <td class="actions">
                      {address.source === "acme" && (
                        <ActionButton
                          work={async () => {
                            await request("POST", `/api/addresses/${encodeURIComponent(address.host)}/renew`);
                            toast(t("Proszę Let's Encrypt o certyfikat…", "Asking Let's Encrypt for a certificate…"));
                            await load();
                          }}
                          onError={onError}
                        >
                          {address.certificate ? t("Odnów teraz", "Renew now") : t("Spróbuj teraz", "Try now")}
                        </ActionButton>
                      )}
                      <button type="button" class="danger" onClick={() => setRemoving(address)}>{t("Usuń", "Remove")}</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p class="muted">
          {t("Przejście z IP na domenę bez przerwy: dodaj domenę, poczekaj na certyfikat, zmień host w DenebConfig i opublikuj grę, a gdy zgaśnie ostatni stary serwer, usuń IP.",
            "To move from the IP address to a domain without a break: add the domain, wait for its certificate, change the host in DenebConfig and publish the game, and remove the IP address once the last old server is gone.")}
        </p>
      </section>

      <section class="card">
        <h2>{t("Dodaj adres", "Add an address")}</h2>
        <Field label={t("Adres IP albo domena", "IP address or domain")} hint={t("Domena musi już wskazywać na ten serwer (rekord A lub AAAA).", "A domain must already point to this server (an A or AAAA record).")}>
          <input class="mono" placeholder="1.2.3.4 / deneb.example.com" value={host} onInput={(event) => setHost(event.currentTarget.value)} />
        </Field>
        <label class="check">
          <input type="checkbox" checked={own} onChange={(event) => setOwn(event.currentTarget.checked)} />
          <span>{t("Mam własny certyfikat", "I have my own certificate")}</span>
        </label>
        {own ? (
          <>
            <Field label={t("Certyfikat z łańcuchem (PEM)", "Certificate with its chain (PEM)")}>
              <textarea rows={5} spellcheck={false} value={certificate} onInput={(event) => setCertificate(event.currentTarget.value)} />
            </Field>
            <Field label={t("Klucz prywatny (PEM, bez hasła)", "Private key (PEM, without a passphrase)")} hint={t("Zapisywany zaszyfrowany.", "Stored encrypted.")}>
              <textarea rows={5} spellcheck={false} autocomplete="off" value={key} onInput={(event) => setKey(event.currentTarget.value)} />
            </Field>
          </>
        ) : (
          <p class="note">
            {t("Let's Encrypt sprawdza adres na porcie 80, więc port 80 tego adresu musi docierać do portu HTTP Deneba. Dodając adres, akceptujesz ",
              "Let's Encrypt checks the address on port 80, so port 80 of this address must reach Deneb's HTTP port. By adding it you accept the ")}
            <a href="https://letsencrypt.org/repository/" target="_blank" rel="noreferrer">{t("umowę Let's Encrypt", "Let's Encrypt agreement")}</a>.
          </p>
        )}
        {error && <p class="problem" role="alert">{error}</p>}
        <div>
          <ActionButton
            kind="primary"
            disabled={host.trim() === "" || (own && (certificate.trim() === "" || key.trim() === ""))}
            work={async () => {
              setError("");
              await request("POST", "/api/addresses", own ? { host, certificate, key } : { host });
              setHost("");
              setCertificate("");
              setKey("");
              await load();
            }}
            onError={setError}
          >
            {t("Dodaj adres", "Add the address")}
          </ActionButton>
        </div>
      </section>

      {removing && (
        <ConfirmDialog
          title={t(`Usunąć adres ${removing.host}?`, `Remove ${removing.host}?`)}
          text={t("Gry, które go jeszcze używają, stracą połączenie: Roblox odrzuci certyfikat innego adresu.",
            "Games that still use it lose their connection: Roblox refuses another address's certificate.")}
          action={t("Usuń adres", "Remove the address")}
          onConfirm={async () => {
            await request("DELETE", `/api/addresses/${encodeURIComponent(removing.host)}`);
            await load();
          }}
          onClose={() => setRemoving(undefined)}
        />
      )}
    </div>
  );
}
