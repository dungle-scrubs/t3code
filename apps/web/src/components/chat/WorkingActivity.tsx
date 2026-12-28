import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { isAtomCommandInterrupted, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentThreadShell,
  ThreadStructureVisibleTurnItem,
} from "@t3tools/client-runtime/state/shell";
import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { presentPendingBackgroundWork } from "@t3tools/client-runtime/state/thread-execution";
import { resolveThreadWaitStatus } from "@t3tools/client-runtime/state/thread-wait-status";
import {
  isBackgroundServer,
  isPullRequestWatchTask,
  pullRequestWatchTaskId,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { pullRequestWaitRowLabel } from "@t3tools/shared/pullRequestWaitStatusCopy";
import { T, msg, useMessages, useLocale } from "gt-react";
import {
  ActivityIcon,
  CalendarClockIcon,
  CircleHelpIcon,
  ClockIcon,
  GlobeIcon,
  TerminalIcon,
  UsersIcon,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useNowAfter } from "~/hooks/useDeadline";
import { useThreadActions } from "~/hooks/useThreadActions";
import { useEnvironmentScopeDenied } from "~/state/session";
import { Tooltip, TooltipTrigger, TooltipPopup } from "../ui/tooltip";
import { InlineButton } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useClientSettings } from "~/hooks/useSettings";
import { getDocumentActivity, subscribeDocumentActivity } from "~/lib/documentActivity";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useAssistantMessageText, useQuietThreadVisibleTurnItems } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { formatUpcomingTimestamp } from "~/timestampFormat";
import { formatElapsedDurationLabel } from "@t3tools/client-runtime/relative-time";
import { useThreadDiscoveredPorts } from "../../portDiscoveryState";
import { ThreadNowLine } from "./ThreadNow";

interface ActivityProps {
  readonly thread: EnvironmentThreadShell;
  readonly items: ReadonlyArray<ThreadStructureVisibleTurnItem>;
  readonly tasks: EnvironmentThreadShell["pendingBackgroundTasks"];
}

const SUMMARY_INTERVAL_MS = 15_000;
const summaries = new Map<
  string,
  { next: number; phase: string; activity: string; text: string }
>();

/**
 * One plain sentence about the current activity. A new activity keeps the last sentence of the same
 * phase until its own arrives, so the line does not fall back and forth on every tool call.
 */
function useSummary(thread: EnvironmentThreadShell, phase: string, activity: string | null) {
  const view = useOwnerWindow();
  const visible = useSyncExternalStore(
    (listener) => subscribeDocumentActivity(listener, view),
    () => getDocumentActivity(view).visible,
  );
  const { environmentId, id } = thread;
  const key = scopedThreadKey(scopeThreadRef(environmentId, id));
  const command = serverEnvironment.summarizeWorkingActivity;
  const allowed = useAtomValue(command.permissionAtom(environmentId));
  const [result, setResult] = useState(() => summaries.get(key));
  const [asking, setAsking] = useState(false);
  const request = useRef<AbortController | null>(null);
  const nextAsk = useRef(result?.next ?? 0);
  const enabled = visible && allowed && activity !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the open request when the line goes away
  useEffect(() => () => request.current?.abort(), []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks for the latest activity at most once per interval
  useEffect(() => {
    // The first request may wait for the model to load, so a newer activity waits for its answer.
    if (!enabled || asking) return;
    const cached = summaries.get(key);
    if (cached?.phase === phase && cached.activity === activity) return;
    const ask = async () => {
      const controller = new AbortController();
      request.current = controller;
      const next = (nextAsk.current = Date.now() + SUMMARY_INTERVAL_MS);
      setAsking(true);
      const response = await runAtomCommand(
        appAtomRegistry,
        command,
        { environmentId, input: { activity } },
        { signal: controller.signal, reportFailure: false },
      );
      if (controller.signal.aborted) return;
      // Without an answer this asks again after the interval.
      setAsking(false);
      if (response._tag !== "Success" || !response.value) return;
      const value = { next, phase, activity, text: response.value };
      summaries.delete(key);
      summaries.set(key, value);
      if (summaries.size > 32) summaries.delete(summaries.keys().next().value!);
      setResult(value);
    };
    const timer = view.setTimeout(ask, Math.max(0, nextAsk.current - Date.now()));
    return () => view.clearTimeout(timer);
  }, [activity, asking, command, enabled, environmentId, key, phase, view]);
  return allowed && activity !== null && result?.phase === phase ? result.text : null;
}

function SnoozeUntilRetry({ thread, until }: { thread: EnvironmentThreadShell; until: string }) {
  const { snoozeThread } = useThreadActions();
  const denied = useEnvironmentScopeDenied(thread.environmentId, AuthOrchestrationOperateScope);
  const [pending, setPending] = useState(false);
  const m = useMessages();
  const deadline = Date.parse(until);
  const now = useNowAfter(Number.isFinite(deadline) ? deadline : null);
  if (denied || !(deadline > now) || !canSnooze(thread, { now: new Date(now).toISOString() }))
    return null;

  async function snooze() {
    if (pending || deadline <= Date.now()) return;
    setPending(true);
    const result = await snoozeThread(scopeThreadRef(thread.environmentId, thread.id), until);
    setPending(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({ type: "error", title: m(msg("Failed to snooze thread")) }),
      );
    }
  }

  return (
    <InlineButton touchTarget="padded" disabled={pending} onClick={() => void snooze()}>
      <T context="verb">Snooze</T>
    </InlineButton>
  );
}

function describeActivity(
  { thread, items, tasks }: ActivityProps,
  now: number,
  m: ReturnType<typeof useMessages>,
  format: Parameters<typeof formatUpcomingTimestamp>[1],
) {
  const runtime = thread.runtime;
  const status = runtime?.status;
  const active = status === "running" && !thread.blockedOnThreadWait;
  const plain = (title: string, icon = <ActivityIcon />) => ({ title, icon, evidence: null });
  if (status === "queued") return plain(m(msg("Waiting in the queue")), <ClockIcon />);
  if (status === "preparing" || status === "starting") return plain(m(msg("Starting")));
  const waitIcon = <ClockIcon className="text-info-foreground" />;
  if (!active) {
    const retry = tasks
      .filter((task) => task.nextRetryAt)
      .sort((a, b) => Date.parse(a.nextRetryAt!) - Date.parse(b.nextRetryAt!))[0];
    if (retry?.nextRetryAt) {
      const time = formatUpcomingTimestamp(retry.nextRetryAt, format, now, undefined, m);
      return {
        ...plain(
          m(msg`Waiting until ${{ time }}`),
          <CalendarClockIcon className="text-snoozed-foreground" />,
        ),
        actions: <SnoozeUntilRetry thread={thread} until={retry.nextRetryAt} />,
      };
    }
    const watch = resolveThreadWaitStatus({
      now,
      pullRequests: thread.pullRequests?.filter((link) =>
        tasks.some((task) => task.taskId === pullRequestWatchTaskId(link)),
      ),
    });
    if (watch) {
      const link = thread.pullRequests?.find(
        (link) =>
          link.host === watch.host &&
          link.repository === watch.repository &&
          link.number === watch.number,
      );
      const subject = link?.snapshot?.title ?? watch.repository;
      const title =
        watch.reason === "checks-running" && watch.checks
          ? m(msg`Waiting for CI · Pending checks: ${{ count: watch.checks.pending }}`)
          : m(msg`Watching pull request · ${{ label: pullRequestWaitRowLabel(watch, m) }}`);
      return plain(
        `${title} · #${watch.number} ${subject}`,
        watch.stale || watch.delayed ? (
          <CircleHelpIcon className="text-warning-foreground" />
        ) : (
          waitIcon
        ),
      );
    }
    const background = presentPendingBackgroundWork(tasks, m);
    if (background) {
      const agents = tasks.some((task) => task.kind === "subagent");
      return {
        title: m(msg("Waiting")),
        icon: agents ? <UsersIcon /> : waitIcon,
        evidence: `background: ${tasks
          .filter((task) => !isPullRequestWatchTask(task))
          .slice(0, 4)
          .flatMap((task) => [task.kind, task.description?.slice(0, 140)])
          .filter(Boolean)
          .join(" ")}`,
      };
    }
    if (thread.remoteWorking) return plain(m(msg("Running a subagent")), <UsersIcon />);
    if (thread.blockedOnThreadWait) return plain(m(msg("Waiting for a T3 thread")), waitIcon);
    if (status === "waiting") return plain(m(msg("Waiting")), waitIcon);
    if (!runtime || status !== "idle") return null;
    const age = formatElapsedDurationLabel(runtime?.updatedAt ?? thread.updatedAt, now, m);
    return plain(
      m(msg`Waiting for an activity update · ${{ age }}`),
      <CircleHelpIcon className="text-warning-foreground" />,
    );
  }
  const recent = items.slice(-24).filter(({ item }) => item.runId === runtime?.activeRunId);
  const item = recent.findLast(
    ({ item }) =>
      item.type !== "todo_list" &&
      item.type !== "assistant_message" &&
      item.type !== "reasoning" &&
      (item.status === "running" || item.status === "waiting"),
  )?.item;
  if (!item) {
    const plan = recent.findLast(({ item }) => item.type === "todo_list")?.item;
    const step =
      plan?.type === "todo_list"
        ? plan.steps.find((step) => step.status === "running")?.text.trim()
        : undefined;
    return {
      title: step ? m(msg`Working on “${{ step }}”`) : m(msg("Working")),
      icon: <ActivityIcon />,
      evidence: step ? "Current plan step: " + step : "Active run",
    };
  }
  const label =
    item.type === "command_execution"
      ? item.description
      : item.type === "file_change"
        ? item.fileName.split("/").at(-1)
        : item.type === "dynamic_tool"
          ? item.toolName
          : item.title;
  const detail = label?.trim();
  return {
    // The timeline already names the exact command or file, so this line never repeats it.
    title: item.status === "waiting" ? m(msg("Waiting")) : m(msg("Working")),
    icon:
      item.status === "waiting" ? (
        waitIcon
      ) : item.type === "command_execution" ? (
        <TerminalIcon />
      ) : item.type === "subagent" ? (
        <UsersIcon />
      ) : (
        <ActivityIcon />
      ),
    evidence: `${item.status} ${item.type}: ${detail?.slice(0, 280) ?? ""}`,
  };
}

export function WorkingActivity({
  onWorkingShelf,
  ...props
}: Omit<ActivityProps, "items"> & { readonly onWorkingShelf: boolean }) {
  const servers = useThreadDiscoveredPorts({
    environmentId: props.thread.environmentId,
    threadId: props.thread.id,
  });
  if (!onWorkingShelf && !servers.length) return null;
  const first = servers[0];
  return (
    // The negative margin takes back the space the timeline and composer leave between them, so this
    // line sits under the timeline's own status lines instead of below an empty band.
    <div className="-mt-4.5 flex items-center gap-2 bg-background pt-1 sm:-mt-6">
      {onWorkingShelf ? <ActivitySummary {...props} /> : null}
      {first ? (
        <Tooltip>
          <TooltipTrigger
            render={<span data-testid="composer-server-port" />}
            className="ms-auto flex shrink-0 items-center gap-1.5 px-1 pb-2 text-xs text-muted-foreground tabular-nums"
          >
            <GlobeIcon aria-hidden className="size-3.5 shrink-0" />
            <span>localhost:{first.port}</span>
            {servers.length > 1 ? (
              <span className="text-muted-foreground/60 light:text-muted-foreground/80">
                +{servers.length - 1}
              </span>
            ) : null}
          </TooltipTrigger>
          <TooltipPopup>
            {servers.map((s) => (
              <div key={s.url}>{s.url}</div>
            ))}
          </TooltipPopup>
        </Tooltip>
      ) : null}
    </div>
  );
}

// Reading the rows here keeps ChatView from rendering for every tool update.
function ActivitySummary({ thread, tasks: allTasks }: Omit<ActivityProps, "items">) {
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const items = useQuietThreadVisibleTurnItems(threadRef);
  const props = { thread, items, tasks: allTasks };
  const m = useMessages();
  const locale = useLocale();
  const minute = useNowMinute();
  const format = useClientSettings((settings) => settings.timestampFormat);
  const tasks = props.tasks.filter((task) => !isBackgroundServer(task));
  const details = describeActivity({ ...props, tasks }, Date.parse(`${minute}:00.000Z`), m, format);
  const evidence = details?.evidence;
  const lastUpdate = items
    .slice(-24)
    .findLast(
      ({ item }) =>
        item.type === "assistant_message" &&
        !item.streaming &&
        item.phase === "commentary" &&
        item.runId === thread.latestRun?.runId,
    )?.item;
  const update = useAssistantMessageText(
    scopeThreadRef(thread.environmentId, thread.id),
    lastUpdate?.id,
  );
  const summary = useSummary(
    props.thread,
    `${thread.latestRun?.runId}:${thread.blockedOnThreadWait ? "blocked" : thread.runtime?.status}`,
    evidence && (evidence !== "Active run" || update) && locale.startsWith("en")
      ? JSON.stringify({
          topic: props.thread.title.slice(0, 120),
          previousUpdate: update?.slice(-320),
          activity: evidence.slice(0, 560),
        }).slice(0, 1200)
      : null,
  );
  if (!details) return null;
  return (
    <div data-working-activity="" className="min-w-0 flex-1">
      <ThreadNowLine
        item={{
          id: "working-activity",
          icon: details.icon,
          title: summary ?? details.title,
          actions: "actions" in details ? details.actions : null,
        }}
      />
    </div>
  );
}
