import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { ProviderPrivateTasks } from "@t3tools/provider-core/server/privateTasks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeLocalParticipants } from "./localParticipants.ts";

const route = { instanceId: "pi", model: "near/small" };
const threadId = ThreadId.make("room");

it.effect("pins the marked address and keeps raw output in an owner-only file", () => {
  let address: string | undefined = "http://127.0.0.1:1234/v1";
  const runs: Array<Parameters<ProviderPrivateTasks["run"]>[0]> = [];
  const privateTasks: ProviderPrivateTasks = {
    endpoint: (model) => Effect.sync(() => (model === route.model ? address : undefined)),
    run: (input) =>
      Effect.gen(function* () {
        runs.push(input);
        const fs = yield* FileSystem.FileSystem;
        // A run can link any name in its own folder, so T3 must not write through one there.
        yield* fs.symlink(`${input.runDir}/../../../leak.txt`, `${input.runDir}/output.txt`);
        const observed = "largest Zorblatt 1204.55";
        const leaky = '{"outcome":"passed","counts":{"rows":3},"note":"Zorblatt was largest"}';
        assert.isDefined(input.review(leaky, observed));
        return { reply: leaky, observed };
      }).pipe(Effect.orDie, Effect.provide(NodeServices.layer)),
  };
  const instance = {
    enabled: true,
    privateTasks,
    snapshot: {
      getSnapshot: Effect.sync(() => ({ models: [{ slug: route.model }, { slug: "far/big" }] })),
    },
  } as unknown as ProviderInstance;
  const registry = Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry)({
    getInstance: (id: ProviderInstanceId) => Effect.succeed(id === "pi" ? instance : undefined),
  } as unknown as ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]);
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sql = yield* SqlClient.SqlClient;
    const config = yield* ServerConfig.ServerConfig;
    const local = yield* makeLocalParticipants();
    const task = { threadId, route, task: "Run check.py", shared: "" };
    const root = path.join(config.stateDir, "private-runs");

    // Reachable, but the user has not marked it.
    assert.isUndefined(yield* local.verified(route));
    assert.include((yield* local.run(task)).text, "no longer marked as local");
    assert.isFalse(yield* local.setLocal({ instanceId: "pi", model: "far/big" }, true));

    // An answer from this computer counts as private before anyone marks the model, and so does one
    // from a model or provider that is gone.
    assert.isTrue(yield* local.mayBePrivate(route));
    assert.isTrue(yield* local.mayBePrivate({ instanceId: "pi", model: "removed" }));
    assert.isTrue(yield* local.mayBePrivate({ instanceId: "gone", model: "any" }));
    assert.isFalse(yield* local.mayBePrivate({ instanceId: "pi", model: "far/big" }));

    assert.isTrue(yield* local.setLocal(route, true));
    assert.strictEqual(yield* local.verified(route), address);
    yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json) VALUES ('room','project','t','pi','full-access','default','2026','2026',${JSON.stringify({ worktreePath: config.stateDir })})`;
    yield* fs.makeDirectory(path.join(root, "old"), { recursive: true });
    yield* fs.utimes(path.join(root, "old"), 0, 0);
    yield* TestClock.adjust("8 days");

    const result = yield* local.run(task);
    assert.strictEqual(runs[0]?.endpoint, address);
    assert.include(result.text, "rows: 3");
    assert.notInclude(result.text, "Zorblatt");
    assert.include(yield* fs.readFileString(result.output ?? ""), "Zorblatt");
    const mode = (file: string) => fs.stat(file).pipe(Effect.map((s) => Number(s.mode) & 0o777));
    assert.strictEqual(yield* mode(result.output ?? ""), 0o600);
    assert.strictEqual(yield* mode(path.dirname(result.output ?? "")), 0o700);
    assert.isFalse(yield* fs.exists(path.join(root, "old")));
    assert.isFalse(yield* fs.exists(path.join(config.stateDir, "leak.txt")));

    address = "http://127.0.0.1:9999/v1";
    assert.isUndefined(yield* local.verified(route));
    assert.include((yield* local.run(task)).text, "no longer marked as local");
    assert.lengthOf(runs, 1);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        registry,
        ServerSettings.layerTest(),
        Sqlite.layerMemory,
        NodeCrypto.layerSecureRandom,
      ).pipe(
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "local-participants-" }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
    ),
  );
});
