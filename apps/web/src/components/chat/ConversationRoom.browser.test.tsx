import { ChatHeader } from "./ChatHeader";
import { useState } from "react";
import { RunId, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import "../../index.css";
import {
  ThreadDiscussion,
  DiscussionAuthor,
  DiscussionReplies,
  DiscussionPicker,
} from "./ThreadDiscussion";
import {
  EnvironmentId,
  ThreadId,
  type ConversationRoom as Room,
  type RoomRoute,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";

const inlineRoom = (
  primary: RoomRoute,
  guest: RoomRoute,
  anchor: string,
  passed = false,
): Room => ({
  version: 1,
  phase: "paused",
  reason: passed ? "Passed" : "",
  next: "",
  messages: [],
  seats: [primary, guest].map((item, i) => ({ ...item, alias: i ? "B" : "A" })),
  inline: {
    anchor,
    run: "run",
    ordinal: 1,
    next: "guest",
    replies: passed
      ? []
      : [{ id: 1, anchor, speaker: guest, primary, text: "Keep existing bookings?" }],
  },
});

it("leaves the composer mounted, yields on typing and keeps the exchange after removal", async () => {
  const primary = { instanceId: "pi", model: "openai-codex/gpt-6.3-astra" };
  const guest = { instanceId: "pi", model: "zai/glm-5.3" };
  const act = vi.fn(async () => true);
  const room = inlineRoom(primary, guest, "first");
  const ui = (phase: Room["phase"], editing = false, anchor = "first") => (
    <ThreadDiscussion
      value={{
        updateFavorites: vi.fn(),
        room: { ...room, phase },
        editing,
        busy: false,
        primary,
        anchor,
        act,
        providers: [],
        accounts: [],
        replay: false,
        open: false,
        setOpen: vi.fn(),
        problem: anchor === "second" ? "Could not share this exchange." : "",
      }}
    >
      <DiscussionAuthor id="first" />
      <DiscussionReplies id="first" />
      <DiscussionReplies id="second" />
      <textarea aria-label="Draft" />
      <DiscussionPicker environmentId={null} entries={[]} settings={DEFAULT_UNIFIED_SETTINGS} />
    </ThreadDiscussion>
  );
  await using screen = await render(ui("paused"));
  await expect.element(screen.getByText("Keep existing bookings?")).toBeVisible();
  const group = screen.getByRole("button", { name: /Group.*GLM/i });
  await expect.element(group).toBeVisible();
  expect(group.element().textContent).not.toMatch(/Astra/i);
  await screen.getByRole("button", { name: "Let them keep talking" }).click();
  expect(act).toHaveBeenCalledWith({ type: "continueDiscussion", anchor: "first" });
  const draft = screen.getByRole("textbox");
  await draft.fill("Only Fridays");
  await screen.rerender(ui("answer", true));
  expect(act).toHaveBeenLastCalledWith({ type: "interruptDiscussion" });
  await screen.rerender(ui("paused", false, "second"));
  await screen.rerender(ui("paused", false, "second"));
  expect(act.mock.calls).toHaveLength(3);
  expect(act).toHaveBeenLastCalledWith({ type: "respond", anchor: "second" });
  await expect.element(screen.getByText("Could not share this exchange.")).toBeVisible();
  await screen.rerender(ui("ended"));
  await expect.element(draft).toHaveValue("Only Fridays");
  await expect.element(screen.getByText("Keep existing bookings?")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Invite a model" })).toBeVisible();
});

it.each([390, 1440, 1920])(
  "selects a guest from the thread header at %i px without switching models",
  async (width) => {
    const instanceId = ProviderInstanceId.make("pi");
    const primary = { instanceId, model: "openai-codex/gpt-6.3-astra" };
    const providers: import("@t3tools/contracts").ServerProvider[] = [
      {
        instanceId,
        driver: ProviderDriverKind.make("pi"),
        enabled: true,
        installed: true,
        version: "1.8.0",
        status: "ready" as const,
        auth: { status: "authenticated" as const },
        checkedAt: "2026-01-01T00:00:00.000Z",
        skills: [],
        slashCommands: [],
        models: (
          [
            [primary.model, "Astra"],
            ["zai/glm-5.3", "GLM-5.3"],
            ["minimax/MiniMax-M4", "MiniMax M4"],
            ["opencode-go/deepseek-flash", "DeepSeek Flash"],
            ["other/service-model", "Extra model"],
            ["other/hidden", "Hidden model"],
            ["unsupported", "Unavailable model"],
          ] as const
        ).map(([slug, name]) => ({
          slug,
          name,
          isCustom: false,
          capabilities: null,
          supportsTextGeneration: slug !== "unsupported",
        })),
      },
    ];
    const sample = providers[0];
    if (!sample) throw new Error("Missing provider");
    const configured = ["codex", "claudeAgent", "antigravity", "cursor"].map((driver) => ({
      ...sample,
      driver: ProviderDriverKind.make(driver),
      instanceId: ProviderInstanceId.make(driver + "_work"),
      models: [
        {
          slug: driver + "-sample",
          name: driver + " sample",
          isCustom: false,
          capabilities: null,
          supportsTextGeneration: true,
        },
      ],
    }));
    providers.push(...configured);
    const entries = deriveProviderInstanceEntries(providers);
    const act = vi.fn(async () => true);
    const guest = { instanceId, model: "zai/glm-5.3" };
    const room = inlineRoom(primary, guest, "answer", true);
    const extras = [
      { instanceId, model: "minimax/MiniMax-M4" },
      { instanceId, model: "opencode-go/deepseek-flash" },
    ];
    const seat = room.seats[1];
    if (!seat) throw new Error("Missing guest");
    const trio = {
      ...room,
      seats: [
        ...room.seats,
        ...extras.map((route, i) => ({ ...seat, ...route, alias: i ? "D" : "C" })),
      ],
    };
    const updateFavorites = vi.fn();
    function Header({
      joined,
      expired = false,
      full,
      favorite,
    }: {
      joined?: boolean;
      expired?: boolean;
      full?: boolean;
      favorite?: boolean;
    }) {
      const [open, setOpen] = useState(false);
      return (
        <ThreadDiscussion
          value={{
            updateFavorites,
            room: full ? trio : joined ? room : null,
            needsConfirmation: expired,
            editing: false,
            busy: false,
            primary,
            anchor: "answer",
            act,
            providers,
            accounts: providers.map((p) => p.instanceId),
            replay: false,
            open,
            setOpen,
            problem: "",
          }}
        >
          <header className="flex">
            <ChatHeader
              activeThreadEnvironmentId={EnvironmentId.make("test")}
              activeThreadId={ThreadId.make("thread")}
              activeThreadTitle="Blocking time off across schedules"
              isServerThread
              activeProject={null}
              parentThreadLink={null}
              onOpenThread={() => {}}
              rightPanelOpen={false}
              discussion={
                <DiscussionPicker
                  environmentId={null}
                  entries={entries}
                  settings={{
                    ...DEFAULT_UNIFIED_SETTINGS,
                    providerModelPreferences: {
                      [instanceId]: { hiddenModels: ["other/hidden"], modelOrder: [] },
                    },
                    favoriteDiscussionGroups: favorite ? [[guest, ...extras]] : [],
                  }}
                />
              }
            />
          </header>
          <div className="relative min-w-0 px-1 py-0.5 has-[[data-discussion-author]]:ps-12">
            <DiscussionAuthor
              id="new"
              runId="r"
              runs={[
                {
                  id: RunId.make("r"),
                  ordinal: 2,
                  providerInstanceId: instanceId,
                  modelSelection: primary,
                },
              ]}
            />
            <p>Block Friday on your calendar.</p>
          </div>
          <DiscussionReplies id="answer" />
        </ThreadDiscussion>
      );
    }
    await page.viewport(width, 740);
    await using screen = await render(<Header />);
    const invite = screen.getByRole("button", { name: "Invite a model" });
    const before = invite.element().getBoundingClientRect();
    await invite.click();
    const search = page.getByPlaceholder("Search models...");
    await expect.element(search).toBeVisible();
    expect(
      page.getByRole("option", { name: /Unavailable model|Hidden model|Astra/ }).elements(),
    ).toHaveLength(0);
    await expect.element(page.getByRole("option", { name: /Extra model/ })).toBeVisible();
    await search.fill("GLM");
    const option = page.getByRole("option", { name: /GLM-5.3/ });
    await expect.element(option).toBeVisible();
    expect(option.element().getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
    await option.click();
    expect(act).toHaveBeenCalledExactlyOnceWith({
      type: "joinThread",
      primary,
      guest: { instanceId, model: "zai/glm-5.3" },
      anchor: "answer",
    });
    await expect.element(search).not.toBeInTheDocument();
    expect(
      Math.abs(invite.element().getBoundingClientRect().left - before.left),
    ).toBeLessThanOrEqual(1);
    act.mockResolvedValueOnce(false);
    await invite.click();
    await search.fill("GLM");
    await option.click();
    expect(act).toHaveBeenCalledTimes(2);
    await expect.element(search).not.toBeInTheDocument();
    await screen.rerender(<Header joined />);
    const group = screen.getByRole("button", { name: /Group.*GLM/i });
    await expect.element(group).toBeVisible();
    await expect.element(screen.getByText(/passed this turn/)).toBeVisible();
    const author = screen.getByText("Astra", { exact: true });
    expect(author.element().parentElement?.querySelector("svg")).toBeTruthy();
    expect(group.element().querySelectorAll("svg").length).toBeGreaterThanOrEqual(3);
    const colors = Array.from(group.element().querySelectorAll("svg")).map(
      (icon) => getComputedStyle(icon).fill,
    );
    expect(colors[0]).not.toEqual(colors[1]);
    const left = group.element().getBoundingClientRect().left;
    await group.click();
    await expect.element(page.getByText("Thread model", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Guest", { exact: true })).toBeVisible();
    await expect.element(page.getByText("You", { exact: true })).toBeVisible();
    expect(Math.abs(group.element().getBoundingClientRect().left - left)).toBeLessThanOrEqual(1);
    await page.getByRole("button", { name: /Remove GLM/ }).click();
    expect(act).toHaveBeenLastCalledWith({ type: "leaveThread" });
    await screen.rerender(<Header joined expired />);
    expect(invite.elements()).toHaveLength(1);
    const beforeRenewal = act.mock.calls.length;
    for (const choice of ["Cancel", "Resume and add guest"]) {
      await invite.click();
      await search.fill("MiniMax");
      await page.getByRole("option", { name: /MiniMax M4/ }).click();
      const dialog = page.getByRole("alertdialog");
      await expect.element(dialog.getByText("GLM-5.3", { exact: true })).toBeVisible();
      await expect.element(dialog.getByText("MiniMax M4", { exact: true })).toBeVisible();
      expect(act).toHaveBeenCalledTimes(beforeRenewal);
      await dialog.getByRole("button", { name: choice }).click();
      await expect.element(dialog).not.toBeInTheDocument();
    }
    expect(act).toHaveBeenLastCalledWith({
      type: "joinThread",
      primary,
      guest,
      additionalGuests: [extras[0]],
      anchor: "answer",
    });
    await screen.getByRole("button", { name: /Invite GLM.*again/ }).click();
    expect(act).toHaveBeenLastCalledWith({ type: "joinThread", primary, guest, anchor: "answer" });
    await screen.rerender(<Header joined />);
    await invite.click();
    await search.fill("MiniMax");
    await page.getByRole("option", { name: /MiniMax M4/ }).click();
    expect(act).toHaveBeenLastCalledWith({
      type: "joinThread",
      primary,
      guest: extras[0],
      anchor: "answer",
    });
    await screen.rerender(<Header full />);
    await expect.element(invite).not.toBeInTheDocument();
    const all = screen.getByRole("button", { name: /Group.*DeepSeek/ });
    await all.click();
    const save = page.getByRole("button", { name: "Save group" });
    await expect.element(save).toBeVisible();
    expect(
      new Set(
        Array.from(all.element().querySelectorAll("svg"))
          .slice(0, 4)
          .map((icon) => getComputedStyle(icon).fill),
      ).size,
    ).toBe(4);
    await save.click();
    expect(updateFavorites).toHaveBeenCalledExactlyOnceWith([[guest, ...extras]]);
    await page.getByRole("button", { name: /Remove MiniMax/ }).click();
    expect(act).toHaveBeenLastCalledWith({ type: "leaveThread", guest: extras[0] });
    await screen.rerender(<Header favorite />);
    await invite.click();
    const saved = page.getByRole("button", { name: /^GLM.*MiniMax.*DeepSeek/ });
    await expect.element(saved).toBeVisible();
    await page.getByRole("button", { name: /Remove .* from favorites/ }).click();
    expect(updateFavorites).toHaveBeenLastCalledWith([]);
    await saved.click();
    expect(act).toHaveBeenLastCalledWith({
      type: "joinThread",
      primary,
      guest,
      additionalGuests: extras,
      anchor: "answer",
    });
    await screen.rerender(<Header />);
    for (const provider of configured) {
      await invite.click();
      await search.fill(provider.driver + " sample");
      await page
        .getByRole("option", { name: new RegExp(provider.driver + " sample", "i") })
        .click();
      expect(act).toHaveBeenLastCalledWith({
        type: "joinThread",
        primary,
        guest: { instanceId: provider.instanceId, model: provider.driver + "-sample" },
        anchor: "answer",
      });
    }
  },
);
