import type { Row } from "./rows.ts";

// What the panel half and the server half send each other

export const TAB_COLORS = ["none", "blue", "green", "amber", "red", "violet"] as const;
export type TabColor = (typeof TAB_COLORS)[number];

export type ReportedProblem = { key: string; message: string };

export type Tab = {
  id: string; // also the environment whose game servers use it
  name: string;
  color: TabColor;
  revision: number; // the newest saved one (0: never saved)
  savedAt: number | null;
  savedBy: string | null;
  liveRevision: number | null; // the published one (null: never published, the game uses its own values)
  liveAt: number | null;
  liveBy: string | null;
  servers: { total: number; current: number }; // live servers, and those that have the published version already
  problems: ReportedProblem[]; // rows the game servers could not use
};

export type TabContent = { tab: Tab; rows: Row[]; liveRows: Row[] };
export type SaveRequest = { base: number; rows: Row[]; note: string; publish: boolean };
// the body of a 409 "conflict": somebody saved in between
export type SaveConflict = { tab: Tab; baseRows: Row[]; rows: Row[] };
export type Revision = { revision: number; at: number; by: string; note: string; changes: number; publishedAt: number | null };
export type Defaults = { waiting: boolean; at: number | null; rows: Row[] };
