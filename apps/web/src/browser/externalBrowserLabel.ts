import type { ClientSettings, ExternalBrowser } from "@t3tools/contracts/settings";
import { msg } from "gt-react";

import { isElectron } from "~/env";
import type { MessageResolver } from "~/i18n/messages";

type ExternalBrowserSettings = Pick<
  ClientSettings,
  "externalBrowsers" | "defaultExternalBrowserId"
>;

function defaultBrowser(settings: ExternalBrowserSettings) {
  if (!isElectron || !settings.defaultExternalBrowserId) return undefined;
  return settings.externalBrowsers.find(({ id }) => id === settings.defaultExternalBrowserId);
}

export function externalBrowserDisplayName(entry: ExternalBrowser, m: MessageResolver) {
  return entry.name.trim() || m(msg("Unnamed browser"));
}

export function externalBrowserName(settings: ExternalBrowserSettings, m: MessageResolver): string {
  const entry = defaultBrowser(settings);
  return entry ? externalBrowserDisplayName(entry, m) : m(msg("Default system browser"));
}

function openLabel(entry: ExternalBrowser, m: MessageResolver) {
  const browser = externalBrowserDisplayName(entry, m);
  return m(msg`Open in ${{ browser }}`);
}

export function openInExternalBrowserLabel(
  settings: ExternalBrowserSettings,
  m: MessageResolver,
): string {
  if (!isElectron) return m(msg("Open in new tab"));
  const entry = defaultBrowser(settings);
  return entry ? openLabel(entry, m) : m(msg("Open in default browser"));
}

export function externalBrowserMenuTargets(
  settings: ExternalBrowserSettings,
  m: MessageResolver,
): ReadonlyArray<{ browserId: string; label: string }> {
  if (!isElectron) return [];
  const selected = defaultBrowser(settings);
  const targets = settings.externalBrowsers
    .filter((entry) => entry.id !== "" && entry.id !== selected?.id && entry.value.trim() !== "")
    .map((entry) => ({ browserId: entry.id, label: openLabel(entry, m) }));
  if (selected) targets.push({ browserId: "", label: m(msg("Open in default system browser")) });
  return targets;
}
