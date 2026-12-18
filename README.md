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

```sh
opencode plugin add opencode-task-tracker
```

Then restart OpenCode.

## How it works

The agent writes the whole plan up front as a markdown checklist, then flips item states as it
works. Each group is a collapsible section, and folds itself away once every item in it is done.
Five dots follow each group title and fill as items complete, counting an item that is being worked
on as half, so they move when work starts rather than only when it finishes.

You do not drive it. The plugin tells every agent to keep the board current, and the agent calls
the tools itself.

## Configuration

If you would rather drive the board from your own prompt, set `instructions` to `false`. The tools
stay; the plugin stops adding its guidance to every agent's instructions:

```json
{
  "plugins": [{ "package": "opencode-task-tracker", "options": { "instructions": false } }]
}
```

## License

MIT. See [LICENSE](https://github.com/doque/opencode-task-tracker/blob/main/LICENSE).

Tool reference, subagent rules, architecture and how to work on this:
[docs/reference.md](https://github.com/doque/opencode-task-tracker/blob/main/docs/reference.md).
