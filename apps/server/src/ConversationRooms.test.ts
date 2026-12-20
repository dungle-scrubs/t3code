import * as Milestones from "./milestones/MilestoneHub.ts";
import { MilestoneId, RunId } from "@t3tools/contracts";
import { ServerSettingsService } from "./serverSettings.ts";
import { previousDiscussion } from "./rooms/inline.ts";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { ThreadId, type ConversationRoom } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { makeRooms, type RoomProviderInput } from "./ConversationRooms.ts";
import * as Executor from "./orchestration-v2/ThreadCommandExecutor.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
const threadId = ThreadId.make("room");
const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json) VALUES ('room','project','discussion','codex','full-access','default','2026','2026','{}')`;
});
const fixture = (invoke: (input: RoomProviderInput) => Effect.Effect<string>, consent?: string) =>
  makeRooms({
    ...(consent ? { consent: Effect.succeed(consent) } : {}),
    access: () => Effect.succeed({ simulated: false, primaryCanReply: true, labels: [] }),
    invoke: (input) => invoke(input).pipe(Effect.map((text) => ({ text }))),
    dev: false,
    accounts: () => Effect.succeed([]),
  });
const waitFor = (
  rooms: Effect.Success<ReturnType<typeof fixture>>,
  phase: ConversationRoom["phase"],
) =>
  rooms.subscribe(threadId).pipe(
    Stream.filter((s) => s.room?.phase === phase),
    Stream.runHead,
    Effect.map((x) => {
      assert.isTrue(x._tag === "Some" && !!x.value.room);
      if (x._tag === "None" || !x.value.room) throw Error("Missing room");
      return x.value.room;
    }),
  );
const layer = Layer.mergeAll(
  ServerSettingsService.layerTest({ groupConversationsEnabled: true }),
  Milestones.layer,
  Sqlite.layerMemory,
  NodeCrypto.layerSecureRandom,
  Executor.layer,
);
it.layer(layer)("Inline discussion", (test) => {
  test.effect("cycles anonymous guests, skips passes and caps the group at two replies", () =>
    Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,payload_json)
      VALUES ('run','room',1,'private-primary','private-primary','completed','2026','{"userMessageId":"question","modelSelection":{"model":"openai-codex/gpt-6.3-astra"}}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json) VALUES
      ('question','room','run','user',0,'2026','2026','{"createdBy":"user","creationSource":"web","text":"Can I take Friday off?","attachments":[]}'),
      ('answer','room','run','assistant',0,'2026','2026','{"text":"Codex suggests blocking Friday on your calendar.","attachments":[]}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
      VALUES ('item','room','run',1,'assistant_message','completed','2026','{"messageId":"answer"}')`;
      const primary = { instanceId: "private-primary", model: "openai-codex/gpt-6.3-astra" };
      const guest = { instanceId: "private-guest", model: "zai/glm-5.3" };
      const second = { instanceId: "codex-work", model: "gpt-6.1-sol" };
      const third = { instanceId: "claude-work", model: "claude-opus-5-5" };
      const calls: RoomProviderInput[] = [];
      const calledWithoutClient = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const rooms = yield* fixture((input) => {
        calls.push(input);
        if (calls.length === 8)
          return Effect.andThen(Deferred.succeed(started, undefined), Effect.never).pipe(
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          );
        if (calls.length === 7)
          return Effect.as(
            Deferred.succeed(calledWithoutClient, undefined),
            '{"action":"SPEAK","text":"Idea 7"}',
          );
        return Effect.succeed(
          calls.length === 1
            ? '{"action":"PASS","text":""}'
            : JSON.stringify({ action: "SPEAK", text: "Idea " + calls.length }),
        );
      }, "ok");
      const join = {
        threadId,
        version: 0,
        consent: "ok",
        action: {
          type: "joinThread" as const,
          primary,
          guest,
          anchor: "answer",
          additionalGuests: [second, third],
        },
      };
      yield* rooms.command(join);
      const paused = yield* waitFor(rooms, "paused");
      assert.deepEqual(
        calls.map((c) => c.model),
        [guest.model, second.model, third.model],
      );
      assert.strictEqual(paused.inline?.replies.length, 2);
      assert.include(calls[2]?.prompt ?? "", "Idea 2");
      assert.isTrue(
        calls.every((c) => !/private-|glm|codex|deepseek|minimax|claude|opus|gpt/i.test(c.prompt)),
      );
      yield* Effect.flip(
        rooms.command({
          ...join,
          version: paused.version,
          action: {
            ...join.action,
            additionalGuests: [],
            guest: { ...guest, model: "zai/glm-5.4" },
          },
        }),
      );
      yield* rooms.command({
        ...join,
        version: paused.version,
        action: { type: "leaveThread", guest: second },
      });
      const smaller = yield* waitFor(rooms, "paused");
      assert.deepEqual(
        smaller.seats.map((s) => s.model),
        [primary.model, guest.model, third.model],
      );
      assert.deepEqual(smaller.inline?.replies, paused.inline?.replies);
      yield* Effect.flip(
        rooms.command({
          ...join,
          version: smaller.version,
          action: { ...join.action, additionalGuests: [] },
        }),
      );
      yield* rooms.command({
        ...join,
        version: smaller.version,
        action: { ...join.action, guest: second, additionalGuests: [] },
      });
      const full = yield* waitFor(rooms, "paused");
      assert.strictEqual(full.seats.length, 4);
      assert.strictEqual(calls.length, 3);
      yield* rooms.command({
        ...join,
        version: full.version,
        action: { type: "continueDiscussion", anchor: "answer" },
      });
      const continued = yield* waitFor(rooms, "paused");
      assert.strictEqual(continued.inline?.replies.length, 4);
      assert.strictEqual(calls.length, 5);
      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,payload_json)
      VALUES ('mobile-run','room',2,'private-primary','private-primary','completed','2026','{"userMessageId":"mobile-q","modelSelection":{"model":"openai-codex/gpt-6.3-astra"}}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json) VALUES
      ('mobile-q','room','mobile-run','user',0,'2026','2026','{"createdBy":"user","creationSource":"mobile","text":"How about Monday?","attachments":[]}'),
      ('mobile-a','room','mobile-run','assistant',0,'2026','2026','{"text":"Keep Monday open.","attachments":[]}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
      VALUES ('mobile-item','room','mobile-run',1,'assistant_message','completed','2026','{"messageId":"mobile-a"}')`;
      const hub = yield* Milestones.MilestoneHub;
      const completion = {
        id: MilestoneId.make("mobile-complete"),
        type: "thread.run_settled" as const,
        threadId,
        runId: RunId.make("mobile-run"),
        projectId: null,
        parentThreadId: null,
        isSubagentChild: false,
        actor: { type: "agent" as const },
        occurredAt: "2026-12-20T00:00:00.000Z",
        outcome: "completed" as const,
      };
      yield* hub.publish({
        ...completion,
        id: MilestoneId.make("earlier"),
        runId: RunId.make("run"),
      });
      yield* hub.publish(completion);
      yield* hub.publish(completion);
      yield* Deferred.await(calledWithoutClient);
      const automatic = yield* waitFor(rooms, "paused");
      assert.strictEqual(automatic.inline.anchor, "mobile-a");
      assert.include(calls[5]?.prompt ?? "", "How about Monday?");
      assert.include(yield* previousDiscussion(sql, threadId, 3, primary), "Idea 7");
      assert.deepEqual(
        calls.slice(5).map((c) => c.model),
        [third.model, second.model],
      );
      yield* rooms.command({
        ...join,
        version: automatic.version,
        action: { type: "continueDiscussion", anchor: "mobile-a" },
      });
      yield* Deferred.await(started);
      yield* rooms.interruptForRun(threadId, 2);
      assert.isFalse(yield* Deferred.isDone(interrupted));
      yield* rooms.interruptForRun(threadId, 3);
      yield* Deferred.await(interrupted);
      assert.deepEqual((yield* waitFor(rooms, "paused")).inline.replies, automatic.inline.replies);
    }),
  );
});
it.layer(layer)("Single guest", (test) => {
  test.effect("binds two anonymous replies to one answer and yields to human interruption", () =>
    Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,payload_json)
      VALUES ('run','room',1,'private-primary','private-primary','completed','2026','{"userMessageId":"question","modelSelection":{"model":"openai-codex/gpt-6.3-astra"}}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json) VALUES
      ('question','room','run','user',0,'2026','2026','{"createdBy":"user","creationSource":"web","text":"Can I take Friday off?","attachments":[]}'),
      ('answer','room','run','assistant',0,'2026','2026','{"text":"Codex suggests blocking Friday on your calendar.","attachments":[]}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
      VALUES ('item','room','run',1,'assistant_message','completed','2026','{"messageId":"answer"}')`;
      const calls: RoomProviderInput[] = [];
      const started = yield* Deferred.make<void>();
      const pending = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const rooms = yield* fixture((input) => {
        calls.push(input);
        if (calls.length === 7)
          return Effect.andThen(Deferred.succeed(pending, undefined), Effect.never).pipe(
            Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
          );
        if (calls.length >= 4) return Effect.succeed('{"action":"PASS","text":""}');
        if (calls.length === 3)
          return Effect.andThen(Deferred.succeed(started, undefined), Effect.never);
        return Effect.succeed(
          calls.length === 1
            ? '{"action":"SPEAK","text":"Keep existing bookings?"}'
            : '{"action":"SPEAK","text":"Yes, flag conflicts."}',
        );
      });
      const primary = { instanceId: "private-primary", model: "openai-codex/gpt-6.3-astra" };
      const guest = { instanceId: "private-guest", model: "zai/glm-5.3" };
      const join = {
        threadId,
        version: 0,
        consent: "ok",
        action: { type: "joinThread" as const, anchor: "answer", primary, guest },
      };
      yield* rooms.command(join);
      yield* Effect.flip(rooms.command(join));
      const paused = yield* waitFor(rooms, "paused");
      assert.strictEqual(calls.length, 2);
      assert.deepEqual(
        paused.inline?.replies.map((r) => r.speaker),
        [guest, primary],
      );
      assert.isTrue(calls.every((c) => !/private-|astra|glm|codex/i.test(c.prompt)));
      assert.include(calls[0]?.prompt ?? "", "blocking Friday");
      assert.include(calls[1]?.prompt ?? "", "Keep existing bookings?");
      const notes = yield* previousDiscussion(sql, threadId, 2, primary);
      assert.include(notes, "Keep existing bookings?");
      assert.include(notes, "Do not delegate");
      assert.strictEqual(yield* previousDiscussion(sql, threadId, 2, guest), "");
      assert.notMatch(notes, /private-|astra|glm|codex/i);
      assert.strictEqual(yield* previousDiscussion(sql, threadId, 3, primary), "");
      yield* rooms.command({
        ...join,
        version: paused.version,
        action: { type: "continueDiscussion", anchor: "answer" },
      });
      yield* Deferred.await(started);
      const running = yield* waitFor(rooms, "answer");
      yield* rooms.command({
        threadId,
        version: running.version,
        action: { type: "interruptDiscussion" },
      });
      const interrupted = yield* waitFor(rooms, "paused");
      assert.strictEqual(interrupted.inline?.replies.length, 2);
      assert.strictEqual(interrupted.reason, "Discussion stopped.");
      yield* rooms.command({
        ...join,
        version: interrupted.version,
        action: { type: "continueDiscussion", anchor: "answer" },
      });
      const passed = yield* waitFor(rooms, "paused");
      assert.strictEqual(passed.reason, "Passed");
      yield* rooms.command({
        threadId,
        version: passed.version,
        action: { type: "leaveThread" },
      });
      const ended = yield* waitFor(rooms, "ended");
      assert.deepEqual(ended.inline?.replies, paused.inline?.replies);
      assert.strictEqual(yield* previousDiscussion(sql, threadId, 2, primary), "");
      assert.strictEqual(calls.length, 4);
      yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json) VALUES
      ('followup','room','run','assistant',0,'2026','2026','{"text":"Keep all accepted bookings.","attachments":[]}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
      VALUES ('followup-item','room','run',2,'assistant_message','completed','2026','{"messageId":"followup"}')`;
      const rejoin = { ...join, action: { ...join.action, anchor: "followup" } };
      yield* rooms.command({ ...rejoin, version: ended.version });
      const silent = yield* waitFor(rooms, "paused");
      const context = yield* previousDiscussion(sql, threadId, 2, primary);
      assert.include(context, "Do not delegate");
      assert.notMatch(context, /private-|astra|glm|codex/i);
      yield* Effect.flip(rooms.command({ ...rejoin, version: silent.version, consent: "ok" }));
      yield* rooms.command({ ...rejoin, version: silent.version, consent: "renewed" });
      const renewed = yield* waitFor(rooms, "paused");
      assert.deepEqual(renewed.inline?.replies, silent.inline?.replies);
      assert.strictEqual(calls.length, 5);
      const second = { ...guest, model: "minimax/MiniMax-M4" };
      const resume = { ...rejoin, version: renewed.version, consent: "next" };
      yield* Effect.flip(rooms.command({ ...resume, action: { ...rejoin.action, guest: second } }));
      yield* rooms.command({ ...resume, action: { ...rejoin.action, additionalGuests: [second] } });
      const expanded = yield* waitFor(rooms, "paused");
      assert.deepEqual(
        expanded.seats.map((s) => s.model),
        [primary.model, guest.model, second.model],
      );
      assert.deepEqual(
        calls.slice(5).map((c) => c.model),
        [second.model],
      );
      yield* rooms.command({
        ...resume,
        version: expanded.version,
        action: { type: "continueDiscussion", anchor: "followup" },
      });
      yield* Deferred.await(pending);
      const settings = yield* ServerSettingsService;
      yield* settings.updateSettings({ groupConversationsEnabled: false });
      yield* Deferred.await(cancelled);
      const empty = yield* rooms.subscribe(threadId).pipe(Stream.runHead);
      assert.strictEqual(empty._tag === "Some" && empty.value.room, null);
      const denied = yield* Effect.flip(rooms.command(join));
      assert.strictEqual(denied.message, "Group conversations are off.");
      yield* settings.updateSettings({ groupConversationsEnabled: true });
      const restored = yield* waitFor(rooms, "paused");
      assert.deepEqual(restored.inline.replies, expanded.inline.replies);
      assert.deepEqual(restored.seats, expanded.seats);
      assert.strictEqual(calls.length, 7);
    }),
  );
});
