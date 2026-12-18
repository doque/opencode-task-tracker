# opencode-task-tracker

A live plan-and-progress board that an agent keeps updated and you watch in the OpenCode sidebar.
At any moment you can see what it thinks it is doing, what is done and what is left, without
reading the transcript.

Inspired by [Rexpad](https://github.com/almonk/rexpad) by [almonk](https://github.com/almonk) and
reimplemented natively for OpenCode. It shares no code with Rexpad.

A board part-way through a plan. `Research` has finished and folded itself to one line; `Panel` is
open, with two items done, one being worked on and two to go.

![The Task Tracker panel part-way through a plan](https://raw.githubusercontent.com/doque/opencode-task-tracker/main/docs/in-progress.svg)

The same board once the work is finished. Every group is complete, so every group is collapsed and
every bar is full.

![The Task Tracker panel with everything done](https://raw.githubusercontent.com/doque/opencode-task-tracker/main/docs/finished.svg)

## Install

Name it in `~/.config/opencode/opencode.json`, then restart OpenCode:

```json
{
  "plugins": ["opencode-task-tracker"]
}
```

To run it from a checkout instead, clone it into your OpenCode plugins directory. Anything under
`~/.config/opencode/plugins/` loads automatically, so there is no config to edit.

```sh
git clone https://github.com/doque/opencode-task-tracker ~/.config/opencode/plugins/opencode-task-tracker
```

A checkout kept anywhere else goes in `plugins` as an absolute path instead of the package name.
That path must point at a **directory**; a path to a single file is skipped silently, with no error.

There is no build step. OpenCode runs the TypeScript and TSX directly.

## How it does it

The agent writes the whole plan up front as a markdown checklist, then flips item states as it
works. Each group is a collapsible section with a progress bar, a group folds itself away once
every item in it is done, and the panel updates the moment a tool call lands. Five dots follow each
group title and fill as items complete, counting an item that is being worked on as half, so they
move when work starts rather than only when it finishes.

## Configuration

If you would rather drive the board from your own prompt, set `instructions` to `false`. The tools
stay; the plugin stops adding its guidance to every agent's instructions:

```json
{
  "plugins": [{ "package": "opencode-task-tracker", "options": { "instructions": false } }]
}
```

Full tool reference, subagent rules and architecture in
[docs/reference.md](https://github.com/doque/opencode-task-tracker/blob/main/docs/reference.md).

To work on the plugin itself, run `pnpm install` first. Running it does not need that, but the
tests do: OpenCode resolves the plugin's imports for a plugin it has loaded, and `pnpm test` does
not.

## Releasing

Every change that ships gets a changeset, committed with the code:

```sh
pnpm changeset
```

Merging that opens a `release: version packages` PR with the version bump and the changelog.
Merging the release PR publishes to npm and tags the commit. Publishing runs on npm trusted
publishing, so the repo holds no npm token.

## License

MIT. See [LICENSE](https://github.com/doque/opencode-task-tracker/blob/main/LICENSE).
