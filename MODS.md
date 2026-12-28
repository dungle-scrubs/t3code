# Mods

This repository is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code). It is not
affiliated with, endorsed by, or maintained by T3 Tools, Inc.

The fork's `main` branch carries all of its changes at once. Ten of those changes are also kept on
a branch of their own, on top of upstream `main`, so you can take one without the rest. Those
branches are the mods.

| Mod                                           | Branch                    | Builds on                            |
| --------------------------------------------- | ------------------------- | ------------------------------------ |
| [Keyboard hints](#keyboard-hints)             | `mod/keyboard-hints`      | upstream                             |
| [Browser tab restore](#browser-tab-restore)   | `mod/browser-tab-restore` | upstream                             |
| [Citation attachments](#citation-attachments) | `mod/cite-attachments`    | upstream                             |
| [Thread purpose](#thread-purpose)             | `mod/thread-purpose`      | upstream                             |
| [Awaited work](#awaited-work)                 | `mod/awaited-work`        | upstream                             |
| [Pull request watch](#pull-request-watch)     | `mod/pr-watch`            | `mod/awaited-work`                   |
| [Sidebar shelves](#sidebar-shelves)           | `mod/sidebar-shelves`     | `mod/awaited-work`                   |
| [Composer status line](#composer-status-line) | `mod/composer-status`     | `mod/thread-purpose`, `mod/pr-watch` |
| [Group chat](#group-chat)                     | `mod/group-chat`          | `mod/thread-purpose`                 |
| [External browser](#external-browser)         | `mod/external-browser`    | upstream                             |

A branch that builds on another already contains it.

The screenshots use sample projects and the replay provider that ships with T3 Code's development
build, so the agent replies in them are canned text.

## Keyboard hints

`Ctrl+Shift+Space` puts a short label on every control you can click. Type a label to activate that control without the mouse.

![Hint labels over the sidebar, the thread and the details panel](docs/mods/keyboard-hints.png)

Branch `mod/keyboard-hints`. [Read the diff](https://github.com/pingdotgg/t3code/compare/main...dungle-scrubs:t3code:mod/keyboard-hints) or [get it as a patch](https://github.com/pingdotgg/t3code/compare/main...dungle-scrubs:t3code:mod/keyboard-hints.diff).

## Browser tab restore

Browser tabs in the side panel come back after the server restarts. Tabs an agent opened and Incognito tabs are not saved.

![A thread with its browser tab open again after a server restart](docs/mods/browser-tab-restore.png)

Branch `mod/browser-tab-restore`. [Read the diff](https://github.com/pingdotgg/t3code/compare/main...dungle-scrubs:t3code:mod/browser-tab-restore) or [get it as a patch](https://github.com/pingdotgg/t3code/compare/main...dungle-scrubs:t3code:mod/browser-tab-restore.diff).

## Citation attachments

A citation's comment takes images and files. They go into the message right after the text you cited.

![A comment on cited text with an image attached, and the same image in the composer](docs/mods/cite-attachments.png)

Branch `mod/cite-attachments`. [Read the diff](https://github.com/pingdotgg/t3code/compare/main...dungle-scrubs:t3code:mod/cite-attachments) or [get it as a patch](https://github.com/pingdotgg/t3code/compare/main...dungle-scrubs:t3code:mod/cite-attachments.diff).

## Thread purpose

The details panel shows what the thread is for, what it is working on now, and work it set aside. You can edit or pin the purpose.

![The thread purpose card with a current focus and paused work](docs/mods/thread-purpose.png)

Branch `mod/thread-purpose`. [Read the diff](https://github.com/pingdotgg/t3code/compare/main...dungle-scrubs:t3code:mod/thread-purpose) or [get it as a patch](https://github.com/pingdotgg/t3code/compare/main...dungle-scrubs:t3code:mod/thread-purpose.diff).

## Awaited work

A sidebar row shows what its thread is waiting for and when it will try again.

![Sidebar rows showing a scheduled retry and its time](docs/mods/awaited-work.png)

Branch `mod/awaited-work`. [Read the diff](https://github.com/pingdotgg/t3code/compare/main...dungle-scrubs:t3code:mod/awaited-work) or [get it as a patch](https://github.com/pingdotgg/t3code/compare/main...dungle-scrubs:t3code:mod/awaited-work.diff).

## Pull request watch

Each watched pull request says what it is waiting for, such as checks or a review, with the check counts and when the host was last read.

![A watched pull request waiting on CI with four of six checks passed](docs/mods/pr-watch.png)

Branch `mod/pr-watch`. Its diff includes `mod/awaited-work`. [Read the diff](https://github.com/pingdotgg/t3code/compare/main...dungle-scrubs:t3code:mod/pr-watch) or [get it as a patch](https://github.com/pingdotgg/t3code/compare/main...dungle-scrubs:t3code:mod/pr-watch.diff).

## Sidebar shelves

The Ready, Working and Settled shelves each have a color. Pinned threads sit together in one compact block, and finished threads you have not read stay above Working.

![Two sidebars, one showing the colored shelves and one showing the pinned block](docs/mods/sidebar-shelves.png)

Branch `mod/sidebar-shelves`. Its diff includes `mod/awaited-work`. [Read the diff](https://github.com/pingdotgg/t3code/compare/main...dungle-scrubs:t3code:mod/sidebar-shelves) or [get it as a patch](https://github.com/pingdotgg/t3code/compare/main...dungle-scrubs:t3code:mod/sidebar-shelves.diff).

## Composer status line

One plain sentence above the composer says what the thread is doing. While the thread waits for a scheduled retry, Snooze hides it until then.

![The status line above the composer with Stop and Snooze](docs/mods/composer-status.png)

Branch `mod/composer-status`. Its diff includes `mod/thread-purpose`, `mod/pr-watch`. [Read the diff](https://github.com/pingdotgg/t3code/compare/main...dungle-scrubs:t3code:mod/composer-status) or [get it as a patch](https://github.com/pingdotgg/t3code/compare/main...dungle-scrubs:t3code:mod/composer-status.diff).

## Group chat

Guest models join a thread and reply to each other and to you. A participant on your own computer can run private work.

![A thread where three models reply to each other](docs/mods/group-chat.png)

Branch `mod/group-chat`. Its diff includes `mod/thread-purpose`. [Read the diff](https://github.com/pingdotgg/t3code/compare/main...dungle-scrubs:t3code:mod/group-chat) or [get it as a patch](https://github.com/pingdotgg/t3code/compare/main...dungle-scrubs:t3code:mod/group-chat.diff).

## External browser

The desktop app keeps a list of browsers you name: an app such as Zen, or a command that gets the link, such as one that opens it in a browser an agent drives. One of them, or the system default, opens links you click. Right-click a link to open it in any of the others.

![Two named browsers, Zen and a command-driven Chrome, with Zen opening links by default](docs/mods/external-browser.png)

Branch `mod/external-browser`. [Read the diff](https://github.com/pingdotgg/t3code/compare/main...dungle-scrubs:t3code:mod/external-browser) or [get it as a patch](https://github.com/pingdotgg/t3code/compare/main...dungle-scrubs:t3code:mod/external-browser.diff).

## Using a mod

Each branch gains a merge commit whenever it is brought up to date, so a single commit to
cherry-pick does not exist. Take the branch's whole difference from upstream in one of two ways.

Merge the branch to keep getting its updates. Run the same two commands again later to update.

```sh
git fetch https://github.com/dungle-scrubs/t3code mod/keyboard-hints
git merge FETCH_HEAD
```

Or take it once as a single commit of your own:

```sh
git fetch https://github.com/dungle-scrubs/t3code mod/keyboard-hints
git merge --squash FETCH_HEAD
git commit -m "Add the keyboard hints mod"
```

Each branch is upstream `main` plus the mod, so both ways bring in upstream changes up to the
commit the branch was last synced with. They go most smoothly on a checkout close to current
upstream. Two mods can touch the same lines. When you take more than one, you may have to resolve
conflicts between them. The fork's `main` shows one way they fit together.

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
