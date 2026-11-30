// What the panel half and the server half send each other

export type Direction = "desc" | "asc"; // which score is better: the higher or the lower one (times)
export type Keep = "latest" | "best"; // a player's newest score, or their best one ever

export type Board = {
  environment: string;
  id: string;
  name: string;
  direction: Direction;
  keep: Keep;
  players: number;
};

export type Entry = {
  position: number | null; // null: hidden
  userId: number;
  score: number;
  name: string | null; // null: this player never joined since the names are kept
  displayName: string | null;
  updatedAt: number;
};

export type HiddenPlayer = { userId: number; name: string | null; by: string; at: number };
export type BoardContent = { board: Board; entries: Entry[]; more: boolean };
