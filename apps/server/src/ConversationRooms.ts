import { estimateTextTokens } from "@t3tools/provider-core/server/handoffBudget";
import { cleanBrief, cleanContext, evolveBrief, passage } from "./rooms/brief.ts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Digest from "effect/crypto/Digest";
import * as Option from "effect/Option";
import { ProviderRegistry } from "./provider/ProviderRegistry.ts";
import { REASONING_EFFORT_OPTION_IDS } from "@t3tools/shared/model";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as NodeUtil from "node:util";
import * as SecureRandom from "effect/crypto/SecureRandom";

import {
  ConversationRoom,
  RoomSources,
  validRoomFileName,
  validRoomFileText,
  sameRoomRoute,
  roomRoute,
  roomName,
  availableRoomAliases,
  roomReactionTarget,
  RoomError,
  RoomRoute,
  type RoomCommand,
  type RoomSnapshot,
} from "@t3tools/contracts/conversationRoom";
import { isProviderAvailable, isProviderTextGenerationCapable } from "@t3tools/contracts/server";
import { ProjectId, type RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Generators from "./textGeneration/TextGenerators.ts";
import * as Queue from "effect/Queue";
import {
  checkInMessage,
  checkInPrompt,
  makeCheckInWatch,
  planText,
  type CheckInRun,
} from "./rooms/checkIns.ts";
import { roomFollowup, type PendingFollowup } from "./rooms/followup.ts";
import * as PubSub from "effect/PubSub";
import * as Clock from "effect/Clock";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { MilestoneHub } from "./milestones/MilestoneHub.ts";
import { ServerConfig } from "./config.ts";
import * as Executor from "./orchestration-v2/ThreadCommandExecutor.ts";
import { ProviderInstanceRegistry } from "./provider/ProviderInstanceRegistry.ts";
import { ServerSettingsService } from "./serverSettings.ts";
import {
  discussionPrompt,
  latestExchange,
  readContribution,
  replySoFar,
  threadHistory,
} from "./rooms/inline.ts";
import {
  makeLocalParticipants,
  type LocalParticipants,
  type PrivateResult,
} from "./rooms/localParticipants.ts";
import { maskSet, running, sanitizeGuestText, stop } from "./rooms/coordinator.ts";
const reservedAccount = "claudeAgent_claude_api";
const encodeDiscussion = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ action: Schema.String, text: Schema.String })),
);
export type RoomProviderInput = RoomRoute & {
  prompt: string;
  consent?: string;
};
export class ConversationRooms extends Context.Service<
  ConversationRooms,
  {
    readonly takeFollowup: Effect.Effect<PendingFollowup>;
    readonly subscribe: (id: ThreadId | null) => Stream.Stream<RoomSnapshot, RoomError>;
    readonly syncThreadModel: (id: ThreadId) => Effect.Effect<void>;
    readonly interruptForRun: (id: ThreadId, ordinal: number) => Effect.Effect<void>;
    readonly command: (command: RoomCommand) => Effect.Effect<void, RoomError>;
    /**
     * Lets the first guest question a long reply while it is still running. `steerable` says
     * whether the reply can take a remark right now without being stopped or restarted.
     */
    readonly watchReplies: <E>(
      events: Stream.Stream<OrchestrationV2DomainEvent, E>,
      steerable: (id: ThreadId, run: RunId) => Effect.Effect<boolean>,
    ) => Effect.Effect<void, E>;
  }
>()("t3/ConversationRooms") {}
function addressedSeats<T extends { alias: string }>(text: string, seats: readonly T[]) {
  const mentions = text.matchAll(/(?:^|\s)@(\p{L}+)(?![\p{L}\p{N}_-]|\.\w)/gu);
  return [
    ...new Set(
      Array.from(mentions, (match) => match[1]?.toLowerCase()).flatMap((name) =>
        seats.filter((seat) => roomName(seat.alias).toLowerCase() === name),
      ),
    ),
  ];
}

const error = (message: string) => new RoomError({ message });
const failure = () => error("Room state unavailable. Reconnect and try again.");
/** One participant could not answer. The others still can, so this never ends the discussion. */
export class ParticipantUnavailable extends Schema.TaggedError<ParticipantUnavailable>()(
  "ParticipantUnavailable",
  { limited: Schema.Boolean, until: Schema.optionalKey(Schema.String) },
) {}
const USAGE_LIMIT = /usage limit|rate.?limit|quota|too many requests|\b429\b|out of credits/iu;
const REPLY_LIMIT = "150 seconds";
// A model can think past any limit before a short reply, so it is asked again to think less.
const LONG_THINKING = "80 seconds";
const StoredRoom = Schema.Struct({
  ...ConversationRoom.fields,
  snapshots: Schema.optionalKey(RoomSources),
  pinned: Schema.optionalKey(Schema.Array(Schema.Literals(["progress", "questions"]))),
  waiting: Schema.optionalKey(Schema.Record(Schema.String, Schema.Int)),
  lastHumanSend: Schema.optionalKey(Schema.Int),
  heldLabels: Schema.optionalKey(Schema.Array(Schema.String)),
  consent: Schema.optionalKey(Schema.String),
  invitationAccounts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
type StoredRoom = typeof StoredRoom.Type;
const guestCopy = (room: StoredRoom, labels: readonly string[]) => ({
  ...room,
  ...(room.brief ? { brief: cleanBrief(room.brief, labels) } : {}),
  ...(room.sources ? { sources: room.sources.map((name) => cleanContext(name, labels)) } : {}),
  messages: room.messages.map((message) => ({
    ...message,
    text: sanitizeGuestText(message.text, labels),
  })),
});
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredRoom));
const encode = Schema.encodeEffect(Schema.fromJsonString(StoredRoom));
// A sign-in T3 has not checked yet, such as just after a restart. It never matches an invitation.
const UNCHECKED_ACCOUNT = "";
const accountState = (room: StoredRoom, keys: Readonly<Record<string, string>>) => {
  const differs = room.seats.filter(
    (s) => !keys[s.alias] || room.invitationAccounts?.[s.alias] !== keys[s.alias],
  );
  if (!differs.length) return "confirmed";
  return differs.every((s) => keys[s.alias] === UNCHECKED_ACCOUNT) ? "checking" : "changed";
};
const makeRuntime = Effect.gen(function* () {
  const localParticipants = yield* makeLocalParticipants();
  const config = yield* ServerConfig;
  const dev = config.devUrl !== undefined;
  const generators = yield* Effect.serviceOption(Generators.TextGenerators);
  const registry = yield* ProviderInstanceRegistry;
  const digest = yield* Digest.Digest;
  const providerChanges = (yield* ProviderRegistry).streamChanges.pipe(
    // The registry starts from saved sign-ins, so a finished check can look unchanged there.
    // Compare the live ones, which are what a group confirms.
    Stream.mapEffect(() =>
      Effect.flatMap(registry.listInstances, (instances) =>
        Effect.forEach(instances, (instance) =>
          Effect.map(instance.snapshot.getSnapshot, (p) => [
            p.instanceId,
            p.enabled,
            p.auth.status,
            p.auth.type,
            p.auth.email,
            p.auth.profileId,
            p.auth.workspaceId,
            p.auth.endpoint,
          ]),
        ),
      ),
    ),
    Stream.changesWith((a, b) => NodeUtil.isDeepStrictEqual(a, b)),
    Stream.map(() => undefined),
  );
  const settings = yield* ServerSettingsService;

  const random = yield* SecureRandom.SecureRandom;
  // Client revisions are short-lived. Only the server compares durable identities for invited accounts.
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let approved:
    | { config: ServerSettings["providerInstances"]; files: unknown; id: string }
    | undefined;
  const revision = Effect.fn("Rooms.revision")(function* (
    config: ServerSettings["providerInstances"],
  ) {
    const paths = Object.values(config).flatMap((instance) => {
      if (instance?.driver !== "pi") return [];
      const dir = instance.environment?.find((v) => v.name === "PI_CODING_AGENT_DIR")?.value;
      return typeof dir === "string" && path.isAbsolute(dir)
        ? ["auth.json", "models.json", "settings.json"].map((file) => path.join(dir, file))
        : [];
    });
    const files = yield* Effect.forEach(paths, (file) =>
      fs.stat(file).pipe(
        Effect.map(({ mtime, ino, size, dev }) => ({ file, mtime, ino, size, dev })),
        Effect.option,
      ),
    );
    if (
      approved &&
      NodeUtil.isDeepStrictEqual(approved.config, config) &&
      NodeUtil.isDeepStrictEqual(approved.files, files)
    )
      return approved.id;
    const id = yield* random.uuidV4();
    approved = { config, id, files };
    return id;
  });
  const invitationAccounts = Effect.fn("Rooms.invitationAccounts")(function* (
    seats: StoredRoom["seats"],
  ) {
    const config = (yield* settings.getSettings).providerInstances;
    const keys: Record<string, string> = {};
    for (const seat of seats) {
      const id = ProviderInstanceId.make(seat.instanceId);
      const instance = yield* registry.getInstance(id);
      if (!instance) continue;
      const snapshot = yield* instance.snapshot.getSnapshot;
      const auth = snapshot.auth;
      if (auth.status !== "authenticated" && !(dev && id === "devReplay")) {
        if (auth.status === "unknown") keys[seat.alias] = UNCHECKED_ACCOUNT;
        continue;
      }
      const entry = config[id];
      const dir = entry?.environment?.find((v) => v.name === "PI_CODING_AGENT_DIR")?.value;
      // Pi doesn't always report a profile. Compare file metadata without opening its account store.
      const files =
        instance.driverKind === "pi" && typeof dir === "string" && path.isAbsolute(dir)
          ? yield* Effect.forEach(
              auth.profileId || auth.email ? ["models.json"] : ["auth.json", "models.json"],
              (name) =>
                fs.stat(path.join(dir, name)).pipe(
                  Effect.map(({ ino, dev, size, mtime }) => [
                    String(Option.getOrUndefined(ino)),
                    String(dev),
                    String(size),
                    String(Option.getOrUndefined(mtime)?.getTime()),
                  ]),
                  Effect.orElseSucceed(() => null),
                ),
            )
          : [];
      const identity = stableStringify({
        id,
        model: seat.model,
        driver: instance.driverKind,
        home: instance.continuationIdentity?.continuationKey,
        profile: auth.profileId,
        email: auth.email,
        workspace: auth.workspaceId,
        endpoint: auth.endpoint,
        login: auth.type,
        environment: entry?.environment ?? [],
        files,
      });
      keys[seat.alias] = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(identity));
    }
    return keys;
  }, Effect.mapError(failure));

  const invoke = Effect.fn("Rooms.invoke")(
    function* (input: RoomProviderInput) {
      const id = ProviderInstanceId.make(input.instanceId);
      const instance = yield* registry.getInstance(id);
      const generate = instance?.textGeneration.generateDiscussion;
      const current = yield* settings.getSettings;
      if (!current.groupConversationsEnabled) return yield* error("Group conversations are off.");
      const config = current.providerInstances;
      const entry = config[id];
      if (
        !instance?.enabled ||
        !generate ||
        (entry && entry.driver !== instance.driverKind) ||
        input.consent !== (yield* revision(config))
      )
        return yield* error("The discussion account changed.");
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-discussion-" });
          const ask = (options = input.options) =>
            generate({
              cwd,
              prompt: input.prompt,
              modelSelection: {
                instanceId: id,
                model: input.model,
                ...(options ? { options } : {}),
              },
            });
          const thinking = (yield* instance.snapshot.getSnapshot).models
            .find((m) => m.slug === input.model)
            ?.capabilities?.optionDescriptors?.find(
              (d) =>
                d.type === "select" &&
                (d.role === "reasoning" || REASONING_EFFORT_OPTION_IDS.includes(d.id)),
            );
          // Codex text generation already runs at low when no level was chosen.
          const level =
            input.options?.find((option) => option.id === thinking?.id)?.value ??
            (instance.driverKind === "codex" ? "low" : undefined);
          const canThinkLess =
            thinking?.type === "select" &&
            thinking.options.some((choice) => choice.id === "low") &&
            level !== "low";
          const askBriefly = Effect.fn("Rooms.askBriefly")(function* (option: string) {
            const now = yield* settings.getSettings;
            if (
              !now.groupConversationsEnabled ||
              input.consent !== (yield* revision(now.providerInstances))
            )
              return yield* error("The discussion account changed.");
            return yield* ask([{ id: option, value: "low" }]);
          });
          const reply = yield* (
            canThinkLess
              ? ask().pipe(
                  Effect.timeoutOrElse({
                    duration: LONG_THINKING,
                    orElse: () => askBriefly(thinking.id),
                  }),
                )
              : ask()
          ).pipe(
            Effect.catch((cause) =>
              Effect.gen(function* () {
                if (cause._tag === "RoomError") return yield* cause;
                const exhausted = exhaustedUsageWindow(
                  yield* instance.snapshot.getSnapshot,
                  yield* Clock.currentTimeMillis,
                  input.model,
                );
                // A CLI can echo the whole prompt before its error, so only the end counts.
                const limited = !!exhausted || USAGE_LIMIT.test(cause.message.slice(-400));
                return yield* new ParticipantUnavailable({
                  limited,
                  ...(exhausted?.resetsAt ? { until: exhausted.resetsAt } : {}),
                });
              }),
            ),
          );
          return { text: yield* encodeDiscussion(reply) };
        }),
      );
    },
    Effect.mapError((cause) => (cause._tag === "ParticipantUnavailable" ? cause : failure())),
  );
  const sql = yield* SqlClient.SqlClient;
  const access = Effect.fn("Rooms.access")(function* (
    id: ThreadId,
    r: StoredRoom,
    inviting = false,
  ) {
    const [owner] = yield* sql<{
      project_id: string;
      original_instance: string;
      original_model: string;
    }>`SELECT project_id, json_extract(payload_json,'$.modelSelection.instanceId') as original_instance,
      json_extract(payload_json,'$.modelSelection.model') as original_model FROM orchestration_v2_projection_threads
      WHERE NOT (json_extract(payload_json,'$.creationSource') IS 'provider' AND json_extract(payload_json,'$.lineage.relationshipToParent') IS 'subagent') AND thread_id=${id} AND archived_at IS NULL AND deleted_at IS NULL AND (${inviting ? 1 : 0}=1 OR NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id=${id} AND status IN ('queued','preparing','running','starting','waiting')))`.pipe(
      Effect.mapError(failure),
    );
    if (!owner) return yield* error("Choose an idle, open thread");
    if (
      owner.original_instance !== r.seats[0]?.instanceId ||
      owner.original_model !== r.seats[0]?.model
    )
      return yield* error("The thread model changed. Check the selected model.");
    const config = yield* settings.getSettings.pipe(Effect.mapError(failure));
    const simulated = dev && r.seats.every((s) => s.instanceId === "devReplay");
    if (!simulated && r.consent !== (yield* revision(config.providerInstances)))
      return yield* error("Accounts changed. Invite the model again before sharing.");
    if (!simulated) {
      const identities = yield* invitationAccounts(r.seats);
      const unavailable = r.seats.find(
        (s) => !identities[s.alias] || !r.invitationAccounts?.[s.alias],
      );
      if (unavailable)
        return yield* error(
          "Couldn’t verify the sign-in for " +
            unavailable.model +
            ". Check the provider on the thread’s machine and try again.",
        );
      if (accountState(r, identities) !== "confirmed")
        return yield* error("A participant account changed. Confirm the group again.");
    }
    let primaryCanReply = simulated;
    const labels: string[] = [...(r.heldLabels ?? [])];
    for (const route of r.seats) {
      const key = ProviderInstanceId.make(route.instanceId);
      const instance = yield* registry.getInstance(key).pipe(Effect.mapError(failure));
      const main = route === r.seats[0];
      const enabled = resolveProjectProviderInstanceEnabled(
        config,
        ProjectId.make(owner.project_id),
        key,
      );
      if (!enabled && !main) return yield* error("Provider disabled for this project");
      if (!instance) return yield* error("No matching provider");
      const p = yield* instance.snapshot.getSnapshot;
      const selected = p.models.find((m) => m.slug === route.model);
      const label = selected?.name;
      for (const option of route.options ?? []) {
        const control = selected?.capabilities?.optionDescriptors?.find((d) => d.id === option.id);
        if (
          !control ||
          control.role === "mode" ||
          !(control.role === "reasoning" || REASONING_EFFORT_OPTION_IDS.includes(control.id)) ||
          (control.type === "boolean"
            ? typeof option.value !== "boolean"
            : !control.options.some((choice) => choice.id === option.value))
        )
          return yield* error("Choose an available thinking level for this guest.");
      }
      labels.push(
        p.displayName ?? "",
        p.auth.label ?? "",
        p.auth.email ?? "",
        p.auth.profileId ?? "",
        p.auth.workspaceId ?? "",
        label ?? "",
      );
      if (!simulated) {
        const available =
          enabled &&
          key !== reservedAccount &&
          key !== "devReplay" &&
          !!instance.textGeneration.generateDiscussion &&
          instance.enabled &&
          p.enabled &&
          p.installed &&
          p.status !== "error" &&
          p.status !== "disabled" &&
          isProviderAvailable(p) &&
          isProviderTextGenerationCapable(p) &&
          p.auth.status === "authenticated" &&
          !!selected &&
          selected.supportsTextGeneration !== false;
        if (main) primaryCanReply = available;
        else if (!available)
          return yield* error(
            "This guest is unavailable. Check the model and account in provider settings.",
          );
        continue;
      }
      if (
        !p.enabled ||
        !p.installed ||
        p.driver !== "acpRegistry" ||
        !p.models.some((m) => m.slug === route.model)
      )
        return yield* error("Replay unavailable");
    }
    return { simulated, primaryCanReply, labels: [...new Set(labels.filter(Boolean))] };
  });
  const accounts = Effect.fn("Rooms.accounts")(function* (threadId: ThreadId) {
    const [thread] = yield* sql<{
      project_id: string;
    }>`SELECT project_id FROM orchestration_v2_projection_threads WHERE thread_id=${threadId} AND deleted_at IS NULL`.pipe(
      Effect.mapError(failure),
    );
    if (!thread) return yield* error("Thread unavailable");
    const settingsSnapshot = yield* settings.getSettings.pipe(Effect.mapError(failure));
    const instances = yield* registry.listInstances;
    return instances
      .filter(
        (instance) =>
          instance.enabled &&
          instance.instanceId !== reservedAccount &&
          !!instance.textGeneration.generateDiscussion &&
          resolveProjectProviderInstanceEnabled(
            settingsSnapshot,
            ProjectId.make(thread.project_id),
            instance.instanceId,
          ),
      )
      .map((instance) => String(instance.instanceId));
  });
  const checkSignIns = Effect.fn("Rooms.checkSignIns")(function* (
    id: ThreadId,
    routes: readonly RoomRoute[],
  ) {
    const eligible = yield* accounts(id);
    yield* Effect.forEach(
      new Set(routes.map((route) => route.instanceId)),
      (key) =>
        Effect.gen(function* () {
          if (!eligible.includes(key)) return;
          const instance = yield* registry.getInstance(ProviderInstanceId.make(key));
          if (!instance || (yield* instance.snapshot.getSnapshot).auth.status !== "unknown") return;
          // Antigravity's health check can retain a cached account. Only catalog discovery verifies the live session.
          if (instance.refreshModels) yield* instance.refreshModels().pipe(Effect.ignore);
          else yield* instance.snapshot.refresh;
        }),
      { concurrency: "unbounded", discard: true },
    );
  });
  const useSocket =
    !dev &&
    config.mode === "desktop" &&
    (yield* fs.readFileString(path.join(config.baseDir, "thread-purpose.json")).pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Struct({ jevSocket: Schema.Boolean })),
        ),
      ),
      Effect.map((s) => s.jevSocket),
      Effect.orElseSucceed(() => false),
    ));
  return {
    ...(useSocket && generators._tag === "Some"
      ? {
          classify: (signals: readonly string[]) =>
            generators.value.classifyRoom(path.join(config.baseDir, "purpose-jev.sock"), signals),
        }
      : {}),
    access,
    localParticipants,
    checkSignIns,
    invitationAccounts,
    providerChanges,
    invoke,
    dev,
    accounts,
    consent: settings.getSettings.pipe(
      Effect.flatMap((s) => revision(s.providerInstances)),
      Effect.mapError(failure),
    ),
  };
});
export const makeRooms = Effect.fn("Rooms.make")(function* ({
  access,
  invoke,
  dev,
  accounts,
  consent,
  invitationAccounts,
  checkSignIns,
  classify,
  localParticipants,
  providerChanges = Stream.empty,
}: {
  localParticipants?: LocalParticipants;
  checkSignIns?: (id: ThreadId, routes: readonly RoomRoute[]) => Effect.Effect<void, RoomError>;
  classify?: (signals: readonly string[]) => Effect.Effect<string | undefined>;
  providerChanges?: Stream.Stream<void>;
  invitationAccounts?: (
    seats: StoredRoom["seats"],
  ) => Effect.Effect<Readonly<Record<string, string>>, RoomError>;
  consent?: Effect.Effect<string, RoomError>;
  access: (
    id: ThreadId,
    r: StoredRoom,
    inviting?: boolean,
  ) => Effect.Effect<
    { simulated: boolean; primaryCanReply: boolean; labels: readonly string[] },
    RoomError
  >;
  invoke: (
    input: RoomProviderInput,
  ) => Effect.Effect<{ text: string }, RoomError | ParticipantUnavailable>;
  dev: boolean;
  accounts: (threadId: ThreadId) => Effect.Effect<readonly string[], RoomError>;
}) {
  const sql = yield* SqlClient.SqlClient;
  const executor = yield* Executor.ThreadCommandExecutor;
  const followups = yield* Queue.unbounded<PendingFollowup>();
  const workers = yield* FiberMap.make<ThreadId, void, RoomError>();
  // Kept apart from the discussion workers: typing or sending a message must not stop a private run.
  const privateRuns = yield* FiberMap.make<ThreadId>();
  const responding = new Map<ThreadId, number>();
  const changes = yield* PubSub.unbounded<ThreadId | null>();
  const milestones = yield* MilestoneHub;
  const random = yield* SecureRandom.SecureRandom;
  const settings = yield* ServerSettingsService;
  const settingsChanges = yield* settings.subscribeChanges;
  const enabled = settings.getSettings.pipe(
    Effect.map((s) => s.groupConversationsEnabled),
    Effect.orElseSucceed(() => false),
  );
  const requireEnabled = Effect.fn("Rooms.requireEnabled")(function* () {
    if (!(yield* enabled)) return yield* error("Group conversations are off.");
  });
  yield* sql`UPDATE conversation_rooms SET version=version+1,state=json_set(state,'$.version',version+1,'$.phase','paused','$.reason','Interrupted. Review before resuming.') WHERE json_extract(state,'$.phase') = 'answer'`.pipe(
    Effect.orDie,
  );
  // A private run cannot resume. Its process ended with the server.
  yield* sql`UPDATE conversation_rooms SET version=version+1,state=json_remove(json_set(state,'$.version',version+1,'$.reason','The private run was interrupted. Ask again to restart it.'),'$.privateRun') WHERE json_extract(state,'$.privateRun') IS NOT NULL`.pipe(
    Effect.orDie,
  );
  const localSeats = Effect.fn("Rooms.localSeats")(function* (
    seats: StoredRoom["seats"],
    check: "endpoint" | "verified",
  ) {
    if (!localParticipants) return [];
    const found = yield* Effect.filter(seats, (seat) =>
      localParticipants[check](seat).pipe(
        Effect.map((address) => address !== undefined),
        Effect.orElseSucceed(() => false),
      ),
    );
    return found.map((seat) => seat.alias);
  });
  const read = Effect.fn("Rooms.read")(function* (id: ThreadId) {
    const [row] = yield* sql<{
      state: string;
    }>`SELECT state FROM conversation_rooms WHERE thread_id=${id}`;
    return row ? yield* decode(row.state) : null;
  }, Effect.mapError(failure));
  const confirmation = Effect.fn("Rooms.confirmation")(function* (
    room: StoredRoom,
    current: string | undefined,
  ) {
    if (!invitationAccounts) return room.consent === current ? "confirmed" : "changed";
    if (dev && room.seats.every((s) => s.instanceId === "devReplay")) return "confirmed";
    return accountState(room, yield* invitationAccounts(room.seats));
  });
  const subscribe = (id: ThreadId | null) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const sub = yield* PubSub.subscribe(changes);
        // One activity subscription per environment, shared by all sidebar rows.
        if (id === null) {
          const counts = Effect.gen(function* () {
            const rows = (yield* enabled)
              ? yield* sql<{
                  thread_id: string;
                  aliases: string;
                  author: string | null;
                  text: string | null;
                  active: number;
                }>`
              SELECT thread_id,
                (SELECT group_concat(json_extract(value,'$.alias'), ',') FROM json_each(state,'$.seats')) AS aliases,
                json_extract(state,'$.messages[#-1].author') AS author,
                substr(json_extract(state,'$.messages[#-1].text'),1,400) AS text,
                json_extract(state,'$.phase')='answer' AS active FROM conversation_rooms
              WHERE json_extract(state,'$.phase') <> 'ended'`.pipe(Effect.mapError(failure))
              : [];
            return {
              room: null,
              accounts: [],
              replay: false,
              workingRooms: rows
                .filter(
                  (row) => row.active && FiberMap.hasUnsafe(workers, ThreadId.make(row.thread_id)),
                )
                .map((row) => row.thread_id),
              groups: Object.fromEntries(
                rows.map((row) => {
                  // One line in a sidebar row: the wire carries no more of a reply than fits there.
                  const text = row.text?.replace(/\s+/gu, " ").trim().slice(0, 120);
                  return [
                    row.thread_id,
                    {
                      aliases: row.aliases.split(","),
                      ...(row.author && text ? { last: { author: row.author, text } } : {}),
                    },
                  ];
                }),
              ),
            } satisfies RoomSnapshot;
          });
          return Stream.concat(
            Stream.fromEffect(counts),
            Stream.fromSubscription(sub).pipe(Stream.mapEffect(() => counts)),
          ).pipe(Stream.changesWith((a, b) => NodeUtil.isDeepStrictEqual(a, b)));
        }
        const snapshot: Effect.Effect<RoomSnapshot, RoomError> = Effect.gen(function* () {
          if (!(yield* enabled))
            return {
              room: null,
              accounts: [],
              replay: false,
              needsConfirmation: false,
            };
          const value = yield* read(id);
          const current = consent ? yield* consent : undefined;
          const base = {
            accounts: yield* accounts(id),
            replay: dev,
            ...(current ? { consent: current } : {}),
          };
          if (!value) return { ...base, room: null, needsConfirmation: false };
          const {
            snapshots: _snapshots,
            pinned: _pinned,
            lastHumanSend: _lastSend,
            waiting: _waiting,
            heldLabels: _,
            consent: _revision,
            invitationAccounts: _accounts,
            ...room
          } = value;
          const { local: _local, ...shown } = room;
          const local = yield* localSeats(room.seats, "verified");
          return {
            ...base,
            localCandidates: yield* localSeats(room.seats, "endpoint"),
            responding:
              running(value) && responding.get(id) === (value.lastHumanSend ?? value.version),
            room: { ...shown, ...(local.length ? { local } : {}) },
            needsConfirmation:
              room.phase !== "ended" &&
              current !== undefined &&
              (yield* confirmation(value, current)) === "changed",
          };
        });
        // Listen before the first read, so a check finishing meanwhile is not missed.
        return Stream.mergeAll(
          [
            Stream.fromSubscription(sub).pipe(Stream.filter((key) => key === null || key === id)),
            Stream.map(providerChanges, () => null),
            Stream.succeed(null),
          ],
          { concurrency: "unbounded" },
        ).pipe(
          Stream.mapEffect(() => snapshot),
          Stream.changesWith(
            (a, b) =>
              a.consent === b.consent &&
              a.room?.version === b.room?.version &&
              a.responding === b.responding &&
              a.needsConfirmation === b.needsConfirmation &&
              NodeUtil.isDeepStrictEqual(a.room?.local, b.room?.local) &&
              NodeUtil.isDeepStrictEqual(a.localCandidates, b.localCandidates) &&
              NodeUtil.isDeepStrictEqual(a.accounts, b.accounts),
          ),
        );
      }),
    );
  const save = Effect.fn("Rooms.save")(function* (id: ThreadId, r: StoredRoom) {
    const version = r.version + 1;
    const state = yield* encode({ ...r, version }).pipe(Effect.mapError(failure));
    const rows =
      yield* sql`INSERT INTO conversation_rooms(thread_id,version,state) VALUES (${id},${version},${state}) ON CONFLICT(thread_id) DO UPDATE SET version=excluded.version,state=excluded.state WHERE conversation_rooms.version=${r.version} RETURNING version`.pipe(
        Effect.mapError(failure),
      );
    if (!rows.length) return yield* error("Room changed on another device");
    yield* PubSub.publish(changes, id);
    return { ...r, version };
  });
  // Read the committed selection under the thread lock. Picker drafts and stale events
  // cannot decide who receives the next exchange.
  const syncThreadModel = Effect.fn("Rooms.syncThreadModel")(function* (id: ThreadId) {
    yield* executor
      .withLock(
        id,
        Effect.gen(function* () {
          const room = yield* read(id);
          const old = room?.seats[0];
          if (!room || !old || room.phase === "ended" || !(yield* enabled)) return;
          const [lead] = yield* sql<{ instanceId: string | null; model: string | null }>`
        SELECT json_extract(payload_json,'$.modelSelection.instanceId') AS instanceId,
          json_extract(payload_json,'$.modelSelection.model') AS model
        FROM orchestration_v2_projection_threads
        WHERE thread_id=${id} AND archived_at IS NULL AND deleted_at IS NULL`.pipe(
            Effect.mapError(failure),
          );
          if (!lead?.instanceId || !lead.model) return;
          const route = { instanceId: lead.instanceId, model: lead.model };
          if (sameRoomRoute(old, route)) return;
          const promoted = room.seats.find((s) => sameRoomRoute(s, route));
          const guests = room.seats.slice(1);
          const accounts = { ...room.invitationAccounts };
          let primary = promoted;
          if (primary) {
            guests[guests.indexOf(primary)] = old;
          } else {
            const [alias] = availableRoomAliases(room.seats);
            if (!alias) return;
            primary = { ...route, alias };
            if (guests.length < 3) guests.push(old);
            else delete accounts[old.alias];
            delete accounts[alias];
            if (invitationAccounts) {
              const identity = (yield* invitationAccounts([primary]))[alias];
              if (identity) accounts[alias] = identity;
            }
          }
          yield* FiberMap.remove(workers, id);
          yield* save(id, {
            ...room,
            seats: [primary, ...guests],
            ...(invitationAccounts ? { invitationAccounts: accounts } : {}),
            phase: "human",
            reason: "",
            next: guests[0]?.alias ?? "",
            inline: { ...room.inline, next: "guest" },
          });
        }),
      )
      .pipe(
        Effect.catch(() =>
          Effect.logWarning("Could not update the group after a thread model switch", {
            threadId: id,
          }),
        ),
      );
  });
  const staleRooms = yield* sql<{ thread_id: string }>`
    SELECT c.thread_id FROM conversation_rooms c
    JOIN orchestration_v2_projection_threads t ON c.thread_id=t.thread_id
    WHERE json_extract(c.state,'$.phase') <> 'ended'
      AND t.archived_at IS NULL AND t.deleted_at IS NULL
      AND (json_extract(c.state,'$.seats[0].instanceId') <> json_extract(t.payload_json,'$.modelSelection.instanceId')
        OR json_extract(c.state,'$.seats[0].model') <> json_extract(t.payload_json,'$.modelSelection.model'))`.pipe(
    Effect.orDie,
  );
  for (const row of staleRooms) yield* syncThreadModel(ThreadId.make(row.thread_id));
  const pauseWorker = Effect.fn("Rooms.pauseWorker")(function* (
    id: ThreadId,
    beforeOrdinal?: number,
  ) {
    const worker = yield* FiberMap.get(workers, id);
    if (Option.isNone(worker)) return;
    yield* executor
      .withLock(
        id,
        Effect.gen(function* () {
          if (Option.getOrUndefined(yield* FiberMap.get(workers, id)) !== worker.value) return;
          const room = yield* read(id);
          if (room && beforeOrdinal !== undefined && room.inline.ordinal >= beforeOrdinal) return;
          yield* FiberMap.remove(workers, id);
          if (room && running(room)) yield* save(id, stop(room, ""));
        }),
      )
      .pipe(Effect.catch(() => Effect.logWarning("Could not pause a group conversation")));
  });
  const stopPrivateRun = Effect.fn("Rooms.stopPrivateRun")(function* (id: ThreadId) {
    yield* executor
      .withLock(
        id,
        Effect.gen(function* () {
          // Inside the lock, so a run that is just being started is found and ended.
          yield* FiberMap.remove(privateRuns, id);
          const room = yield* read(id);
          if (!room?.privateRun) return;
          const { privateRun: _ended, ...rest } = room;
          yield* save(id, rest);
        }),
      )
      .pipe(Effect.catch(() => Effect.logWarning("Could not record a stopped private run")));
  });
  yield* settingsChanges.pipe(
    Stream.map((s) => s.groupConversationsEnabled),
    Stream.changes,
    Stream.runForEach((on) =>
      Effect.gen(function* () {
        if (!on) {
          yield* Effect.forEach(Array.from(workers), ([id]) => pauseWorker(id), {
            discard: true,
            concurrency: "unbounded",
          });
          yield* Effect.forEach(Array.from(privateRuns), ([id]) => stopPrivateRun(id), {
            discard: true,
          });
        }
        yield* PubSub.publish(changes, null);
      }),
    ),
    Effect.forkScoped,
  );
  const resumeLead = Effect.fn("Rooms.resumeLead")(function* (
    id: ThreadId,
    updated: StoredRoom,
    reason: Parameters<typeof roomFollowup>[2],
  ) {
    const current = Effect.gen(function* () {
      if (!(yield* enabled) || (yield* read(id))?.version !== updated.version) return false;
      yield* access(id, updated);
      return (yield* latestExchange(sql, id)).run === updated.inline.run;
    }).pipe(Effect.orElseSucceed(() => false));
    yield* Queue.offer(followups, {
      command: roomFollowup(id, updated, reason),
      current,
      failed: executor
        .withLock(
          id,
          Effect.gen(function* () {
            if (yield* current)
              yield* save(
                id,
                stop(updated, "Could not resume the main agent. Send a message to continue."),
              );
          }),
        )
        .pipe(Effect.ignore),
    });
  });
  /** Posts a private run's checked result once the thread is quiet, then hands it to the thread model. */
  const finishPrivateRun = Effect.fn("Rooms.finishPrivateRun")(
    function* (
      id: ThreadId,
      privateRun: NonNullable<StoredRoom["privateRun"]>,
      result: PrivateResult,
    ) {
      const sub = yield* PubSub.subscribe(changes);
      const runs = yield* milestones.subscribe({ types: ["thread.run_settled"] });
      const post = executor.withLock(
        id,
        Effect.gen(function* () {
          const room = yield* read(id);
          const seat = room?.seats.find((s) => s.alias === privateRun.alias);
          const primary = room?.seats[0];
          if (!room || room.phase === "ended" || room.privateRun?.id !== privateRun.id) return true;
          const [busy] =
            yield* sql`SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id=${id} AND status IN ('queued','preparing','running','starting','waiting') LIMIT 1`.pipe(
              Effect.mapError(failure),
            );
          // Another exchange owns the timeline. Posting now would lose the result when it settles.
          if (busy || running(room)) return false;
          const { privateRun: _ended, ...rest } = room;
          if (!seat || !primary) {
            yield* save(id, rest);
            return true;
          }
          const labels = maskSet(room, room.heldLabels ?? []);
          const text = sanitizeGuestText(result.text, labels);
          const updated = yield* save(id, {
            ...rest,
            phase: "paused",
            reason: "",
            messages: [
              ...room.messages,
              { author: seat.alias, text, lead: seat.alias === primary.alias },
            ],
            inline: {
              ...room.inline,
              replies: [
                ...room.inline.replies,
                {
                  id: room.version,
                  anchor: room.inline.anchor,
                  primary: roomRoute(primary),
                  speaker: roomRoute(seat),
                  alias: seat.alias,
                  text,
                  ...(result.output ? { output: result.output } : {}),
                },
              ],
            },
          });
          if ((yield* latestReply(id))?.run === updated.inline.run)
            yield* resumeLead(id, updated, "private run");
          return true;
        }),
      );
      yield* Stream.concat(
        Stream.make(undefined),
        Stream.merge(
          Stream.fromSubscription(sub).pipe(Stream.filter((key) => key === null || key === id)),
          runs.pipe(Stream.filter((event) => event.threadId === id)),
        ),
      ).pipe(
        // A failed write must not lose the result of a long run.
        Stream.mapEffect(() =>
          post.pipe(
            Effect.retry({ times: 3 }),
            Effect.orElseSucceed(() => false),
          ),
        ),
        Stream.takeUntil((done) => done),
        Stream.runDrain,
      );
    },
    Effect.scoped,
    Effect.ignore({ log: true }),
  );
  const discuss = Effect.fn("Rooms.discuss")(function* (
    id: ThreadId,
    initial: StoredRoom,
    order: StoredRoom["seats"][number][],
    cycle: StoredRoom["seats"],
    prior: readonly (readonly [string, string])[],
    addressed: boolean,
  ) {
    // Adding a guest advances the roster version while the same discussion keeps its original speakers.
    const currentDiscussion = Effect.fn("Rooms.currentDiscussion")(function* () {
      const current = yield* read(id);
      return current &&
        running(current) &&
        current.lastHumanSend === initial.lastHumanSend &&
        current.inline.run === initial.inline.run
        ? current
        : null;
    });
    let room = initial;
    let published = 0;
    const support = new Set([room.messages.at(-1)?.author]);
    let callLimit = 6;
    let verify = false;
    const signals: string[] = [];
    const skipped = new Set<string>();
    const seen = new Set<string>();
    const usage: Array<NonNullable<ConversationRoom["usage"]>[number]> = [];
    const searched = new Set<string>();
    let evidence: string | undefined;
    const run = Effect.gen(function* () {
      for (let turn = 0; turn < callLimit; turn++) {
        const seat = order.shift();
        if (!seat) return;
        const inline = room.inline;
        const primary = room.seats[0];
        if (!primary) return;
        const guest = seat.alias !== primary.alias;

        yield* requireEnabled();
        const allowed = yield* access(id, room);
        if (!guest && !allowed.primaryCanReply) return yield* error("Main model unavailable.");
        const guestLabels = maskSet(room, allowed.labels);
        const latest = yield* latestExchange(sql, id);
        if (latest.anchor !== inline.anchor) return yield* error("The conversation moved on.");
        responding.set(id, initial.version);
        yield* PubSub.publish(changes, id);
        const lookup =
          !!room.snapshots?.length && !searched.has(seat.alias) && turn + 1 < callLimit;
        const local = yield* localSeats(room.seats, "verified");
        const canRun =
          local.includes(seat.alias) &&
          !(yield* currentDiscussion())?.privateRun &&
          !allowed.simulated;
        const prompt = discussionPrompt(
          { ...guestCopy(room, guestLabels), local },
          seat.alias,
          evidence,
          lookup,
          prior,
          canRun,
          addressed,
        );
        evidence = undefined;
        const result = yield* (
          allowed.simulated
            ? Effect.succeed({
                text:
                  seat.alias === "C"
                    ? '{"action":"SPEAK","text":"Offer a new time before cancelling."}'
                    : seat.alias === "D"
                      ? '{"action":"SPEAK","text":"Notify the organizer about conflicts."}'
                      : guest
                        ? '{"action":"SPEAK","text":"What happens to existing bookings?"}'
                        : '{"action":"SPEAK","text":"Keep them unless the person chooses to reschedule."}',
              })
            : invoke({
                ...roomRoute(seat),
                prompt,
                ...(room.consent ? { consent: room.consent } : {}),
              })
        ).pipe(
          Effect.timeout(REPLY_LIMIT),
          Effect.catchTags({
            ParticipantUnavailable: (cause) => Effect.succeed(cause),
            TimeoutError: () => Effect.succeed(new ParticipantUnavailable({ limited: false })),
          }),
        );
        if ("limited" in result) {
          skipped.add(seat.alias);
          order = order.filter((s) => s.alias !== seat.alias);
          cycle = cycle.filter((s) => s.alias !== seat.alias);
          // A skipped participant does not use up one of the group's calls.
          callLimit = Math.min(12, callLimit + 1);
          const following = turn + 1 < callLimit ? order[0] : undefined;
          const updated = yield* executor.withLock(
            id,
            Effect.gen(function* () {
              const current = yield* currentDiscussion();
              if (!current) return;
              if ((yield* latestExchange(sql, id)).anchor !== inline.anchor)
                return yield* error("The conversation moved on.");
              yield* requireEnabled();
              const replyId = roomReactionTarget(room);
              const noted = {
                ...current,
                inline: {
                  ...inline,
                  next:
                    following?.alias === primary.alias ? ("primary" as const) : ("guest" as const),
                  reactions: [
                    ...(inline.reactions ?? []).filter(
                      (r) =>
                        r.anchor !== inline.anchor ||
                        r.replyId !== replyId ||
                        !sameRoomRoute(r.speaker, seat),
                    ),
                    {
                      anchor: inline.anchor,
                      replyId,
                      alias: seat.alias,
                      speaker: roomRoute(seat),
                      action: result.limited ? ("LIMITED" as const) : ("UNAVAILABLE" as const),
                      ...(result.until ? { until: result.until } : {}),
                    },
                  ],
                },
              };
              return yield* save(
                id,
                following
                  ? { ...noted, next: following.alias }
                  : stop(noted, published ? "" : "No participant could reply."),
              );
            }),
          );
          if (!updated) return;
          if (!running(updated)) {
            if (published && verify && latest.question !== null)
              yield* resumeLead(id, updated, "verification");
            return;
          }
          room = { ...updated, seats: initial.seats };
          continue;
        }
        const parsed = readContribution(result.text, room, allowed.labels);
        const reply =
          (parsed?.action === "LOOKUP" && !lookup) || (parsed?.action === "RUN" && !canRun)
            ? null
            : parsed;
        usage.push({
          turn,
          alias: seat.alias,
          input: estimateTextTokens(prompt),
          output: estimateTextTokens(result.text),
          outcome: reply?.action ?? "INVALID",
        });
        if (reply?.action === "LOOKUP") {
          searched.add(seat.alias);
          evidence = passage(room.snapshots ?? [], reply.text, guestLabels);
          order.unshift(seat);
          continue;
        }
        const normalized = reply?.text
          .toLowerCase()
          .replace(/[^\p{L}\p{N}]+/gu, " ")
          .trim();
        const repeated = !!normalized && seen.has(seat.alias + ":" + normalized);
        if (normalized) seen.add(seat.alias + ":" + normalized);
        if (reply?.action === "VERIFY") verify = true;
        if (reply && reply.action !== "PASS") {
          if (reply.action !== "AGREE") support.clear();
          support.add(seat.alias);
          if (cycle.length) {
            const index = cycle.indexOf(seat);
            order = [...cycle.slice(index + 1), ...cycle.slice(0, index)];
          }
          const target =
            reply.action === "CLARIFY"
              ? order.find((s) => s.alias === room.messages.at(-1)?.author)
              : addressedSeats(reply.text, order)[0];
          if (target) {
            order.splice(order.indexOf(target), 1);
            order.unshift(target);
          }
        }
        const following = order[0];
        const agreed =
          reply?.action === "AGREE" &&
          room.seats.every((s) => support.has(s.alias) || skipped.has(s.alias));
        signals.push(seat.alias + ":" + (reply?.action ?? "INVALID"));
        const privateRun =
          reply?.action === "RUN" ? { id: yield* random.uuidV4(), alias: seat.alias } : undefined;
        const human = reply?.action === "HUMAN";
        const open = reply && ["PARTIAL", "DISAGREE", "CLARIFY", "VERIFY"].includes(reply.action);
        const boundary = turn + 1 === callLimit;
        const verdict =
          classify &&
          boundary &&
          turn + 1 < 12 &&
          !open &&
          following &&
          !allowed.simulated &&
          !agreed &&
          !human &&
          !repeated &&
          reply &&
          reply.action !== "PASS"
            ? yield* classify(signals)
            : undefined;
        if (
          boundary &&
          callLimit < 12 &&
          following &&
          !human &&
          !agreed &&
          !repeated &&
          (open || verdict === "progress" || verdict === "unresolved")
        )
          callLimit += 2;
        const again =
          !repeated && !agreed && !human && !privateRun && turn + 1 < callLimit && !!following;
        const updated = yield* executor.withLock(
          id,
          Effect.gen(function* () {
            const current = yield* currentDiscussion();
            if (!current) return;
            if ((yield* latestExchange(sql, id)).anchor !== inline.anchor)
              return yield* error("The conversation moved on.");
            yield* requireEnabled();
            yield* access(id, room);
            const replyId = roomReactionTarget(room);
            const reactions = (inline.reactions ?? []).filter(
              (r) =>
                r.anchor !== inline.anchor ||
                r.replyId !== replyId ||
                !sameRoomRoute(r.speaker, seat),
            );
            if (reply)
              reactions.push({
                anchor: inline.anchor,
                replyId,
                alias: seat.alias,
                speaker: roomRoute(seat),
                action: reply.action,
              });
            const reacted = { ...current, usage: usage.slice(), inline: { ...inline, reactions } };
            if (!reply || reply.action === "PASS") {
              if (reply && following && again)
                return yield* save(id, { ...reacted, next: following.alias });
              const reason = !reply
                ? "Could not share this reply."
                : published
                  ? ""
                  : room.seats.length > 2
                    ? "Guests passed this turn."
                    : "Passed";
              return yield* save(id, stop(reacted, reason));
            }
            published++;
            const next = following;
            const saving = save(id, {
              ...reacted,
              ...(privateRun ? { privateRun } : {}),
              next: next?.alias ?? "",
              reason: agreed ? "Agreed" : "",
              phase: again ? "answer" : reply.action === "HUMAN" ? "human" : "paused",
              messages: [...room.messages, { author: seat.alias, text: reply.text, lead: !guest }],
              inline: {
                ...inline,
                reactions,
                next: next?.alias === primary.alias ? "primary" : "guest",
                replies: [
                  ...inline.replies,
                  {
                    id: room.version,
                    anchor: inline.anchor,
                    primary: roomRoute(primary),
                    speaker: roomRoute(seat),
                    alias: seat.alias,
                    text: reply.text,
                  },
                ],
              },
            });
            if (!privateRun || !localParticipants) return yield* saving;
            // Saved and started as one step, so a stop always finds a run to end.
            return yield* saving.pipe(
              Effect.tap((saved) =>
                FiberMap.run(
                  privateRuns,
                  id,
                  localParticipants
                    .run({
                      threadId: id,
                      route: roomRoute(seat),
                      task: reply.text,
                      shared: guestCopy(saved, guestLabels)
                        .messages.map((m) => roomName(m.author) + ": " + m.text)
                        .join("\n"),
                    })
                    .pipe(
                      Effect.orElseSucceed((): PrivateResult => ({
                        text: "The private run stopped before it could report a result.",
                      })),
                      Effect.flatMap((result) => finishPrivateRun(id, privateRun, result)),
                    ),
                ),
              ),
              Effect.uninterruptible,
            );
          }),
        );
        if (!updated) return;
        if (privateRun) return;
        if (!running(updated)) {
          if (!reply || !published || allowed.simulated || latest.question === null) return;
          const reason = human
            ? "choice"
            : agreed
              ? "agreement"
              : verify
                ? "verification"
                : boundary || repeated
                  ? "limit"
                  : undefined;
          if (!reason) return;
          yield* resumeLead(id, updated, reason);
          return;
        }
        room = { ...updated, seats: initial.seats };
      }
    });
    yield* run.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (responding.get(id) === initial.version) responding.delete(id);
        }),
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : executor.withLock(
              id,
              Effect.gen(function* () {
                const current = yield* currentDiscussion();
                if (current)
                  yield* save(
                    id,
                    stop(current, "Discussion stopped. Check the latest reply and model access."),
                  );
              }),
            ),
      ),
    );
  });
  const invitationRun = Effect.fn("Rooms.invitationRun")(function* (
    id: ThreadId,
    primary: RoomRoute,
  ) {
    const [latest] = yield* sql<{
      run: string;
      ordinal: number;
    }>`SELECT run_id AS run, ordinal FROM orchestration_v2_projection_runs WHERE thread_id=${id} ORDER BY ordinal DESC LIMIT 1`.pipe(
      Effect.mapError(failure),
    );
    return {
      ...primary,
      run: latest?.run ?? "pending",
      ordinal: latest?.ordinal ?? -1,
      anchor: "pending",
    };
  });
  const latestReply = Effect.fn("Rooms.latestReply")(function* (id: ThreadId) {
    const [latest] = yield* sql<{
      anchor: string;
      ordinal: number;
      run: string;
      instanceId: string;
      model: string;
    }>`
      SELECT a.message_id AS anchor, r.ordinal, r.run_id AS run, r.provider_instance_id AS instanceId, json_extract(r.payload_json,'$.modelSelection.model') AS model
      FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_messages a ON a.thread_id=r.thread_id AND a.run_id=r.run_id
      JOIN orchestration_v2_projection_turn_items t ON t.thread_id=r.thread_id AND t.run_id=r.run_id
        AND t.type='assistant_message' AND json_extract(t.payload_json,'$.messageId')=a.message_id
      WHERE r.thread_id=${id} AND r.status='completed'
        AND r.ordinal=(SELECT max(ordinal) FROM orchestration_v2_projection_runs WHERE thread_id=${id})
        AND a.role='assistant' AND a.streaming=0 AND t.status='completed' AND t.parent_item_id IS NULL
      ORDER BY t.ordinal DESC LIMIT 1`.pipe(Effect.mapError(failure));
    return latest;
  });
  // Failed automatic invitations have no client waiting for an RPC error.
  const recordBlocked = Effect.fn("Rooms.recordBlocked")(function* (
    id: ThreadId,
    run: string,
    reason: string,
  ) {
    yield* requireEnabled();
    const current = yield* read(id);
    if (!current || current.phase === "ended") return;
    const latest = yield* latestReply(id);
    if (!latest || latest.run !== run || latest.ordinal <= current.inline.ordinal) return;
    yield* save(id, {
      ...current,
      phase: "human",
      reason,
      messages: [],
      inline: {
        ...current.inline,
        anchor: latest.anchor,
        ordinal: latest.ordinal,
        run,
        next: "guest",
      },
    });
  });
  const command = Effect.fn("Rooms.command")(function* ({
    threadId: id,
    action,
    consent: reviewed,
    version: expectedVersion,
  }:
    | RoomCommand
    | {
        threadId: ThreadId;
        action: { type: "respond"; runId: string };
        version?: never;
        consent?: never;
      }) {
    if (action.type === "joinThread" && checkSignIns) {
      yield* requireEnabled();
      if (consent && reviewed !== (yield* consent))
        return yield* error("Account settings changed. Refresh the thread before inviting again.");
      yield* checkSignIns(id, [action.primary, action.guest, ...(action.additionalGuests ?? [])]);
    }
    if (
      (action.type === "joinThread" ||
        action.type === "respond" ||
        action.type === "continueDiscussion") &&
      checkSignIns &&
      (yield* enabled)
    ) {
      const room = yield* read(id);
      // A reply can finish before a restart's sign-in checks do. Wait instead of dropping it.
      if (room && room.phase !== "ended")
        yield* checkSignIns(id, room.seats).pipe(Effect.timeoutOption("2 minutes"), Effect.ignore);
    }
    yield* executor.withLock(
      id,
      Effect.gen(function* () {
        yield* requireEnabled();
        const current = yield* read(id);
        if (action.type === "respond" && (!current || current.phase === "ended")) return;
        if (action.type === "stopPrivateRun") {
          if (!current?.privateRun) return;
          yield* FiberMap.remove(privateRuns, id);
          const { privateRun: _stopped, ...rest } = current;
          yield* save(id, {
            ...rest,
            reason: running(current) ? current.reason : "Private run stopped.",
          });
          return;
        }
        if (action.type === "setLocal") {
          const seat = current?.seats.find((s) => sameRoomRoute(s, action.participant));
          if (!current || current.phase === "ended" || !seat || !localParticipants)
            return yield* error("Choose a participant in this group.");
          const saved = yield* localParticipants.setLocal(roomRoute(seat), action.local);
          if (!saved) return yield* error("This model does not answer from this computer.");
          const stops = !action.local && current.privateRun?.alias === seat.alias;
          if (stops) yield* FiberMap.remove(privateRuns, id);
          const { privateRun, ...rest } = current;
          yield* save(id, {
            ...rest,
            ...(privateRun && !stops ? { privateRun } : {}),
            local: yield* localSeats(current.seats, "verified"),
          });
          yield* PubSub.publish(changes, null);
          return;
        }
        const version = expectedVersion ?? current?.version ?? 0;
        if (action.type === "leaveThread" || action.type === "interruptDiscussion") {
          if (!current || current.phase === "ended") return;
          if (
            version !== current.version &&
            (version < (current.lastHumanSend ?? 0) || !running(current))
          )
            return yield* error("The conversation changed.");
          if (action.type === "leaveThread" && action.guest) {
            const target = action.guest;
            const seats = current.seats.filter(
              (seat, index) => index === 0 || !sameRoomRoute(seat, target),
            );
            if (seats.length === current.seats.length)
              return yield* error("Guest is no longer here.");
            if (seats.length > 1) {
              const { privateRun, ...rest } = current;
              const leaving = !seats.some((seat) => seat.alias === privateRun?.alias);
              if (leaving) yield* FiberMap.remove(privateRuns, id);
              yield* save(
                id,
                stop(
                  {
                    ...rest,
                    ...(privateRun && !leaving ? { privateRun } : {}),
                    seats,
                    next: seats[1]?.alias ?? "",
                    inline: { ...current.inline, next: "guest" },
                  },
                  "",
                  current.phase === "human" ? "human" : "paused",
                ),
              );
              yield* FiberMap.remove(workers, id);
              return;
            }
          }
          if (action.type === "interruptDiscussion" && !running(current)) return;
          const { privateRun: _ended, ...left } = current;
          if (action.type === "leaveThread") yield* FiberMap.remove(privateRuns, id);
          yield* save(
            id,
            action.type === "leaveThread"
              ? { ...stop(left, "", "ended"), snapshots: [], sources: [] }
              : stop(current, "Discussion stopped."),
          );
          yield* FiberMap.remove(workers, id);
          return;
        }
        if ((current?.version ?? 0) !== version) return yield* error("The conversation changed.");
        const revision = consent ? yield* consent : reviewed;
        if (
          action.type !== "respond" &&
          consent &&
          reviewed !== revision &&
          (action.type === "joinThread" || !invitationAccounts || !reviewed)
        )
          return yield* error(
            "Account settings changed. Refresh the thread before inviting again.",
          );
        if (action.type === "editBrief") {
          if (!current || current.phase === "ended" || running(current))
            return yield* error("Wait for an idle group.");
          const allowed = yield* access(id, current);
          const labels = maskSet(current, allowed.labels);
          const snapshots = (current.snapshots ?? []).filter((file) =>
            action.keep.includes(file.name),
          );
          for (const file of action.add) {
            if (!validRoomFileName(file.name) || !validRoomFileText(file.text))
              return yield* error("Choose a plain text or source file without credentials.");
            snapshots.push({ name: file.name, text: cleanContext(file.text, labels) });
          }
          const sources = snapshots.map((f) => f.name);
          if (sources.length > 5 || new Set(sources).size !== sources.length)
            return yield* error("Choose up to five distinct files.");
          yield* save(id, {
            ...current,
            pinned: (["progress", "questions"] as const).filter(
              (key) =>
                action.brief[key].trim() &&
                (current.pinned?.includes(key) || action.brief[key] !== current.brief?.[key]),
            ),
            brief: cleanBrief(action.brief, labels),
            snapshots,
            sources,
          });
          return;
        }
        if (action.type === "respond") {
          const auto =
            yield* sql`SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id=${id} AND run_id=${action.runId} AND json_extract(payload_json,'$.userMessageId') LIKE 'room-followup:%'`.pipe(
              Effect.mapError(failure),
            );
          if (auto.length) return;
        }
        const joining = action.type === "joinThread";
        const existing = current && current.phase !== "ended" ? current : null;
        const present = existing?.seats.slice(1) ?? [];
        const requested = joining ? [action.guest, ...(action.additionalGuests ?? [])] : [];
        const renewing = !!existing && (yield* confirmation(existing, revision)) === "changed";
        // A refresh can finish while the confirmation button is in flight.
        const reconfirm =
          joining &&
          !!existing &&
          !!reviewed &&
          (renewing || !!invitationAccounts) &&
          requested.length <= present.length + 1 &&
          present.every((s, i) => requested[i] && sameRoomRoute(s, requested[i]));
        const exchange = joining
          ? null
          : yield* latestExchange(sql, id, localParticipants?.mayBePrivate);
        const latest =
          joining && action.anchor === null
            ? yield* invitationRun(id, action.primary)
            : (exchange ?? (yield* latestReply(id)));
        if (!latest) return yield* error("Choose the latest reply.");
        if (action.type === "respond") {
          // A wake the provider sent itself is not an answer to the human. It never spends a guest.
          if (exchange?.question === null) return;
          if (latest.run !== action.runId || !current || latest.ordinal <= current.inline.ordinal)
            return;
        } else if (action.anchor !== null && latest.anchor !== action.anchor)
          return yield* error("Choose the latest reply.");
        const { anchor, run, ordinal } = latest;
        const more = action.type === "continueDiscussion";
        const primary = joining ? action.primary : existing?.seats[0];
        if (
          !primary ||
          !sameRoomRoute(primary, latest) ||
          (existing && (!existing.seats[0] || !sameRoomRoute(existing.seats[0], primary)))
        )
          return yield* error("Check the current thread model.");
        if (renewing && !reconfirm)
          return yield* error("Invite the group again to confirm the accounts.");
        if (existing && running(existing) && !joining && action.type !== "respond")
          return yield* error("Wait for the current reply.");
        const guests = reconfirm ? requested : [...present, ...requested];
        if (
          !guests.length ||
          guests.length > 3 ||
          guests.some(
            (g, i) =>
              sameRoomRoute(g, primary) ||
              guests.slice(0, i).some((other) => sameRoomRoute(other, g)) ||
              g.instanceId === reservedAccount ||
              (g.instanceId === "devReplay"
                ? !dev || primary.instanceId !== "devReplay"
                : primary.instanceId === "devReplay"),
          )
        )
          return yield* error("Choose up to three different guests.");
        if (more && (current?.phase !== "paused" || current.inline.anchor !== anchor))
          return yield* error("Send a new message to continue.");
        const leadAlias = existing?.seats[0]?.alias ?? "A";
        const aliases = availableRoomAliases([{ alias: leadAlias }, ...present]);
        const names = [leadAlias, ...present.map((s) => s.alias), ...aliases];
        const state = {
          seats: [primary, ...guests].map((route, index) => ({
            ...roomRoute(route),
            alias: names[index] ?? "A",
          })),
          phase: "answer" as const,
          reason: "",
        };
        const waiting = Object.fromEntries(
          Object.entries(existing?.waiting ?? {}).filter(
            ([alias, until]) => until >= ordinal && present.some((s) => s.alias === alias),
          ),
        );
        const eligible = state.seats.filter(
          (s, index) => index === 0 || waiting[s.alias] === undefined,
        );
        const participants = eligible.slice(1);
        const offset = more
          ? Math.max(
              0,
              participants.findIndex((g) => g.alias === current?.next),
            )
          : (ordinal - 1) % participants.length;
        const addressed =
          action.type === "respond" ? addressedSeats(exchange?.asked ?? "", eligible) : [];
        let order = addressed.length
          ? addressed.filter((seat) => seat.alias !== leadAlias)
          : [...participants.slice(offset), ...participants.slice(0, offset)];

        const inline = {
          anchor,
          run,
          ordinal,
          next: "guest" as const,
          reactions: current?.inline.reactions ?? [],
          replies: current?.inline.replies ?? [],
        };
        const next: StoredRoom = {
          ...state,
          waiting,
          pinned: existing?.pinned ?? [],
          ...(existing?.brief ? { brief: existing.brief } : {}),
          ...(existing?.snapshots
            ? { snapshots: existing.snapshots, sources: existing.sources ?? [] }
            : {}),
          usage: [],
          ...(existing?.privateRun ? { privateRun: existing.privateRun } : {}),
          local: yield* localSeats(state.seats, "verified"),
          next: order[0]?.alias ?? "",
          version,
          inline,
          consent: revision ?? "",
          ...(existing?.heldLabels ? { heldLabels: existing.heldLabels } : {}),
          ...(invitationAccounts
            ? {
                invitationAccounts: joining
                  ? yield* invitationAccounts(state.seats)
                  : (existing?.invitationAccounts ?? {}),
              }
            : {}),
          lastHumanSend: version + 1,
          messages: !exchange
            ? []
            : more && current
              ? current.messages
              : exchange.question === null
                ? [{ author: leadAlias, text: exchange.answer, lead: true }]
                : [
                    { author: "Human", text: exchange.question, lead: false },
                    { author: leadAlias, text: exchange.answer, lead: true },
                  ],
        };
        if (
          joining &&
          existing &&
          !renewing &&
          invitationAccounts &&
          accountState(existing, next.invitationAccounts ?? {}) === "changed"
        )
          return yield* error("A participant account changed. Confirm the group again.");
        const allowed = yield* access(id, next, joining);
        if (joining) {
          if (existing && (running(existing) || action.anchor === null)) {
            for (const seat of next.seats.slice(existing.seats.length))
              waiting[seat.alias] = ordinal;
            yield* save(id, {
              ...existing,
              seats: next.seats,
              local: next.local ?? [],
              waiting,
              consent: next.consent ?? "",
              heldLabels: allowed.labels,
              ...(next.invitationAccounts ? { invitationAccounts: next.invitationAccounts } : {}),
            });
            return;
          }
          yield* save(id, { ...next, phase: "human", heldLabels: allowed.labels });
          return;
        }
        const guestLabels = maskSet(next, allowed.labels);
        const cycle = addressed.length
          ? []
          : eligible.filter((s) => s.alias !== leadAlias || allowed.primaryCanReply);
        const last = next.messages.at(-1)?.author;
        const lastReply = roomReactionTarget(next);
        const lastRoute =
          lastReply === null ? primary : inline.replies.find((r) => r.id === lastReply)?.speaker;
        if (cycle.length && allowed.primaryCanReply && state.seats[0]) {
          if (more && (current?.next === leadAlias || participants.length === 1))
            order.unshift(state.seats[0]);
          else order.push(state.seats[0]);
        }
        order = order.filter(
          (s) => s.alias !== last && (!lastRoute || !sameRoomRoute(s, lastRoute)),
        );
        const checked: StoredRoom = {
          ...guestCopy(next, guestLabels),
          ...(!more && exchange?.question
            ? {
                brief: cleanBrief(
                  evolveBrief(
                    next.brief,
                    cleanContext(exchange.question, guestLabels),
                    cleanContext(exchange.answer, guestLabels),
                    next.pinned ?? [],
                  ),
                  guestLabels,
                ),
              }
            : {}),
          ...(next.snapshots ? { sources: next.snapshots.map((f) => f.name) } : {}),
          heldLabels: allowed.labels,
          next: order[0]?.alias ?? "",
          inline: { ...inline, next: order[0]?.alias === leadAlias ? "primary" : "guest" },
        };
        if (!order.length) {
          yield* save(id, stop(checked, "", existing?.phase === "human" ? "human" : "paused"));
          return;
        }
        if (action.type === "respond" && current && running(current))
          yield* FiberMap.remove(workers, id);
        const earlier = [
          ...(yield* threadHistory(
            sql,
            id,
            ordinal,
            next,
            localParticipants?.mayBePrivate ?? (() => Effect.succeed(false)),
          )),
          ...(exchange?.before ?? []).map(
            ({ user, text }) => [user ? "Human" : roomName(leadAlias), text] as const,
          ),
        ];
        const prior: [string, string][] = [];
        let remaining = 12000;
        // The newest messages matter most when a long thread does not fit.
        for (const [author, message] of earlier.reverse()) {
          if (remaining < 100) break;
          const limit = Math.min(4000, remaining);
          const text = cleanContext(message, guestLabels);
          const excerpt =
            text.length <= limit
              ? text
              : text.slice(0, Math.floor(limit / 2)) +
                "…" +
                text.slice(-Math.floor((limit - 2) / 2));
          prior.unshift([author, excerpt]);
          remaining -= excerpt.length;
        }
        const updated = yield* save(id, checked);
        yield* FiberMap.run(
          workers,
          id,
          discuss(id, { ...updated, seats: eligible }, order, cycle, prior, addressed.length > 0),
        );
      }).pipe(
        Effect.catchTags({
          RoomError: (failure) =>
            action.type === "respond"
              ? recordBlocked(id, action.runId, failure.message)
              : Effect.fail(failure),
        }),
      ),
    );
  });
  // Live milestones only. Reopening a thread or restarting the server must never spend a guest call.
  const settled = yield* milestones.subscribe({ types: ["thread.run_settled"] });
  yield* settled.pipe(
    // One group waiting for a sign-in check must not hold up the others.
    Stream.mapEffect(
      (event) => {
        if (
          event.type !== "thread.run_settled" ||
          event.outcome !== "completed" ||
          !event.threadId ||
          event.workflowRunId
        )
          return Effect.void;
        return command({
          threadId: event.threadId,
          action: { type: "respond", runId: event.runId },
        }).pipe(Effect.ignore);
      },
      { concurrency: "unbounded" },
    ),
    Stream.runDrain,
    Effect.forkScoped,
  );
  const checkInWatch = makeCheckInWatch();
  const checkIns = yield* FiberMap.make<ThreadId>();
  const checkIn = Effect.fn("Rooms.checkIn")(function* (
    run: CheckInRun,
    steerable: (id: ThreadId, run: RunId) => Effect.Effect<boolean>,
  ) {
    const { threadId: id, runId } = run;
    if (!(yield* enabled)) return;
    const room = yield* read(id);
    const [lead, guest] = room?.seats ?? [];
    if (!room || room.phase === "ended" || !lead || !guest) return;
    // Its notes along the way can hold private details its checked answers would not.
    if ((yield* localSeats([lead], "verified")).length) return;
    const reply = yield* replySoFar(sql, id, runId);
    const plan = planText(run);
    if (!reply || (!plan && !reply.messages.some((message) => !message.user))) return;
    // A guest invited during this reply starts with the user's next message.
    if (reply.ordinal <= Math.max(room.inline.ordinal, room.waiting?.[guest.alias] ?? -1)) return;
    if (!(yield* steerable(id, runId))) return;
    const allowed = yield* access(id, room, true);
    const reason = checkInWatch.take(run, yield* Clock.currentTimeMillis);
    const labels = maskSet(room, allowed.labels);
    // Keep the request and the newest work when a reply is too long to share whole.
    let remaining = 8000;
    const clip = ({ user, text }: (typeof reply.messages)[number]): [string, string] => {
      const shared = cleanContext(text, labels).slice(0, Math.min(3000, remaining));
      remaining -= shared.length;
      return [user ? "Human" : roomName(lead.alias), shared];
    };
    const request = reply.messages.slice(0, reply.messages[0]?.user ? 1 : 0).map(clip);
    const work: [string, string][] = [];
    for (const message of reply.messages.slice(request.length).toReversed()) {
      if (remaining < 100) break;
      work.unshift(clip(message));
    }
    const result = yield* (
      allowed.simulated
        ? Effect.succeed({
            text: '{"action":"SPEAK","text":"What happens to existing bookings?"}',
          })
        : invoke({
            ...roomRoute(guest),
            prompt: checkInPrompt({
              room: guestCopy(room, labels),
              speaker: guest.alias,
              reason,
              plan: cleanContext(plan, labels).slice(0, 3000),
              transcript: [...request, ...work],
            }),
            ...(room.consent ? { consent: room.consent } : {}),
          })
    ).pipe(Effect.timeout(REPLY_LIMIT));
    const remark = readContribution(result.text, room, allowed.labels);
    if (remark?.action !== "SPEAK") return;
    const current = Effect.gen(function* () {
      const now = yield* read(id);
      return (
        (yield* enabled) &&
        !!now &&
        now.phase !== "ended" &&
        !!now.seats[0] &&
        sameRoomRoute(now.seats[0], lead) &&
        now.seats.slice(1).some((s) => s.alias === guest.alias && sameRoomRoute(s, guest)) &&
        (yield* replySoFar(sql, id, runId)) !== null
      );
    }).pipe(Effect.orElseSucceed(() => false));
    yield* Queue.offer(followups, {
      command: checkInMessage(run, guest.alias, remark.text),
      current,
      // A reply that ended first is discussed as a whole, so a late remark is dropped.
      failed: Effect.void,
    });
  });
  const watchReplies = Effect.fn("Rooms.watchReplies")(function* <E>(
    events: Stream.Stream<OrchestrationV2DomainEvent, E>,
    steerable: (id: ThreadId, run: RunId) => Effect.Effect<boolean>,
  ) {
    const sweep = Effect.gen(function* () {
      for (const run of checkInWatch.due(yield* Clock.currentTimeMillis))
        yield* FiberMap.run(
          checkIns,
          run.threadId,
          checkIn(run, steerable).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.void
                : Effect.logDebug("A group check-in did not run", { threadId: run.threadId }),
            ),
          ),
          { onlyIfMissing: true },
        );
    });
    yield* sweep.pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.forkScoped);
    yield* Stream.runForEach(events, (event) =>
      Effect.gen(function* () {
        if (checkInWatch.observe(event, yield* Clock.currentTimeMillis))
          yield* FiberMap.remove(checkIns, event.threadId);
      }),
    );
  }, Effect.scoped);
  return ConversationRooms.of({
    watchReplies,
    takeFollowup: Queue.take(followups),
    command,
    subscribe,
    syncThreadModel,
    interruptForRun: Effect.fn("Rooms.interruptForRun")(function* (id, ordinal) {
      yield* pauseWorker(id, ordinal);
      yield* syncThreadModel(id);
    }),
  });
});
export const layer = Layer.effect(ConversationRooms, Effect.flatMap(makeRuntime, makeRooms)).pipe(
  Layer.provide(Executor.layer),
);
