import { h, render } from "preact";
import type { MountPanel } from "../../../src/sdk.ts";
import { setLanguage } from "../../../web/ui/i18n.ts";
import { ConfigsPanel } from "./panel.tsx";

export const mount: MountPanel<HTMLElement> = (root, context) => {
  setLanguage(context.language);
  render(h(ConfigsPanel, { context }), root);
  return () => render(null, root);
};
