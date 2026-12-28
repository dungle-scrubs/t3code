import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts/browserProfile";
import { PreviewSessionSnapshot, type PreviewEvent } from "@t3tools/contracts/preview";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";

const SAVE_DEBOUNCE = Duration.millis(250);

// Sessions decode one by one, so a tab this build cannot read costs only that tab.
const PersistedPreviewSessions = Schema.Struct({
  version: Schema.Literal(1),
  sessions: Schema.Array(Schema.Unknown),
});

const decodeSession = Schema.decodeUnknownOption(PreviewSessionSnapshot);

const decodePersisted = Schema.decodeUnknownEffect(Schema.fromJsonString(PersistedPreviewSessions));

/**
 * The part of a tab that survives a restart: where it points and how it renders. Page history,
 * agent control and pending reveals belong to the process that held them. A tab an agent owns
 * is the agent's to reopen, and an Incognito tab never reaches the disk.
 */
const restorableSnapshot = (snapshot: PreviewSessionSnapshot): PreviewSessionSnapshot | null => {
  if (snapshot.automationOwner !== undefined || snapshot.profileId === INCOGNITO_BROWSER_PROFILE_ID)
    return null;
  const {
    automationOwner: _automationOwner,
    reveal: _reveal,
    revealRequest: _revealRequest,
    headless: _headless,
    openerTabId: _openerTabId,
    navStatus,
    ...rest
  } = snapshot;
  return {
    ...rest,
    navStatus:
      navStatus._tag === "Idle"
        ? navStatus
        : { _tag: "Loading", url: navStatus.url, title: navStatus.title },
    canGoBack: false,
    canGoForward: false,
  };
};

const restorableSessions = (
  snapshots: Iterable<PreviewSessionSnapshot>,
): ReadonlyArray<PreviewSessionSnapshot> =>
  [...snapshots].flatMap((snapshot) => restorableSnapshot(snapshot) ?? []);

/** A missing or unreadable file restores nothing: a bad file must never block startup. */
const loadPreviewSessions = Effect.fn("PreviewSessionStore.load")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs
    .readFileString(path)
    .pipe(
      Effect.catch((cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.succeed("")
          : Effect.logWarning("Could not read saved browser tabs", { path, cause }).pipe(
              Effect.as(""),
            ),
      ),
    );
  if (raw.trim().length === 0) return [];
  return yield* decodePersisted(raw).pipe(
    Effect.map((persisted) =>
      restorableSessions(persisted.sessions.flatMap((raw) => Option.toArray(decodeSession(raw)))),
    ),
    Effect.catch((cause) =>
      Effect.logWarning("Ignoring unreadable saved browser tabs", { path, cause }).pipe(
        Effect.as([] as ReadonlyArray<PreviewSessionSnapshot>),
      ),
    ),
  );
});

const savePreviewSessions = (path: string, snapshots: Iterable<PreviewSessionSnapshot>) =>
  writeFileStringAtomically({
    filePath: path,
    contents: `${JSON.stringify({ version: 1, sessions: restorableSessions(snapshots) })}\n`,
  }).pipe(
    Effect.catch((cause) => Effect.logWarning("Could not save browser tabs", { path, cause })),
  );

export interface PreviewSessionStoreShape {
  readonly load: Effect.Effect<ReadonlyArray<PreviewSessionSnapshot>>;
  readonly save: (snapshots: Iterable<PreviewSessionSnapshot>) => Effect.Effect<void>;
}

/** Unset, as in tests, tabs live only as long as the process. */
export class PreviewSessionStore extends Context.Reference<PreviewSessionStoreShape | null>(
  "t3/preview/PreviewSessionStore",
  { defaultValue: () => null },
) {}

/**
 * Saves the manager's sessions after each change settles, and once more as it shuts down.
 * Every state change publishes an event, so the event stream paces the saves.
 */
export const saveOnChange = Effect.fn("PreviewSessionStore.saveOnChange")(function* (
  store: PreviewSessionStoreShape,
  events: PubSub.PubSub<PreviewEvent>,
  current: Effect.Effect<Iterable<PreviewSessionSnapshot>>,
): Effect.fn.Return<void, never, Scope.Scope> {
  const save = current.pipe(Effect.flatMap(store.save));
  const saving = yield* Stream.fromSubscription(yield* PubSub.subscribe(events)).pipe(
    Stream.debounce(SAVE_DEBOUNCE),
    Stream.runForEach(() => save),
    Effect.forkScoped,
  );
  // A save still in flight read older state; it must not land after the last one.
  yield* Effect.addFinalizer(() => Fiber.interrupt(saving).pipe(Effect.andThen(save)));
});

export const layer = Layer.effect(
  PreviewSessionStore,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
    const file = path.join(config.stateDir, "preview-sessions.json");
    return {
      load: loadPreviewSessions(file).pipe(Effect.provideContext(services)),
      save: Effect.fn("PreviewSessionStore.save")(function* (snapshots) {
        return yield* savePreviewSessions(file, snapshots).pipe(Effect.provideContext(services));
      }),
    };
  }),
);
