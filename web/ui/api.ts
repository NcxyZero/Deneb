import { t } from "./i18n.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: Record<string, unknown>;

  constructor(status: number, body: Record<string, unknown>) {
    super(typeof body.error === "string" ? body.error : `HTTP ${status}`);
    this.status = status;
    this.code = typeof body.code === "string" ? body.code : "";
    this.body = body;
  }
}

// Not instanceof: the panel and every module have their own copy of this class, and a module gets the panel's errors
export function isApiError(error: unknown): error is ApiError {
  return error instanceof Error && typeof (error as Partial<ApiError>).status === "number" && typeof (error as Partial<ApiError>).code === "string";
}

export async function request<Answer>(method: string, path: string, body?: unknown): Promise<Answer> {
  const response = await fetch(path, {
    method,
    headers: { "X-Deneb-Panel": "1", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let answer: unknown;
  try {
    answer = await response.json();
  } catch {
    answer = {};
  }
  if (!response.ok) throw new ApiError(response.status, answer as Record<string, unknown>);
  return answer as Answer;
}

// what the server says in English, in Polish
const POLISH: Record<string, string> = {
  address_not_allowed: "Z tego adresu IP nie wolno używać panelu (DENEB_ALLOWED_IPS).",
  already_set_up: "Deneb ma już właściciela.",
  body_too_large: "To jest za duże.",
  busy: "Za dużo logowań naraz, spróbuj za chwilę.",
  host_exists: "Ten adres już jest na liście.",
  https_required: "Klucze i hasła przyjmuję tylko przez HTTPS.",
  id_taken: "Moduł o tym ID już istnieje.",
  internal: "Błąd po stronie serwera. Szczegóły są w jego logach.",
  invalid_environment: "Środowisko to od 1 do 32 małych liter, cyfr albo „-”.",
  invalid_host: "Wpisz adres IP (1.2.3.4) albo domenę (deneb.example.com), bez https:// i portu.",
  invalid_id: "ID to od 1 do 32 małych liter, cyfr albo „-”.",
  invalid_file: "Wybierz plik .zip.",
  invalid_name: "Nazwa musi mieć od 1 do 60 znaków (zakładka i tablica do 40).",
  last_tab: "Gra musi mieć przynajmniej jedną zakładkę.",
  module_not_enabled: "Ten moduł jest wyłączony w tej grze.",
  module_not_running: "Ten moduł nie działa. Szczegóły są na stronie Moduły.",
  name_taken: "Jest już klucz o tej nazwie. Nadaj każdemu inną, żeby było wiadomo, czyj klucz odbierasz.",
  no_servers: "Żaden działający serwer gry nie używa teraz tej zakładki.",
  other_file: "To nie jest ten plik, który został sprawdzony. Wybierz go jeszcze raz.",
  other_source: "Ten moduł zainstalowano z innego miejsca (z indexu albo z pliku). Najpierw go usuń, dane mogą zostać.",
  owner_only: "To może zrobić tylko właściciel.",
  private_address: "To nie jest publiczny adres, więc Let's Encrypt go nie sprawdzi.",
  reserved_name: "Ta nazwa jest zajęta, bo używa jej dziennik.",
  signed_out: "Sesja wygasła. Zaloguj się ponownie.",
  tab_exists: "Zakładka o tym ID już istnieje.",
  tab_in_use: "Działające serwery gry używają tej zakładki.",
  too_many_tabs: "Gra ma już maksymalną liczbę zakładek.",
  too_many_tries: "Za dużo błędnych prób. Poczekaj 15 minut.",
  unknown_game: "Nie ma takiej gry.",
  unknown_revision: "Tej wersji już nie ma.",
  unknown_tab: "Nie ma takiej zakładki.",
  weak_password: "Hasło musi mieć co najmniej 12 znaków.",
  wrong_code: "Kod startowy jest błędny.",
  wrong_login: "Błędne hasło albo klucz.",
  wrong_password: "Błędne hasło.",
};

export function describeError(error: unknown): string {
  if (isApiError(error)) return t(POLISH[error.code] ?? error.message, error.message);
  if (error instanceof TypeError) return t("Brak połączenia z serwerem Deneb.", "Deneb cannot be reached.");
  return error instanceof Error ? error.message : String(error);
}
