import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as PreviewManager from "./Manager.ts";
import * as PreviewSessionStore from "./PreviewSessionStore.ts";

const threadId = ThreadId.make("thread-restore");

const managerOn = (baseDir: string) =>
  PreviewManager.layer.pipe(
    Layer.provide(PreviewSessionStore.layer),
    Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(NodeServices.layer),
  );

const inManager = <A, E>(
  baseDir: string,
  use: (manager: PreviewManager.PreviewManager["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      return yield* use(yield* PreviewManager.PreviewManager);
    }).pipe(Effect.provide(managerOn(baseDir))),
  );

it.layer(NodeServices.layer)("PreviewSessionStore", (it) => {
  it.effect("reopens the user's tabs where they were after a restart", () =>
    Effect.gen(function* () {
      const baseDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();

      const before = yield* inManager(baseDir, (manager) =>
        Effect.gen(function* () {
          const desktop = yield* manager.open({
            threadId,
            url: "localhost:5173",
            runtime: "desktop",
            zoomFactor: 1.5,
          });
          yield* manager.reportStatus({
            threadId,
            tabId: desktop.tabId,
            navStatus: { _tag: "Success", url: "http://localhost:5173/docs", title: "Docs" },
            canGoBack: true,
            canGoForward: false,
          });
          const server = yield* manager.open({ threadId, url: "example.com", runtime: "server" });
          const closed = yield* manager.open({ threadId, url: "example.org" });
          yield* manager.close({ threadId, tabId: closed.tabId });
          yield* manager.open({ threadId, url: "example.edu", profileId: "incognito" });
          const agentTab = yield* manager.open({
            threadId,
            url: "example.net",
            runtime: "server",
            automationOwner: "agent-session",
          });
          return { desktop, server, agentTab };
        }),
      );

      const { sessions } = yield* inManager(baseDir, (manager) => manager.list({ threadId }));

      expect(sessions.map((session) => session.tabId).toSorted()).toEqual(
        [before.desktop.tabId, before.server.tabId].toSorted(),
      );
      const desktop = sessions.find((session) => session.tabId === before.desktop.tabId);
      expect(desktop).toMatchObject({
        runtime: "desktop",
        zoomFactor: 1.5,
        navStatus: { _tag: "Loading", url: "http://localhost:5173/docs", title: "Docs" },
        canGoBack: false,
      });
      expect(sessions.find((session) => session.tabId === before.server.tabId)?.runtime).toBe(
        "server",
      );
    }),
  );

  it.effect("keeps the readable tabs when one saved tab is invalid", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      const opened = yield* inManager(baseDir, (manager) =>
        manager.open({ threadId, url: "example.com" }),
      );
      const stateDir = yield* Effect.gen(function* () {
        return (yield* ServerConfig.ServerConfig).stateDir;
      }).pipe(Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)));
      const file = `${stateDir}/preview-sessions.json`;
      const saved = JSON.parse(yield* fs.readFileString(file));
      saved.sessions.push({ ...saved.sessions[0], tabId: "tab_bad", navStatus: { _tag: "?" } });
      yield* fs.writeFileString(file, JSON.stringify(saved));

      const { sessions } = yield* inManager(baseDir, (manager) => manager.list({ threadId }));

      expect(sessions.map((session) => session.tabId)).toEqual([opened.tabId]);
    }),
  );

  it.effect("starts empty when the saved file is unreadable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      const stateDir = yield* Effect.gen(function* () {
        return (yield* ServerConfig.ServerConfig).stateDir;
      }).pipe(Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)));
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(`${stateDir}/preview-sessions.json`, "{not json");

      const { sessions } = yield* inManager(baseDir, (manager) => manager.list({ threadId }));

      expect(sessions).toEqual([]);
    }),
  );
});
