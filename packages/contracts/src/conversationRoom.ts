import * as Schema from "effect/Schema";
import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

import { ProviderOptionSelection } from "./model.ts";

const names = new Map([
  ["A", "Alex"],
  ["B", "Sam"],
  ["C", "Riley"],
  ["D", "Jordan"],
  ["E", "Taylor"],
]);
export const roomName = (alias: string) => names.get(alias) ?? alias;

export const availableRoomAliases = (seats: readonly { alias: string }[]) =>
  [...names.keys()].filter((alias) => !seats.some((s) => s.alias === alias));

const Short = TrimmedNonEmptyString.check(Schema.isMaxLength(160));
const Text = TrimmedNonEmptyString.check(Schema.isMaxLength(12000));
export const RoomRoute = Schema.Struct({
  instanceId: Short,
  model: Short,
  options: Schema.optionalKey(Schema.Array(ProviderOptionSelection).check(Schema.isMaxLength(1))),
});
export type RoomRoute = typeof RoomRoute.Type;
export const DiscussionGuests = Schema.Array(RoomRoute).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(3),
);
/** A model the user marked as running on their own machines, pinned to the endpoint it had then. */
export const LocalParticipant = Schema.Struct({
  instanceId: Short,
  model: Short,
  endpoint: Short,
});
export type LocalParticipant = typeof LocalParticipant.Type;
const Seat = Schema.Struct({
  ...RoomRoute.fields,
  alias: Short,
});
const Message = Schema.Struct({ author: Short, text: Text, lead: Schema.Boolean });
export const DiscussionAction = Schema.Literals([
  "LOOKUP",
  "SPEAK",
  "PASS",
  "HUMAN",
  "CLARIFY",
  "VERIFY",
  "AGREE",
  "PARTIAL",
  "DISAGREE",
  "RUN",
]);
export type DiscussionAction = typeof DiscussionAction.Type;
const Reaction = Schema.Struct({
  anchor: Short,
  replyId: Schema.NullOr(Schema.Int),
  alias: Short,
  speaker: RoomRoute,
  /** The last two are T3's own record of a participant it skipped. A participant cannot choose them. */
  action: Schema.Union([DiscussionAction, Schema.Literals(["LIMITED", "UNAVAILABLE"])]),
  /** When a usage limit resets, if the provider said. */
  until: Schema.optionalKey(Schema.String),
});
const Section = Schema.String.check(Schema.isMaxLength(2000));
export const RoomBrief = Schema.Struct({
  objective: Section,
  constraints: Section,
  decisions: Section,
  rejected: Section,
  progress: Section,
  questions: Section,
});
export type RoomBrief = typeof RoomBrief.Type;
export const roomFileExtensions =
  ".ts,.tsx,.js,.jsx,.mjs,.cjs,.py,.rb,.rs,.go,.md,.txt,.css,.sql,.swift,.java,.kt,.php,.vue,.html,.cpp,.h,.cs";
export const validRoomFileName = (name: string) =>
  name.length <= 160 &&
  name.trim() === name &&
  !/^[.]|[/\\\x00-\x1f]/u.test(name) &&
  roomFileExtensions.split(",").some((ext) => name.toLowerCase().endsWith(ext));
export const validRoomFileText = (text: string) =>
  !!text.trim() && text.length <= 12000 && !/private key|\x00|\ufffd/iu.test(text);
const FileNames = Schema.Array(Short).check(Schema.isMaxLength(5));
export const RoomSources = Schema.Array(Schema.Struct({ name: Short, text: Text })).check(
  Schema.isMaxLength(5),
);
export const ConversationRoom = Schema.Struct({
  /** Seats T3 verified as local. Participants see this label and never the model behind it. */
  local: Schema.optionalKey(Schema.Array(Short)),
  /** A private run outlives the discussion turn that started it. */
  privateRun: Schema.optionalKey(Schema.Struct({ id: Short, alias: Short })),
  brief: Schema.optionalKey(RoomBrief),
  sources: Schema.optionalKey(FileNames),
  usage: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        alias: Short,
        turn: Schema.Int,
        input: Schema.Int,
        output: Schema.Int,
        outcome: Schema.String,
      }),
    ),
  ),
  inline: Schema.Struct({
    anchor: Short,
    run: Short,
    ordinal: Schema.Int,
    next: Schema.Literals(["guest", "primary"]),
    reactions: Schema.optionalKey(Schema.Array(Reaction)),
    replies: Schema.Array(
      Schema.Struct({
        id: Schema.Int,
        anchor: Short,
        primary: RoomRoute,
        speaker: RoomRoute,
        alias: Schema.optionalKey(Short),
        text: Text,
        /** Where a private run kept its raw output. Shown to the user, never sent to a participant. */
        output: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
  version: Schema.Int,
  seats: Schema.Array(Seat),
  phase: Schema.Literals(["paused", "answer", "human", "ended"]),
  reason: Schema.String,
  next: Schema.Union([Short, Schema.Literal("")]),
  messages: Schema.Array(Message),
});
export type ConversationRoom = typeof ConversationRoom.Type;
// Leaving and rejoining can start a fresh discussion under an answer with old replies.
export function roomReactionTarget(room: ConversationRoom) {
  return room.messages.some((m) => m.author !== "Human" && !m.lead)
    ? (room.inline.replies.findLast((r) => r.anchor === room.inline.anchor)?.id ?? null)
    : null;
}
export const RoomCommand = Schema.Struct({
  threadId: ThreadId,
  version: Schema.Int,
  action: Schema.Union([
    Schema.Struct({
      type: Schema.Literal("joinThread"),
      primary: RoomRoute,
      guest: RoomRoute,
      additionalGuests: Schema.optionalKey(Schema.Array(RoomRoute).check(Schema.isMaxLength(2))),
      anchor: Schema.NullOr(Short),
    }),
    Schema.Struct({
      type: Schema.Literal("editBrief"),
      brief: RoomBrief,
      keep: FileNames,
      add: RoomSources,
    }),
    Schema.Struct({ type: Schema.Literal("continueDiscussion"), anchor: Short }),
    Schema.Struct({ type: Schema.Literal("leaveThread"), guest: Schema.optionalKey(RoomRoute) }),
    Schema.Struct({ type: Schema.Literal("interruptDiscussion") }),
    Schema.Struct({
      type: Schema.Literal("setLocal"),
      participant: RoomRoute,
      local: Schema.Boolean,
    }),
    Schema.Struct({ type: Schema.Literal("stopPrivateRun") }),
  ]),
  consent: Schema.optionalKey(Short),
});
export type RoomCommand = typeof RoomCommand.Type;
/** What a sidebar row shows of a group: who is in it, and the newest discussion message. */
export const RoomGroupSummary = Schema.Struct({
  aliases: Schema.Array(Short),
  last: Schema.optionalKey(Schema.Struct({ author: Short, text: Schema.String })),
});
export type RoomGroupSummary = typeof RoomGroupSummary.Type;
export const RoomSnapshot = Schema.Struct({
  responding: Schema.optionalKey(Schema.Boolean),
  workingRooms: Schema.optionalKey(Schema.Array(Schema.String)),
  groups: Schema.optionalKey(Schema.Record(Schema.String, RoomGroupSummary)),
  needsConfirmation: Schema.optionalKey(Schema.Boolean),
  room: Schema.NullOr(ConversationRoom),
  consent: Schema.optionalKey(Short),
  accounts: Schema.Array(Schema.String),
  /** Seats whose model answers from a loopback address, so the user may mark them local. */
  localCandidates: Schema.optionalKey(Schema.Array(Schema.String)),
  replay: Schema.Boolean,
});
export type RoomSnapshot = typeof RoomSnapshot.Type;
export class RoomError extends Schema.TaggedError<RoomError>()("RoomError", {
  message: Schema.String,
}) {}

export const sameRoomRoute = (a: RoomRoute, b: RoomRoute) =>
  a.instanceId === b.instanceId && a.model === b.model;
export const roomRoute = ({ instanceId, model, options }: RoomRoute): RoomRoute => ({
  instanceId,
  model,
  ...(options?.length ? { options } : {}),
});
