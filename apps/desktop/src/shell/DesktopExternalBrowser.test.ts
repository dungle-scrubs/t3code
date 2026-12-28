import * as Option from "effect/Option";
import { assert, describe, it } from "@effect/vitest";

import { resolveExternalBrowserLaunch, splitCommandTemplate } from "./DesktopExternalBrowser.ts";

const URL = "https://example.com/a?b=1&c=2";
const settings = (
  externalBrowser: "default" | "app" | "command",
  value = "",
): Parameters<typeof resolveExternalBrowserLaunch>[0] => ({
  externalBrowser,
  externalBrowserApp: externalBrowser === "app" ? value : "",
  externalBrowserCommand: externalBrowser === "command" ? value : "",
});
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

describe("resolveExternalBrowserLaunch", () => {
  it("leaves the default browser, and blank values, to the OS", () => {
    assert.deepStrictEqual(launch(settings("default")), Option.none());
    assert.deepStrictEqual(launch(settings("app", "  ")), Option.none());
    assert.deepStrictEqual(launch(settings("command", `"`)), Option.none());
  });

  it("opens a macOS app by name and runs an executable elsewhere", () => {
    assert.deepStrictEqual(
      launch(settings("app", "Zen")),
      Option.some({ file: "open", args: ["-a", "Zen", URL] }),
    );
    assert.deepStrictEqual(
      launch(settings("app", "zen-browser"), "linux"),
      Option.some({ file: "zen-browser", args: [URL] }),
    );
  });

  it("puts the link at {url} as one argument, or after the command without one", () => {
    assert.deepStrictEqual(
      launch(settings("command", "bt launch -- {url}")),
      Option.some({ file: "bt", args: ["launch", "--", URL] }),
    );
    const odd = "https://example.com/?value=$&$1$$";
    assert.deepStrictEqual(
      resolveExternalBrowserLaunch(settings("command", "bt launch -- {url}"), odd, "darwin"),
      Option.some({ file: "bt", args: ["launch", "--", odd] }),
    );
    assert.deepStrictEqual(
      launch(settings("command", "my-browser")),
      Option.some({ file: "my-browser", args: [URL] }),
    );
  });
});
