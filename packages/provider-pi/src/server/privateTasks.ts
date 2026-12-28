import { TextGenerationError } from "@t3tools/contracts/git";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import type { ProviderPrivateTasks } from "@t3tools/provider-core/server/privateTasks";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { PiSettings } from "../settings.ts";
import { buildPiRpcLaunch } from "./mcpInjection.ts";
import { isPiThinkingLevel } from "./modelCapabilities.ts";
import { makePiRpcConnection, piRecordField, piRecordString } from "./rpc.ts";

const SANDBOX = "/usr/bin/sandbox-exec";
const operation = "runPrivateTask";
const TIMEOUT = "45 minutes";
const MAX_CORRECTIONS = 2;
const MAX_OBSERVED_CHARS = 8_000_000;
/** The rest of the environment can hold API keys, which a command would print into the run. */
const PASSED_ENVIRONMENT = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TZ"];

/**
 * Pi and every command it starts inherit this. The model's port is the only way out: other network,
 * DNS, local services, app launching, launchd jobs and hard links would each let data leave. So would
 * a project file, which a hosted participant can read and a later command can run.
 */
export const PROFILE = `(version 1)
(allow default)
(deny network*)
(allow network-outbound (remote tcp (string-append "localhost:" (param "PORT"))))
(allow network* (local unix-socket (subpath (param "RUN"))))
(allow network-outbound (remote unix-socket (subpath (param "RUN"))))
(deny file-write*)
(allow file-write* (subpath (param "RUN")) (literal "/dev/null") (literal "/dev/tty") (regex #"^/dev/fd/"))
(deny file-link)
(deny appleevent-send)
(deny job-creation)
(deny signal)
(allow signal (target same-sandbox))
(deny mach-priv-task-port)
(deny mach-lookup)
(allow mach-lookup
  (global-name "com.apple.system.opendirectoryd.libinfo")
  (global-name "com.apple.system.logger")
  (global-name "com.apple.system.notification_center")
  (global-name "com.apple.trustd")
  (global-name "com.apple.trustd.agent"))
`;

const ModelsFile = Schema.fromJsonString(
  Schema.Struct({
    providers: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
  }),
);
const decodeModels = Schema.decodeUnknownEffect(ModelsFile);
const encodeModels = Schema.encodeEffect(ModelsFile);

const loopbackEndpoint = (value: unknown) => {
  if (typeof value !== "string" || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === "http:" &&
    isLocalLoopbackHost(url.hostname) &&
    url.port !== "" &&
    url.username === "" &&
    url.password === ""
    ? url.origin + url.pathname
    : undefined;
};

/** The reply check compares words, so the model must not read private details from a picture. */
const textOnly = (model: unknown) => ({ ...Object(model), input: ["text"] });

/** Text anywhere in a tool result, since tools put output in both `content` and structured fields. */
const textsIn = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : typeof value === "number"
      ? [String(value)]
      : Array.isArray(value)
        ? value.flatMap(textsIn)
        : typeof value === "object" && value !== null
          ? Object.values(value).flatMap(textsIn)
          : [];

export const makePiPrivateTasks = Effect.fn("makePiPrivateTasks")(function* (
  settings: PiSettings,
  environment: NodeJS.ProcessEnv,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const home = environment.HOME ?? "";
  const agentDir = environment.PI_CODING_AGENT_DIR
    ? expandHomePath(environment.PI_CODING_AGENT_DIR, home)
    : path.join(home, ".pi", "agent");
  const fail = (detail: string) => (cause: unknown) =>
    new TextGenerationError({ operation, detail, cause });

  // Read on every call: the address can change after the user marks the model as local.
  const configured = Effect.fn("PiPrivateTasks.configured")(function* (slug: string) {
    if (platform !== "darwin") return undefined;
    const file = yield* fs
      .readFileString(path.join(agentDir, "models.json"))
      .pipe(Effect.flatMap(decodeModels), Effect.option);
    if (file._tag === "None") return undefined;
    for (const [provider, entry] of Object.entries(file.value.providers)) {
      const models = Array.isArray(entry.models) ? entry.models : [];
      const model = models.find((m) => `${provider}/${piRecordString(m, "id")}` === slug);
      if (model === undefined) continue;
      const endpoint = loopbackEndpoint(piRecordField(model, "baseUrl") ?? entry.baseUrl);
      const modelId = piRecordString(model, "id");
      return endpoint && modelId
        ? { provider, modelId, endpoint, entry: { ...entry, models: [textOnly(model)] } }
        : undefined;
    }
    return undefined;
  });

  const run: ProviderPrivateTasks["run"] = Effect.fn("PiPrivateTasks.run")(
    function* (input) {
      const slug = input.modelSelection.model;
      const local = yield* configured(slug);
      if (local?.endpoint !== input.endpoint)
        return yield* new TextGenerationError({
          operation,
          detail: "The model no longer runs at the address you marked as local.",
        });
      // A private agent folder: the sandboxed Pi sees this one model and none of the user's logins.
      const runDir = yield* fs.realPath(input.runDir);
      const isolated = path.join(runDir, "agent");
      const tmp = path.join(runDir, "tmp");
      yield* fs.makeDirectory(isolated, { mode: 0o700 });
      yield* fs.makeDirectory(tmp, { mode: 0o700 });
      yield* Effect.addFinalizer(() =>
        fs.remove(isolated, { recursive: true }).pipe(Effect.ignore),
      );
      yield* fs.writeFileString(
        path.join(isolated, "models.json"),
        yield* encodeModels({ providers: { [local.provider]: local.entry } }),
        { mode: 0o600 },
      );
      // Pi also accepts a variable's name as a key.
      const keyName = (piRecordString(local.entry, "apiKey") ?? "").replace(/^\$/u, "");
      const passed = Object.fromEntries(
        [...PASSED_ENVIRONMENT, keyName].flatMap((name) =>
          environment[name] === undefined ? [] : [[name, environment[name]]],
        ),
      );
      const launch = buildPiRpcLaunch({
        // The user's launch arguments could load extensions or name another provider.
        launchArgs: [
          "--no-mcp",
          "--no-context-files",
          "--no-skills",
          "--no-prompt-templates",
          "--no-approve",
        ],
        environment: { ...passed, PI_CODING_AGENT_DIR: isolated, TMPDIR: tmp },
        mcpSession: undefined,
        extensionPath: undefined,
        ephemeral: true,
        shortLived: true,
        disableExtensions: true,
      });
      const connection = yield* makePiRpcConnection({
        command: SANDBOX,
        args: [
          "-D",
          `PORT=${new URL(local.endpoint).port}`,
          "-D",
          `RUN=${runDir}`,
          "-p",
          PROFILE,
          settings.binaryPath || "pi",
          ...launch.args,
        ],
        cwd: input.cwd,
        env: launch.env,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      yield* connection.request({
        type: "set_model",
        provider: local.provider,
        modelId: local.modelId,
      });
      const thinking = getModelSelectionStringOptionValue(input.modelSelection, "thinking");
      if (thinking !== undefined && isPiThinkingLevel(thinking))
        yield* connection
          .request({ type: "set_thinking_level", level: thinking })
          .pipe(Effect.catchTags({ PiRpcError: () => Effect.void }));

      let observed = "";
      let message = input.prompt;
      for (let correction = 0; ; correction++) {
        yield* connection.request({ type: "prompt", message });
        let failed = false;
        while (true) {
          const event = yield* Queue.take(connection.events);
          if (event["type"] === "agent_settled") break;
          if (event["type"] === "tool_execution_end")
            observed += textsIn(event["result"]).join("\n") + "\n";
          if (observed.length > MAX_OBSERVED_CHARS)
            return yield* new TextGenerationError({
              operation,
              detail: "The private run read more than its reply can be checked against.",
            });
          const ended = event["message"];
          if (event["type"] === "message_end" && piRecordString(ended, "role") === "assistant")
            failed = piRecordString(ended, "stopReason") === "error";
        }
        // The provider's own error text can quote what it was sent, so it stays out of the detail.
        if (failed)
          return yield* new TextGenerationError({
            operation,
            detail: "The local model stopped with an error.",
          });
        const data = yield* connection.request({ type: "get_last_assistant_text" });
        const reply = piRecordString(data, "text")?.trim() ?? "";
        const problem = input.review(reply, observed);
        if (problem === undefined || correction === MAX_CORRECTIONS) return { reply, observed };
        message = problem;
      }
    },
    (effect) =>
      effect.pipe(
        Effect.timeout(TIMEOUT),
        Effect.catchTags({
          PlatformError: (cause) => Effect.fail(fail("Could not prepare the private run.")(cause)),
          SchemaError: (cause) => Effect.fail(fail("Could not prepare the private run.")(cause)),
          PiRpcError: (cause) => Effect.fail(fail("The private run stopped.")(cause)),
          PiRpcTimeoutError: (cause) => Effect.fail(fail("The private run stopped.")(cause)),
          TimeoutError: (cause) => Effect.fail(fail("The private run took too long.")(cause)),
        }),
        Effect.scoped,
      ),
  );

  return {
    endpoint: (slug) => configured(slug).pipe(Effect.map((model) => model?.endpoint)),
    run,
  } satisfies ProviderPrivateTasks;
});
