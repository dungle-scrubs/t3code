import { RoomBriefEditor } from "./RoomBriefEditor";
import type { HandoffTimelineRun } from "@t3tools/client-runtime/handoff";
import { isReasoningControl } from "@t3tools/client-runtime/model-traits";
import {
  buildProviderOptionSelectionsFromDescriptors,
  getProviderOptionCurrentLabel,
  getProviderOptionDescriptors,
  resolveSelectableModel,
} from "@t3tools/shared/model";
import { ProviderModelPicker } from "./ProviderModelPicker";
import { ComposerEffortColumn } from "./ComposerModelEffort";
import type { TraitsSelectionInput } from "./TraitsPicker";
import { getTextGenerationModelOptionsByInstance } from "../../modelSelection";
import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";
import { getProviderModelCapabilities } from "../../providerModels";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  roomName,
  roomReactionTarget,
  sameRoomRoute,
  roomRoute,
  type ConversationRoom,
  type RoomCommand,
  type RoomRoute,
} from "@t3tools/contracts/conversationRoom";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import { cn } from "~/lib/utils";
import { roomSeatTextClassName } from "./roomSeatColor";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { usePrimarySettings } from "../../hooks/useSettings";
import { useGT, useMessages } from "gt-react";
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
  type ComponentProps,
  type ReactNode,
} from "react";
import { citedMessage, participantReplyMessageId } from "@t3tools/shared/assistantCitations";
import ChatMarkdown from "../ChatMarkdown";
import { AssistantCitationSource, type AssistantCitationTarget } from "./AssistantCitationSource";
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
import { Tooltip, TooltipTrigger, TooltipPopup } from "../ui/tooltip";
import { Button, InlineButton } from "../ui/button";
import { Popover, PopoverTrigger, PopoverPopup } from "../ui/popover";
import { ComposerControl } from "./ComposerControl";
import { ProviderInstanceIcon, providerTextColor } from "./ProviderInstanceIcon";

type Discussion = {
  responding?: boolean;
  mention?: (name: string) => void;
  updateFavorites: (groups: UnifiedSettings["favoriteDiscussionGroups"]) => void;
  room: ConversationRoom | null;
  needsConfirmation?: boolean;
  localCandidates?: readonly string[];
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
  const editing = value?.editing;
  const running = room?.phase === "answer";
  const active = !value?.needsConfirmation && !!activeGuest(room ?? null);
  const act = useEffectEvent((action: RoomCommand["action"]) => void value?.act(action));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Typing interrupts server-owned guest turns.
  useEffect(() => {
    if (active && running && editing) act({ type: "interruptDiscussion" });
  }, [active, running, editing]);
  return <DiscussionContext value={value}>{children}</DiscussionContext>;
}
function speakerName(route: RoomRoute, providers: readonly ServerProvider[]) {
  const provider = providers.find((p) => p.instanceId === route.instanceId);
  const model = provider?.models.find((m) => m.slug === route.model);
  return model
    ? getTriggerDisplayModelName(model, provider?.driver)
    : (route.model.split("/").at(-1) ?? route.model);
}

export function useParticipantMentions(query: string | null) {
  const d = use(DiscussionContext);
  if (query === null || !d?.room || d.needsConfirmation || !activeGuest(d.room)) return [];
  return d.room.seats
    .filter((s) => roomName(s.alias).toLowerCase().startsWith(query.toLowerCase()))
    .map((s) => ({
      type: "participant" as const,
      id: "participant:" + s.alias,
      label: "@" + roomName(s.alias),
      description: speakerName(s, d.providers),
      icon: <SpeakerIcon route={s} providers={d.providers} />,
    }));
}

type SpeakerProps = {
  route: RoomRoute;
  providers: readonly ServerProvider[];
  alias?: string | undefined;
};

/** The thinking level a guest route carries, resolved against the model's reasoning control. */
function routeLevel(route: RoomRoute, providers: readonly ServerProvider[]): string | null {
  if (!route.options?.length) return null;
  const provider = providers.find((p) => p.instanceId === route.instanceId);
  if (!provider) return null;
  const caps = getProviderModelCapabilities(provider.models, route.model, provider.driver);
  const descriptor = getProviderOptionDescriptors({ caps, selections: route.options }).find(
    (control) => control.id === route.options?.[0]?.id,
  );
  return (descriptor && getProviderOptionCurrentLabel(descriptor)) ?? null;
}

function SpeakerIcon({
  route,
  providers,
  large = false,
}: Pick<SpeakerProps, "route" | "providers"> & { large?: boolean }) {
  const provider = providers.find((p) => p.instanceId === route.instanceId);
  const driver = route.model.startsWith("openai-codex/")
    ? ProviderDriverKind.make("codex")
    : provider?.driver;
  // The tile takes the logo's own color too, so a participant never looks like another provider.
  const color = driver ? providerTextColor(driver) : {};
  return (
    <span
      aria-hidden
      style={color.style}
      className={cn(
        "inline-grid shrink-0 place-items-center bg-current/10",
        color.className ?? "text-muted-foreground",
        large ? "size-8 rounded-lg" : "size-5.5 rounded-full",
      )}
    >
      {driver ? (
        <ProviderInstanceIcon
          driverKind={driver}
          displayName={provider?.displayName ?? speakerName(route, providers)}
          size="compact"
          iconClassName={large ? "size-5" : "size-3.5"}
        />
      ) : (
        <UserRoundIcon className={large ? "size-5" : "size-3.5"} />
      )}
    </span>
  );
}

function Speaker({ route, providers }: Pick<SpeakerProps, "route" | "providers">) {
  const level = routeLevel(route, providers);
  return (
    <span className="inline-flex min-w-0 items-center gap-2">
      <SpeakerIcon route={route} providers={providers} />
      <span className="truncate">{speakerName(route, providers)}</span>
      {level ? <span className="shrink-0 text-xs text-muted-foreground">{level}</span> : null}
    </span>
  );
}

function ParticipantName({ route, alias }: Pick<SpeakerProps, "route" | "alias">) {
  const d = use(DiscussionContext);
  const seat = d?.room?.seats.find((s) => sameRoomRoute(s, route));
  const id = alias ?? seat?.alias;
  if (!id) return null;
  const name = <span className={roomSeatTextClassName(id)}>{roomName(id)}</span>;
  return seat?.alias === id && d?.mention && activeGuest(d.room) ? (
    <InlineButton
      onClick={() => {
        if (d.open) d.setOpen(false);
        d.mention?.(roomName(id));
      }}
    >
      {name}
    </InlineButton>
  ) : (
    name
  );
}

function MessageSpeaker({ route, providers, alias }: SpeakerProps) {
  return (
    <div
      data-discussion-author=""
      className="relative mb-1 text-sm leading-6 font-semibold text-foreground"
    >
      <span className="absolute -start-11 top-0">
        <SpeakerIcon route={route} providers={providers} large />
      </span>
      <ParticipantName alias={alias} route={route} />
      <span className="ms-2 text-xs font-normal text-muted-foreground">
        {speakerName(route, providers)}
      </span>
      <LocalLabel route={route} />
    </div>
  );
}

/** Names who questioned a running reply, also after they left the group. */
export function RemarkSpeaker({ alias }: { alias: string }) {
  const d = use(DiscussionContext);
  const seat = d?.room?.seats.find((s) => s.alias === alias);
  return seat && d ? (
    <MessageSpeaker alias={alias} route={seat} providers={d.providers} />
  ) : (
    <div
      className={cn(
        "mb-1 text-sm leading-6 font-semibold text-foreground",
        roomSeatTextClassName(alias),
      )}
    >
      {roomName(alias)}
    </div>
  );
}

/** Marks which participants run on the user's own machines. T3 verifies it, not the model. */
function LocalLabel({ route }: Pick<SpeakerProps, "route">) {
  const d = use(DiscussionContext);
  const gt = useGT();
  const seat = d?.room?.seats.find((s) => sameRoomRoute(s, route));
  if (!seat || !d?.room?.local?.includes(seat.alias)) return null;
  return (
    <span className="ms-1.5 shrink-0 rounded-sm bg-muted px-1 text-xs font-normal text-muted-foreground">
      {gt({ context: "label for a model that runs on the user's own computer" })`Local`}
    </span>
  );
}

function LocalToggle({ seat }: { seat: ConversationRoom["seats"][number] }) {
  const d = use(DiscussionContext);
  const gt = useGT();
  const local = !!d?.room?.local?.includes(seat.alias);
  if (!d?.localCandidates?.includes(seat.alias)) return null;
  return (
    <InlineButton
      aria-pressed={local}
      onClick={() => void d.act({ type: "setLocal", participant: roomRoute(seat), local: !local })}
    >
      {local ? gt`Remove local access` : gt`Allow private work`}
    </InlineButton>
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
  const lead = d.room?.seats[0] ?? d.primary;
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
                <SpeakerIcon route={lead} providers={d.providers} />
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
          <PopoverPopup width="md" align="end" padding="compact">
            <div className="flex flex-col gap-3 px-3 py-1 text-sm">
              <div className="text-balance text-xs font-medium text-muted-foreground">{gt`Group conversation`}</div>
              <div className="flex items-center gap-1.5">
                <span className="inline-grid size-5.5 place-items-center rounded-full bg-current/10 text-discussion-sky">
                  <UserRoundIcon className="size-3.5" />
                </span>
                {gt`You`}
              </div>
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 flex-col">
                  <ParticipantName route={lead} />
                  <span className="flex min-w-0 items-center">
                    <Speaker route={lead} providers={d.providers} />
                    <LocalLabel route={lead} />
                  </span>
                </div>
                <span className="shrink-0 text-xs text-muted-foreground">{gt`Thread model`}</span>
              </div>
              {guests.map((s) => (
                <div key={s.alias} className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-col">
                    <ParticipantName route={s} />
                    <span className="flex min-w-0 items-center">
                      <Speaker route={s} providers={d.providers} />
                      <LocalLabel route={s} />
                    </span>
                  </div>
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
              {d.room?.seats
                .filter((s) => d.localCandidates?.includes(s.alias))
                .map((s) => (
                  <div
                    key={s.alias}
                    className="flex flex-col gap-1 border-t border-border pt-2 text-xs"
                  >
                    <span className="text-balance font-medium">
                      {gt`${{ name: roomName(s.alias) }} runs on your own machine`}
                    </span>
                    <span className="text-pretty text-muted-foreground">
                      {gt`Allow it to read private files and run commands without asking. As a guest, it has no internet access while it does this, and the group sees only a checked summary. A private detail it rewords can still get through. As the thread model, it keeps its normal access and its answers are shared as written.`}
                    </span>
                    <LocalToggle seat={s} />
                  </div>
                ))}
              {d.room && (
                <RoomBriefEditor
                  key={JSON.stringify([d.room.inline.anchor, d.room.version])}
                  room={d.room}
                  act={d.act}
                  close={() => d.setOpen(false)}
                />
              )}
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

type StagedGuest = {
  instanceId: ProviderInstanceId;
  model: string;
  options?: ReadonlyArray<ProviderOptionSelection>;
};

/** The model's reasoning control alone: a guest carries one thinking level and no other options. */
function reasoningOnlyModels(
  entry: ProviderInstanceEntry,
  model: string,
): ReadonlyArray<ServerProviderModel> | null {
  const slug = resolveSelectableModel(entry.driverKind, model, entry.models);
  if (!slug) return null;
  const caps = getProviderModelCapabilities(entry.models, slug, entry.driverKind);
  const effort = caps.optionDescriptors?.find((d) => d.role !== "mode" && isReasoningControl(d));
  if (!effort) return null;
  return entry.models.map((candidate) =>
    candidate.slug === slug
      ? { ...candidate, capabilities: { ...caps, optionDescriptors: [effort] } }
      : candidate,
  );
}

/** The invite picker's effort column before a model is picked: nothing is staged yet. */
function InviteEffortHint() {
  const gt = useGT();
  return (
    <>
      <div className="shrink-0 px-3 pt-2.5">
        <div className="flex h-8.25 -translate-y-px items-center gap-2 border-b border-border/70 pb-1.5 text-sm">
          <span className="text-muted-foreground">
            {gt({ context: "heading for reasoning effort levels" })`Effort`}
          </span>
        </div>
      </div>
      <div className="flex min-h-0 flex-1 items-center px-2 text-balance text-muted-foreground text-sm">
        {gt`Pick a model to choose its thinking level.`}
      </div>
    </>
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
  const [staged, setStaged] = useState<StagedGuest | null>(null);
  // A programmatic close skips onOpenChange, so the staged thinking level resets when open changes.
  const [lastOpen, setLastOpen] = useState(d.open);
  if (d.open !== lastOpen) {
    setLastOpen(d.open);
    if (!d.open) setStaged(null);
  }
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
  const unavailable = !first
    ? gt`No other models are available for this discussion. Check provider settings.`
    : null;
  const savedGroups =
    !present.length && favorites.length > 0 ? (
      <div className="flex max-h-36 flex-col gap-1 overflow-y-auto pb-2">
        <span className="text-balance font-medium">{gt`Favorite groups`}</span>
        {favorites.map((group) => {
          const [guest, ...additionalGuests] = group;
          const names = group
            .map((g) => {
              const level = routeLevel(g, d.providers);
              return level
                ? `${speakerName(g, d.providers)} · ${level}`
                : speakerName(g, d.providers);
            })
            .join(" + ");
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
                  if (!guest || !ready || unavailable) return;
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
  const stagedEntry = staged
    ? available.find((entry) => entry.instanceId === staged.instanceId)
    : undefined;
  const stagedModels =
    staged && stagedEntry ? reasoningOnlyModels(stagedEntry, staged.model) : null;
  const stagedTraits: TraitsSelectionInput | null =
    staged && stagedEntry && stagedModels
      ? {
          provider: stagedEntry.driverKind,
          instanceId: staged.instanceId,
          models: stagedModels,
          model: staged.model,
          ...(staged.options ? { modelOptions: staged.options } : {}),
          onModelOptionsChange: (next) => {
            setStaged((current) => {
              if (!current) return current;
              const { options: _previous, ...rest } = current;
              return next?.length ? { ...rest, options: [...next] } : rest;
            });
          },
        }
      : null;
  const inviteStaged = () => {
    if (!staged) return;
    const guest: RoomRoute = {
      instanceId: staged.instanceId,
      model: staged.model,
      ...(staged.options?.length ? { options: [...staged.options] } : {}),
    };
    setStaged(null);
    d.setOpen(false);
    if (d.needsConfirmation && existing) {
      setPending(guest);
      return;
    }
    void d.act({ type: "joinThread", primary: d.primary, guest, anchor: d.anchor });
  };
  return (
    <>
      <ProviderModelPicker
        environmentId={environmentId}
        workspaceCwd={workspaceCwd ?? null}
        activeInstanceId={staged?.instanceId ?? first.instanceId}
        model={staged?.model ?? ""}
        lockedProvider={null}
        instanceEntries={available}
        {...(keybindings ? { keybindings } : {})}
        modelOptionsByInstance={options}
        size="xs"
        popupAlign="end"
        popupSide="bottom"
        triggerLabel={label}
        triggerIcon={<PlusIcon />}
        open={d.open}
        onOpenChange={(open) => {
          if (!open) setStaged(null);
          d.setOpen(open);
        }}
        effortColumn={
          stagedTraits ? <ComposerEffortColumn traits={stagedTraits} /> : <InviteEffortHint />
        }
        footer={
          <div className="w-0 min-w-full border-t border-border px-3 py-2 text-xs text-muted-foreground">
            {staged ? (
              <div className="flex items-center justify-between gap-2 pb-2">
                <Speaker route={staged} providers={d.providers} />
                <Button size="sm" onClick={inviteStaged}>
                  {gt`Invite`}
                </Button>
              </div>
            ) : null}
            {savedGroups}
            {d.problem ? <p role="alert">{d.problem}</p> : null}
            {gt`Guests start with your next message. They can read this thread’s recent messages, except turns with attachments or from a model on your computer. They receive text from any device, even when this thread is closed. They see the shared brief and can request passages from selected files. During replies over 20 minutes, the first guest can question decisions, at most four times. Six discussion calls, up to twelve for open issues, including passes and lookups. The main agent can then verify findings, continue authorized work or ask you to decide.`}
          </div>
        }
        onInstanceModelChange={(instanceId, model) => {
          if (!options.get(instanceId)?.some((m) => m.slug === model)) return;
          const entry = available.find((e) => e.instanceId === instanceId);
          const models = entry && reasoningOnlyModels(entry, model);
          if (entry && models) {
            // Text generation can default to a different level than the picker shows.
            const defaults = buildProviderOptionSelectionsFromDescriptors(
              getProviderModelCapabilities(models, model, entry.driverKind).optionDescriptors,
            );
            setStaged({ instanceId, model, ...(defaults ? { options: defaults } : {}) });
            return;
          }
          if (d.needsConfirmation && existing) {
            setPending({ instanceId, model });
            d.setOpen(false);
            return;
          }
          d.setOpen(false);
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
              <AlertDialogDescription>{gt`Confirm the guest accounts. Share recent messages, the brief, selected file passages and future messages from all devices, even when this thread is closed?`}</AlertDialogDescription>
            </AlertDialogHeader>
            <div className="flex flex-col gap-2 px-6 pb-4 text-sm">
              {[...present, pending].map((route) => (
                <div key={groupKey([route])} className="flex items-center justify-between gap-2">
                  <Speaker route={route} providers={d.providers} />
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
    (activeGuest(d?.room ?? null) ? runs?.find((run) => run.id === runId)?.modelSelection : null) ??
    (inline?.anchor === id ? d?.room?.seats[0] : null);
  return d && primary ? <MessageSpeaker route={primary} providers={d.providers} /> : null;
}
type RoomReaction = NonNullable<ConversationRoom["inline"]["reactions"]>[number];
function ReactionStrip({
  reactions,
  providers,
}: {
  reactions: readonly {
    speaker: RoomRoute;
    alias: string;
    action: "QUEUED" | "RESPONDING" | RoomReaction["action"];
    until?: string;
  }[];
  providers: readonly ServerProvider[];
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  if (!reactions.length) return null;
  const states = {
    QUEUED: ["👀", gt`Message included`],
    RESPONDING: ["🤔", gt`Considering a reply`],
    AGREE: ["👍", gt`Agrees`],
    PARTIAL: ["🤝", gt`Partly agrees`],
    DISAGREE: ["👎", gt`Disagrees`],
    LOOKUP: ["🔎", gt`Lookup`],
    PASS: ["➖", gt`Passed`],
    CLARIFY: ["❓", gt`Asked a participant to clarify`],
    VERIFY: ["🔍", gt`Requested verification`],
    HUMAN: ["🙋", gt`Asked you a question`],
    SPEAK: ["💬", gt`Replied`],
    RUN: ["⚙️", gt`Started a private run`],
    LIMITED: ["⏳", gt`Usage limit reached`],
    UNAVAILABLE: ["⚠️", gt`Couldn’t reply`],
  } as const;
  return (
    <div className="mt-1.5 flex flex-wrap gap-1">
      {reactions.map(({ speaker, alias, action, until }) => {
        const [emoji, state] = states[action];
        const status = until
          ? gt`Usage limit until ${{ time: formatUpcomingTimestamp(until, timestampFormat, undefined, undefined, m) }}`
          : state;
        const skipped = action === "LIMITED" || action === "UNAVAILABLE";
        const label = `${roomName(alias)} · ${speakerName(speaker, providers)} · ${status}`;
        return (
          <Tooltip key={JSON.stringify([speaker.instanceId, speaker.model])}>
            <TooltipTrigger
              render={
                <span
                  role="img"
                  aria-label={label}
                  className="inline-flex h-6 items-center gap-1 rounded-full border border-border/60 bg-muted/40 pe-1.5 text-xs"
                />
              }
            >
              <SpeakerIcon route={speaker} providers={providers} />
              <span aria-hidden className="inline-flex w-4 justify-center">
                {emoji}
              </span>
              {skipped && `${roomName(alias)} · ${status}`}
            </TooltipTrigger>
            <TooltipPopup>{label}</TooltipPopup>
          </Tooltip>
        );
      })}
    </div>
  );
}

export function DiscussionReactions({
  id,
  reply,
}: {
  id: string;
  reply?: ConversationRoom["inline"]["replies"][number];
}) {
  const d = use(DiscussionContext);
  const room = d?.room;
  if (!d || !room) return null;
  const author =
    reply?.speaker ??
    room.inline.replies.find((r) => r.anchor === id)?.primary ??
    (room.inline.anchor === id ? room.seats[0] : undefined);
  const replyId = reply?.id ?? null;
  const pending =
    !d.needsConfirmation &&
    d.anchor === id &&
    room.inline.anchor === id &&
    room.phase === "answer" &&
    roomReactionTarget(room) === replyId
      ? room.seats.find((s) => s.alias === room.next)
      : undefined;
  const items = (room.inline.reactions ?? []).filter(
    (r) =>
      r.anchor === id &&
      r.replyId === replyId &&
      (!author || !sameRoomRoute(author, r.speaker)) &&
      (!pending || !sameRoomRoute(pending, r.speaker)),
  );
  const current =
    pending && (!author || !sameRoomRoute(author, pending))
      ? {
          speaker: pending,
          alias: pending.alias,
          action: d.responding ? ("RESPONDING" as const) : ("QUEUED" as const),
        }
      : null;
  return (
    <ReactionStrip providers={d.providers} reactions={current ? [...items, current] : items} />
  );
}

/** Sends a quote whose reply is gone, such as after leaving the group, to the answer it was under. */
export function useCitationRequest(id: string, request: AssistantCitationTarget | null) {
  const room = use(DiscussionContext)?.room;
  if (!request || !room) return request;
  const { messageId } = request.citation;
  const cited = citedMessage(messageId);
  if (!cited.speaker || cited.messageId !== id) return request;
  const shown = room.inline.replies.some(
    (r) => participantReplyMessageId(id, { id: r.id, alias: r.alias ?? "B" }) === messageId,
  );
  return shown
    ? request
    : { ...request, citation: { ...request.citation, messageId: cited.messageId } };
}

export function DiscussionReplies({
  id,
  cwd,
  citationSource,
}: {
  id: string;
  cwd?: string | undefined;
  /** Lets the user quote a reply and jump back to it. */
  citationSource?: Omit<ComponentProps<typeof AssistantCitationSource>, "children" | "messageId">;
}) {
  const d = use(DiscussionContext);
  const gt = useGT();
  const room = d?.room;
  if (!d || !room?.inline) return null;
  const guest = activeGuest(room);
  const confirm = d.needsConfirmation && guest && d.anchor === id;
  const active = !confirm && guest && room.inline.anchor === id && d.anchor === id;
  const replies = room.inline.replies.filter((r) => r.anchor === id);
  const unansweredGuest = d.anchor === id && !active && !d.busy ? activeGuest(room) : undefined;
  const reactions = room.inline.reactions?.filter((r) => r.anchor === id) ?? [];
  const privateRunner =
    d.anchor === id && room.phase !== "ended"
      ? room.seats.find((s) => s.alias === room.privateRun?.alias)
      : undefined;
  if (
    !confirm &&
    !privateRunner &&
    !active &&
    !replies.length &&
    !unansweredGuest &&
    !reactions.length
  )
    return null;
  const running = room.phase === "answer";
  const next =
    room.seats.find((s) => s.alias === room.next) ??
    room.seats[room.inline.next === "guest" ? 1 : 0];
  return (
    <div className="px-1" aria-live="polite">
      {replies.map((reply) => (
        <div key={reply.id} className="mt-5 ps-11">
          <MessageSpeaker alias={reply.alias} route={reply.speaker} providers={d.providers} />
          <div data-thread-find-text="true">
            {citationSource ? (
              <AssistantCitationSource
                {...citationSource}
                messageId={participantReplyMessageId(id, {
                  id: reply.id,
                  alias: reply.alias ?? "B",
                })}
              >
                <ChatMarkdown
                  text={reply.text}
                  cwd={cwd}
                  {...(citationSource?.threadRef ? { threadRef: citationSource.threadRef } : {})}
                  lineBreaks
                />
              </AssistantCitationSource>
            ) : (
              <ChatMarkdown text={reply.text} cwd={cwd} lineBreaks />
            )}
          </div>
          {reply.output ? (
            <p className="mt-1 text-xs text-muted-foreground">
              {gt`Full output, kept for 7 days on the machine that runs this thread:`}{" "}
              <code className="select-all break-all">{reply.output}</code>
            </p>
          ) : null}
          <DiscussionReactions id={id} reply={reply} />
        </div>
      ))}
      {confirm && guest ? (
        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {room.seats.slice(1).map((s) => (
            <Speaker key={s.alias} route={s} providers={d.providers} />
          ))}
          <span>{gt`Confirm the guest accounts to share recent and future messages.`}</span>
          <Button
            size="compact"
            variant="outline"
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
      {privateRunner && (
        <div className="mt-3 flex min-h-9 items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <SpeakerIcon route={privateRunner} providers={d.providers} />
            {gt`${{ name: roomName(privateRunner.alias) }} is working on private files. You can keep chatting.`}
          </span>
          <Button
            variant="ghost"
            size="compact"
            onClick={() => void d.act({ type: "stopPrivateRun" })}
          >
            <SquareIcon />
            {gt`Stop`}
          </Button>
        </div>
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
            <span>
              {d.problem ||
                (room.reason === "Agreed" ? gt`Discussion concluded` : room.reason) ||
                (room.phase === "human" && room.messages.length === 0
                  ? gt`Guests will join on your next message.`
                  : gt`Your turn`)}
            </span>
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
          ) : room.phase === "paused" && !d.busy && !d.editing ? (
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
