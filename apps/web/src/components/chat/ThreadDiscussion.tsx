import type { HandoffTimelineRun } from "@t3tools/client-runtime/handoff";
import { ProviderModelPicker } from "./ProviderModelPicker";
import { getTextGenerationModelOptionsByInstance } from "../../modelSelection";
import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import {
  ProviderDriverKind,
  sameRoomRoute,
  roomRoute,
  type EnvironmentId,
  type ResolvedKeybindingsConfig,
  type ConversationRoom,
  type RoomCommand,
  type RoomRoute,
  type ServerProvider,
} from "@t3tools/contracts";
import { cn } from "~/lib/utils";
import { useGT } from "gt-react";
import {
  StarIcon,
  XIcon,
  UserRoundIcon,
  PlusIcon,
  ChevronDownIcon,
  SquareIcon,
  ArrowRightIcon,
} from "lucide-react";
import {
  createContext,
  use,
  useState,
  useEffect,
  useEffectEvent,
  useRef,
  type ReactNode,
} from "react";
import { getTriggerDisplayModelName } from "./providerIconUtils";
import {
  AlertDialog,
  AlertDialogPopup,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogClose,
} from "../ui/alert-dialog";
import { Button, InlineButton } from "../ui/button";
import { Popover, PopoverTrigger, PopoverPopup } from "../ui/popover";
import { ComposerControl } from "./ComposerControl";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";

type Discussion = {
  updateFavorites: (groups: UnifiedSettings["favoriteDiscussionGroups"]) => void;
  room: ConversationRoom | null;
  needsConfirmation?: boolean;
  primary: RoomRoute;
  providers: readonly ServerProvider[];
  accounts: readonly string[];
  anchor: string | null;
  editing: boolean;
  replay: boolean;
  busy: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
  problem: string;
  act: (action: RoomCommand["action"]) => Promise<boolean>;
};
const DiscussionContext = createContext<Discussion | null>(null);
const groupKey = (group: readonly RoomRoute[]) => JSON.stringify(group.map(roomRoute));
const activeGuest = (room: ConversationRoom | null) =>
  room?.inline && room.phase !== "ended" ? room.seats[1] : undefined;

export function ThreadDiscussion({
  value,
  children,
}: {
  value: Discussion | null;
  children: ReactNode;
}) {
  const room = value?.room;
  const anchor = value?.anchor;
  const editing = value?.editing;
  const running = room?.phase === "answer";
  const active = !value?.needsConfirmation && !!activeGuest(room ?? null);
  const seen = useRef<string | null>(null);
  const act = useEffectEvent((action: RoomCommand["action"]) => void value?.act(action));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronize settled primary replies and typing interruptions with the server.
  useEffect(() => {
    if (!active) {
      seen.current = null;
      return;
    }
    if (running && (editing || value?.busy)) {
      act({ type: "interruptDiscussion" });
      return;
    }
    if (!anchor || running || value?.busy) return;
    if (anchor === room?.inline?.anchor || editing) {
      seen.current = anchor;
      return;
    }
    if (seen.current === null || seen.current === anchor) {
      seen.current = anchor;
      return;
    }
    seen.current = anchor;
    act({ type: "respond", anchor });
  }, [anchor, running, active, editing, room?.inline?.anchor, value?.busy]);
  return <DiscussionContext value={value}>{children}</DiscussionContext>;
}
function speakerName(route: RoomRoute, providers: readonly ServerProvider[]) {
  const provider = providers.find((p) => p.instanceId === route.instanceId);
  const model = provider?.models.find((m) => m.slug === route.model);
  return model
    ? getTriggerDisplayModelName(model, provider?.driver)
    : (route.model.split("/").at(-1) ?? route.model);
}

type SpeakerProps = {
  route: RoomRoute;
  providers: readonly ServerProvider[];
  alias?: string | undefined;
};

function SpeakerIcon({
  route,
  providers,
  alias,
  large = false,
}: SpeakerProps & { large?: boolean }) {
  const d = use(DiscussionContext);
  const provider = providers.find((p) => p.instanceId === route.instanceId);
  const driver = route.model.startsWith("openai-codex/")
    ? ProviderDriverKind.make("codex")
    : provider?.driver;
  const seat = alias ?? d?.room?.seats.find((s) => sameRoomRoute(s, route))?.alias;
  const tone =
    seat === "C"
      ? "text-discussion-sky"
      : seat === "D"
        ? "text-discussion-rose"
        : seat === "A" || (d && sameRoomRoute(d.primary, route))
          ? "text-discussion-mint"
          : "text-discussion-peach";
  return (
    <span
      aria-hidden
      className={cn(
        "inline-grid shrink-0 place-items-center bg-current/10",
        tone,
        large ? "size-8 rounded-lg" : "size-5.5 rounded-full",
      )}
    >
      {driver ? (
        <ProviderInstanceIcon
          driverKind={driver}
          displayName={provider?.displayName ?? speakerName(route, providers)}
          size="compact"
          iconClassName={cn("fill-current dark:fill-current", large ? "size-5" : "size-3.5")}
        />
      ) : (
        <UserRoundIcon className={large ? "size-5" : "size-3.5"} />
      )}
    </span>
  );
}

function Speaker({ route, providers, alias }: SpeakerProps) {
  return (
    <span className="inline-flex min-w-0 items-center gap-2">
      <SpeakerIcon route={route} providers={providers} alias={alias} />
      <span className="truncate">{speakerName(route, providers)}</span>
    </span>
  );
}

function MessageSpeaker({ route, providers, alias }: SpeakerProps) {
  return (
    <div
      data-discussion-author=""
      className="relative mb-1 text-sm leading-6 font-semibold text-foreground"
    >
      <span className="absolute -start-11 top-0">
        <SpeakerIcon route={route} providers={providers} alias={alias} large />
      </span>
      <span>{speakerName(route, providers)}</span>
    </div>
  );
}
type PickerProps = {
  environmentId: EnvironmentId | null;
  entries: readonly ProviderInstanceEntry[];
  settings: UnifiedSettings;
  keybindings?: ResolvedKeybindingsConfig;
  workspaceCwd?: string | null;
};
export function DiscussionPicker(props: PickerProps) {
  const d = use(DiscussionContext);
  const gt = useGT();
  const [adding, setAdding] = useState(false);
  if (!d) return null;
  const guest = activeGuest(d.room);
  const guests = guest ? (d.room?.seats.slice(1) ?? []) : [];
  const favorites = props.settings.favoriteDiscussionGroups ?? [];
  const saved = favorites.some((f) => groupKey(f) === groupKey(guests));
  const names = guests.map((s) => speakerName(s, d.providers)).join(", ");
  return (
    <div className="flex min-w-0 shrink-0 items-center gap-1 text-xs [-webkit-app-region:no-drag]">
      {guest && (
        <Popover open={d.open} onOpenChange={d.setOpen}>
          <PopoverTrigger
            aria-label={gt`Group conversation with ${{ model: names }}`}
            render={
              <ComposerControl
                size="xs"
                className="rounded-full border-border bg-muted/30 ps-1 pe-2 text-foreground dark:text-foreground sm:h-7"
              />
            }
          >
            <span className="inline-flex items-center -space-x-1.5 *:bg-background *:ring-2 *:ring-background *:rounded-full">
              <span className="inline-flex">
                <SpeakerIcon route={d.primary} providers={d.providers} />
              </span>
              {guests.map((s) => (
                <span key={s.alias} className="relative inline-flex">
                  <SpeakerIcon route={s} providers={d.providers} />
                </span>
              ))}
            </span>
            <span className="ms-1 font-medium text-muted-foreground max-sm:sr-only">
              {d.needsConfirmation ? gt`Paused` : gt`Group`}
            </span>
            <span aria-hidden className="mx-0.5 text-muted-foreground max-sm:hidden">
              ·
            </span>
            <span className="max-w-36 truncate font-medium max-sm:max-w-24">
              {guests.length === 1 ? names : gt`${{ count: guests.length }} guests`}
            </span>
            <ChevronDownIcon
              data-composer-control-icon=""
              className="ml-0.5 size-3 text-muted-foreground"
            />
          </PopoverTrigger>
          <PopoverPopup width="sm" align="end" padding="compact">
            <div className="flex flex-col gap-3 px-3 py-1 text-sm">
              <div className="text-balance text-xs font-medium text-muted-foreground">{gt`Group conversation`}</div>
              <div className="flex items-center gap-1.5">
                <span className="inline-grid size-5.5 place-items-center rounded-full bg-current/10 text-discussion-sky">
                  <UserRoundIcon className="size-3.5" />
                </span>
                {gt`You`}
              </div>
              <div className="flex items-center justify-between gap-2">
                <Speaker route={d.primary} providers={d.providers} />
                <span className="shrink-0 text-xs text-muted-foreground">{gt`Thread model`}</span>
              </div>
              {guests.map((s) => (
                <div key={s.alias} className="flex items-center justify-between gap-2">
                  <Speaker route={s} providers={d.providers} />
                  <div className="flex items-center gap-1 text-xs text-muted-foreground">
                    <span>{gt`Guest`}</span>
                    <Button
                      variant="ghost"
                      size="compact"
                      aria-label={gt`Remove ${{ model: speakerName(s, d.providers) }}`}
                      onClick={async () => {
                        if (
                          await d.act(
                            guests.length === 1
                              ? { type: "leaveThread" }
                              : { type: "leaveThread", guest: roomRoute(s) },
                          )
                        )
                          d.setOpen(false);
                      }}
                    >
                      <XIcon className="size-3.5" />
                    </Button>
                  </div>
                </div>
              ))}
              <div className="border-t border-border pt-2 text-xs">
                <InlineButton
                  aria-pressed={saved}
                  onClick={() =>
                    d.updateFavorites(
                      saved
                        ? favorites.filter((f) => groupKey(f) !== groupKey(guests))
                        : [...favorites, guests.map(roomRoute)],
                    )
                  }
                >
                  <StarIcon
                    className={saved ? "size-4 fill-current text-warning-foreground" : "size-4"}
                  />
                  {saved ? gt`Saved to favorites` : gt`Save group`}
                </InlineButton>
              </div>
              {d.problem && <p role="alert">{d.problem}</p>}
            </div>
          </PopoverPopup>
        </Popover>
      )}
      {guests.length < 3 && (
        <InvitePicker
          key={d.needsConfirmation ? JSON.stringify([d.room?.version, d.anchor]) : "active"}
          {...props}
          discussion={guest ? { ...d, open: adding, setOpen: setAdding } : d}
        />
      )}
    </div>
  );
}

function InvitePicker({
  discussion: d,
  environmentId,
  entries,
  settings,
  keybindings,
  workspaceCwd,
}: PickerProps & { discussion: Discussion }) {
  const gt = useGT();
  const label = gt`Invite a model`;
  const [pending, setPending] = useState<RoomRoute | null>(null);
  const present = activeGuest(d.room) ? (d.room?.seats.slice(1) ?? []) : [];
  const favorites = settings.favoriteDiscussionGroups ?? [];
  const eligible = entries.filter((entry) => {
    const { instanceId, snapshot } = entry;
    return (
      isProviderInstancePickerReady(entry) &&
      snapshot.installed &&
      (d.primary.instanceId === "devReplay"
        ? d.replay && instanceId === "devReplay"
        : d.accounts.includes(instanceId) && snapshot.auth.status === "authenticated")
    );
  });
  const catalog = getTextGenerationModelOptionsByInstance(
    settings,
    eligible.map((entry) => entry.snapshot),
  );
  const options = new Map(
    eligible.map(({ instanceId, models }) => {
      const offered = new Set(models.map((m) => m.slug));
      return [
        instanceId,
        (catalog.get(instanceId) ?? []).filter(
          (m) =>
            offered.has(m.slug) &&
            ![d.primary, ...present].some((s) => sameRoomRoute(s, { instanceId, model: m.slug })),
        ),
      ] as const;
    }),
  );
  const available = eligible.filter((e) => options.get(e.instanceId)?.length);
  const first = available[0];
  const unavailable =
    !d.anchor || d.busy || d.editing || d.room?.phase === "answer"
      ? gt`Finish the current message before inviting a model.`
      : !first
        ? gt`No other models are available for this discussion. Check provider settings.`
        : null;
  const savedGroups =
    !present.length && favorites.length > 0 ? (
      <div className="flex max-h-36 flex-col gap-1 overflow-y-auto pb-2">
        <span className="text-balance font-medium">{gt`Favorite groups`}</span>
        {favorites.map((group) => {
          const [guest, ...additionalGuests] = group;
          const names = group.map((g) => speakerName(g, d.providers)).join(" + ");
          const ready =
            !!guest &&
            group.every((g) =>
              available.some(
                (e) =>
                  e.instanceId === g.instanceId &&
                  options.get(e.instanceId)?.some((m) => m.slug === g.model),
              ),
            );
          return (
            <div key={groupKey(group)} className="flex items-center gap-2">
              <Button
                size="compact"
                variant="ghost"
                aria-label={gt`Remove ${{ model: names }} from favorites`}
                onClick={() =>
                  d.updateFavorites(favorites.filter((f) => groupKey(f) !== groupKey(group)))
                }
              >
                <StarIcon className="size-3.5 fill-current text-warning-foreground" />
              </Button>
              <InlineButton
                disabled={!ready || !!unavailable}
                onClick={() => {
                  if (!guest || !d.anchor || !ready || unavailable) return;
                  d.setOpen(false);
                  void d.act({
                    type: "joinThread",
                    primary: d.primary,
                    guest,
                    additionalGuests,
                    anchor: d.anchor,
                  });
                }}
              >
                <span className="whitespace-normal text-left">
                  {names}
                  {!ready ? gt` (Unavailable)` : ""}
                </span>
              </InlineButton>
            </div>
          );
        })}
      </div>
    ) : null;
  if (unavailable || !first)
    return (
      <Popover open={d.open} onOpenChange={d.setOpen}>
        <PopoverTrigger aria-label={label} render={<ComposerControl size="xs" />}>
          <PlusIcon />
        </PopoverTrigger>
        <PopoverPopup width="sm" align="end">
          <div className="px-4 text-xs">
            {savedGroups}
            <p className="text-balance">{unavailable}</p>
          </div>
        </PopoverPopup>
      </Popover>
    );
  const existing = present[0];
  return (
    <>
      <ProviderModelPicker
        environmentId={environmentId}
        workspaceCwd={workspaceCwd ?? null}
        activeInstanceId={first.instanceId}
        model=""
        lockedProvider={null}
        instanceEntries={available}
        {...(keybindings ? { keybindings } : {})}
        modelOptionsByInstance={options}
        size="xs"
        popupAlign="end"
        triggerLabel={label}
        triggerIcon={<PlusIcon />}
        open={d.open}
        onOpenChange={d.setOpen}
        footer={
          <div className="max-w-90 border-t border-border px-3 py-2 text-xs text-muted-foreground">
            {savedGroups}
            {d.problem ? <p role="alert">{d.problem}</p> : null}
            {gt`Share this exchange and future text with the guests. No files or tools. Up to three guest calls and two short replies each time you send or continue.`}
          </div>
        }
        onInstanceModelChange={(instanceId, model) => {
          if (!d.anchor || !options.get(instanceId)?.some((m) => m.slug === model)) return;
          if (d.needsConfirmation && existing) {
            setPending({ instanceId, model });
            return;
          }
          void d.act({
            type: "joinThread",
            primary: d.primary,
            guest: { instanceId, model },
            anchor: d.anchor,
          });
        }}
      />
      {pending && existing && d.needsConfirmation && (
        <AlertDialog
          open
          onOpenChange={(open) => {
            if (!open) setPending(null);
          }}
        >
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>
                <span className="text-balance">{gt`Resume the group and add ${{ model: speakerName(pending, d.providers) }}?`}</span>
              </AlertDialogTitle>
              <AlertDialogDescription>{gt`Confirm the guest accounts. Share this exchange and future messages with these guests? They can’t use tools or open files.`}</AlertDialogDescription>
            </AlertDialogHeader>
            <div className="flex flex-col gap-2 px-6 pb-4 text-sm">
              {[...present, pending].map((route) => (
                <div key={groupKey([route])} className="flex items-center justify-between gap-2">
                  <Speaker
                    route={route}
                    providers={d.providers}
                    alias={
                      route === pending
                        ? ["B", "C", "D"].find((alias) => !present.some((s) => s.alias === alias))
                        : undefined
                    }
                  />
                  <span className="truncate text-xs text-muted-foreground">
                    {d.providers.find((p) => p.instanceId === route.instanceId)?.displayName ??
                      route.instanceId}
                  </span>
                </div>
              ))}
            </div>
            <AlertDialogFooter>
              <AlertDialogClose
                render={<Button variant="outline" size="sm" />}
              >{gt`Cancel`}</AlertDialogClose>
              <Button
                size="sm"
                onClick={() => {
                  if (!d.anchor) return;
                  setPending(null);
                  void d.act({
                    type: "joinThread",
                    primary: d.primary,
                    guest: roomRoute(existing),
                    additionalGuests: [...present.slice(1).map(roomRoute), pending],
                    anchor: d.anchor,
                  });
                }}
              >{gt`Resume and add guest`}</Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      )}
    </>
  );
}

export function WorkingSpeaker() {
  const d = use(DiscussionContext);
  return d && activeGuest(d.room) ? <Speaker route={d.primary} providers={d.providers} /> : null;
}

export function DiscussionAuthor({
  id,
  runId,
  runs,
}: {
  id: string;
  runId?: string | null;
  runs?: readonly HandoffTimelineRun[];
}) {
  const d = use(DiscussionContext);
  const inline = d?.room?.inline;
  const primary =
    inline?.replies.find((r) => r.anchor === id)?.primary ??
    (inline?.anchor === id
      ? d?.room?.seats[0]
      : activeGuest(d?.room ?? null)
        ? runs?.find((run) => run.id === runId)?.modelSelection
        : null);
  return d && primary ? <MessageSpeaker route={primary} providers={d.providers} /> : null;
}
export function DiscussionReplies({ id }: { id: string }) {
  const d = use(DiscussionContext);
  const gt = useGT();
  const room = d?.room;
  if (!d || !room?.inline) return null;
  const guest = activeGuest(room);
  const confirm = d.needsConfirmation && guest && d.anchor === id;
  const active = !confirm && guest && room.inline.anchor === id && d.anchor === id;
  const replies = room.inline.replies.filter((r) => r.anchor === id);
  const unansweredGuest = d.anchor === id && !active && !d.busy ? activeGuest(room) : undefined;
  if (!confirm && !active && !replies.length && !unansweredGuest) return null;
  const running = room.phase === "answer";
  const next =
    room.seats.find((s) => s.alias === room.next) ??
    room.seats[room.inline.next === "guest" ? 1 : 0];
  return (
    <div className="px-1" aria-live="polite">
      {replies.map((reply) => (
        <div key={reply.id} className="mt-5 ps-11">
          <MessageSpeaker alias={reply.alias} route={reply.speaker} providers={d.providers} />
          <p data-thread-find-text="true" className="whitespace-pre-wrap wrap-anywhere">
            {reply.text}
          </p>
        </div>
      ))}
      {confirm && guest ? (
        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {room.seats.slice(1).map((s) => (
            <Speaker key={s.alias} route={s} providers={d.providers} />
          ))}
          <span>
            {room.inline.anchor === id
              ? gt`Confirm the guest accounts to share future messages.`
              : gt`Confirm the guest accounts to share the latest exchange and future messages.`}
          </span>
          <Button
            size="compact"
            variant="outline"
            disabled={d.busy || d.editing}
            onClick={() =>
              void d.act({
                type: "joinThread",
                primary: d.primary,
                guest: roomRoute(guest),
                ...(room.seats.length > 2
                  ? { additionalGuests: room.seats.slice(2).map(roomRoute) }
                  : {}),
                anchor: id,
              })
            }
          >
            {room.seats.length > 2
              ? gt`Invite all guests again`
              : gt`Invite ${{ model: speakerName(guest, d.providers) }} again`}
          </Button>
        </div>
      ) : (
        unansweredGuest && (
          <div className="mt-3 flex min-h-9 flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Speaker route={unansweredGuest} providers={d.providers} />
            <span>{d.problem || gt`No reply on this exchange.`}</span>
          </div>
        )
      )}
      {active && (
        <div className="mt-3 flex min-h-9 items-center justify-between gap-2 text-xs text-muted-foreground">
          {running && next ? (
            <span className="inline-flex items-center gap-1.5">
              <Speaker route={next} providers={d.providers} />
              {gt`is thinking…`}
            </span>
          ) : next && room.reason === "Passed" && !d.problem ? (
            <span className="inline-flex items-center gap-1.5">
              <SpeakerIcon route={next} providers={d.providers} />
              {gt`${{ model: speakerName(next, d.providers) }} passed this turn.`}
            </span>
          ) : (
            <span>{d.problem || room.reason || gt`Your turn`}</span>
          )}
          {running ? (
            <Button
              variant="ghost"
              size="compact"
              onClick={() => void d.act({ type: "interruptDiscussion" })}
            >
              <SquareIcon />
              {gt`Stop`}
            </Button>
          ) : room.phase === "paused" && !d.busy && !d.editing && room.messages.length < 12 ? (
            <InlineButton
              tone="muted"
              onClick={() => void d.act({ type: "continueDiscussion", anchor: id })}
            >
              {gt`Let them keep talking`}
              <ArrowRightIcon className="size-3" />
            </InlineButton>
          ) : null}
        </div>
      )}
    </div>
  );
}
