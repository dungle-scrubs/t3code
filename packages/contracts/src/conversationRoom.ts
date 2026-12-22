import * as Schema from "effect/Schema";
import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

import { ProviderOptionSelection } from "./model.ts";

const names = new Map([
  ["A", "Alex"],
  ["B", "Sam"],
  ["C", "Riley"],
  ["D", "Jordan"],
]);
export const roomName = (alias: string) => names.get(alias) ?? alias;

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
const Seat = Schema.Struct({
  ...RoomRoute.fields,
  alias: Short,
});
const Message = Schema.Struct({ author: Short, text: Text, lead: Schema.Boolean });
export const DiscussionAction = Schema.Literals([
  "SPEAK",
  "PASS",
  "HUMAN",
  "AGREE",
  "PARTIAL",
  "DISAGREE",
]);
export type DiscussionAction = typeof DiscussionAction.Type;
const Reaction = Schema.Struct({
  anchor: Short,
  replyId: Schema.NullOr(Schema.Int),
  alias: Short,
  speaker: RoomRoute,
  action: DiscussionAction,
});
export const ConversationRoom = Schema.Struct({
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
      anchor: Short,
    }),
    Schema.Struct({ type: Schema.Literal("continueDiscussion"), anchor: Short }),
    Schema.Struct({ type: Schema.Literal("leaveThread"), guest: Schema.optionalKey(RoomRoute) }),
    Schema.Struct({ type: Schema.Literal("interruptDiscussion") }),
  ]),
  consent: Schema.optionalKey(Short),
});
export type RoomCommand = typeof RoomCommand.Type;
export const RoomSnapshot = Schema.Struct({
  responding: Schema.optionalKey(Schema.Boolean),
  guestCounts: Schema.optionalKey(Schema.Record(Schema.String, Schema.Int)),
  needsConfirmation: Schema.optionalKey(Schema.Boolean),
  room: Schema.NullOr(ConversationRoom),
  consent: Schema.optionalKey(Short),
  accounts: Schema.Array(Schema.String),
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
