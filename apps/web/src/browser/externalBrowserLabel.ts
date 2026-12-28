import type { ClientSettings } from "@t3tools/contracts/settings";
import { msg } from "gt-react";

import { isElectron } from "~/env";
import type { MessageResolver } from "~/i18n/messages";

type ExternalBrowserSettings = Pick<ClientSettings, "externalBrowser" | "externalBrowserApp">;

/** "Zen" for "Zen", "/Applications/Zen.app" or "/usr/bin/zen". */
function appDisplayName(app: string): string {
  return (app.trim().split(/[\\/]/).pop() ?? "").replace(/\.(app|exe)$/i, "");
}

/** The browser the desktop app hands links to; elsewhere links open in the OS default browser. */
export function externalBrowserName(settings: ExternalBrowserSettings, m: MessageResolver): string {
  if (isElectron && settings.externalBrowser === "app") {
    const name = appDisplayName(settings.externalBrowserApp);
    if (name !== "") return name;
  }
  if (isElectron && settings.externalBrowser === "command") return m(msg("External browser"));
  return m(msg("Default system browser"));
}

export function openInExternalBrowserLabel(
  settings: ExternalBrowserSettings,
  m: MessageResolver,
): string {
  if (isElectron && settings.externalBrowser === "app") {
    const browser = appDisplayName(settings.externalBrowserApp);
    if (browser !== "") return m(msg`Open in ${{ browser }}`);
  }
  if (isElectron && settings.externalBrowser === "command") {
    return m(msg("Open in external browser"));
  }
  // The web app can only open a tab in the browser it runs in.
  return isElectron ? m(msg("Open in default browser")) : m(msg("Open in new tab"));
}
