import { ChatHeader } from "./ChatHeader";
import { useState } from "react";
import { RunId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import "../../index.css";
import {
  ThreadDiscussion,
  DiscussionAuthor,
  DiscussionReactions,
  DiscussionReplies,
  DiscussionPicker,
} from "./ThreadDiscussion";
import type { ConversationRoom as Room, RoomRoute } from "@t3tools/contracts/conversationRoom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { createModelCapabilities } from "@t3tools/shared/model";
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

it("updates one named reaction under the message being discussed", async () => {
  const primary = { instanceId: "pi", model: "first" };
  const guest = { instanceId: "pi", model: "second" };
  const room = inlineRoom(primary, guest, "anchor");
  const ui = (responding: boolean, done = false) => (
    <ThreadDiscussion
      value={{
        responding,
        updateFavorites: vi.fn(),
        room: {
          ...room,
          phase: done ? "paused" : "answer",
          next: "A",
          messages: [{ author: "B", text: "Keep existing bookings?", lead: false }],
          inline: {
            ...room.inline,
            reactions: done
              ? [
                  {
                    speaker: primary,
                    alias: "A",
                    action: "DISAGREE",
                    anchor: "anchor",
                    replyId: 1,
                  },
                  { speaker: guest, alias: "B", action: "AGREE", anchor: "anchor", replyId: null },
                  { speaker: guest, alias: "B", action: "SPEAK", anchor: "anchor", replyId: 1 },
                  {
                    speaker: { instanceId: "codex", model: "third" },
                    alias: "C",
                    action: "LIMITED",
                    until: "2099-12-27T06:00:00Z",
                    anchor: "anchor",
                    replyId: null,
                  },
                ]
              : [],
          },
        },
        editing: false,
        busy: false,
        primary,
        anchor: "anchor",
        act: vi.fn(),
        providers: [],
        accounts: [],
        replay: false,
        open: false,
        setOpen: vi.fn(),
        problem: "",
      }}
    >
      <div className="relative px-1 has-[[data-discussion-author]]:ps-12">
        <DiscussionAuthor id="anchor" />
        <p>Block off Friday.</p>
        <div className="flex flex-wrap items-center gap-x-2">
          <DiscussionReactions id="anchor" />
          <span className="mt-1.5 h-6 opacity-0">Actions</span>
        </div>
      </div>
      <DiscussionReplies id="anchor" />
    </ThreadDiscussion>
  );
  await using screen = await render(ui(false));
  const reaction = page.getByRole("img", { name: /^Alex ·/ });
  await expect.element(reaction).toHaveTextContent("👀");
  await screen.rerender(ui(true));
  await expect.element(reaction).toHaveTextContent("🤔");
  await screen.rerender(ui(false, true));
  await expect.element(reaction).toHaveTextContent("👎");
  await expect.element(page.getByText(/Riley · Usage limit until .*2099/)).toBeVisible();
  const sam = page.getByRole("img", { name: /^Sam ·/ });
  const body = page.getByText("Block off Friday.").element().getBoundingClientRect();
  const chip = sam.elements()[0]!.getBoundingClientRect();
  expect(chip.left).toBeCloseTo(body.left, 0);
  expect(chip.top - body.bottom).toBeLessThan(12);
  expect(sam.elements()).toHaveLength(1);
  expect(reaction.elements()).toHaveLength(1);
  expect(reaction.element().parentElement?.previousElementSibling?.textContent).toBe(
    "Keep existing bookings?",
  );
});

it("leaves the composer mounted, yields on typing and keeps the exchange after removal", async () => {
  const primary = { instanceId: "pi", model: "openai-codex/gpt-6.3-astra" };
  const guest = { instanceId: "pi", model: "zai/glm-5.3" };
  const act = vi.fn(async () => true);
  const mention = vi.fn();
  const room = inlineRoom(primary, guest, "first");
  const ui = (phase: Room["phase"], editing = false, anchor = "first") => (
    <ThreadDiscussion
      value={{
        updateFavorites: vi.fn(),
        mention,
        room: {
          ...room,
          phase,
          inline: phase === "human" ? { ...room.inline, replies: [] } : room.inline,
        },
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
  await using screen = await render(ui("human"));
  await expect.element(screen.getByText("Guests will join on your next message.")).toBeVisible();
  expect(screen.getByText("Let them keep talking").elements()).toHaveLength(0);
  await screen.rerender(ui("paused"));
  await expect.element(screen.getByText("Keep existing bookings?")).toBeVisible();
  const group = screen.getByRole("button", { name: /Group.*GLM/i });
  await expect.element(group).toBeVisible();
  expect(group.element().textContent).not.toMatch(/Astra/i);
  await screen.getByRole("button", { name: "Sam", exact: true }).click();
  expect(mention).toHaveBeenCalledWith("Sam");
  expect(act).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Let them keep talking" }).click();
  expect(act).toHaveBeenCalledWith({ type: "continueDiscussion", anchor: "first" });
  const draft = screen.getByRole("textbox");
  await draft.fill("Only Fridays");
  await screen.rerender(ui("answer", true));
  expect(act).toHaveBeenLastCalledWith({ type: "interruptDiscussion" });
  await screen.rerender(ui("paused", false, "second"));
  await screen.rerender(ui("paused", false, "second"));
  expect(act.mock.calls).toHaveLength(2);
  expect(act).toHaveBeenLastCalledWith({ type: "interruptDiscussion" });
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
    const providers: import("@t3tools/contracts/server").ServerProvider[] = [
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
    const switched = { ...trio, seats: [seat, ...trio.seats.filter((s) => s !== seat)] };
    const updateFavorites = vi.fn();
    function Header({
      joined,
      pending,
      promoted,
      expired = false,
      full,
      favorite,
    }: {
      pending?: "stopped" | "running" | "draft";
      promoted?: boolean;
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
            room: promoted ? switched : full ? trio : joined ? room : null,
            needsConfirmation: expired,
            editing: pending === "draft",
            busy: pending === "running",
            primary,
            anchor: pending ? null : "answer",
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
              originTitle={null}
              originDescription={null}
              onOpenOrigin={() => {}}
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
    await save.click();
    expect(updateFavorites).toHaveBeenCalledExactlyOnceWith([[guest, ...extras]]);
    // A roster update can reach the client before the thread projection.
    await screen.rerender(<Header promoted />);
    const leadRow = page.getByText("Thread model", { exact: true }).element().parentElement;
    expect(leadRow?.textContent).toContain("Sam");
    expect(leadRow?.textContent).toContain("GLM");
    await expect.element(page.getByRole("button", { name: /Remove Astra/ })).toBeVisible();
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
    for (const pending of ["stopped", "running", "draft"] as const) {
      await screen.rerender(<Header pending={pending} />);
      await invite.click();
      await search.fill("GLM");
      await option.click();
      expect(act).toHaveBeenLastCalledWith({
        type: "joinThread",
        primary,
        guest: { instanceId, model: "zai/glm-5.3" },
        anchor: null,
      });
    }
  },
);

it("chooses a guest's thinking level before inviting and keeps it through renewal and favorites", async () => {
  await page.viewport(390, 740);
  const instanceId = ProviderInstanceId.make("pi");
  const primary = { instanceId, model: "openai-codex/gpt-6.3-astra" };
  const glm = { instanceId, model: "zai/glm-5.3" };
  const qwen = { instanceId, model: "qwen/qwen4-max" };
  const thinking = (choices: ReadonlyArray<[string, string]>, currentValue: string) =>
    createModelCapabilities({
      optionDescriptors: [
        {
          id: "thinking",
          label: "Thinking",
          type: "select",
          role: "reasoning",
          currentValue,
          options: choices.map(([id, label]) => ({ id, label })),
        },
      ],
    });
  const providers: import("@t3tools/contracts/server").ServerProvider[] = [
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
      models: [
        {
          slug: primary.model,
          name: "Astra",
          isCustom: false,
          capabilities: null,
          supportsTextGeneration: true,
        },
        {
          slug: glm.model,
          name: "GLM-5.3",
          isCustom: false,
          capabilities: thinking(
            [
              ["low", "Low"],
              ["medium", "Medium"],
              ["high", "High"],
            ],
            "medium",
          ),
          supportsTextGeneration: true,
        },
        {
          slug: qwen.model,
          name: "Qwen4 Max",
          isCustom: false,
          capabilities: thinking(
            [
              ["fast", "Fast"],
              ["deep", "Deep"],
            ],
            "fast",
          ),
          supportsTextGeneration: true,
        },
      ],
    },
  ];
  const entries = deriveProviderInstanceEntries(providers);
  const act = vi.fn(async () => true);
  const updateFavorites = vi.fn();
  const high = [{ id: "thinking", value: "high" }];
  const deep = [{ id: "thinking", value: "deep" }];
  const room = inlineRoom(primary, { ...glm, options: high }, "answer");
  function Header({
    joined,
    expired = false,
    favorite = false,
  }: {
    joined?: boolean;
    expired?: boolean;
    favorite?: boolean;
  }) {
    const [open, setOpen] = useState(false);
    return (
      <ThreadDiscussion
        value={{
          updateFavorites,
          room: joined ? room : null,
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
        <div className="flex">
          <DiscussionPicker
            environmentId={null}
            entries={entries}
            settings={{
              ...DEFAULT_UNIFIED_SETTINGS,
              ...(favorite ? { favoriteDiscussionGroups: [[{ ...glm, options: high }]] } : {}),
            }}
          />
        </div>
      </ThreadDiscussion>
    );
  }
  await using screen = await render(<Header />);
  const invite = screen.getByRole("button", { name: "Invite a model" });
  const search = page.getByPlaceholder("Search models...");
  await invite.click();
  await expect.element(search).toBeVisible();
  await expect.element(page.getByText("Pick a model to choose its thinking level.")).toBeVisible();
  await search.fill("GLM");
  await page.getByRole("option", { name: /GLM-5\.3/ }).click();
  expect(act).not.toHaveBeenCalled();
  const levels = page.getByRole("radiogroup", { name: "Thinking" });
  await expect
    .element(levels.getByRole("radio", { name: "Medium" }))
    .toHaveAttribute("aria-checked", "true");
  await page.getByRole("radio", { name: "Low" }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();
  // Canceling resets the draft: the next pick starts from the model's default level again.
  await invite.click();
  await expect.element(page.getByText("Pick a model to choose its thinking level.")).toBeVisible();
  await search.fill("GLM");
  await page.getByRole("option", { name: /GLM-5\.3/ }).click();
  await expect
    .element(page.getByRole("radio", { name: "Medium" }))
    .toHaveAttribute("aria-checked", "true");
  await page.getByRole("button", { name: "Invite" }).click();
  expect(act).toHaveBeenCalledExactlyOnceWith({
    type: "joinThread",
    primary,
    guest: { ...glm, options: [{ id: "thinking", value: "medium" }] },
    anchor: "answer",
  });
  act.mockClear();
  await expect.element(search).not.toBeInTheDocument();
  await invite.click();
  await search.fill("GLM");
  await page.getByRole("option", { name: /GLM-5\.3/ }).click();
  const highLevel = page.getByRole("radio", { name: "High" });
  await highLevel.click();
  expect(highLevel.element().getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
  await page.getByRole("button", { name: "Invite" }).click();
  expect(act).toHaveBeenCalledExactlyOnceWith({
    type: "joinThread",
    primary,
    guest: { ...glm, options: high },
    anchor: "answer",
  });
  await expect.element(search).not.toBeInTheDocument();
  // The guest menu names the chosen level, and saving the group keeps it.
  await screen.rerender(<Header joined />);
  await screen.getByRole("button", { name: /Group.*GLM/i }).click();
  await expect.element(page.getByText("High", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Save group" }).click();
  expect(updateFavorites).toHaveBeenCalledExactlyOnceWith([[{ ...glm, options: high }]]);
  await userEvent.keyboard("{Escape}");
  // A saved group joins again with its level.
  await screen.rerender(<Header favorite />);
  await invite.click();
  const saved = page.getByRole("button", { name: /^GLM-5\.3 · High$/ });
  await expect.element(saved).toBeVisible();
  await saved.click();
  expect(act).toHaveBeenLastCalledWith({
    type: "joinThread",
    primary,
    guest: { ...glm, options: high },
    additionalGuests: [],
    anchor: "answer",
  });
  // Renewal confirmation carries the pending model's level and the seated guests' levels.
  await screen.rerender(<Header joined expired />);
  const beforeRenewal = act.mock.calls.length;
  for (const choice of ["Cancel", "Resume and add guest"]) {
    await invite.click();
    await search.fill("Qwen");
    await page.getByRole("option", { name: /Qwen4 Max/ }).click();
    expect(act).toHaveBeenCalledTimes(beforeRenewal);
    await page.getByRole("radio", { name: "Deep" }).click();
    await page.getByRole("button", { name: "Invite" }).click();
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog.getByText("High", { exact: true })).toBeVisible();
    await expect.element(dialog.getByText("Deep", { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: choice }).click();
    await expect.element(dialog).not.toBeInTheDocument();
  }
  expect(act).toHaveBeenLastCalledWith({
    type: "joinThread",
    primary,
    guest: { ...glm, options: high },
    additionalGuests: [{ ...qwen, options: deep }],
    anchor: "answer",
  });
});

it("shows which guest is local, lets the user change that and keeps a private run visible", async () => {
  const primary = { instanceId: "claude", model: "lead" };
  const guest = { instanceId: "pi", model: "omlx/local" };
  const act = vi.fn(async () => true);
  const base = inlineRoom(primary, guest, "anchor");
  const ui = (room: Room, open: boolean) => (
    <ThreadDiscussion
      value={{
        updateFavorites: vi.fn(),
        room,
        localCandidates: ["B"],
        editing: false,
        busy: false,
        primary,
        anchor: "anchor",
        act,
        providers: [],
        accounts: [],
        replay: false,
        open,
        setOpen: vi.fn(),
        problem: "",
      }}
    >
      <DiscussionPicker environmentId={null} entries={[]} settings={DEFAULT_UNIFIED_SETTINGS} />
      <DiscussionReplies id="anchor" />
    </ThreadDiscussion>
  );
  await using screen = await render(ui(base, true));
  await page.getByRole("button", { name: "Allow private work" }).click();
  expect(act).toHaveBeenLastCalledWith({ type: "setLocal", participant: guest, local: true });

  await screen.rerender(ui({ ...base, local: ["B"], privateRun: { id: "1", alias: "B" } }, true));
  await page.getByRole("button", { name: "Remove local access" }).click();
  expect(act).toHaveBeenLastCalledWith({ type: "setLocal", participant: guest, local: false });

  await screen.rerender(ui({ ...base, local: ["B"], privateRun: { id: "1", alias: "B" } }, false));
  await expect.element(page.getByText(/Sam is working on private files/)).toBeVisible();
  await expect.element(page.getByText("Local", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Stop" }).click();
  expect(act).toHaveBeenLastCalledWith({ type: "stopPrivateRun" });

  const [reply] = base.inline.replies;
  await screen.rerender(
    ui(
      {
        ...base,
        local: ["B"],
        inline: { ...base.inline, replies: [{ ...reply!, output: "/runs/ab/output.txt" }] },
      },
      false,
    ),
  );
  await expect.element(page.getByText("/runs/ab/output.txt")).toBeVisible();
  await expect.element(page.getByText(/working on private files/)).not.toBeInTheDocument();
});

it("keeps each provider's own logo color, whichever seat the participant has", async () => {
  const seats = ["codex", "pi", "claudeAgent"].map((instanceId, i) => ({
    instanceId,
    model: instanceId + "-model",
    alias: "ABC"[i]!,
  }));
  const [primary, guest, claude] = seats;
  const room = inlineRoom(primary!, guest!, "anchor");
  await using _screen = await render(
    <ThreadDiscussion
      value={{
        updateFavorites: vi.fn(),
        room: {
          ...room,
          seats,
          inline: {
            ...room.inline,
            replies: [{ ...room.inline.replies[0]!, speaker: claude!, alias: "C" }],
          },
        },
        editing: false,
        busy: false,
        primary: primary!,
        anchor: null,
        act: vi.fn(),
        providers: seats.map(({ instanceId }) => ({
          instanceId: ProviderInstanceId.make(instanceId),
          driver: ProviderDriverKind.make(instanceId),
          enabled: true,
          installed: true,
          version: null,
          status: "ready" as const,
          auth: { status: "authenticated" as const },
          checkedAt: "2026-12-23T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
        })),
        accounts: [],
        replay: false,
        open: false,
        setOpen: vi.fn(),
        problem: "",
      }}
    >
      <DiscussionReplies id="anchor" />
    </ThreadDiscussion>,
  );
  await expect.element(page.getByText("Riley")).toBeVisible();
  const logo = document.querySelector("[data-discussion-author] svg")!;
  expect(getComputedStyle(logo).fill).toBe("rgb(217, 119, 87)");
});
