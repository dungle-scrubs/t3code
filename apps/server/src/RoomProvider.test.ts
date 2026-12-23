import * as Milestones from "./milestones/MilestoneHub.ts";
import { MilestoneId } from "@t3tools/contracts/milestones";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as SqlClient from "effect/sql/SqlClient";
import { TextGenerationError } from "@t3tools/contracts/git";
import { ConversationRooms, layer as roomsLayer } from "./ConversationRooms.ts";
import { ServerConfig } from "./config.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as ServerSettingsModule from "./serverSettings.ts";
const serverProvider = (input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly models: ReadonlyArray<string>;
  readonly status?: ServerProvider["status"];
  readonly authStatus?: ServerProvider["auth"]["status"];
  readonly enabled?: boolean;
  readonly installed?: boolean;
}): ServerProvider =>
  ({
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    enabled: input.enabled ?? true,
    installed: input.installed ?? true,
    version: "2.0.70",
    status: input.status ?? "ready",
    auth: {
      type: input.instanceId === "claudeAgent_claude_api" ? "apiKey" : "max",
      status: input.authStatus ?? "authenticated",
    },
    checkedAt: "2026-12-19T00:00:00.000Z",
    models: input.models.map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
    })),
  }) as unknown as ServerProvider;

const makeInstance = (input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly models: ReadonlyArray<string>;
  readonly status?: ServerProvider["status"];
  readonly authStatus?: ServerProvider["auth"]["status"];
  readonly enabled?: boolean;
}): ProviderInstance => {
  const provider = serverProvider(input);
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driverKind: ProviderDriverKind.make(input.driver),
    enabled: input.enabled ?? true,
    textGeneration: {},
    snapshot: {
      getSnapshot: Effect.succeed(provider),
      refresh: Effect.succeed(provider),
    },
  } as unknown as ProviderInstance;
};

const registryLayer = (
  instances: ReadonlyArray<ProviderInstance>,
): Layer.Layer<ProviderInstanceRegistry.ProviderInstanceRegistry> => {
  const byId = new Map(instances.map((instance) => [instance.instanceId, instance]));
  return Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry)({
    getInstance: (instanceId: ProviderInstanceId) => Effect.succeed(byId.get(instanceId)),
    listInstances: Effect.succeed(instances),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.die("not used"),
  } as unknown as ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]);
};

const settingsLayer = (providerInstances: ServerSettings["providerInstances"]) =>
  ServerSettingsModule.layerTest({ providerInstances, groupConversationsEnabled: true });

it.effect(
  "lists configured guest accounts and runs mixed discussion turns without a fallback",
  () => {
    const profiles = new Map<string, string>();
    const unchecked = new Set<string>();
    let publishProviders: Effect.Effect<unknown> = Effect.void;
    const providerUpdates = Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.gen(function* () {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        const updates = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
        // Saved sign-ins look the same before and after a check.
        publishProviders = PubSub.publish(updates, []);
        return { ...registry, streamChanges: Stream.fromPubSub(updates) };
      }),
    ).pipe(Layer.provide(ProviderRegistry.layerEmpty));
    const used: string[] = [];
    let failure: string | undefined;
    let thinkingLong: Effect.Effect<unknown> | undefined;
    const makeGuest = (id: string, driver: string, model: string): ProviderInstance => {
      const instance = makeInstance({ instanceId: id, driver, models: [model] });
      return {
        ...instance,
        snapshot: {
          ...instance.snapshot,
          refresh: Effect.suspend(() => {
            unchecked.delete(id);
            return instance.snapshot.refresh;
          }),
          getSnapshot: instance.snapshot.getSnapshot.pipe(
            Effect.map((s) => ({
              ...s,
              models: s.models.map((m) => ({
                ...m,
                capabilities: {
                  optionDescriptors: [
                    {
                      type: "select" as const,
                      id: "reasoningEffort",
                      label: "Reasoning",
                      options: ["low", "high"].map((value) => ({ id: value, label: value })),
                    },
                  ],
                },
              })),
              auth: unchecked.has(id)
                ? { status: "unknown" as const }
                : { ...s.auth, profileId: profiles.get(id) ?? "original-profile" },
            })),
          ),
        },
        textGeneration: {
          ...instance.textGeneration,
          generateDiscussion: ({ modelSelection, prompt }) => {
            assert.notMatch(prompt, /codex|claude|private-|antigravity|gemini|grok/i);
            assert.strictEqual(modelSelection.model, model);
            if (thinkingLong && modelSelection.options?.[0]?.value !== "low")
              return thinkingLong.pipe(Effect.andThen(Effect.never));
            if (id === "private-1" && !thinkingLong)
              assert.deepEqual(modelSelection.options, [{ id: "reasoningEffort", value: "high" }]);
            if (used.length) assert.include(prompt, "Block Friday.");
            used.push(modelSelection.instanceId);
            if (failure && id === "private-1")
              return Effect.fail(
                new TextGenerationError({ operation: "generateDiscussion", detail: failure }),
              );
            return Effect.succeed({
              action: used.length % 3 === 1 ? ("SPEAK" as const) : ("AGREE" as const),
              text: used.length === 1 ? "Block Friday." : "Keep existing bookings.",
            });
          },
        },
      };
    };
    const instances = [
      makeGuest("private-1", "codex", "sol"),
      makeGuest("private-2", "claudeAgent", "opus"),
      makeGuest("private-3", "antigravity", "gemini"),
      makeGuest("private-4", "cursor", "grok"),
      makeGuest("private-5", "pi", "other/custom"),
      makeGuest("claudeAgent_claude_api", "claudeAgent", "claude-haiku-5-5"),
      makeGuest("off", "codex", "sol"),
    ];
    const layer = Layer.mergeAll(
      NodeServices.layer,
      registryLayer(instances),
      settingsLayer(
        Object.fromEntries(
          instances.map((i) => [
            i.instanceId,
            { enabled: i.instanceId !== "off", driver: i.driverKind },
          ]),
        ),
      ),
    );
    const threadId = ThreadId.make("group");
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json) VALUES ('group','project','discussion','codex','full-access','default','2026','2026','{"modelSelection":{"instanceId":"private-4","model":"grok"}}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,payload_json)
      VALUES ('run','group',0,'private-4','private-4','completed','2026','{"userMessageId":"question","modelSelection":{"model":"grok"}}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json) VALUES
      ('question','group','run','user',0,'2026','2026','{"createdBy":"user","creationSource":"web","text":"Can I take Friday off?","attachments":[]}'),
      ('answer','group','run','assistant',0,'2026','2026','{"text":"Use a calendar.","attachments":[]}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
      VALUES ('item','group','run',1,'assistant_message','completed','2026','{"messageId":"answer"}')`;
      const rooms = yield* ConversationRooms;
      const snapshot = yield* rooms.subscribe(threadId).pipe(Stream.runHead);
      if (snapshot._tag === "None" || !snapshot.value.consent) throw Error("Missing revision");
      assert.deepEqual(snapshot.value.accounts, [
        "private-1",
        "private-2",
        "private-3",
        "private-4",
        "private-5",
      ]);
      yield* rooms.command({
        threadId,
        version: 0,
        consent: snapshot.value.consent,
        action: {
          type: "joinThread",
          anchor: "answer",
          primary: { instanceId: "private-4", model: "grok" },
          guest: {
            instanceId: "private-1",
            model: "sol",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
          additionalGuests: [{ instanceId: "private-2", model: "opus" }],
        },
      });
      const advance = Effect.fn("advance")(function* (ordinal: number) {
        yield* sql`UPDATE orchestration_v2_projection_runs SET ordinal=${ordinal} WHERE run_id='run'`;
        const hub = yield* Milestones.MilestoneHub;
        yield* hub.publish({
          id: MilestoneId.make(`web-complete-${ordinal}`),
          type: "thread.run_settled",
          threadId,
          runId: RunId.make("run"),
          projectId: null,
          parentThreadId: null,
          isSubagentChild: false,
          actor: { type: "agent" },
          occurredAt: "2026-12-20T00:00:00.000Z",
          outcome: "completed",
        });
      });
      assert.isEmpty(used);
      yield* advance(1);
      const result = yield* rooms.subscribe(threadId).pipe(
        Stream.filter((s) => s.room?.phase === "paused"),
        Stream.runHead,
      );
      assert.strictEqual(result._tag === "Some" && result.value.room?.inline?.replies.length, 3);
      assert.deepEqual(used, ["private-1", "private-2", "private-4"]);
      yield* Effect.gen(function* () {
        const restarted = yield* ConversationRooms;
        const snapshotAfterRestart = restarted.subscribe(threadId).pipe(
          Stream.runHead,
          Effect.map((s) => {
            if (s._tag !== "Some" || !s.value.consent || !s.value.room)
              throw Error("Missing group");
            assert.notProperty(s.value.room, "invitationAccounts");
            return {
              version: s.value.room.version,
              consent: s.value.consent,
              paused: s.value.needsConfirmation,
            };
          }),
        );
        const resumed = yield* snapshotAfterRestart;
        assert.notStrictEqual(resumed.consent, snapshot.value.consent);
        assert.strictEqual(resumed.paused, false);
        unchecked.add("private-1");
        const seen = yield* Queue.unbounded<boolean | undefined>();
        yield* restarted.subscribe(threadId).pipe(
          Stream.runForEach((s) => Queue.offer(seen, s.needsConfirmation)),
          Effect.forkScoped,
        );
        assert.strictEqual(yield* Queue.take(seen), false);
        unchecked.clear();
        profiles.set("private-1", "replacement-profile");
        yield* publishProviders;
        assert.strictEqual(yield* Queue.take(seen), true);
        profiles.delete("private-1");
        yield* publishProviders;
        assert.strictEqual(yield* Queue.take(seen), false);
        // The next reply finishes before this check does.
        unchecked.add("private-1");
        profiles.set("private-3", "other-profile");
        assert.strictEqual((yield* snapshotAfterRestart).paused, false);
        assert.strictEqual(used.length, 3);
        yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json) VALUES
         ('next','group','run','assistant',0,'2026','2026','{"text":"Block Friday.","attachments":[]}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
         VALUES ('next','group','run',2,'assistant_message','completed','2026','{"messageId":"next"}')`;
        yield* advance(2);
        const done = yield* restarted.subscribe(threadId).pipe(
          Stream.filter((s) => s.room?.phase === "paused" && s.room.inline.anchor === "next"),
          Stream.runHead,
        );
        assert.strictEqual(done._tag === "Some" && done.value.room?.inline?.replies.length, 6);
        assert.deepEqual(used, [
          "private-1",
          "private-2",
          "private-4",
          "private-2",
          "private-4",
          "private-1",
        ]);
        profiles.set("private-1", "replacement-profile");
        const changed = yield* snapshotAfterRestart;
        assert.strictEqual(changed.paused, true);
        yield* Effect.flip(
          restarted.command({
            threadId,
            action: { type: "continueDiscussion", anchor: "next" },
            version: changed.version,
            consent: changed.consent,
          }),
        );
        assert.strictEqual(used.length, 6);
      }).pipe(Effect.provide(Layer.fresh(roomsLayer.pipe(Layer.provideMerge(Milestones.layer)))));

      profiles.clear();
      yield* sql`UPDATE conversation_rooms SET state=json_set(state,'$.phase','answer') WHERE thread_id=${threadId}`;
      yield* Effect.gen(function* () {
        const recovered = yield* ConversationRooms;
        const first = yield* recovered.subscribe(threadId).pipe(Stream.runHead);
        if (first._tag !== "Some" || !first.value.room) throw Error("Missing recovered group");
        assert.strictEqual(first.value.room.phase, "paused");
        assert.strictEqual(first.value.room.inline.replies.length, 6);
        assert.strictEqual(used.length, 6);

        yield* recovered.command({
          threadId,
          version: first.value.room.version,
          action: { type: "leaveThread" },
        });
        yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json='{"modelSelection":{"instanceId":"private-5","model":"other/custom"}}' WHERE thread_id=${threadId}`;
        yield* sql`UPDATE orchestration_v2_projection_runs SET provider='private-5',provider_instance_id='private-5',payload_json=json_set(payload_json,'$.modelSelection.model','other/custom') WHERE thread_id=${threadId}`;
        const solo = yield* recovered.subscribe(threadId).pipe(Stream.runHead);
        if (solo._tag !== "Some" || !solo.value.room || !solo.value.consent)
          throw Error("Missing selection");
        yield* recovered.command({
          threadId,
          version: solo.value.room.version,
          consent: solo.value.consent,
          action: {
            type: "joinThread",
            anchor: "next",
            primary: { instanceId: "private-5", model: "other/custom" },
            guest: {
              instanceId: "private-1",
              model: "sol",
              options: [{ id: "reasoningEffort", value: "high" }],
            },
          },
        });
        assert.strictEqual(used.length, 6);
        yield* advance(3);
        yield* recovered.subscribe(threadId).pipe(
          Stream.filter((s) => s.room?.phase === "paused"),
          Stream.runHead,
        );
        assert.deepEqual(used.slice(6), ["private-1", "private-5"]);

        // Codex echoes the whole prompt before its error, so a discussion about limits is not one.
        const prompt = "Is our API usage limit too low? ".padEnd(2000, "x");
        for (const [index, [error, action]] of (
          [
            ["ERROR: You’ve hit your usage limit. Try again at 6:00 AM.", "LIMITED"],
            ["ERROR: stream disconnected", "UNAVAILABLE"],
          ] as const
        ).entries()) {
          failure = prompt + error;
          const anchor = `skip-${index}`;
          yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json) VALUES
           (${anchor},'group','run','assistant',0,'2026','2026','{"text":"Block Friday.","attachments":[]}')`;
          yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
           VALUES (${anchor},'group','run',${10 + index},'assistant_message','completed','2026',${JSON.stringify({ messageId: anchor })})`;
          yield* advance(4 + index);
          const skipped = yield* recovered.subscribe(threadId).pipe(
            Stream.filter((s) => s.room?.phase === "paused" && s.room.inline.anchor === anchor),
            Stream.runHead,
          );
          assert.strictEqual(
            skipped._tag === "Some" &&
              skipped.value.room?.inline.reactions?.find(
                (r) => r.anchor === anchor && r.speaker.instanceId === "private-1",
              )?.action,
            action,
          );
        }

        // A participant still thinking at the limit is asked once more to think less.
        failure = undefined;
        const asked = yield* Queue.unbounded<void>();
        thinkingLong = Queue.offer(asked, undefined);
        used.length = 0;
        yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json) VALUES
         ('slow','group','run','assistant',0,'2026','2026','{"text":"Block Friday.","attachments":[]}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
         VALUES ('slow','group','run',20,'assistant_message','completed','2026','{"messageId":"slow"}')`;
        yield* advance(6);
        yield* Queue.take(asked);
        assert.isEmpty(used);
        yield* TestClock.adjust("80 seconds");
        const answered = yield* recovered.subscribe(threadId).pipe(
          Stream.filter((s) => !!s.room?.inline.replies.some((r) => r.anchor === "slow")),
          Stream.runHead,
        );
        assert.strictEqual(used[0], "private-1");
        assert.isFalse(
          answered._tag === "Some" &&
            answered.value.room?.inline.reactions?.some(
              (r) => r.anchor === "slow" && r.action === "UNAVAILABLE",
            ),
        );
      }).pipe(Effect.provide(Layer.fresh(roomsLayer.pipe(Layer.provideMerge(Milestones.layer)))));
    }).pipe(
      Effect.provide(
        roomsLayer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              layer,
              Sqlite.layerMemory,
              Milestones.layer,
              NodeCrypto.layer,
              providerUpdates,
              Layer.succeed(ServerConfig)({ stateDir: "/unused" } as ServerConfig["Service"]),
            ),
          ),
        ),
      ),
    );
  },
);
