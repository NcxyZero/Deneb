import type { MountPanel } from "../deneb.d.ts";

type Message = { id: number; environment: string; text: string; seconds: number; sentBy: string; sentAt: number };
type Answer = { environments: string[]; messages: Message[] };

// a new element with its attributes and children (texts are never read as HTML)
function element<Name extends keyof HTMLElementTagNameMap>(
  name: Name, properties: Partial<HTMLElementTagNameMap[Name]>, ...children: (Node | string)[]
): HTMLElementTagNameMap[Name] {
  const created = Object.assign(document.createElement(name), properties);
  created.append(...children);
  return created;
}

export const mount: MountPanel<HTMLElement> = (root, context) => {
  const t = (polish: string, english: string): string => (context.language === "pl" ? polish : english);

  const environments = element("datalist", { id: "announcement-environments" });
  const environment = element("input", { value: "production", required: true, maxLength: 32 });
  environment.setAttribute("list", environments.id);
  const seconds = element("input", { type: "number", value: "10", min: "1", max: "60", required: true });
  const text = element("input", { maxLength: 300, required: true });
  const button = element("button", { type: "submit", className: "primary" }, t("Wyślij do serwerów", "Send to the servers"));
  const form = element("form", { className: "card" },
    element("label", { className: "field" }, element("span", {}, t("Treść", "Message")), text),
    element("label", { className: "field" }, element("span", {}, t("Środowisko", "Environment")), environment),
    element("label", { className: "field" }, element("span", {}, t("Ile sekund widać", "Seconds it is shown")), seconds),
    environments,
    element("div", {}, button));
  const rows = element("tbody", {});
  const empty = element("p", { className: "muted" }, t("Nic jeszcze nie wysłano.", "Nothing was sent yet."));

  root.append(element("div", { className: "page" },
    element("header", {}, element("h1", {}, t("Komunikaty", "Announcements"))),
    form,
    element("section", { className: "card" },
      element("h2", {}, t("Wysłane", "Sent")),
      empty,
      element("div", { className: "table-scroll" }, element("table", {}, rows)))));

  const load = async (): Promise<void> => {
    try {
      const answer = await context.api<Answer>("GET", "messages");
      environments.replaceChildren(...answer.environments.map((value) => element("option", { value })));
      empty.hidden = answer.messages.length > 0;
      rows.replaceChildren(...answer.messages.map((message) => element("tr", {},
        element("td", {}, new Date(message.sentAt).toLocaleString(context.language)),
        element("td", {}, message.environment),
        element("td", {}, message.text),
        element("td", {}, element("small", {}, message.sentBy)))));
    } catch (error) {
      context.toast((error as Error).message, "bad");
    }
  };

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    button.disabled = true;
    void (async () => {
      try {
        const body = { environment: environment.value.trim(), text: text.value, seconds: Number(seconds.value) };
        const { servers } = await context.api<{ servers: number }>("POST", "messages", body);
        text.value = "";
        context.toast(t(`Wysłano. Działające serwery tego środowiska: ${servers}`, `Sent. Live servers of this environment: ${servers}`));
        await load();
      } catch (error) {
        context.toast((error as Error).message, "bad");
      } finally {
        button.disabled = false;
      }
    })();
  });

  void load();
  const timer = setInterval(() => void load(), 15_000);
  return () => clearInterval(timer);
};
