import { count, t } from "../../../web/ui/i18n.ts";
import type { RowType } from "../shared/rows.ts";
import type { Column, DraftProblem } from "./draft.ts";

export function columnName(column: Column): string {
  switch (column) {
    case "key": return t("Klucz", "Key");
    case "type": return t("Typ", "Type");
    case "value": return t("Wartość", "Value");
    case "client": return t("Klient", "Client");
    case "comment": return t("Komentarz", "Comment");
  }
}

export function typeName(type: RowType | ""): string {
  switch (type) {
    case "": return "auto";
    case "number": return t("liczba", "number");
    case "string": return t("tekst", "text");
    case "boolean": return t("tak/nie", "true/false");
    case "color": return t("kolor", "color");
    case "vector3": return "Vector3";
    case "enum": return "Enum";
    case "json": return t("lista/tabela", "list/table");
  }
}

export function describeProblem(problem: DraftProblem["problem"] | "rows" | "size"): string {
  switch (problem) {
    case "key_empty": return t("Brakuje klucza.", "The key is missing.");
    case "key_invalid": return t("Klucz to części rozdzielone kropkami, np. economy.sellMultiplier, do 200 znaków.", "A key is parts with dots between them, such as economy.sellMultiplier, up to 200 characters.");
    case "key_twice": return t("Ten klucz już jest w tej zakładce.", "This key is already in this tab.");
    case "key_inside": return t("Początek tego klucza jest już osobnym wierszem, a nie może być naraz wartością i tabelą.", "The start of this key is a row of its own, which cannot be a value and a table at once.");
    case "value_missing": return t("Brakuje wartości.", "The value is missing.");
    case "number": return t("To nie jest liczba. Ułamki pisz z kropką: 1.5", "This is not a number. Write decimals with a dot: 1.5");
    case "boolean": return t("Wpisz true albo false.", "Enter true or false.");
    case "color": return t("Wpisz kolor jako #rrggbb, np. #ff8800.", "Enter a color as #rrggbb, such as #ff8800.");
    case "vector3": return t("Wpisz trzy liczby, np. 0, 5, 1.5", "Enter three numbers, such as 0, 5, 1.5");
    case "enum": return t("Wpisz pełną nazwę, np. Enum.KeyCode.F", "Enter the full name, such as Enum.KeyCode.F");
    case "json": return t('Wpisz listę lub obiekt JSON, np. [1, 2] albo {"a": 1}', 'Enter a JSON list or object, such as [1, 2] or {"a": 1}');
    case "too_long": return t("Ta wartość jest za długa (do 50 000 znaków).", "This value is too long (up to 50,000 characters).");
    case "comment": return t("Komentarz może mieć do 500 znaków.", "A comment can have up to 500 characters.");
    case "rows": return t("Zakładka może mieć do 5000 wierszy.", "A tab can have up to 5,000 rows.");
    case "size": return t("Zakładka jest za duża: razem do 800 KB.", "The tab is too large: 800 KB together at most.");
  }
}

export function countChanges(value: number): string {
  return count(value, ["zmiana", "zmiany", "zmian"], ["change", "changes"]);
}

export function countRows(value: number): string {
  return count(value, ["wiersz", "wiersze", "wierszy"], ["row", "rows"]);
}
