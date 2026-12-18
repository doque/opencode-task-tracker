# Reference

The detail behind the [README](../README.md): every tool, the rules a subagent plays by, and how
the plugin is put together.

## Tools

Each of the three tools is listed under both of its names: the direct tool name, and the path a
Code Mode agent reaches it by. The agent calls them; you never have to.

### `task_tracker_set` / `tools.task_tracker.set`

Replaces the whole board. Takes `plan`, a markdown checklist:

```markdown
# Research
- [x] Read the rexpad source
- [~] Confirm the slot API

# Panel
- [ ] Render the sidebar panel
- [ ] Write the README
```

`#` through `######` start a group, and lines before the first heading form one untitled group,
shown as `Tasks`. Bullets may be `-`, `*` or `+`. `[x]` is done, `[~]`, `[>]` and `[/]` are active,
and anything else is pending, including a bullet with no checkbox at all. Indented lines are
dropped. Items are flat and single-line. An unparseable line is an error naming the line number.

Returns the stored board with an id on every item.

### `task_tracker_update` / `tools.task_tracker.update`

Moves the board along without rewriting it. One call carries as many changes as the moment needs:

- `next` completes every active item and starts the first pending one. It is the usual "finished
  that, on to this", and the call an agent makes most. The result names what it started.
- `start`, `done` and `undo` set item states by id. `start` parks whatever else was running, so
  exactly one item is active. `done` with no ids completes whatever is active.
- `add`, `edit` and `remove` change the item list. `add` takes `text`, an optional `group`, and an
  optional `start`.
- `group` creates a group if it is missing, and moves it last so a later `add` without a group
  lands in it.
- `progress` pins a group's bar to a percentage; `"auto"` goes back to counting its items.

Fields apply in a fixed order: `group`, `add`, `edit`, `remove`, `undo`, `done`, `start`, `next`,
`progress`. That way an item added by a call can be started by the same call. Ids are forgiving:
`4`, `"4"` and `"{#4}"` all work. `add` and `progress` match a group by exact title, then
case-insensitive prefix, then 1-based position.

There is no group-removal verb. `remove` takes items, so emptying a group leaves the heading
behind; it goes away at the next `task_tracker_set`, which rebuilds the board from the plan.

### `task_tracker_get` / `tools.task_tracker.get`

Returns the board as markdown, with the id of every item. No input.

### Replanning: the `{#ID}` round trip

`task_tracker_get` prints each item with a trailing `{#ID}`:

```markdown
# Research
- [x] Read the rexpad source {#1}
- [~] Confirm the slot API {#2}
```

Feed those suffixes back into `task_tracker_set` and the items keep their identity across a replan,
so the ids an agent already holds stay valid. Drop a suffix and that item is renumbered; new items
are written without one.

### A worked example

```js
await tools.task_tracker.set({
  plan: `# Research
- [x] Read the rexpad source
- [~] Confirm the slot API

# Panel
- [ ] Render the sidebar panel
- [ ] Write the README`,
})
```

comes back as the stored board, ids and all:

```markdown
# Research
- [x] Read the rexpad source {#1}
- [~] Confirm the slot API {#2}

# Panel
- [ ] Render the sidebar panel {#3}
- [ ] Write the README {#4}
```

Then, when the slot API is confirmed:

```js
await tools.task_tracker.update({ next: true })
```

which completes `{#2}`, starts `{#3}`, and answers `started: Render the sidebar panel {#3}` above
the new board.

## Subagents

The board belongs to the session that spawned the subagent, and that session owns the plan and the
active marker. A child session may contribute to the board, but not take it over:
**a child may not touch an item that is currently active, and may not reorder or
re-point the board.**

Refused from a child session:

- `task_tracker_set`. A whole-board replace would erase the parent's plan and repoint every id the
  parent still holds.
- `next`, `start` (including `start: []`, which targets nothing and so demotes everything), `done`
  with no ids, and `add`'s own `start` flag. Each of those reaches past the caller's items to the
  board's single active marker.
- `done`, `undo`, `remove` or `edit` aimed at an item that is **currently active**. Naming an id is
  not enough, because `done: [4]` is the parent's marker when 4 is the item it has running.
- `group`. A title that matches an existing group moves it to the end, changing which item the
  parent's next `next` starts; a title that matches nothing leaves an empty group no verb can
  remove. Use `add: [{ text, group: "Mine" }]`, which creates the group and fills it in one go.
- `progress`, which resolves on a title prefix, so `"P"` pins the parent's `Parent`.

Allowed: `add`, and `done`, `undo`, `remove` or `edit` aimed at items that are pending or done.
A child's own items are always pending, because `start` never reaches it. A worker can always add
items and complete its own; what it cannot do is move a marker it does not own.

The guard resolves every field that names ids against the stored board, rather than letting an
explicit id through on trust. A verb added to this tool later is caught by the same check, and
needs no clause of its own.

One sharp edge stays allowed. `add`'s own `group` option resolves on a title **prefix** or a
1-based index, not an exact match, so a child's `add: [{ text, group: "B" }]` lands its item in the
parent's `Build`. It changes no status and no ordering, so the guard leaves it alone. Name the
group in full if you mean a new one.

An update that carries a refused verb is rejected whole, after the board is read but before any of
it changes. A call carrying both `add` and `next` cannot half-apply: the stored board is left
byte-identical and no `updated` event is emitted. The error says which verb was refused and what to
use instead, and the injected instructions say so up front.

## Progress dots

Five dots follow each group title, in the same glyphs the items use: `●` done, `◐` half, `○` to
go. The fill is `(done + 0.5 × active) / items`, rounded to the nearest half dot. An item that is
being worked on counts half, so the dots move when work starts rather than only when it finishes.
A pinned `progress` overrides that, and the count in brackets becomes a percentage.

The maths, and the reason for it, are [Rexpad](https://github.com/almonk/rexpad)'s.

## How it works

The plugin has two parts.

The **server part** registers three tools under a `task_tracker` namespace and owns the state. It
stores one board per root session, as JSON, in plugin storage. Every mutation saves the board and
emits an `updated` event over plugin RPC.

The **TUI part** claims the `sidebar.content` slot. On an `updated` event it refetches the board
over the same RPC and re-renders. OpenTUI has no disclosure primitive, so the `▼`/`▶` toggles are
hand-built: a header row with a mouse handler, a `Show` for the body, and the open/closed state
kept in the TUI's own storage. That state is keyed per session, so collapsing a group in one
session does not collapse it everywhere.

A GitHub pull request or issue URL in an item renders as the `#123` it stands for, with the URL
kept behind it as a link.

A subagent runs in a child session, but you are watching the root session's sidebar. So every
session in a tree reads and writes the **root session's board**. A parent and everything it spawns
share one board, and delegated work stays visible in one place. The plugin walks `parentID` up to
the root, and caches the answer, because parentage never changes.

## What it needs access to

- **The session graph.** `session.get` on the calling session and its parents, to find the root
  session whose board to use. It reads `parentID` and nothing else: no messages, no parts.
- **Plugin storage.** One key per root session for the board, and one key in the TUI for which
  groups are collapsed. Both are plugin-scoped.
- **Tool registration.** Three tools, all namespaced under `task_tracker`.
- **Agent instructions.** It appends its guidance to the `instructions` of every non-hidden agent,
  telling it when to open a board and how to keep it current. The `system` prompt is never touched.
  Hidden agents (`title`, `summary`, `compaction`) are skipped, because they never call tools. One
  option turns the injection off; see [Configuration](../README.md#configuration).
- **Plugin RPC.** One method (`get`) and one event (`updated`), between this plugin's own server
  and TUI parts.
- **One sidebar slot.** It appends to `sidebar.content`.

It makes no network calls, runs no commands, and does not touch the filesystem of its own accord.
All state goes through OpenCode's plugin storage. It holds no credentials and reads no environment
variables. It imports `@opencode/plugin`, `solid-js`, and `@opentui/solid`. The last of those
comes in through the JSX runtime, which `jsxImportSource` pulls into every compiled `.tsx`. All
three are declared in `package.json`, the OpenTUI and Solid packages as peer dependencies the host
already supplies.

## Working on this

Run `pnpm install` first. Running the plugin does not need it, but the tests do: OpenCode resolves
the plugin's imports for a plugin it has loaded, and `pnpm test` does not.

Every change that ships gets a changeset, committed with the code:

```sh
pnpm changeset
```

Merging that opens a `release: version packages` PR with the version bump and the changelog.
Merging the release PR publishes to npm and tags the commit. Publishing runs on npm trusted
publishing, so the repo holds no npm token.

## Install details

Running it from a checkout instead of npm: clone it into `~/.config/opencode/plugins/`, which loads
anything under it automatically, so there is no config to edit.

```sh
git clone https://github.com/doque/opencode-task-tracker ~/.config/opencode/plugins/opencode-task-tracker
```

A checkout kept anywhere else goes in `plugins` as an absolute path instead of the package name.
That path must point at a **directory**; a path to a single file is skipped silently, with no error.

There is no build step. OpenCode runs the TypeScript and TSX directly.


Bare files only load when they sit under `.opencode/plugins/` or `~/.config/opencode/plugins/`.

## Screenshots

The two images in the README come out of the panel itself rather than being drawn by hand. It was
mounted in a headless OpenTUI render, through its own `ui.slot` claim, and the cells it painted
were turned into SVG — so the glyphs, indentation, collapse state and colours are the panel's own.
Both files are committed; redo them the same way if the panel changes.

## Credit

Inspired by [Rexpad](https://github.com/almonk/rexpad) by [almonk](https://github.com/almonk).

Taken from it: the group-and-item model, the round-trippable markdown checklist with `{#ID}`
carrying identity, the single-active invariant, `next` as the verb you reach for most, and the
progress maths that counts an active item as half.

This shares no code with Rexpad. Rexpad is a Go CLI that keeps a JSON file and paints it into a Rex
pane; this is a native OpenCode plugin that keeps per-session state and renders with OpenTUI. It is
a reimplementation of the idea, not a port.
