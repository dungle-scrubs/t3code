# Mods

This repository is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code). It is not
affiliated with, endorsed by, or maintained by T3 Tools, Inc.

The fork's `main` branch carries all of its changes at once. Some of those changes are also kept on
a branch of their own, on top of upstream `main`, so you can take one without the rest. Those
branches are the mods.

| Branch                    | What it adds                                                                                                  | Builds on                            |
| ------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `mod/keyboard-hints`      | `Ctrl+Shift+Space` labels the controls you can click; typing a label activates that control                   | upstream                             |
| `mod/browser-tab-restore` | Browser tabs in the side panel come back after the server restarts                                            | upstream                             |
| `mod/cite-attachments`    | Images and files attached to a citation's comment                                                             | upstream                             |
| `mod/thread-purpose`      | A thread's purpose, current focus and paused work in the details panel                                        | upstream                             |
| `mod/awaited-work`        | Awaited work and scheduled retries shown in sidebar rows                                                      | upstream                             |
| `mod/pr-watch`            | What each watched pull request is waiting for                                                                 | `mod/awaited-work`                   |
| `mod/sidebar-shelves`     | Shelf colors, grouped compact pins, and unread completions above Working                                      | `mod/awaited-work`                   |
| `mod/composer-status`     | One plain sentence above the composer about what the thread is doing, with Snooze until the next retry        | `mod/thread-purpose`, `mod/pr-watch` |
| `mod/group-chat`          | Group conversations: guest models join a thread, reply to each other, and local participants run private work | `mod/thread-purpose`                 |

A branch that builds on another already contains it.

## Using a mod

Merge the branch into your own checkout of T3 Code:

```sh
git fetch https://github.com/dungle-scrubs/t3code mod/keyboard-hints
git merge FETCH_HEAD
```

Each branch is upstream `main` plus the mod, so the merge brings in upstream changes up to the
commit the branch was last synced with. Two mods can touch the same lines. When you merge more than
one, you may have to resolve conflicts between them; the fork's `main` shows one way they fit
together.

## What some mods expect

Some mods call services that this fork's owner runs locally.

- `mod/thread-purpose` asks a Jev classifier, over a local socket or a TypeSafe text generator, to
  judge whether a thread's focus has changed. It needs one to set a purpose.
- `mod/group-chat` asks the same classifier how a discussion is going. Without one, group
  conversations still run.
- `mod/composer-status` asks an OpenAI-compatible model at `http://127.0.0.1:17549/v1` for its
  sentence. When the model does not answer, the line shows a fixed label such as "Working".

`mod/awaited-work` adds a database migration at number 169 and moves upstream's later migrations up
by one. A database that upstream T3 Code has already migrated past 168 may not get the new column,
so try this mod on a copy of your database first.

## How they stay current

A nightly job merges upstream `main` into the fork's `main`, then brings each mod branch up to the
same upstream commit (`scripts/fork-mods.ts`). A mod is pushed only if it still typechecks. A mod
that conflicts with upstream in a way the job cannot settle stays on its previous commit until
someone fixes it, so a branch can be a few days behind.
