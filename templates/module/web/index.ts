import type { MountPanel } from "../deneb.d.ts";

// The panel half: draws the module's page into `root`. The panel's classes (page, card, row, primary, muted, problem,
// badge, ...) can be used; docs/MODULES.md lists them. Only relative imports with their file ending work here.

type Player = { environment: string; userId: number; amount: number };

export const mount: MountPanel<HTMLElement> = (root, context) => {
  const page = document.createElement("div");
  page.className = "page";
  const title = document.createElement("h1");
  title.textContent = "__ID__";
  const card = document.createElement("section");
  card.className = "card";
  page.append(title, card);
  root.append(page);

  const load = async (): Promise<void> => {
    try {
      const { players } = await context.api<{ players: Player[] }>("GET", "top");
      // (textContent, never innerHTML with data: it may hold anything)
      card.replaceChildren(...players.map((player) => {
        const line = document.createElement("p");
        line.textContent = `${player.environment}: ${player.userId} – ${player.amount}`;
        return line;
      }));
      if (players.length === 0) card.textContent = context.language === "pl" ? "Jeszcze nic tu nie ma." : "There is nothing here yet.";
    } catch (error) {
      context.toast((error as Error).message, "bad");
    }
  };
  void load();
  const timer = setInterval(() => void load(), 10_000);

  return () => clearInterval(timer);
};
