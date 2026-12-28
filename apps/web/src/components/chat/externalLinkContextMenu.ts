import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { type M, getMessages, msg } from "gt-react";

import {
  externalBrowserMenuTargets,
  openInExternalBrowserLabel,
} from "~/browser/externalBrowserLabel";
import { getClientSettings } from "~/hooks/useSettings";

type BrowserAction = `open-in-browser:${string}`;
type ExternalLinkContextMenuAction =
  | BrowserAction
  | "open-in-preview"
  | "open-external"
  | "copy-link"
  | "link-to-thread"
  | "unlink-from-thread";

type ExternalLinkContextMenuFailureOperation =
  | "show-link-context-menu"
  | "open-link-in-preview"
  | "open-link-external"
  | "copy-link"
  | "link-pull-request-to-thread"
  | "unlink-pull-request-from-thread";

const FAILURE_OPERATION_BY_ACTION = {
  "open-in-preview": "open-link-in-preview",
  "open-external": "open-link-external",
  "copy-link": "copy-link",
  "link-to-thread": "link-pull-request-to-thread",
  "unlink-from-thread": "unlink-pull-request-from-thread",
} as const satisfies Record<
  Exclude<ExternalLinkContextMenuAction, BrowserAction>,
  ExternalLinkContextMenuFailureOperation
>;

function externalLinkContextMenuItems(
  options: {
    readonly canOpenInPreview: boolean;
    readonly threadLinkAction?: "link-to-thread" | "unlink-from-thread" | undefined;
  },
  m: M,
): readonly ContextMenuItem<ExternalLinkContextMenuAction>[] {
  const settings = getClientSettings();
  const items: ContextMenuItem<ExternalLinkContextMenuAction>[] = [
    ...(options.canOpenInPreview
      ? [{ id: "open-in-preview" as const, label: m(msg("Open in integrated browser")) }]
      : []),
    { id: "open-external", label: openInExternalBrowserLabel(settings, m) },
    ...externalBrowserMenuTargets(settings, m).map(({ browserId, label }) => ({
      id: `open-in-browser:${browserId}` as const,
      label,
    })),
    { id: "copy-link", label: m(msg("Copy Link")) },
  ];
  if (options.threadLinkAction === undefined) return items;
  return [
    {
      id: options.threadLinkAction,
      label:
        options.threadLinkAction === "link-to-thread"
          ? m(msg("Link to thread"))
          : m(msg("Unlink from thread")),
    },
    ...items,
  ];
}

interface ShowExternalLinkContextMenuOptions {
  readonly href: string;
  readonly position: { readonly x: number; readonly y: number };
  readonly canOpenInPreview?: boolean;
  readonly threadLinkAction?: "link-to-thread" | "unlink-from-thread" | undefined;
  readonly showContextMenu: (
    items: readonly ContextMenuItem<ExternalLinkContextMenuAction>[],
    position: { readonly x: number; readonly y: number },
  ) => Promise<ExternalLinkContextMenuAction | null>;
  readonly openInPreview: (href: string) => Promise<void>;
  readonly openExternal: (href: string) => Promise<void>;
  readonly openExternalIn: (href: string, browserId: string) => Promise<void>;
  readonly copyLink: (href: string) => Promise<unknown>;
  readonly updateThreadLink?: (href: string, linked: boolean) => Promise<void>;
  readonly reportFailure: (
    operation: ExternalLinkContextMenuFailureOperation,
    cause: unknown,
  ) => void;
}

function resolveExternalWebLink(href: string | null | undefined): URL | null {
  if (!href) return null;
  try {
    const url = new URL(href.startsWith("//") ? `https:${href}` : href);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url;
  } catch {
    return null;
  }
}

export function resolveExternalWebLinkHref(href: string | null | undefined): string | null {
  return resolveExternalWebLink(href)?.href ?? null;
}

export function resolveExternalWebLinkHost(href: string | undefined): string | null {
  return resolveExternalWebLink(href)?.hostname || null;
}

function isBrowserAction(action: ExternalLinkContextMenuAction): action is BrowserAction {
  return action.startsWith("open-in-browser:");
}

export async function showExternalLinkContextMenu({
  href,
  position,
  canOpenInPreview = true,
  threadLinkAction,
  showContextMenu,
  openInPreview,
  openExternal,
  openExternalIn,
  copyLink,
  updateThreadLink,
  reportFailure,
}: ShowExternalLinkContextMenuOptions): Promise<void> {
  const m = await getMessages();
  let action: ExternalLinkContextMenuAction | null;
  try {
    action = await showContextMenu(
      externalLinkContextMenuItems({ canOpenInPreview, threadLinkAction }, m),
      position,
    );
  } catch (cause) {
    reportFailure("show-link-context-menu", cause);
    return;
  }

  if (action === null) return;
  if (isBrowserAction(action)) {
    try {
      await openExternalIn(href, action.slice("open-in-browser:".length));
    } catch (cause) {
      reportFailure("open-link-external", cause);
    }
    return;
  }

  try {
    if (action === "open-in-preview") {
      await openInPreview(href);
    } else if (action === "open-external") {
      await openExternal(href);
    } else if (action === "copy-link") {
      await copyLink(href);
    } else if (action === "link-to-thread" || action === "unlink-from-thread") {
      await updateThreadLink?.(href, action === "link-to-thread");
    }
  } catch (cause) {
    reportFailure(FAILURE_OPERATION_BY_ACTION[action], cause);
  }
}
