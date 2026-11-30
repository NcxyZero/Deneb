// The panel speaks Polish and English; both texts stand next to each other in the code: t("Zapisz", "Save")

export type Language = "pl" | "en";

let current: Language = "pl";

export function setLanguage(language: Language): void {
  current = language;
}

export function language(): Language {
  return current;
}

export function t(polish: string, english: string): string {
  return current === "pl" ? polish : english;
}

// count(3, ["zmiana", "zmiany", "zmian"], ["change", "changes"]) -> "3 zmiany"
export function count(value: number, polish: [string, string, string], english: [string, string]): string {
  if (current === "en") return `${formatNumber(value)} ${value === 1 ? english[0] : english[1]}`;
  const tens = value % 100;
  const ones = value % 10;
  const few = ones >= 2 && ones <= 4 && (tens < 12 || tens > 14);
  return `${formatNumber(value)} ${value === 1 ? polish[0] : few ? polish[1] : polish[2]}`;
}

export function formatNumber(value: number): string {
  if (Math.abs(value) >= 1e15) return value.toExponential(3);
  return new Intl.NumberFormat(current, { maximumFractionDigits: 3 }).format(value);
}

export function formatDate(milliseconds: number): string {
  return new Intl.DateTimeFormat(current, { dateStyle: "medium", timeStyle: "short" }).format(milliseconds);
}

// "3 min temu", "za 2 dni"
export function formatAgo(milliseconds: number): string {
  const seconds = Math.round((milliseconds - Date.now()) / 1000);
  const format = new Intl.RelativeTimeFormat(current, { numeric: "auto" });
  for (const [unit, size] of [["day", 86_400], ["hour", 3_600], ["minute", 60]] as const) {
    if (Math.abs(seconds) >= size) return format.format(Math.round(seconds / size), unit);
  }
  return t("przed chwilą", "just now");
}
