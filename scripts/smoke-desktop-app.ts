// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-timers -- standalone script with no Effect runtime: spawns the packaged app, prints progress, uses plain deadlines
// Launches a packaged desktop app against a seeded T3 home, opens a thread, and checks its
// messages render. Release jobs run it so a build whose backend or bundle cannot start fails
// before it is published.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import { chromium, type Browser } from "playwright-core";

// A snapshot from an older build on purpose: the packaged server must migrate it forward, as it
// does for every upgrading user. It holds one project and two threads, nothing else.
const FIXTURE_DB = NodePath.join(import.meta.dirname, "fixtures/desktop-launch/statev2.sqlite");
const THREAD_TITLE = "Release launch check";
const THREAD_MESSAGE = "The release opens and shows this thread.";
const STEP_TIMEOUT_MS = 60_000;

const { values } = NodeUtil.parseArgs({
  options: {
    executable: { type: "string" },
    "fork-sync": { type: "boolean" },
    // An unpackaged app directory for a plain Electron executable, as PR CI runs it.
    app: { type: "string" },
    "artifacts-dir": { type: "string" },
  },
});
const executable = values.executable;
if (!executable)
  throw new Error(
    "Usage: smoke-desktop-app.ts --executable <app> [--app <dir>] [--artifacts-dir <dir>]",
  );
const artifactsDir = NodePath.resolve(values["artifacts-dir"] ?? "desktop-launch-check");

const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-desktop-launch-"));
const t3Home = NodePath.join(home, "t3");
NodeFS.mkdirSync(NodePath.join(t3Home, "userdata"), { recursive: true });
NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(t3Home, "userdata/statev2.sqlite"));

const forkSync = values["fork-sync"];
const workspace = NodePath.join(home, "workspace");
if (forkSync) {
  NodeFS.mkdirSync(workspace);
  NodeFS.writeFileSync(
    NodePath.join(t3Home, "userdata/settings.json"),
    JSON.stringify({
      providerInstances: {
        devReplay: {
          driver: "acpRegistry",
          displayName: "Replay (dev)",
          enabled: true,
          config: {
            source: "local",
            commandPath: process.execPath,
            commandArgs: [
              NodePath.resolve(import.meta.dirname, "../apps/server/scripts/dev-replay-agent.ts"),
            ],
          },
        },
      },
    }),
  );
}

// Packaged builds turn off Electron's Node inspector fuse, so Playwright's `_electron.launch`
// (which attaches through `--inspect`) never connects. Chromium's DevTools port still works.
const waitForDevToolsEndpoint = (child: NodeChildProcess.ChildProcess) =>
  new Promise<string>((resolve, reject) => {
    let output = "";
    const onData = (chunk: Buffer) => {
      process.stderr.write(chunk);
      output += chunk.toString();
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(output);
      if (match?.[1]) {
        clearTimeout(timer);
        child.off("exit", onExit);
        resolve(match[1]);
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      reject(new Error(`The app exited (code ${code}, signal ${signal}) before DevTools opened.`));
    };
    const onError = (error: Error) => {
      clearTimeout(timer);
      child.off("exit", onExit);
      reject(error);
    };
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      reject(new Error(`DevTools did not open within ${STEP_TIMEOUT_MS}ms.`));
    }, STEP_TIMEOUT_MS);
    child.stderr?.on("data", onData);
    child.once("exit", onExit);
    child.once("error", onError);
  });

let step = "launching the app";
let child: NodeChildProcess.ChildProcess | undefined;
let browser: Browser | undefined;
try {
  child = NodeChildProcess.spawn(
    executable,
    [
      ...(values.app ? [NodePath.resolve(values.app)] : []),
      // Linux CI runners do not allow the Chromium sandbox's user namespaces.
      ...(forkSync ? [] : ["--no-sandbox"]),
      ...(forkSync
        ? ["--use-mock-keychain", "--user-data-dir=" + NodePath.join(home, "electron")]
        : []),
      "--remote-debugging-port=0",
    ],
    {
      stdio: ["ignore", "inherit", "pipe"],
      // The fork trial runs alongside the installed Mac app with its own profile and mock keychain.
      env: {
        ...(forkSync ? { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" } : process.env),
        XDG_CONFIG_HOME: NodePath.join(home, ".config"),
        XDG_DATA_HOME: NodePath.join(home, ".local/share"),
        T3CODE_HOME: t3Home,
        T3CODE_TELEMETRY_ENABLED: "false",
        T3CODE_DISABLE_AUTO_UPDATE: "true",
      },
    },
  );
  const endpoint = await waitForDevToolsEndpoint(child);
  browser = await chromium.connectOverCDP(endpoint, { timeout: STEP_TIMEOUT_MS });
  // A backend that never starts leaves no window, or only the "could not start" window, so the
  // thread wait below fails either way and its screenshot shows the startup error.
  step = "waiting for the first window";
  const context = browser.contexts()[0];
  if (!context) throw new Error("The app exposed no browser context over DevTools.");
  const page =
    context.pages()[0] ?? (await context.waitForEvent("page", { timeout: STEP_TIMEOUT_MS }));
  try {
    // A tiled desktop can open in compact mode with the thread list hidden.
    if (forkSync) await page.setViewportSize({ width: 1280, height: 800 });
    step = `finding "${THREAD_TITLE}" in the sidebar`;
    const thread = page.locator("li[data-thread-item]", { hasText: THREAD_TITLE });
    await thread.waitFor({ timeout: STEP_TIMEOUT_MS });
    step = "opening the thread";
    await thread.click();
    await page.getByText(THREAD_MESSAGE).waitFor({ timeout: STEP_TIMEOUT_MS });
    if (forkSync) {
      const cli = (...args: string[]) => {
        const result = NodeChildProcess.spawnSync(
          executable,
          [
            NodePath.resolve(executable, "../../Resources/app.asar/apps/server/dist/bin.mjs"),
            ...args,
            "--base-dir",
            t3Home,
          ],
          {
            env: {
              HOME: home,
              PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
              ELECTRON_RUN_AS_NODE: "1",
              T3CODE_HOME: t3Home,
            },
            timeout: STEP_TIMEOUT_MS,
            encoding: "utf8",
          },
        );
        if (result.status !== 0)
          throw new Error(
            "Replay check failed: " +
              String(result.status) +
              " " +
              (result.stderr || result.stdout).slice(-500),
          );
        return result.stdout;
      };
      step = "creating the disposable replay project";
      cli("project", "add", workspace);
      step = "sending a local replay message";
      // Like scenarios/t3.ts, wait only for the first ACP capability advertisement.
      for (let attempt = 0; ; attempt++) {
        try {
          const response = cli(
            "thread",
            "start",
            workspace,
            "Check the update",
            "--title",
            "Fork replay check",
            "--provider",
            "devReplay",
            "--model",
            "multi-turn",
            "--wait",
            "--json",
          );
          const turn = JSON.parse(response);
          if (turn.status !== "completed" || turn.reply?.trim() !== "first fixture turn complete") {
            throw new Error("Replay did not return the expected reply");
          }
          break;
        } catch (error) {
          if (attempt >= 10 || !String(error).includes("is not advertised by provider devReplay"))
            throw error;
          await NodeTimersPromises.setTimeout(250);
        }
      }
      console.log("Replay check passed with the expected reply.");
    }
  } catch (error) {
    try {
      NodeFS.mkdirSync(artifactsDir, { recursive: true });
      await page.screenshot({ path: NodePath.join(artifactsDir, "window.png"), timeout: 10_000 });
    } catch (artifactError) {
      console.error("Could not save the smoke check screenshot.", artifactError);
    }
    throw error;
  }
  console.log("Desktop launch check passed: the app opened and showed the seeded thread.");
} catch (error) {
  console.error(`Desktop launch check failed while ${step}.`);
  console.error(error instanceof Error ? error.message : error);
  try {
    NodeFS.mkdirSync(artifactsDir, { recursive: true });
    const logs = NodePath.join(t3Home, "userdata/logs");
    if (NodeFS.existsSync(logs)) {
      NodeFS.cpSync(logs, NodePath.join(artifactsDir, "logs"), { recursive: true });
      const serverLog = NodePath.join(logs, "server-child.log");
      if (NodeFS.existsSync(serverLog)) {
        console.error("\nLast backend output (server-child.log):");
        console.error(NodeFS.readFileSync(serverLog, "utf8").split("\n").slice(-20).join("\n"));
      }
    }
  } catch (artifactError) {
    console.error("Could not save smoke check artifacts.", artifactError);
  }
  process.exitCode = 1;
} finally {
  if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    // Let the app quit cleanly, but a hung app never does; kill it so the job does not wait.
    const exited = new Promise((resolve) => child?.once("exit", resolve));
    child.kill("SIGTERM");
    await Promise.race([exited, NodeTimersPromises.setTimeout(10_000, undefined, { ref: false })]);
    child.kill("SIGKILL");
  }
  // Closing while the app still runs can wait 30s for a reply that never comes.
  await browser?.close().catch(() => {});
  NodeFS.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
