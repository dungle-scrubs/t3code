import type { ClientSettings } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";

export interface ExternalBrowserLaunch {
  readonly file: string;
  readonly args: ReadonlyArray<string>;
}

const URL_PLACEHOLDER = "{url}";

// A launcher such as `open -a` or `bt launch` exits once the browser has the link; a command that
// stays running past this has started the browser itself.
const LAUNCH_EXIT_TIMEOUT = Duration.seconds(15);

/**
 * Splits a command template into argv, honouring quotes. A backslash escapes only a quote or a
 * space, so Windows paths keep theirs. Null when a quote is left open.
 */
export function splitCommandTemplate(template: string): ReadonlyArray<string> | null {
  const args: string[] = [];
  let current = "";
  let inArg = false;
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < template.length; index += 1) {
    const char = template.charAt(index);
    if (quote === "'") {
      if (char === "'") quote = null;
      else current += char;
    } else if (
      char === "\\" &&
      (quote === null || quote === '"') &&
      /["'\s]/.test(template.charAt(index + 1))
    ) {
      index += 1;
      current += template.charAt(index);
      inArg = true;
    } else if (quote === '"') {
      if (char === '"') quote = null;
      else current += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      inArg = true;
    } else if (/\s/.test(char)) {
      if (inArg) args.push(current);
      current = "";
      inArg = false;
    } else {
      current += char;
      inArg = true;
    }
  }
  if (quote !== null) return null;
  if (inArg) args.push(current);
  return args;
}

/** The process that hands `url` to the chosen browser; none means the OS default browser. */
export function resolveExternalBrowserLaunch(
  settings: Pick<
    ClientSettings,
    "externalBrowser" | "externalBrowserApp" | "externalBrowserCommand"
  >,
  url: string,
  platform: NodeJS.Platform,
): Option.Option<ExternalBrowserLaunch> {
  switch (settings.externalBrowser) {
    case "default":
      return Option.none();
    case "app": {
      const app = settings.externalBrowserApp.trim();
      if (app === "") return Option.none();
      return Option.some(
        platform === "darwin"
          ? { file: "open", args: ["-a", app, url] }
          : { file: app, args: [url] },
      );
    }
    case "command": {
      const argv = splitCommandTemplate(settings.externalBrowserCommand.trim());
      const [file, ...rest] = argv ?? [];
      if (file === undefined || file === "") return Option.none();
      const args = rest.some((arg) => arg.includes(URL_PLACEHOLDER))
        ? rest.map((arg) => arg.replaceAll(URL_PLACEHOLDER, () => url))
        : [...rest, url];
      return Option.some({ file, args });
    }
  }
}

export class DesktopExternalBrowser extends Context.Service<
  DesktopExternalBrowser,
  {
    /** Opens a link the user chose to leave T3 Code with, in the browser their settings name. */
    readonly openLink: (rawUrl: unknown) => Effect.Effect<boolean>;
  }
>()("@t3tools/desktop/shell/DesktopExternalBrowser") {}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
  const shell = yield* ElectronShell.ElectronShell;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const launch = Effect.fn("DesktopExternalBrowser.launch")(function* (
    command: ExternalBrowserLaunch,
  ) {
    const exitCode = yield* spawner
      .spawn(
        ChildProcess.make(command.file, command.args, {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          detached: true,
        }),
      )
      .pipe(
        // Unreferenced, so closing the scope leaves the browser and its process group running.
        Effect.tap((handle) => handle.unref),
        Effect.flatMap((handle) => handle.exitCode),
        Effect.scoped,
        Effect.timeoutOption(LAUNCH_EXIT_TIMEOUT),
      );
    return Option.match(exitCode, { onNone: () => 0, onSome: Number });
  });

  return DesktopExternalBrowser.of({
    openLink: Effect.fn("DesktopExternalBrowser.openLink")(function* (rawUrl) {
      const webUrl = ElectronShell.parseWebExternalUrl(rawUrl);
      if (Option.isNone(webUrl)) return yield* shell.openExternal(rawUrl);
      const settings = yield* clientSettings.get.pipe(
        Effect.orElseSucceed(() => Option.none<ClientSettings>()),
      );
      const command = Option.flatMap(settings, (value) =>
        resolveExternalBrowserLaunch(value, webUrl.value, environment.platform),
      );
      if (Option.isNone(command)) return yield* shell.openExternal(webUrl.value);
      const exitCode = yield* launch(command.value).pipe(
        // The error's message carries argv, and so the link; log only what failed.
        Effect.catch((error) =>
          Effect.logWarning("Could not start the external browser.").pipe(
            Effect.annotateLogs({ file: command.value.file, error: error._tag }),
            Effect.as(-1),
          ),
        ),
      );
      if (exitCode === 0) return true;
      // A misconfigured browser still opens the link, in the default browser.
      yield* Effect.logWarning("The external browser exited with an error.").pipe(
        Effect.annotateLogs({ file: command.value.file, exitCode }),
      );
      return yield* shell.openExternal(webUrl.value);
    }),
  });
});

export const layer = Layer.effect(DesktopExternalBrowser, make);
