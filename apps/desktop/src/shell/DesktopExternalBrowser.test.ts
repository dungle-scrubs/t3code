import * as Option from "effect/Option";
import { assert, describe, it } from "@effect/vitest";

import {
  resolveExternalBrowserLaunch,
  selectExternalBrowser,
  splitCommandTemplate,
} from "./DesktopExternalBrowser.ts";

const URL = "https://example.com/a?b=1&c=2";
const browser = (kind: "app" | "command", value: string) => ({ kind, value });
const launch = (input: Parameters<typeof resolveExternalBrowserLaunch>[0], platform = "darwin") =>
  resolveExternalBrowserLaunch(input, URL, platform as NodeJS.Platform);

describe("splitCommandTemplate", () => {
  it("splits on whitespace and keeps quoted words whole", () => {
    assert.deepStrictEqual(
      splitCommandTemplate(`bt launch --profile 'my profile' -- "{url}" a\\ b ""`),
      ["bt", "launch", "--profile", "my profile", "--", "{url}", "a b", ""],
    );
  });

  it("keeps backslashes in Windows paths", () => {
    assert.deepStrictEqual(
      splitCommandTemplate(`"C:\\Program Files\\Chrome\\chrome.exe" --new-window`),
      ["C:\\Program Files\\Chrome\\chrome.exe", "--new-window"],
    );
  });

  it("rejects an unterminated quote", () => {
    assert.isNull(splitCommandTemplate(`bt "launch`));
  });
});

describe("selectExternalBrowser", () => {
  const zen = { id: "zen", name: "Zen", ...browser("app", "Zen") };
  const work = { id: "work", name: "Work", ...browser("command", "chrome {url}") };
  const settings = { externalBrowsers: [zen, work], defaultExternalBrowserId: zen.id };
  it("uses the saved default only when no choice was supplied", () => {
    assert.strictEqual(selectExternalBrowser(settings, undefined), zen);
    assert.strictEqual(selectExternalBrowser(settings, work.id), work);
    assert.isNull(selectExternalBrowser(settings, ""));
    assert.isNull(selectExternalBrowser(settings, "removed"));
    assert.isNull(
      selectExternalBrowser({ ...settings, defaultExternalBrowserId: "removed" }, undefined),
    );
  });
});

describe("resolveExternalBrowserLaunch", () => {
  it("leaves blank or invalid values to the OS", () => {
    assert.deepStrictEqual(launch(browser("command", " ")), Option.none());
    assert.deepStrictEqual(launch(browser("app", "  ")), Option.none());
    assert.deepStrictEqual(launch(browser("command", `"`)), Option.none());
  });

  it("opens a macOS app by name and runs an executable elsewhere", () => {
    assert.deepStrictEqual(
      launch(browser("app", "Zen")),
      Option.some({ file: "open", args: ["-a", "Zen", URL] }),
    );
    assert.deepStrictEqual(
      launch(browser("app", "zen-browser"), "linux"),
      Option.some({ file: "zen-browser", args: [URL] }),
    );
  });

  it("puts the link at {url} as one argument, or after the command without one", () => {
    assert.deepStrictEqual(
      launch(browser("command", "bt launch -- {url}")),
      Option.some({ file: "bt", args: ["launch", "--", URL] }),
    );
    const odd = "https://example.com/?value=$&$1$$";
    assert.deepStrictEqual(
      resolveExternalBrowserLaunch(browser("command", "bt launch -- {url}"), odd, "darwin"),
      Option.some({ file: "bt", args: ["launch", "--", odd] }),
    );
    assert.deepStrictEqual(
      launch(browser("command", "my-browser")),
      Option.some({ file: "my-browser", args: [URL] }),
    );
  });
});
