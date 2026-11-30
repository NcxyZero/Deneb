import { h, render } from "preact";
import type { MountPanel } from "../../../src/sdk.ts";
import { setLanguage } from "../../../web/ui/i18n.ts";
import { LeaderboardPanel } from "./panel.tsx";

export const mount: MountPanel<HTMLElement> = (root, context) => {
  setLanguage(context.language);
  render(h(LeaderboardPanel, { context }), root);
  return () => render(null, root);
};
