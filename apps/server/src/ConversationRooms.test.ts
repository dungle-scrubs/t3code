import * as Milestones from "./milestones/MilestoneHub.ts";
import { MilestoneId } from "@t3tools/contracts/milestones";
import { RunId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ServerSettingsService } from "./serverSettings.ts";
import { groupNote, previousDiscussion, readContribution, threadHistory } from "./rooms/inline.ts";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type { ConversationRoom } from "@t3tools/contracts/conversationRoom";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import {
  participantReplyMessageId,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as DateTime from "effect/DateTime";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { makeRooms, ParticipantUnavailable, type RoomProviderInput } from "./ConversationRooms.ts";
import type { LocalParticipants, PrivateTask } from "./rooms/localParticipants.ts";
import { sanitizeGuestText } from "./rooms/coordinator.ts";
import * as Executor from "./orchestration-v2/ThreadCommandExecutor.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
const threadId = ThreadId.make("room");
const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json) VALUES ('room','project','discussion','codex','full-access','default','2026','2026','{}')`;
});
const seedExchange = Effect.fn("seedExchange")(function* ({
  run = "run",
  ordinal = 1,
  questionId = "question",
  answerId = "answer",
  question,
  answer,
  context,
}: {
  run?: string;
  ordinal?: number;
  questionId?: string;
  answerId?: string;
  question: string;
  answer: string;
  context?: unknown;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,payload_json)
    VALUES (${run},'room',${ordinal},'private-primary','private-primary','completed','2026',${JSON.stringify(
      {
        userMessageId: questionId,
        modelSelection: { model: "openai-codex/gpt-6.3-astra" },
      },
    )})`;
  yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json) VALUES
    (${questionId},'room',${run},'user',0,'2026','2026',${JSON.stringify({
      createdBy: "user",
      creationSource: "web",
      text: question,
      attachments: [],
      ...(context ? { context } : {}),
    })}),
    (${answerId},'room',${run},'assistant',0,'2026','2026',${JSON.stringify({
      text: answer,
      attachments: [],
    })})`;
  yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
    VALUES (${`${run}-item`},'room',${run},${ordinal},'assistant_message','completed','2026',${JSON.stringify(
      {
        messageId: answerId,
      },
    )})`;
});
/** A run the provider started itself: its user message is a wake, not something the human wrote. */
const seedWake = Effect.fn("seedWake")(function* ({
  run = "run",
  ordinal = 2,
  wakeId = "wake",
  answers,
}: {
  run?: string;
  ordinal?: number;
  wakeId?: string;
  answers: ReadonlyArray<{ id: string; text: string }>;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,payload_json)
    VALUES (${run},'room',${ordinal},'private-primary','private-primary','completed','2026',${JSON.stringify(
      {
        userMessageId: wakeId,
        modelSelection: { model: "openai-codex/gpt-6.3-astra" },
      },
    )})`;
  yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
    VALUES (${wakeId},'room',${run},'user',0,'2026','2026',${JSON.stringify({
      createdBy: "agent",
      creationSource: "provider",
      text: "Background task bt_42 finished.",
      attachments: [],
      notification: {
        source: { kind: "background_task" },
        outcome: "completed",
        summary: "bt_42 finished",
        detail: "private task metadata",
      },
    })})`;
  for (const [index, answer] of answers.entries()) {
    yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
      VALUES (${answer.id},'room',${run},'assistant',0,'2026','2026',${JSON.stringify({
        text: answer.text,
        attachments: [],
      })})`;
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
      VALUES (${`${run}-item-${answer.id}`},'room',${run},${ordinal * 10 + index},'assistant_message','completed','2026',${JSON.stringify(
        {
          messageId: answer.id,
        },
      )})`;
  }
});
/** A message the user sent while the reply was still being written. */
const seedSteer = Effect.fn("seedSteer")(function* (
  run: string,
  ordinal: number,
  text: string,
  attachments: ReadonlyArray<unknown> = [],
) {
  const sql = yield* SqlClient.SqlClient;
  const id = `${run}-steer-${ordinal}`;
  yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
    VALUES (${id},'room',${run},'user',0,'2026','2026',${JSON.stringify({ createdBy: "user", creationSource: "web", text, attachments })})`;
  yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
    VALUES (${`${id}-item`},'room',${run},${ordinal},'user_message','completed','2026',${JSON.stringify({ messageId: id, inputIntent: "steer" })})`;
});
const primarySeat = { instanceId: "private-primary", model: "openai-codex/gpt-6.3-astra" };
const guestSeat = { instanceId: "private-guest", model: "zai/glm-5.3" };
type RoomAccess = Parameters<typeof makeRooms>[0]["access"];
/** The live labels of the seats, so the room masks what a participant would recognise. */
const labelledAccess: RoomAccess = () =>
  Effect.succeed({
    simulated: false,
    primaryCanReply: true,
    labels: ["Work Account", "kevin@example.com", "Neon"],
  });
const fixture = (
  invoke: (input: RoomProviderInput) => Effect.Effect<string, ParticipantUnavailable>,
  consent?: string | (() => string),
  access?: RoomAccess,
  localParticipants?: LocalParticipants,
) =>
  makeRooms({
    ...(localParticipants ? { localParticipants } : {}),
    ...(consent
      ? { consent: typeof consent === "string" ? Effect.succeed(consent) : Effect.sync(consent) }
      : {}),
    access:
      access ?? (() => Effect.succeed({ simulated: false, primaryCanReply: true, labels: [] })),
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
/** The room as it stands once it matches, so a stale snapshot never answers the wait. */
const waitForRoom = (
  rooms: Effect.Success<ReturnType<typeof fixture>>,
  match: (room: ConversationRoom | null) => boolean,
) =>
  rooms.subscribe(threadId).pipe(
    Stream.filter((s) => match(s.room)),
    Stream.runHead,
    Effect.map((x) => {
      assert.isTrue(x._tag === "Some" && !!x.value.room);
      if (x._tag === "None" || !x.value.room) throw Error("Missing room");
      return x.value.room;
    }),
  );
const beforeInvite = seedExchange({
  run: "before",
  ordinal: 0,
  questionId: "old-q",
  answerId: "old-a",
  question: "Prior question",
  answer: "Prior answer",
});
const settled = Effect.fn("settled")(function* (runId: string, tag = "done") {
  const hub = yield* Milestones.MilestoneHub;
  yield* hub.publish({
    id: MilestoneId.make(`settled-${runId}-${tag}`),
    type: "thread.run_settled" as const,
    threadId,
    runId: RunId.make(runId),
    projectId: null,
    parentThreadId: null,
    isSubagentChild: false,
    actor: { type: "agent" as const },
    occurredAt: "2026-12-21T00:00:00.000Z",
    outcome: "completed" as const,
  });
});
const layer = Layer.mergeAll(
  ServerSettingsService.layerTest({ groupConversationsEnabled: true }),
  Milestones.layer,
  Sqlite.layerMemory,
  NodeCrypto.layerSecureRandom,
  Executor.layer,
);
it.layer(layer)("Thread model handoff", (test) => {
  test.effect("swaps the lead and guest without changing names or replaying the last answer", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* beforeInvite;
      const calls: RoomProviderInput[] = [];
      const rooms = yield* fixture((input) => {
        calls.push(input);
        return Effect.succeed('{"action":"HUMAN","text":"Which time?"}');
      }, "ok");
      const sql = yield* SqlClient.SqlClient;
      const other = { instanceId: "third", model: "other" };
      yield* rooms.command({
        threadId,
        version: 0,
        consent: "ok",
        action: {
          type: "joinThread",
          primary: primarySeat,
          guest: guestSeat,
          additionalGuests: [other],
          anchor: "old-a",
        },
      });
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=${JSON.stringify({ modelSelection: guestSeat })} WHERE thread_id=${threadId}`;
      yield* rooms.interruptForRun(threadId, 1);
      const switched = yield* waitFor(rooms, "human");
      assert.deepEqual(switched.seats, [
        { ...guestSeat, alias: "B" },
        { ...primarySeat, alias: "A" },
        { ...other, alias: "C" },
      ]);
      assert.strictEqual(calls.length, 0);
      assert.include(
        yield* previousDiscussion(sql, threadId, 1, guestSeat),
        "Your name here is Sam. Others: @Alex, @Riley",
      );
      yield* seedExchange({ question: "@Alex your take?", answer: "Over to you." });
      yield* sql`UPDATE orchestration_v2_projection_runs SET provider_instance_id=${guestSeat.instanceId},payload_json=json_set(payload_json,'$.modelSelection.model',${guestSeat.model}) WHERE run_id='run'`;
      yield* settled("run");
      const done = yield* waitForRoom(
        rooms,
        (r) => r?.inline.anchor === "answer" && r.phase !== "answer",
      );
      assert.strictEqual(calls[0]?.model, primarySeat.model);
      assert.include(calls[0]?.prompt ?? "", '["Sam","Over to you."]');
      assert.strictEqual(done.inline.replies[0]?.alias, "A");
      assert.include((yield* rooms.takeFollowup).command.text, "You are Sam");
    }),
  );
});

it.layer(layer)("Recover a switched room", (test) => {
  test.effect("keeps guests and history across restart and a full room switch", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* beforeInvite;
      const first = yield* fixture(
        () => Effect.succeed('{"action":"HUMAN","text":"Which time?"}'),
        "ok",
      );
      const sql = yield* SqlClient.SqlClient;
      const other = { instanceId: "third", model: "other" };
      yield* first.command({
        threadId,
        version: 0,
        consent: "ok",
        action: {
          type: "joinThread",
          primary: primarySeat,
          guest: guestSeat,
          additionalGuests: [other],
          anchor: "old-a",
        },
      });
      yield* seedExchange({ question: "Plan the rollout", answer: "Friday." });
      yield* settled("run");
      const before = yield* waitForRoom(first, (r) => r?.inline.replies.length === 1);
      const newLead = { instanceId: "fourth", model: "next" };
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=${JSON.stringify({ modelSelection: newLead })} WHERE thread_id=${threadId}`;
      const restarted = yield* fixture(() => Effect.die("No replay"), "ok");
      const restored = yield* waitFor(restarted, "human");
      assert.deepEqual(restored.seats, [
        { ...newLead, alias: "D" },
        ...before.seats.slice(1),
        { ...primarySeat, alias: "A" },
      ]);
      assert.deepEqual(restored.inline.replies, before.inline.replies);
      assert.deepEqual(restored.brief, before.brief);
      assert.include(yield* previousDiscussion(sql, threadId, 2, newLead), "Which time?");
      const replacement = { instanceId: "fifth", model: "last" };
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=${JSON.stringify({ modelSelection: replacement })} WHERE thread_id=${threadId}`;
      yield* restarted.interruptForRun(threadId, 2);
      const full = yield* waitFor(restarted, "human");
      assert.deepEqual(full.seats, [{ ...replacement, alias: "E" }, ...restored.seats.slice(1)]);
      yield* restarted.interruptForRun(threadId, 2);
      assert.strictEqual((yield* waitFor(restarted, "human")).version, full.version);
    }),
  );
});

for (const source of [
  "monitor",
  "tiny monitor",
  "mcp",
  "provider",
  "web",
  "attachment",
  "long answer",
  "server follow-up",
] as const) {
  it.layer(layer)("Silent invitations after " + source, (test) => {
    test.effect("adds and reconfirms guests silently, then shares only what they may read", () =>
      Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        yield* seedExchange({
          questionId: source === "server follow-up" ? "room-followup:room:before:1" : "question",
          question: source === "tiny monitor" ? "Q" : "Prior request".padEnd(470, "Q"),
          answer:
            source === "tiny monitor"
              ? "Z"
              : "Prior result".padEnd(source === "long answer" ? 12001 : 555, "Z"),
        });
        if (source === "attachment") {
          yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.attachments',json('[{"id":"file"}]')) WHERE role='user'`;
        } else if (source === "mcp") {
          yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.createdBy','agent','$.creationSource','mcp') WHERE role='user'`;
        } else if (source !== "web" && source !== "long answer") {
          const kind =
            source === "monitor" || source === "tiny monitor" ? "monitor" : "background_task";
          yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.createdBy','agent','$.creationSource',${source === "provider" ? "provider" : "server"},'$.notification.source.kind',${kind}) WHERE role='user'`;
        }
        let consent = "ok";
        const prompts: string[] = [];
        const rooms = yield* fixture(
          ({ prompt }) => {
            prompts.push(prompt);
            return Effect.succeed('{"action":"HUMAN","text":"Which time?"}');
          },
          () => consent,
        );
        const second = { instanceId: "another", model: "other" };
        const invite = (
          version: number,
          guest: typeof guestSeat,
          additionalGuests: (typeof guestSeat)[] = [],
        ) =>
          rooms.command({
            threadId,
            version,
            consent,
            action: {
              type: "joinThread",
              primary: primarySeat,
              guest,
              additionalGuests,
              anchor: "answer",
            },
          });
        yield* invite(0, guestSeat);
        const first = yield* waitFor(rooms, "human");
        assert.strictEqual(first.seats.length, 2);
        yield* invite(first.version, second);
        const both = yield* waitFor(rooms, "human");
        assert.strictEqual(both.seats.length, 3);
        consent = "renewed";
        yield* invite(both.version, guestSeat, [second]);
        const confirmed = yield* waitFor(rooms, "human");
        assert.deepEqual(confirmed.seats, both.seats);
        assert.isEmpty(confirmed.messages);
        assert.isEmpty(prompts);
        yield* seedExchange({
          run: "next",
          ordinal: 2,
          questionId: "new-q",
          answerId: "new-a",
          question: "Can we meet?",
          answer: "Friday works.",
        });
        yield* settled("next");
        yield* waitForRoom(rooms, (r) => r?.inline.anchor === "new-a" && r.phase === "human");
        assert.lengthOf(prompts, 1);
        assert.include(prompts[0]!, "Can we meet?");
        assert.notInclude(prompts[0]!, "room-followup:room");
        const readable = source === "web" || source === "long answer";
        assert.strictEqual(prompts[0]!.includes("Prior request"), readable);
        // Work the provider or the group itself started is shared without the note that started it.
        assert.strictEqual(
          prompts[0]!.includes("Prior result"),
          readable || source === "provider" || source === "server follow-up",
        );
      }),
    );
  });
}

for (const status of ["interrupted", "cancelled", "running", "empty"] as const) {
  it.layer(layer)("Invite during " + status, (test) => {
    test.effect("waits for the next prompt even if the current run finishes", () =>
      Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        if (status !== "empty") {
          yield* seedExchange({ question: "Earlier prompt", answer: "In progress" });
          yield* sql`UPDATE orchestration_v2_projection_runs SET status=${status} WHERE run_id='run'`;
          yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE run_id='run'`;
        }
        const prompts: string[] = [];
        const rooms = yield* fixture(({ prompt }) => {
          prompts.push(prompt);
          return Effect.succeed('{"action":"HUMAN","text":"Which day?"}');
        }, "ok");
        yield* rooms.command({
          threadId,
          consent: "ok",
          version: 0,
          action: { type: "joinThread", primary: primarySeat, guest: guestSeat, anchor: null },
        });
        const joined = yield* waitFor(rooms, "human");
        assert.strictEqual(joined.seats.length, 2);
        assert.isEmpty(prompts);
        if (status === "running") {
          yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed' WHERE run_id='run'`;
          yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json) VALUES ('finished','room','run',1,'assistant_message','completed','2026','{"messageId":"answer"}')`;
          yield* settled("run");
        }
        yield* seedExchange({
          run: "next",
          ordinal: 2,
          questionId: "q2",
          answerId: "a2",
          question: "Next prompt",
          answer: "Friday.",
        });
        yield* settled("next");
        yield* waitForRoom(rooms, (r) => r?.inline.run === "next" && r.phase === "human");
        assert.lengthOf(prompts, 1);
        assert.include(prompts[0]!, "Next prompt");
        // A turn that did not finish has no answer to share.
        assert.strictEqual(prompts[0]!.includes("Earlier prompt"), status === "running");
      }),
    );
  });
}

it.layer(layer)("Invite during a main reply with existing guests", (test) => {
  test.effect("only the original guest answers the current prompt", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* beforeInvite;
      const speakers: string[] = [];
      const rooms = yield* fixture(({ model }) => {
        speakers.push(model);
        return Effect.succeed('{"action":"HUMAN","text":"Which day?"}');
      }, "ok");
      yield* rooms.command({
        threadId,
        version: 0,
        consent: "ok",
        action: { type: "joinThread", primary: primarySeat, guest: guestSeat, anchor: "old-a" },
      });
      const initial = yield* waitFor(rooms, "human");
      const sql = yield* SqlClient.SqlClient;
      yield* seedExchange({ ordinal: 2, question: "When?", answer: "Friday." });
      yield* sql`UPDATE orchestration_v2_projection_runs SET status='running' WHERE run_id='run'`;
      const second = { ...guestSeat, model: "other" };
      yield* rooms.command({
        threadId,
        version: initial.version,
        consent: "ok",
        action: { type: "joinThread", primary: primarySeat, guest: second, anchor: null },
      });
      yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed' WHERE run_id='run'`;
      yield* settled("run");
      const done = yield* waitForRoom(rooms, (r) => r?.inline.run === "run" && r.phase === "human");
      assert.strictEqual(done.seats.length, 3);
      assert.deepEqual(speakers, [guestSeat.model]);
      yield* seedExchange({
        run: "next",
        ordinal: 3,
        questionId: "q2",
        answerId: "a2",
        question: "@Riley your opinion?",
        answer: "Friday.",
      });
      yield* settled("next");
      yield* waitForRoom(rooms, (r) => r?.inline.run === "next" && r.phase === "human");
      assert.deepEqual(speakers, [guestSeat.model, second.model]);
    }),
  );
});

for (const confirm of [false, true]) {
  it.layer(layer)(
    confirm ? "Confirm and invite during guest reply" : "Invite during guest reply",
    (test) => {
      test.effect("keeps the reply and delays the new guest until the next prompt", () =>
        Effect.gen(function* () {
          yield* seed;
          yield* beforeInvite;
          const started = yield* Deferred.make<void>();
          const finish = yield* Deferred.make<void>();
          const speakers: string[] = [];
          const rooms = yield* makeRooms({
            consent: Effect.succeed("ok"),
            invitationAccounts: () => Effect.succeed({ A: "primary", B: "guest", C: "other" }),
            access: labelledAccess,
            dev: false,
            accounts: () => Effect.succeed([]),
            invoke: ({ model }) =>
              Effect.gen(function* () {
                speakers.push(model);
                if (speakers.length === 1) {
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(finish);
                }
                return { text: '{"action":"HUMAN","text":"Which day?"}' };
              }),
          });
          yield* rooms.command({
            threadId,
            consent: "ok",
            version: 0,
            action: { type: "joinThread", primary: primarySeat, guest: guestSeat, anchor: "old-a" },
          });
          yield* seedExchange({ question: "When?", answer: "Friday." });
          yield* settled("run");
          yield* Deferred.await(started);
          const current = yield* waitFor(rooms, "answer");
          const second = { ...guestSeat, model: "other" };
          yield* rooms.command({
            threadId,
            consent: "ok",
            version: current.version,
            action: {
              type: "joinThread",
              primary: primarySeat,
              guest: confirm ? guestSeat : second,
              ...(confirm ? { additionalGuests: [second] } : {}),
              anchor: "answer",
            },
          });
          const joined = yield* waitForRoom(rooms, (r) => !!r && r.version > current.version);
          assert.strictEqual(joined.phase, "answer");
          assert.strictEqual(joined.seats.length, 3);
          const active = yield* rooms.subscribe(threadId).pipe(Stream.runHead);
          assert.isTrue(active._tag === "Some" && active.value.responding);
          yield* Deferred.succeed(finish, undefined);
          const done = yield* waitFor(rooms, "human");
          assert.strictEqual(done.inline.replies[0]?.text, "Which day?");
          assert.deepEqual(speakers, [guestSeat.model]);
          yield* seedExchange({
            run: "next",
            ordinal: 2,
            questionId: "q2",
            answerId: "a2",
            question: "@Riley your opinion?",
            answer: "Friday.",
          });
          yield* settled("next");
          yield* waitForRoom(rooms, (r) => r?.inline.run === "next" && r.phase === "human");
          assert.deepEqual(speakers, [guestSeat.model, second.model]);
        }),
      );
    },
  );
}
it.layer(layer)("Reinvite after restart", (test) => {
  test.effect(
    "confirms all guests after a group follow-up even if readiness recovers during the click",
    () =>
      Effect.gen(function* () {
        yield* seed;
        yield* beforeInvite;
        const consent = "ok";
        let identity = "initial";
        let calls = 0;
        const rooms = yield* makeRooms({
          consent: Effect.succeed(consent),
          invitationAccounts: () => Effect.succeed({ A: "primary", B: identity, C: "other" }),
          checkSignIns: () =>
            Effect.sync(() => {
              if (identity === "loading") identity = "renewed";
            }),
          access: labelledAccess,
          invoke: () => {
            calls++;
            return Effect.die("No replay");
          },
          dev: false,
          accounts: () => Effect.succeed([]),
        });
        const action = {
          type: "joinThread" as const,
          primary: primarySeat,
          guest: guestSeat,
          additionalGuests: [{ instanceId: "second", model: "other" }],
          anchor: "old-a",
        };
        yield* rooms.command({ threadId, version: 0, consent, action });
        const group = yield* waitFor(rooms, "human");
        yield* seedExchange({
          questionId: "room-followup:room:before:1",
          question: "internal",
          answer: "Done.",
        });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.createdBy','agent','$.creationSource','server','$.notification.source.kind','background_task') WHERE role='user' AND run_id='run'`;
        identity = "renewed";
        yield* Effect.flip(rooms.command({ threadId, version: group.version, consent, action }));
        const rejoin = { ...action, anchor: "answer" };
        yield* rooms.command({ threadId, version: group.version, consent, action: rejoin });
        const renewed = yield* waitFor(rooms, "human");
        assert.deepEqual(renewed.seats, group.seats);
        assert.deepEqual(renewed.messages, []);
        assert.strictEqual(renewed.inline.anchor, "answer");
        identity = "loading";
        yield* rooms.command({ threadId, version: renewed.version, consent, action: rejoin });
        assert.strictEqual(calls, 0);
        assert.deepEqual((yield* waitFor(rooms, "human")).seats, group.seats);
      }),
  );
});

for (const scenario of [
  "clarification",
  "choice",
  "agreement",
  "handoff",
  "verification",
] as const) {
  it.layer(layer)("Group handback " + scenario, (test) => {
    test.effect("hands back once and expires when the thread advances", () =>
      Effect.gen(function* () {
        yield* seed;
        yield* beforeInvite;
        let calls = 0;
        const prompts: string[] = [];
        const rooms = yield* fixture(({ prompt }) => {
          prompts.push(prompt);
          calls++;
          const action =
            scenario === "choice"
              ? "HUMAN"
              : scenario === "agreement" || scenario === "handoff"
                ? "AGREE"
                : scenario === "verification"
                  ? calls === 1
                    ? "VERIFY"
                    : "PASS"
                  : calls < 6
                    ? "SPEAK"
                    : calls === 6
                      ? "CLARIFY"
                      : "DISAGREE";
          return Effect.succeed(JSON.stringify({ action, text: "Evidence " + calls }));
        }, "ok");
        yield* rooms.command({
          threadId,
          consent: "ok",
          version: 0,
          action: { type: "joinThread", primary: primarySeat, guest: guestSeat, anchor: "old-a" },
        });
        yield* seedExchange({ question: "Check the report", answer: "Results ready." });
        yield* settled("run");
        const job = yield* rooms.takeFollowup;
        assert.strictEqual(
          calls,
          scenario === "clarification" ? 12 : scenario === "verification" ? 2 : 1,
        );
        assert.isTrue(yield* job.current);
        assert.include(job.command.text, "Evidence 1");
        assert.notInclude(job.command.text, guestSeat.model);
        assert.include(job.command.text, "native question tool");
        assert.strictEqual(job.command.creationSource, "server");
        const done = yield* waitFor(rooms, scenario === "choice" ? "human" : "paused");
        if (scenario === "clarification") assert.strictEqual(done.usage?.[5]?.outcome, "CLARIFY");
        const idle = yield* rooms.subscribe(null).pipe(Stream.runHead);
        assert.deepEqual(idle._tag === "Some" && idle.value.workingRooms, []);
        yield* seedExchange({
          run: "next",
          ordinal: 2,
          questionId: job.command.messageId,
          answerId: "next-a",
          question: job.command.text,
          answer: "Verified. Start with cancellation tests.",
        });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.createdBy','agent','$.creationSource','server','$.notification',json(${JSON.stringify(job.command.notification)})) WHERE message_id=${job.command.messageId}`;
        assert.include(yield* previousDiscussion(sql, threadId, 3, primarySeat), "Evidence 1");
        assert.isFalse(yield* job.current);
        yield* settled("next");
        if (scenario === "handoff") {
          yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=${JSON.stringify({ modelSelection: guestSeat })} WHERE thread_id=${threadId}`;
          yield* rooms.interruptForRun(threadId, 3);
          assert.include(yield* previousDiscussion(sql, threadId, 3, guestSeat), "Evidence 1");
        }
        yield* seedExchange({
          run: "third",
          ordinal: 3,
          questionId: "new",
          answerId: "third-a",
          question:
            scenario === "handoff"
              ? "@Alex do you agree?"
              : scenario === "agreement"
                ? "@sam do you agree?"
                : "@Alex continue",
          answer:
            scenario === "handoff"
              ? "@Alex over to you."
              : scenario === "agreement"
                ? "@Sam, over to you."
                : "Done.",
        });
        if (scenario === "handoff")
          yield* sql`UPDATE orchestration_v2_projection_runs SET provider_instance_id=${guestSeat.instanceId},payload_json=json_set(payload_json,'$.modelSelection.model',${guestSeat.model}) WHERE run_id='third'`;
        yield* settled("third");
        const after = yield* waitForRoom(
          rooms,
          (r) => r?.inline.run === "third" && r.phase !== "answer",
        );
        if (scenario === "agreement" || scenario === "handoff") {
          const prompt = prompts.at(-1)!;
          assert.include(prompt, "Start with cancellation tests.");
          assert.include(prompt, "Evidence 1");
          assert.notInclude(prompt, "The group discussion ended");
          assert.include(prompt, "Prior answer");
          assert.strictEqual(calls, 2);
          return;
        }
        assert.strictEqual(after.inline.replies.length, done.inline.replies.length);
      }),
    );
  });
}
it.layer(layer)("Discussion turns", (test) => {
  test.effect(
    "alternates until agreement, then continues from the other speaker with a fresh cap",
    () =>
      Effect.gen(function* () {
        yield* seed;
        yield* beforeInvite;

        const calls: RoomProviderInput[] = [];
        const rooms = yield* fixture((input) => {
          calls.push(input);
          const action = ["DISAGREE", "PARTIAL", "AGREE"][calls.length - 1] ?? "SPEAK";
          return Effect.succeed(JSON.stringify({ action, text: "Point " + calls.length }));
        }, "ok");
        yield* rooms.command({
          threadId,
          consent: "ok",
          version: 0,
          action: { type: "joinThread", primary: primarySeat, guest: guestSeat, anchor: "old-a" },
        });
        yield* seedExchange({ question: "What now?", answer: "Start small." });
        yield* settled("run");

        const first = yield* waitFor(rooms, "paused");
        assert.deepEqual(
          first.inline.replies.map((r) => r.alias),
          ["B", "A", "B"],
        );
        assert.include(calls[2]!.prompt, "Point 2");
        const sql = yield* SqlClient.SqlClient;
        for (const prompt of [
          ...calls.map((c) => c.prompt),
          yield* previousDiscussion(sql, threadId, 2, primarySeat),
        ]) {
          assert.include(prompt, "Recompute material totals");
          assert.include(prompt, "Do not manufacture objections");
        }
        assert.strictEqual(first.reason, "Agreed");
        yield* rooms.command({
          threadId,
          consent: "ok",
          version: first.version,
          action: { type: "continueDiscussion", anchor: "answer" },
        });
        const next = yield* waitFor(rooms, "paused");
        assert.deepEqual(
          next.inline.replies.slice(3).map((r) => r.alias),
          ["A", "B", "A", "B", "A", "B"],
        );
        assert.strictEqual(calls.length, 9);
        assert.include(calls[8]!.prompt, "Start small.");
        assert.include(calls[8]!.prompt, "Point 8");
        assert.notInclude(calls[8]!.prompt, "Point 1");
        for (const reaction of next.inline.reactions ?? []) {
          const author = next.inline.replies.find((r) => r.id === reaction.replyId)?.alias ?? "A";
          assert.notStrictEqual(reaction.alias, author);
        }
      }),
  );
});
it.layer(layer)("Participant mentions", (test) => {
  test.effect("a named reply moves the addressed guest ahead without another turn", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* beforeInvite;

      const calls: RoomProviderInput[] = [];
      const rooms = yield* fixture((input) => {
        calls.push(input);
        return Effect.succeed(
          calls.length === 1
            ? '{"action":"SPEAK","text":"@Jordan, what about Friday?"}'
            : '{"action":"AGREE","text":"Friday works."}',
        );
      }, "ok");
      const seat = (model: string) => ({ instanceId: "private-primary", model });
      yield* rooms.command({
        threadId,
        version: 0,
        consent: "ok",
        action: {
          type: "joinThread",
          anchor: "old-a",
          primary: seat("openai-codex/gpt-6.3-astra"),
          guest: seat("one"),
          additionalGuests: [seat("two"), seat("three")],
        },
      });
      yield* seedExchange({ question: "When?", answer: "Friday." });
      yield* settled("run");

      const completed = yield* waitFor(rooms, "paused");
      assert.deepEqual(
        completed.inline.reactions?.map((r) => [r.alias, r.replyId, r.action]),
        [
          ["B", null, "SPEAK"],
          ["D", completed.inline.replies[0]!.id, "AGREE"],
          ["A", completed.inline.replies[1]!.id, "AGREE"],
          ["B", completed.inline.replies[2]!.id, "AGREE"],
          ["C", completed.inline.replies[3]!.id, "AGREE"],
        ],
      );
      assert.deepEqual(
        calls.map((c) => c.model),
        ["one", "three", primarySeat.model, "one", "two"],
      );
      assert.include(calls[1]!.prompt, "@Jordan, what about Friday?");
      assert.include(calls[1]!.prompt, "Reply to Sam");
      const sql = yield* SqlClient.SqlClient;
      yield* seedWake({ run: "wake-two", ordinal: 2, answers: [{ id: "a2", text: "Update." }] });
      yield* seedWake({
        run: "wake-three",
        ordinal: 3,
        wakeId: "wake3",
        answers: [{ id: "a3", text: "Update again." }],
      });
      const notes = yield* previousDiscussion(sql, threadId, 4, seat("openai-codex/gpt-6.3-astra"));
      assert.include(notes, "@Jordan");
      assert.include(notes, "Friday works.");
      assert.notMatch(notes, /Update|bt_42/);
      // A later turn still says who is in the group, without replies to an older answer.
      const later = yield* previousDiscussion(sql, threadId, 5, seat("openai-codex/gpt-6.3-astra"));
      assert.include(later, "Others: @Sam, @Riley, @Jordan");
      assert.notInclude(later, "[Prior discussion");
    }),
  );
});
it.layer(layer)("Inline discussion", (test) => {
  test.effect("cycles anonymous guests, skips passes and counts passes toward six calls", () =>
    Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* beforeInvite;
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
        if (calls.length === 19)
          return Effect.andThen(Deferred.succeed(started, undefined), Effect.never).pipe(
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          );
        if (calls.length === 18)
          return Effect.as(
            Deferred.succeed(calledWithoutClient, undefined),
            '{"action":"SPEAK","text":"Idea 18"}',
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
      yield* rooms.command({ ...join, action: { ...join.action, anchor: "old-a" } });
      yield* seedExchange({
        question: "Can I take Friday off?",
        answer: "Codex suggests blocking Friday on your calendar.",
      });
      yield* settled("run");

      const paused = yield* waitFor(rooms, "paused");
      assert.deepEqual(
        calls.map((c) => c.model),
        [guest.model, second.model, third.model, primary.model, guest.model, second.model],
      );
      assert.strictEqual(paused.inline?.replies.length, 5);
      assert.include(calls[2]?.prompt ?? "", "Idea 2");
      assert.strictEqual(paused.inline.reactions?.[0]?.action, "PASS");
      assert.isTrue(
        calls.every((c) => !/private-|glm|codex|deepseek|minimax|claude|opus|gpt/i.test(c.prompt)),
      );
      yield* rooms.command({
        ...join,
        version: paused.version,
        action: { type: "continueDiscussion", anchor: "answer" },
      });
      const continued = yield* waitFor(rooms, "paused");
      assert.strictEqual(continued.inline?.replies.length, 11);
      assert.strictEqual(calls.length, 12);
      assert.include(calls[6]!.prompt, "Idea 6");
      assert.include(calls[7]!.prompt, "Idea 7");
      assert.include(calls[7]!.prompt, "recommendation");
      assert.include(calls[7]!.prompt, "@Sam");
      yield* Effect.flip(
        rooms.command({
          ...join,
          version: continued.version,
          action: {
            ...join.action,
            additionalGuests: [],
            guest: { ...guest, model: "zai/glm-5.4" },
          },
        }),
      );
      yield* rooms.command({
        ...join,
        version: continued.version,
        action: { type: "leaveThread", guest: second },
      });
      const smaller = yield* waitFor(rooms, "paused");
      const counts = yield* rooms.subscribe(null).pipe(Stream.runHead);
      assert.strictEqual(
        counts._tag === "Some" && counts.value.groups?.["room"]?.aliases.length,
        3,
      );
      assert.deepEqual(
        smaller.seats.map((s) => s.model),
        [primary.model, guest.model, third.model],
      );
      assert.deepEqual(smaller.inline?.replies, continued.inline?.replies);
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
      const full = yield* waitFor(rooms, "human");
      assert.strictEqual(full.seats.length, 4);
      assert.strictEqual(calls.length, 12);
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
      assert.include(calls[12]?.prompt ?? "", "How about Monday?");
      assert.include(yield* previousDiscussion(sql, threadId, 3, primary), "Idea 18");
      assert.deepEqual(
        calls.slice(12).map((c) => c.model),
        [third.model, second.model, primary.model, guest.model, third.model, second.model],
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
it.layer(layer)("Thread history for participants", (test) => {
  test.effect(
    "includes text sent to the user mid-turn and marks an answer left out for a file",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        yield* seedExchange({ question: "What changed?", answer: "Summary of the change." });
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
        VALUES ('sent','room','run',0,'dynamic_tool','completed','2026',${JSON.stringify({
          toolName: "mcp__t3-code__send_to_user",
          input: { message: "Eleven findings, shown mid-turn." },
          output: {
            content: [
              {
                type: "text",
                text: JSON.stringify({ sentMessage: "Eleven findings, shown mid-turn." }),
              },
            ],
          },
        })}),
        ('other','room','run',0,'dynamic_tool','completed','2026',${JSON.stringify({
          toolName: "mcp__other__send_to_user",
          input: { message: "Not ours." },
          output: { content: [{ type: "text", text: '{"sentMessage":"Not ours."}' }] },
        })}),
        ('code-mode','room','run',1,'dynamic_tool','completed','2026',${JSON.stringify({
          toolName: "execute",
          output: '{"sent\\u004dessage":"Sent from code mode."}',
        })}),
        ('widget','room','run',4,'dynamic_tool','completed','2026',${JSON.stringify({
          toolName: "execute",
          output: '{"sentMessage":"Hidden behind a widget.","homeWidgetId":"widget-1"}',
        })}),
        ('oversized','room','run',3,'dynamic_tool','completed','2026',${JSON.stringify({
          toolName: "execute",
          output: JSON.stringify({ sentMessage: "Past the size limit.", rest: "x".repeat(17_000) }),
        })}),
        ('failed','room','run',2,'dynamic_tool','completed','2026',${JSON.stringify({
          toolName: "mcp__t3-code__send_to_user",
          input: { message: "Never shown." },
          output: { isError: true, content: [{ type: "text", text: "too long" }] },
        })})`;
        yield* seedExchange({
          run: "run-2",
          ordinal: 2,
          questionId: "question-2",
          answerId: "answer-2",
          question: "See this screenshot",
          answer: "The screenshot shows the Group menu.",
        });
        yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.attachments',json('[{"id":"image"}]')) WHERE message_id='question-2'`;
        const primary = { instanceId: "private-primary", model: "openai-codex/gpt-6.3-astra" };
        const history = yield* threadHistory(
          sql,
          threadId,
          3,
          { seats: [{ ...primary, alias: "A" }], inline: { replies: [] } } as never,
          () => Effect.succeed(false),
        );
        const text = history.map(([, message]) => message);
        assert.include(text, "Eleven findings, shown mid-turn.");
        assert.include(text, "Summary of the change.");
        assert.include(
          text,
          "[An exchange here is left out: it involved a file the group cannot see.]",
        );
        assert.notInclude(text.join("\n"), "Group menu");
        assert.include(text, "Sent from code mode.");
        assert.notInclude(text, "Not ours.");
        assert.notInclude(text, "Never shown.");
        assert.notInclude(text, "Past the size limit.");
        assert.notInclude(text, "Hidden behind a widget.");
        const local = yield* threadHistory(
          sql,
          threadId,
          3,
          {
            seats: [{ ...primary, alias: "A" }],
            inline: { replies: [{ anchor: "answer", alias: "B", text: "Agreed." }] },
          } as never,
          () => Effect.succeed(true),
        );
        assert.include(
          local.map(([, message]) => message),
          "Summary of the change.",
        );
        assert.notInclude(
          local.map(([, message]) => message),
          "Eleven findings, shown mid-turn.",
        );
        assert.isBelow(
          text.indexOf("Eleven findings, shown mid-turn."),
          text.indexOf("Summary of the change."),
        );
      }),
  );
});
it.layer(layer)("Single guest", (test) => {
  test.effect("binds two anonymous replies to one answer and yields to human interruption", () =>
    Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* beforeInvite;
      const calls: RoomProviderInput[] = [];
      const started = yield* Deferred.make<void>();
      const pending = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      let revision = "ok";
      const rooms = yield* fixture(
        (input) => {
          calls.push(input);
          if (calls.length === 5)
            return Effect.andThen(Deferred.succeed(pending, undefined), Effect.never).pipe(
              Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
            );
          if (calls.length >= 4) return Effect.succeed('{"action":"PASS","text":""}');
          if (calls.length === 3)
            return Effect.andThen(Deferred.succeed(started, undefined), Effect.never);
          return Effect.succeed(
            calls.length === 1
              ? '{"action":"SPEAK","text":"Keep existing bookings? Run $review or /review first, see /tmp/a.txt."}'
              : '{"action":"AGREE","text":"Yes, flag conflicts."}',
          );
        },
        () => revision,
      );
      const primary = { instanceId: "private-primary", model: "openai-codex/gpt-6.3-astra" };
      const guest = { instanceId: "private-guest", model: "zai/glm-5.3" };
      const join = {
        threadId,
        version: 0,
        consent: "ok",
        action: { type: "joinThread" as const, anchor: "answer", primary, guest },
      };
      yield* rooms.command({ ...join, action: { ...join.action, anchor: "old-a" } });
      yield* Effect.flip(rooms.command(join));
      yield* seedExchange({
        question: "Can I take Friday off?",
        answer: "Codex suggests blocking Friday on your calendar.",
      });
      yield* settled("run");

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
      // A skill a guest names is quoted discussion, not the user invoking it.
      assert.include(
        notes,
        "Keep existing bookings? Run $ review or / review first, see /tmp/a.txt.",
      );
      assert.include(notes, "Do not delegate");
      assert.strictEqual(yield* previousDiscussion(sql, threadId, 2, guest), "");
      assert.notMatch(notes, /private-|astra|glm|codex/i);
      const later = yield* previousDiscussion(sql, threadId, 3, primary);
      assert.include(later, "Your name here is Alex. Others: @Sam.");
      assert.notInclude(later, "[Prior discussion");
      assert.strictEqual(
        yield* groupNote(sql, threadId, primary),
        later.split("\n[Shared brief")[0],
      );
      assert.strictEqual(yield* groupNote(sql, threadId, guest), "");
      yield* rooms.command({
        ...join,
        version: paused.version,
        action: { type: "continueDiscussion", anchor: "answer" },
      });
      yield* Deferred.await(started);
      const running = yield* waitFor(rooms, "answer");
      const activity = yield* rooms.subscribe(null).pipe(Stream.runHead);
      assert.deepEqual(activity._tag === "Some" && activity.value.workingRooms, [threadId]);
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
      const counts = yield* rooms.subscribe(null).pipe(Stream.runHead);
      assert.deepEqual(counts._tag === "Some" && counts.value.groups, {});
      assert.strictEqual(yield* previousDiscussion(sql, threadId, 2, primary), "");
      assert.strictEqual(yield* groupNote(sql, threadId, primary), "");
      assert.strictEqual(calls.length, 4);
      yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json) VALUES
      ('followup','room','run','assistant',0,'2026','2026','{"text":"Keep all accepted bookings.","attachments":[]}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
      VALUES ('followup-item','room','run',2,'assistant_message','completed','2026','{"messageId":"followup"}')`;
      const rejoin = { ...join, action: { ...join.action, anchor: "followup" } };
      yield* rooms.command({ ...rejoin, version: ended.version });
      const silent = yield* waitFor(rooms, "human");
      const context = yield* previousDiscussion(sql, threadId, 2, primary);
      assert.include(context, "Do not delegate");
      assert.notMatch(context, /private-|astra|glm|codex/i);
      yield* Effect.flip(rooms.command({ ...rejoin, version: silent.version, consent: "ok" }));
      revision = "renewed";
      yield* rooms.command({ ...rejoin, version: silent.version, consent: "renewed" });
      const renewed = yield* waitFor(rooms, "human");
      assert.deepEqual(renewed.inline?.replies, silent.inline?.replies);
      assert.strictEqual(calls.length, 4);
      const second = { ...guest, model: "minimax/MiniMax-M4" };
      revision = "next";
      const resume = { ...rejoin, version: renewed.version, consent: "next" };
      yield* Effect.flip(rooms.command({ ...resume, action: { ...rejoin.action, guest: second } }));
      yield* rooms.command({ ...resume, action: { ...rejoin.action, additionalGuests: [second] } });
      const expanded = yield* waitFor(rooms, "human");
      assert.deepEqual(
        expanded.seats.map((s) => s.model),
        [primary.model, guest.model, second.model],
      );
      assert.strictEqual(calls.length, 4);
      yield* seedExchange({
        run: "new",
        ordinal: 2,
        questionId: "new-q",
        answerId: "new-a",
        question: "Next?",
        answer: "Another idea.",
      });
      yield* settled("new");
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
      assert.strictEqual(calls.length, 5);
    }),
  );
});
it.layer(layer)("Anonymous guest input: names", (test) => {
  test.effect("keeps model names out of the question and the answer", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* beforeInvite;

      const calls: RoomProviderInput[] = [];
      const rooms = yield* fixture(
        (input) => {
          calls.push(input);
          return Effect.succeed('{"action":"SPEAK","text":"Keep Friday open."}');
        },
        "ok",
        labelledAccess,
      );
      yield* rooms.command({
        threadId,
        version: 0,
        consent: "ok",
        action: { type: "joinThread", primary: primarySeat, guest: guestSeat, anchor: "old-a" },
      });
      yield* seedExchange({
        question: "Should I ask Astra about Friday, or wait for Sol?",
        answer: "GPT-6.3 Astra says yes. Claude Opus 5.5 disagrees, and Gemini 4 Neon stays quiet.",
      });
      yield* settled("run");

      const room = yield* waitFor(rooms, "paused");
      const prompt = calls[0]?.prompt ?? "";
      assert.notMatch(prompt, /astra|sol|gpt|opus|claude|gemini|neon|codex/i);
      assert.include(prompt, "the assistant");
      assert.include(prompt, "Should I ask the assistant about Friday, or wait for the assistant?");
      assert.include(prompt, "the assistant says yes.");
      assert.include(prompt, "the assistant disagrees");
      // The room keeps the scrubbed copy, not the names.
      assert.notMatch(JSON.stringify(room.messages), /astra|sol|gpt|opus|claude|gemini|neon/i);
      assert.include(room.messages[0]?.text ?? "", "the assistant");
      // The thread keeps its own words; only the guest copy is scrubbed.
      const sql = yield* SqlClient.SqlClient;
      const [stored] = yield* sql<{
        payload_json: string;
      }>`SELECT payload_json FROM orchestration_v2_projection_messages WHERE message_id='answer'`;
      assert.include(stored?.payload_json ?? "", "GPT-6.3 Astra says yes.");
    }),
  );
});
it.layer(layer)("Anonymous guest input: threads", (test) => {
  test.effect("replaces a thread behind the exchange with neutral words", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* beforeInvite;

      const calls: RoomProviderInput[] = [];
      const rooms = yield* fixture(
        (input) => {
          calls.push(input);
          return Effect.succeed('{"action":"SPEAK","text":"Keep Friday open."}');
        },
        "ok",
        labelledAccess,
      );
      yield* rooms.command({
        threadId,
        version: 0,
        consent: "ok",
        action: { type: "joinThread", primary: primarySeat, guest: guestSeat, anchor: "old-a" },
      });
      yield* seedExchange({
        question:
          "Continue with [Postgres migration](t3-context://v1/thread/thread_pg) and [earlier work](t3-thread://v2/env-1/thread-1)?",
        answer: "Agreed, see [the plan](t3-thread://v2/env-1/thread-1).",
        context: {
          version: 1,
          records: [
            {
              version: 1,
              contextId: "thread_pg",
              kind: "thread",
              label: "Postgres migration",
              title: "Postgres migration",
              environmentId: "env-1",
              threadId: "thread-pg",
            },
          ],
        },
      });
      yield* settled("run");

      yield* waitFor(rooms, "paused");
      const prompt = calls[0]?.prompt ?? "";
      assert.include(prompt, "an earlier thread");
      assert.notMatch(prompt, /Postgres migration|t3-context|t3-thread|env-1|thread-pg|thread_pg/i);
    }),
  );
});
it.layer(layer)("Answer continued by a Stop hook", (test) => {
  test.effect("shares the full answer with its closing note, not the progress notes", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* beforeInvite;
      const calls: RoomProviderInput[] = [];
      const rooms = yield* fixture((input) => {
        calls.push(input);
        return Effect.succeed('{"action":"HUMAN","text":"Which first?"}');
      }, "ok");
      yield* rooms.command({
        threadId,
        version: 0,
        consent: "ok",
        action: { type: "joinThread", primary: primarySeat, guest: guestSeat, anchor: "old-a" },
      });
      const sql = yield* SqlClient.SqlClient;
      const before = Effect.fn("before")(function* (
        run: string,
        ordinal: number,
        text: string,
        phase?: "final_answer",
      ) {
        const id = `${run}-${ordinal}`;
        yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
          VALUES (${id},'room',${run},'assistant',0,'2026','2026',${JSON.stringify({ text, attachments: [] })})`;
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
          VALUES (${`${id}-item`},'room',${run},${ordinal},'assistant_message','completed','2026',${JSON.stringify({ messageId: id, ...(phase ? { phase } : {}) })})`;
      });
      yield* seedExchange({ question: "Review it", answer: "The findings above stand." });
      yield* before("run", -1, "Opening the page now.");
      yield* before("run", 0, "Finding 4: a failed refresh hides rows.", "final_answer");
      yield* settled("run");
      const shared = yield* waitForRoom(rooms, (room) => room?.inline.anchor === "answer");
      assert.strictEqual(
        shared.messages[1]?.text,
        "Finding 4: a failed refresh hides rows.\n\nThe findings above stand.",
      );
      yield* waitFor(rooms, "human");
      assert.include(calls[0]?.prompt, "Finding 4: a failed refresh hides rows.");
      assert.notInclude(calls[0]?.prompt, "Opening the page now.");

      yield* seedExchange({
        run: "long",
        ordinal: 2,
        questionId: "q2",
        answerId: "a2",
        question: "Again",
        answer: "All of it stands.",
      });
      yield* before("long", 1, "X".repeat(12000), "final_answer");
      yield* settled("long");
      const long = yield* waitForRoom(rooms, (room) => room?.inline.anchor === "a2");
      assert.strictEqual(
        long.messages[1]?.text,
        "[An earlier part of this answer could not be shared here.]\n\nAll of it stands.",
      );

      const full = "Y".repeat(11990);
      yield* seedExchange({
        run: "full",
        ordinal: 3,
        questionId: "q3",
        answerId: "a3",
        question: "Again",
        answer: full,
      });
      yield* before("full", 2, "X".repeat(200), "final_answer");
      yield* settled("full");
      const whole = yield* waitForRoom(rooms, (room) => room?.inline.anchor === "a3");
      assert.strictEqual(whole.messages[1]?.text, full);

      yield* seedExchange({
        run: "steered",
        ordinal: 4,
        questionId: "q4",
        answerId: "a4",
        question: "Review it",
        answer: "The tests pass.",
      });
      yield* before("steered", 1, "The auth check is missing.", "final_answer");
      yield* seedSteer("steered", 2, "Only look at the tests.");
      yield* settled("steered");
      const steered = yield* waitForRoom(rooms, (room) => room?.inline.anchor === "a4");
      assert.deepEqual(
        steered.messages.slice(0, 2).map((m) => m.text),
        ["Only look at the tests.", "The tests pass."],
      );
      yield* waitForRoom(rooms, (r) => r?.inline.anchor === "a4" && r.phase === "human");
      assert.include(
        calls.at(-1)?.prompt,
        '["Human","Review it"],["Alex","The auth check is missing."]]\nCurrent exchange: [["Human","Only look at the tests."]',
      );
    }),
  );
});
it.layer(layer)("Thread history", (test) => {
  test.effect(
    "catches a late participant up, newest first, without private or withheld turns",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        const exchange = (n: number, question: string, answer: string) =>
          seedExchange({
            run: `r${n}`,
            ordinal: n,
            questionId: `q${n}`,
            answerId: `a${n}`,
            question,
            answer,
          });
        yield* exchange(1, "Too long ago", "Dropped");
        for (const n of [2, 3, 4]) yield* exchange(n, `Topic ${n}`, `${n}`.repeat(4000));
        yield* exchange(5, "Read my diary", "Private diary entry");
        yield* sql`UPDATE orchestration_v2_projection_runs SET provider_instance_id=${guestSeat.instanceId},payload_json=json_set(payload_json,'$.modelSelection.model',${guestSeat.model}) WHERE run_id='r5'`;
        yield* exchange(6, "Plan the queue", "Gap list: enforcement, memory.");
        yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json=json_set(payload_json,'$.phase','final_answer') WHERE run_id='r6'`;
        yield* seedSteer("r6", 7, "See this screenshot", [{ id: "image" }]);
        yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
        VALUES ('a6b','room','r6','assistant',0,'2026','2026','{"text":"The screenshot shows a password.","attachments":[]}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
        VALUES ('a6b-item','room','r6',8,'assistant_message','completed','2026','{"messageId":"a6b"}')`;

        const calls: RoomProviderInput[] = [];
        const rooms = yield* fixture(
          (input) => {
            calls.push(input);
            return Effect.succeed('{"action":"HUMAN","text":"Which gap first?"}');
          },
          "ok",
          labelledAccess,
          localGuest(() => Effect.die("No private run")).service,
        );
        const other = { instanceId: "third", model: "other" };
        yield* rooms.command({
          threadId,
          version: 0,
          consent: "ok",
          action: { type: "joinThread", primary: primarySeat, guest: other, anchor: null },
        });
        assert.isEmpty(calls);
        yield* exchange(7, "What is missing?", "Over to the group.");
        yield* settled("r7");
        const room = yield* waitForRoom(
          rooms,
          (r) => r?.inline.anchor === "a7" && r.phase === "human",
        );
        const prompt = calls[0]!.prompt;
        assert.include(
          prompt,
          '["Human","Plan the queue"],["Alex","Gap list: enforcement, memory."]',
        );
        assert.notMatch(prompt, /diary|screenshot|Too long ago/u);
        assert.isBelow(prompt.indexOf("Topic 3"), prompt.indexOf("Topic 4"));
        assert.isBelow(prompt.length, 20000);
        // Only the prompt carries history. The saved group and every client keep the current exchange.
        assert.notInclude(JSON.stringify(room.messages), "Gap list");

        // A redirect that restarted the turn becomes its request, but still came second.
        yield* exchange(8, "Review everything", "Only memory, then.");
        yield* seedSteer("r8", 7, "Only memory");
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
          VALUES ('r8-opening','room','r8',5,'user_message','completed','2026','{"messageId":"q8"}')`;
        yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json=json_set(payload_json,'$.userMessageId','r8-steer-7') WHERE run_id='r8'`;
        yield* settled("r8");
        const restarted = yield* waitForRoom(
          rooms,
          (r) => r?.inline.anchor === "a8" && r.phase === "human",
        );
        assert.strictEqual(restarted.messages[0]?.text, "Only memory");
        assert.include(calls.at(-1)?.prompt, '["Human","Review everything"]]\nCurrent exchange');

        // The answer to a withheld or oversized redirect is withheld too.
        for (const [n, text, attachments] of [
          [9, "See this screenshot", [{ id: "image" }]],
          [10, "Z".repeat(12001), []],
        ] as const) {
          const spent = calls.length;
          yield* exchange(n, "Continue", "It shows a password.");
          yield* sql`UPDATE orchestration_v2_projection_turn_items SET ordinal=100 WHERE run_id=${`r${n}`}`;
          yield* seedSteer(`r${n}`, 50, text, attachments);
          yield* settled(`r${n}`);
          const held = yield* waitForRoom(rooms, (r) => r?.inline.anchor === `a${n}`);
          assert.isEmpty(held.messages);
          assert.include(held.reason, "text-only");
          assert.lengthOf(calls, spent);
        }

        // A file attached to a question card is recorded only as a path in the answer.
        yield* exchange(11, "Review the login", "The picture shows a password.");
        yield* sql`UPDATE orchestration_v2_projection_turn_items SET ordinal=100 WHERE run_id='r11'`;
        yield* seedSteer("r11", 50, 'This one\n\nAttached image "a.png": "/private/a.png"');
        yield* sql`UPDATE orchestration_v2_projection_messages SET message_id='async-answer:1' WHERE message_id='r11-steer-50'`;
        yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json='{"messageId":"async-answer:1"}' WHERE turn_item_id='r11-steer-50-item'`;
        yield* settled("r11");
        const card = yield* waitForRoom(rooms, (r) => r?.inline.anchor === "a11");
        assert.isEmpty(card.messages);

        // A participant's remark during the reply is T3's note. It neither shows nor blocks.
        yield* exchange(12, "Finish the plan", "Plan finished.");
        yield* sql`UPDATE orchestration_v2_projection_turn_items SET ordinal=100 WHERE run_id='r12'`;
        yield* seedSteer("r12", 50, "Sam asked about Friday");
        yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.createdBy','agent','$.creationSource','server','$.notification.source.kind','background_task') WHERE message_id='r12-steer-50'`;
        yield* settled("r12");
        const finished = yield* waitForRoom(
          rooms,
          (r) => r?.inline.anchor === "a12" && r.phase === "human",
        );
        assert.deepEqual(
          finished.messages.slice(0, 2).map((m) => m.text),
          ["Finish the plan", "Plan finished."],
        );
        assert.notMatch(calls.at(-1)!.prompt, /picture shows|asked about Friday|private\/a\.png/u);
        assert.include(
          calls[1]?.prompt,
          '["Alex","Over to the group."],["Sam","Which gap first?"]',
        );
      }),
  );
});
it.layer(layer)("Anonymous guest input: mixed context", (test) => {
  test.effect("blocks mixed context and oversized exchanges when sharing", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* beforeInvite;
      const rooms = yield* fixture(() => Effect.die("Mixed context reached a guest"), "ok");
      yield* rooms.command({
        threadId,
        version: 0,
        consent: "ok",
        action: { type: "joinThread", primary: primarySeat, guest: guestSeat, anchor: "old-a" },
      });
      yield* seedExchange({
        question: "Read [the file](t3-context://v1/file/file_1) and answer.",
        answer: "The file says Friday is open.",
        context: {
          version: 1,
          records: [
            {
              version: 1,
              contextId: "thread_pg",
              kind: "thread",
              label: "Postgres migration",
              title: "Postgres migration",
              environmentId: "env-1",
              threadId: "thread-pg",
            },
            {
              version: 1,
              contextId: "file_1",
              kind: "file",
              label: "notes.md",
              attachmentId: "attach_1",
              name: "notes.md",
              mimeType: "text/markdown",
              sizeBytes: 12,
            },
          ],
        },
      });
      yield* settled("run");
      const blocked = yield* waitForRoom(rooms, (room) => room?.inline.anchor === "answer");
      assert.isEmpty(blocked.messages);
      assert.strictEqual(
        blocked.reason,
        "Choose a completed, text-only exchange under 12,000 characters.",
      );
      yield* seedExchange({
        run: "long",
        ordinal: 2,
        questionId: "q2",
        answerId: "a2",
        question: "Q",
        answer: "X".repeat(12000),
      });
      yield* settled("long");
      const oversized = yield* waitForRoom(rooms, (room) => room?.inline.anchor === "a2");
      assert.isEmpty(oversized.messages);
      assert.strictEqual(oversized.reason, blocked.reason);
    }),
  );
});
it.layer(layer)("Guest copy", (test) => {
  test.effect("masks names, labels and credentials, and keeps prose, links and paths", () =>
    Effect.sync(() => {
      const room: ConversationRoom = {
        inline: { anchor: "answer", run: "run", ordinal: 1, next: "guest", replies: [] },
        version: 1,
        seats: [{ alias: "B", instanceId: "private-guest", model: "zai/glm-5.3" }],
        phase: "paused",
        reason: "",
        next: "",
        messages: [],
      };
      // Ordinary prose, links, paths and mentions stay as the human wrote them.
      assert.strictEqual(
        sanitizeGuestText("Should I switch provider before Friday?"),
        "Should I switch provider before Friday?",
      );
      assert.strictEqual(
        sanitizeGuestText("See https://example.com/notes and file:///Users/demo/notes.md"),
        "See https://example.com/notes and file:///Users/demo/notes.md",
      );
      assert.strictEqual(
        sanitizeGuestText("Ping @demo about /Users/demo/notes.md"),
        "Ping @demo about /Users/demo/notes.md",
      );
      // A model name becomes a neutral word.
      assert.strictEqual(
        sanitizeGuestText("Ask Astra about Friday"),
        "Ask the assistant about Friday",
      );
      assert.strictEqual(sanitizeGuestText("Antigravity_test answered"), "the assistant answered");
      assert.strictEqual(
        sanitizeGuestText("Ask \u{1D400}\u{1D412}\u{1D413}\u{1D411}\u{1D400} about Friday"),
        "Ask the assistant about Friday",
      );
      assert.strictEqual(
        sanitizeGuestText("Ask CLAUDE about Friday"),
        "Ask the assistant about Friday",
      );
      // The account of a participant is masked, wherever it appears.
      assert.strictEqual(
        sanitizeGuestText("Mail kevin@example.com", ["kevin@example.com"]),
        "Mail provider",
      );
      assert.strictEqual(
        sanitizeGuestText("The Work Account is active", ["Work Account"]),
        "The provider is active",
      );
      assert.strictEqual(
        sanitizeGuestText("The private-primary instance", ["private-primary"]),
        "The provider instance",
      );
      // A credential never reaches a guest.
      assert.strictEqual(
        sanitizeGuestText("My API key is sk-abcdef123456"),
        "My credential is [redacted]",
      );
      assert.strictEqual(
        sanitizeGuestText("Cancel the subscription for the instance id"),
        "Cancel the subscription for the instance id",
      );
      assert.notMatch(sanitizeGuestText("A.s.t.r.a and FX", ["FX"]), /a\.s\.t|fx/i);
      assert.notInclude(sanitizeGuestText("password=fictionalValue"), "fictionalValue");
      assert.notInclude(sanitizeGuestText("Use account Neon_team42", ["Neon_team42"]), "team42");
      assert.strictEqual(
        sanitizeGuestText("Should I use an API key or a subscription?"),
        "Should I use an API key or a subscription?",
      );
      // The mouse pointer is not a product name.
      assert.strictEqual(sanitizeGuestText("Move the cursor up."), "Move the cursor up.");
      assert.strictEqual(
        sanitizeGuestText("Discuss a strategy one on one.", ["Neon"]),
        "Discuss a strategy one on one.",
      );
      assert.strictEqual(sanitizeGuestText("Ask Cursor for help."), "Ask the assistant for help.");
      assert.strictEqual(
        sanitizeGuestText("Microsoft invoice. Ask Neon."),
        "Microsoft invoice. Ask the assistant.",
      );
      assert.strictEqual(
        sanitizeGuestText("Claude Code asks Grok Build and Muse Code to move the cursor."),
        "the assistant asks the assistant and the assistant to move the cursor.",
      );
      // A guest reply that names a model is masked, not dropped.
      assert.deepEqual(readContribution('{"action":"SPEAK","text":"Astra agrees"}', room, []), {
        action: "SPEAK",
        text: "the assistant agrees",
      });
      assert.deepEqual(
        readContribution('{"action":"SPEAK","text":"Mail kevin@example.com"}', room, [
          "kevin@example.com",
        ]),
        { action: "SPEAK", text: "Mail provider" },
      );
      assert.deepEqual(
        readContribution('{"action":"SPEAK","text":"Keep Friday open."}', room, []),
        {
          action: "SPEAK",
          text: "Keep Friday open.",
        },
      );
    }),
  );
});
it.layer(layer)("Anonymous guest input: ordinary content", (test) => {
  test.effect("shares a provider instance, links and mentions without leaking a name", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* beforeInvite;

      const calls: RoomProviderInput[] = [];
      const rooms = yield* fixture(
        (input) => {
          calls.push(input);
          return Effect.succeed('{"action":"SPEAK","text":"Astra agrees with the Work Account."}');
        },
        "ok",
        labelledAccess,
      );
      yield* rooms.command({
        threadId,
        version: 0,
        consent: "ok",
        action: { type: "joinThread", primary: primarySeat, guest: guestSeat, anchor: "old-a" },
      });
      yield* seedExchange({
        question:
          "Can the provider-instance read file:///Users/demo/notes.md? See https://example.com/notes and ping @demo. The Work Account belongs to kevin@example.com.",
        answer: "Yes. Keep antigravity_test on the Neon plan.",
      });
      yield* settled("run");

      const room = yield* waitFor(rooms, "paused");
      const prompt = calls[0]?.prompt ?? "";
      // The ordinary content travels as text.
      assert.include(prompt, "provider-instance");
      assert.include(prompt, "file:///Users/demo/notes.md");
      assert.include(prompt, "https://example.com/notes");
      assert.include(prompt, "@demo");
      // No participant, account or model name reaches the dispatch.
      assert.notMatch(
        prompt,
        /antigravity_test|neon|kevin@example|work account|private-|glm|codex|astra/i,
      );
      // Nor the room, nor the reply the guest sent.
      assert.notMatch(
        JSON.stringify(room.messages),
        /antigravity_test|neon|kevin@example|work account/i,
      );
      assert.include(room.messages[0]?.text ?? "", "provider-instance");
      assert.include(room.inline?.replies[0]?.text ?? "", "the assistant agrees");
      assert.notInclude(JSON.stringify(room.inline?.replies ?? []), "Astra agrees");
      // The next participant reads the masked reply, not the original.
      assert.notMatch(calls[1]?.prompt ?? "", /astra|work account/i);
      // The thread keeps its own words; only the guest copy is masked.
      const sql = yield* SqlClient.SqlClient;
      const [stored] = yield* sql<{
        payload_json: string;
      }>`SELECT payload_json FROM orchestration_v2_projection_messages WHERE message_id='answer'`;
      assert.include(stored?.payload_json ?? "", "antigravity_test");
    }),
  );
});
it.layer(layer)("Shared brief", (test) => {
  test.effect(
    "keeps decisions across prompts and returns only a requested excerpt to its requester",
    () =>
      Effect.gen(function* () {
        yield* seed;
        yield* seedExchange({ question: "Before the group", answer: "Earlier history" });
        const calls: RoomProviderInput[] = [];
        const rooms = yield* fixture(
          (input) => {
            calls.push(input);
            return Effect.succeed(
              calls.length === 1
                ? '{"action":"LOOKUP","text":"matchRows"}'
                : '{"action":"PASS","text":""}',
            );
          },
          "ok",
          labelledAccess,
        );
        yield* rooms.command({
          threadId,
          version: 0,
          consent: "ok",
          action: { type: "joinThread", primary: primarySeat, guest: guestSeat, anchor: "answer" },
        });
        const edit = {
          type: "editBrief",
          brief: {
            objective: "Fix duplicates",
            constraints: "No downtime",
            decisions: "Use SQL because it is atomic",
            rejected: "No Redis per Neon",
            progress: "",
            questions: "",
          },
          keep: [],
          add: [
            {
              name: "rows.ts",
              text:
                "function matchRows() { return uniqueIds; } // Astra " +
                " ".repeat(2400) +
                "unrelatedDetails",
            },
          ],
        } as const;
        yield* rooms.command({ threadId, version: 1, consent: "ok", action: edit });
        assert.isEmpty(calls);
        yield* seedExchange({
          run: "run-2",
          ordinal: 2,
          questionId: "q2",
          answerId: "a2",
          question: "Let's go with a unique index because writes race.",
          answer: "Astra: check existing rows." + "X".repeat(640),
        });
        yield* settled("run-2");
        const room = yield* waitFor(rooms, "paused");
        assert.notInclude(JSON.stringify(room), "uniqueIds");
        assert.include(calls[1]!.prompt, "uniqueIds");
        assert.notInclude(calls[0]!.prompt, "uniqueIds");
        assert.strictEqual(calls[0]!.model, calls[1]!.model);
        assert.deepEqual(
          room.usage?.map((c) => c.outcome),
          ["LOOKUP", "PASS"],
        );
        const sql = yield* SqlClient.SqlClient;
        assert.include(yield* previousDiscussion(sql, threadId, 3, primarySeat), "writes race");
        yield* rooms.command({
          threadId,
          version: room.version,
          consent: "ok",
          action: { ...edit, brief: room.brief!, add: [] },
        });
        yield* seedExchange({
          run: "run-3",
          ordinal: 3,
          questionId: "q3",
          answerId: "a3",
          question: "Why?",
          answer: "We need consistency.",
        });
        yield* settled("run-3");
        const after = yield* waitForRoom(
          rooms,
          (r) => r?.inline.anchor === "a3" && r.phase === "paused",
        );
        assert.strictEqual(after.brief?.progress, "We need consistency.");
        assert.include(calls[0]!.prompt.split("\n")[0]!, '"action":"LOOKUP"');
        assert.notInclude(calls[1]!.prompt, '"action":"LOOKUP"');
        assert.isAtLeast(calls.length, 3);
        assert.notInclude(calls.at(-1)!.prompt, "rows.ts");
        for (const call of calls) {
          assert.include(call.prompt, "writes race");
          assert.include(call.prompt, "No Redis");
          assert.include(call.prompt, "Earlier history");
          assert.notMatch(call.prompt, /unrelatedDetails|astra|neon/i);
        }
      }),
  );
});
it.layer(layer)("Automatic turn", (test) => {
  test.effect("joins the next exchange, skips an attachment, then recovers", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* seedExchange({ question: "Can I take Friday off?", answer: "Keep Friday open." });
      const calls: RoomProviderInput[] = [];
      const rooms = yield* fixture(
        (input) => {
          calls.push(input);
          return Effect.succeed('{"action":"SPEAK","text":"Keep Friday open."}');
        },
        "ok",
        labelledAccess,
      );
      for (const [version, guest] of [
        guestSeat,
        { ...guestSeat, model: "two" },
        { ...guestSeat, model: "three" },
      ].entries()) {
        yield* rooms.command({
          threadId,
          version,
          consent: "ok",
          action: { type: "joinThread", primary: primarySeat, guest, anchor: "answer" },
        });
        const invited = yield* waitForRoom(rooms, (r) => r !== null);
        assert.strictEqual(invited.phase, "human");
        assert.strictEqual(invited.seats.length, version + 2);
        assert.isEmpty(invited.messages);
        assert.isEmpty(calls);
      }
      const full = yield* Effect.flip(
        rooms.command({
          threadId,
          version: 3,
          consent: "ok",
          action: {
            type: "joinThread",
            primary: primarySeat,
            guest: { ...guestSeat, model: "four" },
            anchor: "answer",
          },
        }),
      );
      assert.strictEqual(full.message, "Choose up to three different guests.");
      yield* settled("run");
      yield* seedExchange({
        run: "run-2",
        ordinal: 2,
        questionId: "question-2",
        answerId: "answer-2",
        question: "Mail kevin@example.com about Friday.",
        answer: "Sent the note.",
      });
      yield* settled("run-2");
      // The group joins the next exchange: the content is masked, not refused.
      const joined = yield* waitFor(rooms, "paused");
      assert.strictEqual(joined.phase, "paused");
      assert.strictEqual(joined.inline.anchor, "answer-2");
      assert.sameMembers(
        [...new Set(calls.map((c) => c.model))],
        [primarySeat.model, guestSeat.model, "two", "three"],
      );
      assert.strictEqual(joined.reason, "");
      // The account of a participant never reaches a guest.
      assert.notInclude(JSON.stringify(joined.messages), "kevin@example.com");
      assert.isTrue(calls.some((call) => call.prompt.includes("Mail provider about Friday.")));
      // The thread keeps the original words.
      const sql = yield* SqlClient.SqlClient;
      const [stored] = yield* sql<{
        payload_json: string;
      }>`SELECT payload_json FROM orchestration_v2_projection_messages WHERE message_id='question-2'`;
      assert.include(stored?.payload_json ?? "", "kevin@example.com");
      yield* seedExchange({
        run: "run-3",
        ordinal: 3,
        questionId: "question-3",
        answerId: "answer-3",
        question: "What about Monday?",
        answer: "Keep Monday open.",
      });
      yield* settled("run-3");
      const recovered = yield* waitFor(rooms, "paused");
      assert.strictEqual(recovered.inline.anchor, "answer-3");
      assert.strictEqual(recovered.reason, "");
      assert.isTrue(calls.some((call) => call.prompt.includes("What about Monday?")));
      // An exchange with an attachment is still skipped, with a reason.
      yield* seedExchange({
        run: "run-4",
        ordinal: 4,
        questionId: "q4",
        answerId: "a4",
        question: "Read this file",
        answer: "Here is a summary.",
        context: { version: 1, records: [{ kind: "file" }] },
      });
      yield* settled("run-4");
      const skipped = yield* waitFor(rooms, "human");
      assert.strictEqual(skipped.inline.anchor, "a4");
      assert.include(skipped.reason, "text");
      assert.isEmpty(skipped.messages);
      // A new exchange brings the group back.
      yield* seedExchange({
        run: "run-5",
        ordinal: 5,
        questionId: "q5",
        answerId: "a5",
        question: "And Tuesday?",
        answer: "Tuesday works.",
      });
      yield* settled("run-5");
      const back = yield* waitFor(rooms, "paused");
      assert.strictEqual(back.inline.anchor, "a5");
      assert.strictEqual(back.reason, "");
      assert.isTrue(calls.some((call) => call.prompt.includes("And Tuesday?")));
      assert.isTrue(calls.every((call) => !/Read this file|Here is a summary/u.test(call.prompt)));
    }),
  );
});
it.layer(layer)("Provider background task", (test) => {
  test.effect(
    "joins after a wake without its notification, spends nothing on it, and resumes on the next message",
    () =>
      Effect.gen(function* () {
        yield* seed;
        yield* seedExchange({
          run: "run-1",
          ordinal: 1,
          questionId: "question-1",
          answerId: "answer-1",
          question: "Run the check in the background.",
          answer: "Started the check in the background.",
        });
        // The provider woke the thread by itself and answered it.
        yield* seedWake({
          run: "run-2",
          ordinal: 2,
          wakeId: "wake",
          answers: [
            { id: "answer-2a", text: "The check is running." },
            { id: "answer-2", text: "Friday is open." },
          ],
        });
        const calls: RoomProviderInput[] = [];
        const rooms = yield* fixture(
          (input) => {
            calls.push(input);
            return Effect.succeed(
              JSON.stringify({
                action: calls.length % 2 ? "SPEAK" : "AGREE",
                text: "Keep Friday open.",
              }),
            );
          },
          "ok",
          labelledAccess,
        );
        const join = {
          threadId,
          version: 0,
          consent: "ok",
          action: {
            type: "joinThread" as const,
            primary: primarySeat,
            guest: guestSeat,
            anchor: "answer-2",
          },
        };
        yield* rooms.command(join);
        const joined = yield* waitFor(rooms, "human");
        assert.isEmpty(joined.messages);
        assert.isEmpty(calls);
        yield* Effect.flip(
          rooms.command({
            ...join,
            version: joined.version,
            action: { type: "continueDiscussion", anchor: "answer-2" },
          }),
        );
        const spent = calls.length;
        // The wake settles again and again. It never invites a guest and never moves the room.
        yield* settled("run-2", "one");
        yield* settled("run-2", "two");
        // The next message from the human brings the group back.
        yield* seedExchange({
          run: "run-3",
          ordinal: 3,
          questionId: "question-3",
          answerId: "answer-3",
          question: "And Monday?",
          answer: "Monday is open.",
        });
        yield* settled("run-3", "one");
        const resumed = yield* waitForRoom(
          rooms,
          (room) => room?.phase === "paused" && room.inline.anchor === "answer-3",
        );
        assert.strictEqual(resumed.messages[0]?.text, "And Monday?");
        // The wake spent nothing: only the two human turns did.
        assert.strictEqual(calls.length, spent + 2);
        yield* seedExchange({
          run: "run-4",
          ordinal: 4,
          questionId: "question-4",
          answerId: "answer-4",
          question: "@sam, what would you choose?",
          answer: "Over to Sam.",
        });
        yield* settled("run-4", "one");
        yield* waitForRoom(rooms, (r) => r?.phase === "paused" && r.inline.anchor === "answer-4");
        assert.strictEqual(calls.length, spent + 3);
        assert.strictEqual(calls.at(-1)?.model, guestSeat.model);
        const direct = calls.at(-1)!.prompt;
        assert.include(direct, "Monday is open.");
        assert.include(direct, "Keep Friday open.");
        assert.include(direct, "Friday is open.");
        assert.notInclude(direct, "The check is running.");
        assert.isTrue(calls.every((call) => !call.prompt.includes("bt_42")));
        // The wake left no reply of its own.
        assert.strictEqual(
          resumed.inline?.replies.filter((reply) => reply.anchor === "answer-2").length,
          0,
        );
        assert.strictEqual(
          resumed.inline?.replies.filter((reply) => reply.anchor === "answer-3").length,
          2,
        );
      }),
  );
});

/** The guest answers from this computer. Marking it is remembered, like the server setting. */
const localGuest = (run: LocalParticipants["run"]) => {
  let marked = false;
  let address: string | undefined = "http://127.0.0.1:1/v1";
  const isGuest = (route: { model: string }) => route.model === guestSeat.model;
  return {
    move: () => {
      address = undefined;
    },
    service: {
      endpoint: (route) => Effect.sync(() => (isGuest(route) ? address : undefined)),
      verified: (route) => Effect.sync(() => (isGuest(route) && marked ? address : undefined)),
      mayBePrivate: (route) => Effect.succeed(isGuest(route)),
      setLocal: (route, local) =>
        Effect.sync(() => {
          if (!isGuest(route)) return false;
          marked = local;
          return true;
        }),
      run,
    } satisfies LocalParticipants,
  };
};
const hosted = { instanceId: "third", model: "other" };
const runTask = '{"action":"RUN","text":"Run the rehearsal on the statements"}';
const markLocal = Effect.fn("markLocal")(function* (
  rooms: Effect.Success<ReturnType<typeof fixture>>,
) {
  yield* rooms.command({
    threadId,
    version: 0,
    consent: "ok",
    action: {
      type: "joinThread",
      primary: primarySeat,
      guest: guestSeat,
      additionalGuests: [hosted],
      anchor: "old-a",
    },
  });
  const joined = yield* waitFor(rooms, "human");
  yield* rooms.command({
    threadId,
    version: joined.version,
    consent: "ok",
    action: { type: "setLocal", participant: guestSeat, local: true },
  });
  return yield* waitForRoom(rooms, (r) => r?.local?.[0] === "B");
});

it.layer(layer)("Local participants", (test) => {
  test.effect("runs private work outside the discussion and hands back the checked result", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* beforeInvite;
      const sql = yield* SqlClient.SqlClient;
      const calls: RoomProviderInput[] = [];
      const tasks: PrivateTask[] = [];
      const finish = yield* Deferred.make<void>();
      const local = localGuest((task) =>
        Effect.suspend(() => {
          tasks.push(task);
          return Deferred.await(finish).pipe(
            Effect.as({ text: "Passed.\nrows: 3", output: "/private/output.txt" }),
          );
        }),
      );
      const rooms = yield* fixture(
        (input) => {
          calls.push(input);
          return Effect.succeed(
            input.model === guestSeat.model && !tasks.length
              ? runTask
              : '{"action":"PASS","text":""}',
          );
        },
        "ok",
        undefined,
        local.service,
      );
      yield* markLocal(rooms);
      yield* seedExchange({ question: "@Sam run the rehearsal", answer: "Over to @Sam." });
      yield* settled("run");
      const started = yield* waitForRoom(rooms, (r) => !!r?.privateRun);
      assert.strictEqual(started.phase, "paused");
      assert.strictEqual(started.privateRun?.alias, "B");
      assert.include(calls[0]?.prompt ?? "", "You are local");
      assert.strictEqual(tasks[0]?.task, "Run the rehearsal on the statements");

      // Typing stops discussions. The private run carries on.
      yield* rooms.command({
        threadId,
        version: started.version,
        action: { type: "interruptDiscussion" },
      });
      yield* Deferred.succeed(finish, undefined);
      const done = yield* waitForRoom(rooms, (r) => !!r && !r.privateRun);
      const reply = done.inline.replies.at(-1);
      assert.strictEqual(reply?.text, "Passed.\nrows: 3");
      assert.strictEqual(reply?.output, "/private/output.txt");
      const followup = yield* rooms.takeFollowup;
      assert.include(followup.command.text, "Passed.");
      assert.include(followup.command.text, "Do not open the private files");
      assert.notInclude(followup.command.text, "/private/output.txt");
      const notes = yield* previousDiscussion(sql, threadId, 2, primarySeat);
      assert.include(notes, "@Sam (local)");
      assert.notInclude(notes, "/private/output.txt");
      assert.isTrue(yield* followup.current);
    }),
  );
});

it.layer(layer)("Local participants and a newer message", (test) => {
  test.effect("holds the result until the newer exchange settles", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* beforeInvite;
      const sql = yield* SqlClient.SqlClient;
      const finish = yield* Deferred.make<void>();
      let started = false;
      const local = localGuest(() =>
        Effect.suspend(() => {
          started = true;
          return Deferred.await(finish).pipe(Effect.as({ text: "Failed.\nrows: 2" }));
        }),
      );
      const rooms = yield* fixture(
        (input) =>
          Effect.succeed(
            input.model === guestSeat.model && !started ? runTask : '{"action":"PASS","text":""}',
          ),
        "ok",
        undefined,
        local.service,
      );
      yield* markLocal(rooms);
      yield* seedExchange({ question: "@Sam run the rehearsal", answer: "Over to @Sam." });
      yield* settled("run");
      yield* waitForRoom(rooms, (r) => !!r?.privateRun);
      yield* seedExchange({
        run: "next",
        ordinal: 2,
        questionId: "q2",
        answerId: "a2",
        question: "@Riley anything else?",
        answer: "One more thing.",
      });
      yield* sql`UPDATE orchestration_v2_projection_runs SET status='running' WHERE run_id='next'`;
      yield* rooms.interruptForRun(threadId, 2);
      yield* Deferred.succeed(finish, undefined);
      yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed' WHERE run_id='next'`;
      yield* settled("next");
      const done = yield* waitForRoom(rooms, (r) => !!r && !r.privateRun);
      assert.strictEqual(done.inline.replies.at(-1)?.anchor, "a2");
      assert.strictEqual(done.inline.replies.at(-1)?.text, "Failed.\nrows: 2");
      assert.include((yield* rooms.takeFollowup).command.text, "rows: 2");
    }),
  );
});

it.layer(layer)("Participants that are not local", (test) => {
  test.effect("cannot start a private run, whether hosted, unmarked or moved", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* beforeInvite;
      const calls: RoomProviderInput[] = [];
      const local = localGuest(() => Effect.die("A participant that is not local ran a task"));
      const rooms = yield* fixture(
        (input) => {
          calls.push(input);
          return Effect.succeed(runTask);
        },
        "ok",
        undefined,
        local.service,
      );
      const marked = yield* markLocal(rooms);
      yield* rooms.command({
        threadId,
        version: marked.version,
        consent: "ok",
        action: { type: "setLocal", participant: guestSeat, local: false },
      });
      const unmarked = yield* waitForRoom(rooms, (r) => !!r && !r.local);
      yield* seedExchange({
        run: "unmarked",
        ordinal: 1,
        questionId: "q0",
        answerId: "a0",
        question: "@Sam run the rehearsal",
        answer: "Over to @Sam.",
      });
      yield* settled("unmarked");
      const unmarkedTurn = yield* waitForRoom(
        rooms,
        (r) => r?.inline.anchor === "a0" && r.phase !== "answer",
      );
      assert.isAbove(unmarkedTurn.version, unmarked.version);
      assert.isUndefined(unmarkedTurn.privateRun);
      assert.strictEqual(calls[0]?.model, guestSeat.model);
      assert.notInclude(calls[0]?.prompt ?? "", "You are local");
      calls.length = 0;
      yield* rooms.command({
        threadId,
        version: unmarkedTurn.version,
        consent: "ok",
        action: { type: "setLocal", participant: guestSeat, local: true },
      });
      const room = yield* waitForRoom(rooms, (r) => r?.local?.[0] === "B");
      const refused = yield* Effect.flip(
        rooms.command({
          threadId,
          version: room.version,
          consent: "ok",
          action: { type: "setLocal", participant: hosted, local: true },
        }),
      );
      assert.include(refused.message, "does not answer from this computer");
      yield* seedExchange({
        ordinal: 2,
        question: "@Riley run the rehearsal",
        answer: "Over to @Riley.",
      });
      yield* settled("run");
      const hostedTurn = yield* waitForRoom(
        rooms,
        (r) => r?.inline.anchor === "answer" && r.phase !== "answer",
      );
      assert.isUndefined(hostedTurn.privateRun);
      assert.notInclude(calls[0]?.prompt ?? "", "You are local");
      assert.include(calls[0]?.prompt ?? "", "@Sam (local)");

      // The marked model now answers from somewhere else.
      local.move();
      yield* seedExchange({
        run: "later",
        ordinal: 3,
        questionId: "q2",
        answerId: "a2",
        question: "@Sam run the rehearsal",
        answer: "Over to @Sam.",
      });
      yield* settled("later");
      const moved = yield* waitForRoom(
        rooms,
        (r) => r?.inline.anchor === "a2" && r.phase !== "answer",
      );
      assert.isUndefined(moved.privateRun);
      assert.isUndefined(moved.local);
      assert.notInclude(calls.at(-1)?.prompt ?? "", "You are local");
    }),
  );
});

it.layer(layer)("Stopping private work", (test) => {
  test.effect("ends the run on request, on unmarking and after a restart", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* beforeInvite;
      const stopped = yield* Deferred.make<void>();
      const local = localGuest(() =>
        Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(stopped, undefined))),
      );
      const rooms = yield* fixture(() => Effect.succeed(runTask), "ok", undefined, local.service);
      yield* markLocal(rooms);
      yield* seedExchange({ question: "@Sam run the rehearsal", answer: "Over to @Sam." });
      yield* settled("run");
      const running = yield* waitForRoom(rooms, (r) => !!r?.privateRun);
      yield* rooms.command({
        threadId,
        version: running.version,
        consent: "ok",
        action: { type: "setLocal", participant: guestSeat, local: false },
      });
      yield* Deferred.await(stopped);
      const unmarked = yield* waitForRoom(rooms, (r) => !!r && !r.privateRun);
      assert.isUndefined(unmarked.local);

      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE conversation_rooms SET state=json_set(state,'$.privateRun',json('{"id":"x","alias":"B"}')) WHERE thread_id=${threadId}`;
      const restarted = yield* fixture(() => Effect.die("No replay"), "ok");
      const recovered = yield* waitForRoom(restarted, (r) => !!r && !r.privateRun);
      assert.include(recovered.reason, "private run was interrupted");
    }),
  );
});

for (const [name, action, remains] of [
  ["stop", { type: "stopPrivateRun" }, true],
  ["removing the guest", { type: "leaveThread", guest: guestSeat }, true],
  ["leaving the group", { type: "leaveThread" }, false],
] as const) {
  it.layer(layer)(`Ending a private run by ${name}`, (test) => {
    test.effect("interrupts the work and clears it from the group", () =>
      Effect.gen(function* () {
        yield* seed;
        yield* beforeInvite;
        const interrupted = yield* Deferred.make<void>();
        const local = localGuest(() =>
          Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))),
        );
        const rooms = yield* fixture(() => Effect.succeed(runTask), "ok", undefined, local.service);
        yield* markLocal(rooms);
        yield* seedExchange({ question: "@Sam run the rehearsal", answer: "Over to @Sam." });
        yield* settled("run");
        const running = yield* waitForRoom(rooms, (r) => !!r?.privateRun);
        yield* rooms.command({ threadId, version: running.version, consent: "ok", action });
        yield* Deferred.await(interrupted);
        const after = yield* waitForRoom(rooms, (r) => !!r && !r.privateRun);
        assert.strictEqual(after.phase !== "ended", remains);
      }),
    );
  });
}

it.layer(layer)("Unavailable participants", (test) => {
  test.effect("skips a participant at its usage limit and hears from the others", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* beforeInvite;
      const calls: string[] = [];
      const third = { instanceId: "third", model: "other" };
      const limited = new ParticipantUnavailable({ limited: true, until: "2026-12-27T06:00:00Z" });
      let allDown = false;
      const rooms = yield* fixture((input) => {
        calls.push(input.model);
        if (allDown) return Effect.fail(new ParticipantUnavailable({ limited: false }));
        return input.model === guestSeat.model
          ? Effect.fail(limited)
          : Effect.succeed(
              input.model === third.model
                ? '{"action":"SPEAK","text":"Check the rollback first."}'
                : '{"action":"AGREE","text":"Yes, rollback first."}',
            );
      }, "ok");
      yield* rooms.command({
        threadId,
        version: 0,
        consent: "ok",
        action: {
          type: "joinThread",
          primary: primarySeat,
          guest: guestSeat,
          additionalGuests: [third],
          anchor: "old-a",
        },
      });
      yield* seedExchange({ question: "Plan the rollout", answer: "Friday." });
      yield* settled("run");
      const done = yield* waitForRoom(
        rooms,
        (r) => r?.inline.anchor === "answer" && r.phase !== "answer",
      );
      assert.deepEqual(
        done.inline.replies.map((r) => r.text),
        ["Check the rollback first.", "Yes, rollback first."],
      );
      // The others can agree without it, and it is asked only once.
      assert.strictEqual(done.reason, "Agreed");
      assert.strictEqual(calls.filter((model) => model === guestSeat.model).length, 1);
      const skipped = done.inline.reactions?.find((r) => r.alias === "B");
      assert.strictEqual(skipped?.action, "LIMITED");
      assert.strictEqual(skipped?.until, limited.until);

      allDown = true;
      calls.length = 0;
      yield* seedExchange({
        run: "next",
        ordinal: 5,
        questionId: "next-q",
        answerId: "next-a",
        question: "Anything else?",
        answer: "No.",
      });
      yield* settled("next");
      const none = yield* waitForRoom(
        rooms,
        (r) => r?.inline.anchor === "next-a" && r.phase !== "answer",
      );
      assert.strictEqual(none.phase, "paused");
      assert.strictEqual(none.reason, "No participant could reply.");
      // The limited participant is asked again on the next exchange, so it returns by itself.
      assert.include(calls, guestSeat.model);
    }),
  );
});

it.layer(layer)("A quoted participant reply", (test) => {
  test.effect("reaches guests as readable text without calling on names inside the quote", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* beforeInvite;
      const calls: RoomProviderInput[] = [];
      const third = { instanceId: "third", model: "other" };
      const rooms = yield* fixture((input) => {
        calls.push(input);
        return Effect.succeed('{"action":"PASS","text":""}');
      }, "ok");
      yield* rooms.command({
        threadId,
        version: 0,
        consent: "ok",
        action: {
          type: "joinThread",
          primary: primarySeat,
          guest: guestSeat,
          additionalGuests: [third],
          anchor: "old-a",
        },
      });
      const quote = serializeAssistantCitation({
        version: 1,
        environmentId: EnvironmentId.make("environment"),
        threadId,
        messageId: participantReplyMessageId("old-a", { id: 3, alias: "C" }),
        text: "@Riley Keep the job until a restore passes.",
        start: 0,
        end: 43,
        prefix: "",
        suffix: "",
        comment: "@Sam is that right?",
      });
      yield* seedExchange({ question: quote, answer: "Checking." });
      yield* settled("run");
      yield* waitForRoom(rooms, (r) => r?.inline.anchor === "answer" && r.phase !== "answer");
      assert.deepEqual(
        calls.map((call) => call.model),
        [guestSeat.model],
      );
      assert.include(
        calls[0]?.prompt ?? "",
        'Riley said: \\"Riley Keep the job until a restore passes.\\" My comment on it: @Sam is that right?',
      );
      assert.notInclude(calls[0]?.prompt ?? "", "t3-citation");
    }),
  );
});

/** A group whose thread model is part way through answering "Plan the move". */
const runningReply = Effect.fn("runningReply")(function* (
  answer: () => string,
  localParticipants?: LocalParticipants,
) {
  yield* seed;
  yield* beforeInvite;
  const sql = yield* SqlClient.SqlClient;
  const calls: RoomProviderInput[] = [];
  const asked = yield* Queue.unbounded<RoomProviderInput>();
  const rooms = yield* fixture(
    (input) => {
      calls.push(input);
      return Queue.offer(asked, input).pipe(Effect.map(answer));
    },
    "ok",
    labelledAccess,
    localParticipants,
  );
  yield* rooms.command({
    threadId,
    version: 0,
    consent: "ok",
    action: { type: "joinThread", primary: primarySeat, guest: guestSeat, anchor: "old-a" },
  });
  yield* seedExchange({ question: "Plan the move", answer: "Booking the van for Friday." });
  yield* sql`UPDATE orchestration_v2_projection_runs SET status='running' WHERE run_id='run'`;
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  yield* rooms
    .watchReplies(Stream.fromQueue(events), () => Effect.succeed(true))
    .pipe(Effect.forkScoped);
  const send = (type: string, payload: unknown) =>
    Queue.offer(events, { type, threadId, payload } as OrchestrationV2DomainEvent).pipe(
      Effect.andThen(TestClock.adjust(0)),
    );
  const item = (id: string, fields: object) =>
    send("turn-item.updated", { id, runId: "run", parentItemId: null, ...fields });
  const status = (value: string) =>
    send("run.updated", { id: "run", status: value, startedAt: DateTime.makeUnsafe(0) });
  yield* status("running");
  return { sql, rooms, calls, asked, item, send, status };
});
const remarkOf = (command: { notification: { source: object } }) => command.notification.source;

it.layer(layer)("Check-ins during a long reply", (test) => {
  test.effect(
    "asks the first guest once a change is 20 minutes old and hands over the remark",
    () =>
      Effect.gen(function* () {
        const reply = yield* runningReply(
          () => '{"action":"SPEAK","text":"Did Neon check the van fits?"}',
        );
        const steps = (...texts: string[]) => ({
          type: "todo_list",
          steps: texts.map((text) => ({ id: text, text, status: "pending" })),
        });
        yield* reply.item("todo", steps("Book van"));
        yield* TestClock.adjust("19 minutes");
        assert.lengthOf(reply.calls, 0);
        yield* TestClock.adjust("2 minutes");
        const asked = yield* Queue.take(reply.asked);
        assert.strictEqual(asked.model, guestSeat.model);
        assert.include(asked.prompt, "the plan changed");
        assert.include(asked.prompt, "[open] Book van");
        assert.include(
          asked.prompt,
          '["Human","Plan the move"],["Alex","Booking the van for Friday."]',
        );
        const followup = yield* reply.rooms.takeFollowup;
        assert.isTrue(yield* followup.current);
        assert.deepEqual(remarkOf(followup.command), {
          kind: "background_task",
          participant: { alias: "B", text: "Did the assistant check the van fits?" },
        });

        // Ticking a step off is progress, not a new plan.
        yield* reply.item("todo", {
          type: "todo_list",
          steps: [{ id: "Book van", text: "Book van", status: "completed" }],
        });
        yield* TestClock.adjust("30 minutes");
        assert.lengthOf(reply.calls, 1);
        yield* TestClock.adjust("16 minutes");
        assert.include((yield* Queue.take(reply.asked)).prompt, "without a check");
        const late = yield* reply.rooms.takeFollowup;
        yield* reply.sql`UPDATE orchestration_v2_projection_runs SET status='completed' WHERE run_id='run'`;
        assert.isFalse(yield* late.current);
        yield* reply.status("completed");
        yield* TestClock.adjust("3 hours");
        assert.lengthOf(reply.calls, 2);
      }),
  );
});

it.layer(layer)("Check-in limits", (test) => {
  test.effect(
    "reacts to repeated failures and new pull requests, passes silently, stops at four",
    () =>
      Effect.gen(function* () {
        const reply = yield* runningReply(() => '{"action":"PASS","text":""}');
        const fail = (id: string, exitCode = 1) =>
          reply.item(id, {
            type: "command_execution",
            status: "completed",
            input: "pnpm  test",
            exitCode,
          });
        // The same item reported twice, or a success in between, is not three failures.
        yield* fail("1");
        yield* fail("1");
        yield* fail("2");
        yield* fail("3", 0);
        yield* fail("4");
        yield* TestClock.adjust("21 minutes");
        assert.lengthOf(reply.calls, 0);
        yield* fail("5");
        yield* fail("6");
        yield* TestClock.adjust("1 minute");
        assert.include((yield* Queue.take(reply.asked)).prompt, "failed three times");
        const link = (url: string, linkedAt: string) => ({ url, linkedAt });
        yield* reply.send("thread.metadata-updated", {
          pullRequests: [link("https://example.com/1", "1969-12-31T00:00:00.000Z")],
        });
        yield* TestClock.adjust("25 minutes");
        assert.lengthOf(reply.calls, 1);
        yield* reply.send("thread.metadata-updated", {
          pullRequests: [link("https://example.com/2", "1970-01-01T00:30:00.000Z")],
        });
        yield* TestClock.adjust("1 minute");
        assert.include((yield* Queue.take(reply.asked)).prompt, "pull request");
        // New input can restart the turn. It is still the same reply.
        yield* reply.status("starting");
        yield* reply.status("running");
        yield* TestClock.adjust("5 hours");
        assert.lengthOf(reply.calls, 4);
        const waiting = yield* reply.rooms.takeFollowup.pipe(
          Effect.timeoutOption("1 second"),
          Effect.forkScoped,
        );
        yield* TestClock.adjust("1 second");
        assert.isTrue(Option.isNone(yield* Fiber.join(waiting)));
      }),
  );
});

for (const [name, change] of [
  ["the group has ended", "UPDATE conversation_rooms SET state=json_set(state,'$.phase','ended')"],
  [
    "the request came from a schedule",
    "UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.scheduledTaskId','task') WHERE message_id='question'",
  ],
  [
    "another agent redirected the reply",
    `INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
     SELECT 'steer',thread_id,run_id,role,streaming,created_at,updated_at,json_set(payload_json,'$.createdBy','agent','$.creationSource','mcp')
     FROM orchestration_v2_projection_messages WHERE message_id='question'`,
  ],
  [
    "the guest was invited during the reply",
    "UPDATE conversation_rooms SET state=json_set(state,'$.waiting.B',1)",
  ],
  ["the thread model is local", ""],
] as const) {
  it.layer(layer)("No check-in when " + name, (test) => {
    test.effect("shares nothing", () =>
      Effect.gen(function* () {
        const reply = yield* runningReply(
          () => '{"action":"SPEAK","text":"Why?"}',
          change
            ? undefined
            : {
                endpoint: () => Effect.succeed("http://127.0.0.1:1"),
                mayBePrivate: () => Effect.succeed(true),
                verified: (route) =>
                  Effect.succeed(
                    route.model === primarySeat.model ? "http://127.0.0.1:1" : undefined,
                  ),
                setLocal: () => Effect.succeed(true),
                run: () => Effect.never,
              },
        );
        if (change) yield* reply.sql.unsafe(change);
        yield* TestClock.adjust("2 hours");
        assert.lengthOf(reply.calls, 0);
      }),
    );
  });
}

it.layer(layer)("Check-in on work a finished background task started", (test) => {
  test.effect("shares all of the work, but neither the task's note nor side messages", () =>
    Effect.gen(function* () {
      const reply = yield* runningReply(() => '{"action":"PASS","text":""}');
      const { sql } = reply;
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id='run'`;
      yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE run_id='run'`;
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE run_id='run'`;
      yield* seedWake({
        answers: [
          { id: "first", text: "The rehearsal finished." },
          { id: "side", text: "Sent on the side." },
          { id: "last", text: "Starting the real move." },
        ],
      });
      yield* sql`UPDATE orchestration_v2_projection_runs SET status='running' WHERE run_id='run'`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json=json_set(payload_json,'$.delivery','async') WHERE turn_item_id='run-item-side'`;
      yield* TestClock.adjust("46 minutes");
      const { prompt } = yield* Queue.take(reply.asked);
      assert.include(
        prompt,
        'Work so far: [["Alex","The rehearsal finished."],["Alex","Starting the real move."]]',
      );
      assert.notInclude(prompt, "bt_42");
    }),
  );
});
