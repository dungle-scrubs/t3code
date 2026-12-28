import { describe, expect, it, vi } from "vite-plus/test";

import { resolveExternalWebLinkHref } from "./externalLinkContextMenu";

describe("external chat link context menu", () => {
  it.each([
    [
      "https://example.com/docs?topic=security#links",
      "https://example.com/docs?topic=security#links",
    ],
  ])("resolves the safe external web-link href for %s as %s", (href, expected) => {
    expect(resolveExternalWebLinkHref(href)).toBe(expected);
  });

  it.each([
    "javascript:alert(document.domain)",
    " \nJaVaScRiPt:alert(document.domain)",
    "/relative/path",
  ])("rejects unsafe external web-link href %s", (href) => {
    expect(resolveExternalWebLinkHref(href)).toBeNull();
  });

  it("offers configured alternatives and sends the chosen browser ID with the link", async () => {
    vi.resetModules();
    vi.stubGlobal("window", { desktopBridge: {} });
    try {
      await import("~/env");
    } finally {
      vi.unstubAllGlobals();
    }
    const { showExternalLinkContextMenu } = await import("./externalLinkContextMenu");
    const {
      __setClientSettingsForTests,
      getClientSettings,
      __resetClientSettingsPersistenceForTests,
    } = await import("~/hooks/useSettings");
    __setClientSettingsForTests({
      ...getClientSettings(),
      externalBrowsers: [
        { id: "zen", name: " Zen ", kind: "app", value: "Zen" },
        { id: "empty", name: "Empty", kind: "app", value: "  " },
        { id: "work", name: "Work", kind: "command", value: "chrome {url}" },
        { id: "other", name: " ", kind: "app", value: "Firefox" },
      ],
      defaultExternalBrowserId: "zen",
    });
    const href = "https://example.com/";
    const openExternalIn = vi.fn(async () => {});
    const showContextMenu = vi.fn(async () => "open-in-browser:work" as const);
    const position = { x: 10, y: 20 };
    try {
      await showExternalLinkContextMenu({
        href,
        position,
        showContextMenu,
        openExternalIn,
        openInPreview: vi.fn(),
        openExternal: vi.fn(),
        copyLink: vi.fn(),
        reportFailure: vi.fn(),
      });
    } finally {
      __resetClientSettingsPersistenceForTests();
      vi.resetModules();
    }
    expect(showContextMenu).toHaveBeenCalledWith(
      [
        { id: "open-in-preview", label: "Open in integrated browser" },
        { id: "open-external", label: "Open in Zen" },
        { id: "open-in-browser:work", label: "Open in Work" },
        { id: "open-in-browser:other", label: "Open in Unnamed browser" },
        { id: "open-in-browser:", label: "Open in default system browser" },
        { id: "copy-link", label: "Copy Link" },
      ],
      position,
    );
    expect(openExternalIn).toHaveBeenCalledWith(href, "work");
  });
});
