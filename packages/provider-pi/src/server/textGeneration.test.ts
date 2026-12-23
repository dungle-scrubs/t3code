import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { createModelSelection } from "@t3tools/shared/model";
import * as NodeNet from "node:net";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { makePiPrivateTasks, PROFILE } from "./privateTasks.ts";
import { makePiTextGeneration } from "./textGeneration.ts";

const decodeJsonLine = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeJsonLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const makeFakePi = (
  reply: string,
  setModelError?: string,
  turnEvents: ReadonlyArray<Record<string, unknown>> = [],
  models?: ReadonlyArray<Record<string, unknown>>,
  version = "0.84.3",
  thinkingError?: string,
  state?: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const received: Array<Record<string, unknown>> = [];
    const emit = (record: Record<string, unknown>) =>
      Queue.offer(stdout, new TextEncoder().encode(`${encodeJsonLine(record)}\n`));
    let buffered = "";
    const onStdin = (chunk: Uint8Array) =>
      Effect.gen(function* () {
        buffered += new TextDecoder().decode(chunk);
        const lines = buffered.split("\n");
        buffered = lines.pop() ?? "";
        for (const line of lines.filter((candidate) => candidate.length > 0)) {
          const record = decodeJsonLine(line) as Record<string, unknown>;
          received.push(record);
          const response = { type: "response", id: record["id"], command: record["type"] };
          if (record["type"] === "get_state" && state) {
            yield* emit({ ...response, success: true, data: state });
          } else if (record["type"] === "prompt") {
            yield* emit({ ...response, success: true });
            for (const event of turnEvents) yield* emit(event);
            yield* emit({ type: "agent_settled" });
          } else if (record["type"] === "get_last_assistant_text") {
            yield* emit({ ...response, success: true, data: { text: reply } });
          } else if (record["type"] === "get_available_models" && models !== undefined) {
            yield* emit({ ...response, success: true, data: { models } });
          } else if (record["type"] === "set_model" && setModelError !== undefined) {
            yield* emit({ ...response, success: false, error: setModelError });
          } else if (record["type"] === "set_thinking_level" && thinkingError !== undefined) {
            yield* emit({ ...response, success: false, error: thinkingError });
          } else {
            yield* emit({ ...response, success: true });
          }
        }
      });
    const spawner = ChildProcessSpawner.make((command) => {
      const versionProbe =
        ChildProcess.isStandardCommand(command) && command.args.includes("--version");
      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          // Outside the valid pid range, so PiRpc's process-group kill never lands.
          pid: ChildProcessSpawner.ProcessId(999_999_999),
          exitCode: versionProbe ? Effect.succeed(ChildProcessSpawner.ExitCode(0)) : Effect.never,
          exitStatus: versionProbe
            ? Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) })
            : Effect.never,
          isRunning: Effect.succeed(true),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.forEach(onStdin),
          stdout: versionProbe
            ? Stream.make(new TextEncoder().encode(version))
            : Stream.fromQueue(stdout),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      );
    });
    return { spawner, received };
  });

it.effect("runs Pi offline, since the process is stopped as soon as it answers", () =>
  Effect.gen(function* () {
    const pi = yield* makeFakePi(JSON.stringify({ subject: "Update README", body: "" }));
    const launches: Array<ReadonlyArray<string>> = [];
    const spawner = ChildProcessSpawner.make((command) => {
      if (ChildProcess.isStandardCommand(command)) launches.push(command.args.map(String));
      return pi.spawner.spawn(command);
    });
    const textGeneration = yield* makePiTextGeneration(
      { enabled: true, binaryPath: "pi", launchArgs: "", customModels: [] },
      {},
    ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

    const result = yield* textGeneration.generateCommitMessage({
      cwd: process.cwd(),
      branch: "main",
      stagedSummary: "M README.md",
      stagedPatch: "diff --git a/README.md b/README.md",
      modelSelection: createModelSelection(ProviderInstanceId.make("pi"), "default"),
    });

    assert.equal(result.subject, "Update README");
    assert.deepEqual(
      launches.map((args) => args.filter((arg) => arg === "--offline")),
      [["--offline"]],
    );
  }),
);

const failedTurnWith = (errorMessage: string) => ({
  type: "message_end",
  message: { role: "assistant", stopReason: "error", errorMessage },
});

const failedTurn = failedTurnWith(
  '401: {"error":{"message":"Incorrect API key provided: sk-test-SECRET123"}}',
);

const generateCommitMessage = (turnEvents: ReadonlyArray<Record<string, unknown>>, reply = "") =>
  Effect.gen(function* () {
    const pi = yield* makeFakePi(reply, undefined, turnEvents);
    const textGeneration = yield* makePiTextGeneration(
      { enabled: true, binaryPath: "pi", launchArgs: "", customModels: [] },
      {},
    ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, pi.spawner));
    return yield* textGeneration.generateCommitMessage({
      cwd: process.cwd(),
      branch: "main",
      stagedSummary: "M README.md",
      stagedPatch: "diff --git a/README.md b/README.md",
      modelSelection: createModelSelection(ProviderInstanceId.make("pi"), "default"),
    });
  });

it.effect("keeps Pi's raw error text out of the error", () =>
  Effect.gen(function* () {
    const error = yield* generateCommitMessage([
      failedTurnWith("Invalid API key sk-test-SECRET123"),
    ]).pipe(Effect.flip);

    assert.equal(error.detail, "Pi could not generate text: the model provider reported an error.");
    assert.notInclude(error.message, "SECRET123");
  }),
);

it.effect("keeps the reply when Pi answers after a failed attempt", () =>
  Effect.gen(function* () {
    const result = yield* generateCommitMessage(
      [failedTurn, { type: "message_end", message: { role: "assistant", stopReason: "stop" } }],
      JSON.stringify({ subject: "Update README", body: "" }),
    );

    assert.equal(result.subject, "Update README");
  }),
);

it.effect.each([
  { model: "demo/demo-model", thinking: "off", expected: "off", version: "0.84.3" },
  { model: "demo/demo-model", thinking: undefined, expected: undefined, version: "0.84.3" },
])(
  "handles thinking=$thinking for $model on Pi $version",
  ({ model, thinking, expected, version }) =>
    Effect.gen(function* () {
      const pi = yield* makeFakePi(
        JSON.stringify({ subject: "Update README", body: "" }),
        undefined,
        [],
        undefined,
        version,
      );
      const textGeneration = yield* makePiTextGeneration(
        { enabled: true, binaryPath: "pi", launchArgs: "", customModels: [] },
        {},
        (_driver, detected) =>
          Effect.succeed(
            detected === "0.84.2"
              ? {
                  status: "broken" as const,
                  message: null,
                  recommendedVersion: null,
                  recommendedRange: ">=1.0.0",
                }
              : undefined,
          ),
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, pi.spawner));

      const generation = textGeneration.generateCommitMessage({
        cwd: process.cwd(),
        branch: "main",
        stagedSummary: "M README.md",
        stagedPatch: "diff --git a/README.md b/README.md",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("pi"),
          model,
          thinking === undefined ? [] : [{ id: "thinking", value: thinking }],
        ),
      });
      if (version === "0.84.2") {
        const error = yield* generation.pipe(Effect.flip);
        assert.include(error.detail, "Pi 0.84.2 does not work");
        assert.deepEqual(pi.received, []);
        return;
      }
      const result = yield* generation;

      assert.equal(result.subject, "Update README");
      assert.deepEqual(
        pi.received.map((record) => record["type"]),
        [
          ...(model === "default" ? [] : ["get_available_models", "set_model"]),
          ...(expected === undefined ? [] : ["set_thinking_level"]),
          "prompt",
          "get_last_assistant_text",
        ],
      );
      assert.equal(
        pi.received.find((record) => record["type"] === "set_thinking_level")?.["level"],
        expected,
      );
    }),
);

it.effect(
  "uses a configured Pi model outside the original guest list and refuses a substituted model",
  () =>
    Effect.gen(function* () {
      const model = { provider: "other", id: "custom" };
      for (const id of ["custom", "substitute"]) {
        const pi = yield* makeFakePi(
          '{"action":"PASS","text":""}',
          undefined,
          [
            {
              type: "message_end",
              message: {
                role: "assistant",
                provider: model.provider,
                model: id,
                stopReason: "stop",
              },
            },
          ],
          [model],
          "1.8.0",
          undefined,
          { model: { ...model, id }, messageCount: 0, pendingMessageCount: 0 },
        );
        const service = yield* makePiTextGeneration(
          { enabled: true, binaryPath: "pi", launchArgs: "", customModels: [] },
          {},
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, pi.spawner));
        if (!service.generateDiscussion) throw new Error("Missing discussion operation");
        const answer = yield* service
          .generateDiscussion({
            cwd: "/empty",
            prompt: "brief",
            modelSelection: createModelSelection(ProviderInstanceId.make("pi"), "other/custom"),
          })
          .pipe(Effect.option);
        assert.strictEqual(answer._tag, id === "custom" ? "Some" : "None");
        assert.strictEqual(
          pi.received.some((r) => r["type"] === "prompt"),
          id === "custom",
        );
      }
    }),
);

const encodeModels = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

it.effect("contains a private run and starts it only at the address marked local", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const project = path.join(home, "project");
    const models = (baseUrl: string) =>
      fs.writeFileString(
        path.join(home, "models.json"),
        encodeModels({
          providers: {
            near: {
              baseUrl,
              apiKey: "NEAR_KEY",
              models: [{ id: "small", input: ["text", "image"] }, { id: "other" }],
            },
            far: { baseUrl: "https://example.com/v1", apiKey: "secret", models: [{ id: "big" }] },
          },
        }),
      );
    yield* fs.makeDirectory(project);
    yield* models("http://127.0.0.1:1234/v1");
    const pi = yield* makeFakePi("the reply", undefined, [
      {
        type: "tool_execution_end",
        result: { content: [{ type: "text", text: "rows 3" }], details: { largest: "Zorblatt" } },
      },
      { type: "message_end", message: { role: "assistant", stopReason: "stop" } },
    ]);
    const launches: Array<{
      command: string;
      args: ReadonlyArray<string>;
      models: string;
      env: ReadonlyArray<string>;
    }> = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (ChildProcess.isStandardCommand(command))
          launches.push({
            command: command.command,
            args: command.args.map(String),
            env: Object.keys(command.options.env ?? {}),
            models: yield* fs
              .readFileString(`${command.options.env?.PI_CODING_AGENT_DIR}/models.json`)
              .pipe(Effect.orDie),
          });
        return yield* pi.spawner.spawn(command);
      }),
    );
    const tasks = yield* makePiPrivateTasks(
      { enabled: true, binaryPath: "pi", launchArgs: "--extension evil.ts", customModels: [] },
      { HOME: home, PI_CODING_AGENT_DIR: home, OTHER_API_KEY: "secret", NEAR_KEY: "k" },
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HostProcess.Platform, "darwin"),
    );
    const endpoint = yield* tasks.endpoint("near/small");
    assert.equal(endpoint, "http://127.0.0.1:1234/v1");
    assert.isUndefined(yield* tasks.endpoint("far/big"));
    for (const address of [
      "http://127.0.0.1/v1",
      "https://127.0.0.1:1234/v1",
      "http://user:pass@127.0.0.1:1234/v1",
      "http://127.0.0.1.example.com:1234/v1",
      "http://192.168.1.4:1234/v1",
    ]) {
      yield* models(address);
      assert.isUndefined(yield* tasks.endpoint("near/small"), address);
    }
    yield* models("http://127.0.0.1:1234/v1");
    const elsewhere = yield* makePiPrivateTasks(
      { enabled: true, binaryPath: "pi", launchArgs: "", customModels: [] },
      { HOME: home, PI_CODING_AGENT_DIR: home },
    ).pipe(Effect.provideService(HostProcess.Platform, "linux"));
    assert.isUndefined(yield* elsewhere.endpoint("near/small"));

    const start = Effect.fnUntraced(function* (cwd: string, name: string) {
      const runDir = path.join(home, name);
      yield* fs.makeDirectory(runDir);
      const seen: string[] = [];
      const result = yield* tasks.run({
        cwd,
        runDir,
        endpoint: endpoint!,
        prompt: "check",
        modelSelection: createModelSelection(ProviderInstanceId.make("pi"), "near/small"),
        review: (_reply, observed) => {
          seen.push(observed);
          return seen.length === 1 ? "again" : undefined;
        },
      });
      return { result, seen, runDir };
    });
    const { result, seen, runDir } = yield* start(project, "a");
    assert.equal(result.reply, "the reply");
    assert.include(seen[0] ?? "", "Zorblatt");
    assert.lengthOf(seen, 2);
    const [launch] = launches;
    assert.equal(launch?.command, "/usr/bin/sandbox-exec");
    assert.includeMembers(
      [...(launch?.args ?? [])],
      ["PORT=1234", `RUN=${runDir}`, "--no-extensions", "--no-mcp"],
    );
    assert.notInclude(launch?.args.join(" ") ?? "", "evil.ts");
    assert.notInclude(launch?.models ?? "", "secret");
    assert.notInclude(launch?.models ?? "", "image");
    assert.includeMembers([...(launch?.env ?? [])], ["HOME", "NEAR_KEY"]);
    assert.notInclude(launch?.env ?? [], "OTHER_API_KEY");
    assert.isFalse(yield* fs.exists(path.join(runDir, "agent")));

    yield* models("http://127.0.0.1:9999/v1");
    const moved = yield* Effect.flip(start(project, "c"));
    assert.equal(moved._tag, "TextGenerationError");
    assert.lengthOf(launches, 1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// oxlint-disable-next-line t3code/no-global-process-runtime -- the sandbox only exists on a real Mac.
it.effect.skipIf(process.platform !== "darwin")(
  "lets a private run reach only its model and write only its own folder",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const runDir = path.join(root, "run");
      const project = path.join(root, "project");
      yield* fs.makeDirectory(runDir);
      yield* fs.makeDirectory(project);
      const listen = Effect.acquireRelease(
        Effect.callback<NodeNet.Server>((resume) => {
          const server = NodeNet.createServer((socket) => socket.end());
          server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
        }),
        (server) => Effect.sync(() => server.close()),
      ).pipe(Effect.map((server) => (server.address() as NodeNet.AddressInfo).port));
      const model = yield* listen;
      const other = yield* listen;
      const attempt = (command: string, ...args: string[]) =>
        spawner
          .exitCode(
            ChildProcess.make(
              "/usr/bin/sandbox-exec",
              ["-D", `PORT=${model}`, "-D", `RUN=${runDir}`, "-p", PROFILE, command, ...args],
              { cwd: project },
            ),
          )
          .pipe(Effect.map((code) => Number(code) === 0));
      const connect = (port: number) => attempt("/usr/bin/nc", "-z", "127.0.0.1", String(port));

      assert.isTrue(yield* connect(model));
      assert.isFalse(yield* connect(other));
      assert.isTrue(yield* attempt("/usr/bin/touch", path.join(runDir, "a")));
      assert.isFalse(yield* attempt("/usr/bin/touch", path.join(project, "a")));
      assert.isFalse(yield* attempt("/bin/launchctl", "submit", "-l", "t3.probe", "--", "/bin/ls"));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
