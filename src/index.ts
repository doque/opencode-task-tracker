import { Plugin } from "@opencode/plugin"
import {
  addItem,
  advance,
  editItem,
  emptyBoard,
  ensureGroup,
  markDone,
  normalize,
  parseId,
  parseMarkdown,
  removeItems,
  setActive,
  setGroupProgress,
  toMarkdown,
  undo,
  type Board,
} from "./board"
import { TaskTracker } from "./rpc"

type Id = string | number

type UpdateInput = {
  next?: boolean
  start?: Id[]
  done?: Id[]
  undo?: Id[]
  add?: { text: string; group?: string; start?: boolean }[]
  edit?: { id: Id; text: string }[]
  remove?: Id[]
  group?: string
  progress?: { group: string; value: number | "auto" }[]
}

type Instructions = string | { selected: string; unselected: string }

const ID_SCHEMA = { anyOf: [{ type: "string" }, { type: "integer" }] }

export const INSTRUCTIONS = `Keep the Task Tracker in the sidebar up to date so the user can see your plan and progress at a glance.

Start one with \`task_tracker_set({ plan: "# Group\\n- [ ] item" })\` (\`tools.task_tracker.set\` under Code Mode) before your first tool call on any task of three or more steps, or whenever the user asks for your plan, a todo list, or progress. Write the WHOLE plan in one call as a markdown checklist: \`#\` headings are groups (phases or areas; one group is fine), and \`- [ ]\` pending, \`- [~]\` active, \`- [x]\` done.

While you work, call \`task_tracker_update\` (\`tools.task_tracker.update\`) the moment a state changes — never batch updates at the end. When the plan is yours, \`{ "next": true }\` finishes the active item and starts the next one, and is the call you will use most. Keep exactly one item active.

Write items short, specific and imperative, on one line: "Add a regression test for restore-on-launch", not "Testing". Use the user's own names for files, tickets and people.

Replanning mid-task is normal: call \`task_tracker_get\` (\`tools.task_tracker.get\`), then \`task_tracker_set\` the new plan, keeping the \`{#ID}\` suffixes to preserve item identity. Check off the last item when you finish so the user sees everything done.

If you are a subagent, the tracker belongs to the session that spawned you, which owns the plan and the active marker: \`task_tracker_set\`, \`next\` and \`start\` are refused there. Add your own items with \`task_tracker_update\`, and complete them with \`done: [id]\`.`

const SET_DESCRIPTION = `Replace the sidebar task tracker with a whole plan. Use it before starting multi-step work, and again whenever the plan changes.

\`plan\` is a markdown checklist: \`# Heading\` starts a group, \`- [ ]\` is pending, \`- [~]\` active, \`- [x]\` done. Lines before any heading form one unnamed group. A trailing \`{#4}\` keeps that item's identity across a replan — carry the suffixes over from \`task_tracker_get\` (\`tools.task_tracker.get\`) for items that survive, and leave them off new ones.

Returns the stored board with every id, so later updates can address items. A subagent cannot replace the tracker it shares with its parent — use \`task_tracker_update\` there.`

const UPDATE_DESCRIPTION = `Move the sidebar task tracker along with \`task_tracker_update\` (\`tools.task_tracker.update\` under Code Mode). One call carries as many changes as the moment needs, so call it the instant something changes rather than batching.

\`next\` completes every active item and starts the first pending one — the usual "finished that, on to this", and the call you want most of the time. \`start\` activates items and parks whatever else was running; \`done\` completes the given items, or whatever is active when the list is empty; \`undo\` sends items back to pending. \`add\` appends items, \`edit\` rewrites an item's text, \`remove\` drops items. \`group\` creates a group if it is missing and makes it the one a later \`add\` without a group lands in. \`progress\` pins a group's bar to a percentage, or \`"auto"\` to go back to counting its items.

From a subagent the parent owns the active marker, so the whole call is refused if it carries \`next\`, \`start\`, \`add\`'s own \`start\` flag, or \`done\` with no ids; \`done: [4]\` and every other field still work.

Ids accept \`4\`, \`"4"\` or \`"{#4}"\`. Fields apply in a fixed order — group, add, edit, remove, undo, done, start, next, progress — so an item added here can be started by the same call. Returns the board.`

const GET_DESCRIPTION = `Read the current sidebar task tracker, with the id of every item. Use it when you have lost track of the board — in particular before replanning with \`task_tracker_set\` (\`tools.task_tracker.set\`), so the \`{#ID}\` suffixes can be carried over.`

export default Plugin.define({
  id: "task-tracker.server",
  async setup(ctx) {
    // A subagent runs in a child session, but the user is watching the root session's
    // sidebar, so every session in a tree reads and writes the root's board.
    // Parentage never changes, so each lookup is cached; a failed lookup is not.
    const parents = new Map<string, string | undefined>()

    async function rootOf(sessionID: string): Promise<string> {
      const seen = new Set([sessionID])
      let current = sessionID
      for (;;) {
        if (!parents.has(current)) {
          const info = await ctx.session.get({ sessionID: current }).catch(() => undefined)
          if (info === undefined) return current
          parents.set(current, info.parentID)
        }
        const parent = parents.get(current)
        if (parent === undefined || seen.has(parent)) return current
        seen.add(parent)
        current = parent
      }
    }

    const key = (rootID: string) => `board/${rootID}`

    async function load(rootID: string): Promise<Board> {
      const raw = await ctx.storage.get(key(rootID))
      if (typeof raw !== "string") return emptyBoard()
      try {
        return normalize(JSON.parse(raw) as Board)
      } catch {
        return emptyBoard()
      }
    }

    async function save(rootID: string, board: Board): Promise<string> {
      const json = JSON.stringify(board)
      await ctx.storage.set(key(rootID), json)
      await rpc.events.emit("updated", { sessionID: rootID, board: json })
      return toMarkdown(board) || "(empty board)"
    }

    // Registered before the tools, so `save` can never run before `rpc` is assigned.
    const rpc = await ctx.rpc.register(TaskTracker, {
      get: async (input) => {
        const rootID = await rootOf((input as { sessionID: string }).sessionID)
        return { board: JSON.stringify(await load(rootID)) }
      },
    })

    const tools = await ctx.tool.transform((editor) => {
      editor.namespace({ name: "task_tracker", description: "The task tracker shown in the sidebar" })

      editor.add({
        name: "set",
        description: SET_DESCRIPTION,
        input: {
          type: "object",
          properties: { plan: { type: "string" } },
          required: ["plan"],
          additionalProperties: false,
        },
        options: { namespace: "task_tracker", codemode: true },
        execute: async (input, context) => {
          const rootID = await rootOf(context.sessionID)
          // The orchestrator owns the plan. A child session shares its root's board, so a
          // whole-board replace from one would erase the parent's plan and repoint every id
          // the parent still holds — it contributes through `update` instead.
          if (rootID !== context.sessionID) {
            throw new Error(
              "The board belongs to the session that spawned you, so a subagent cannot replace it. Add your own items with task_tracker_update (tools.task_tracker.update under Code Mode).",
            )
          }
          const board = parseMarkdown((input as { plan: string }).plan)
          return { content: await save(rootID, board) }
        },
      })

      editor.add({
        name: "update",
        description: UPDATE_DESCRIPTION,
        input: {
          type: "object",
          properties: {
            next: { type: "boolean" },
            start: { type: "array", items: ID_SCHEMA },
            done: { type: "array", items: ID_SCHEMA },
            undo: { type: "array", items: ID_SCHEMA },
            add: {
              type: "array",
              items: {
                type: "object",
                properties: { text: { type: "string" }, group: { type: "string" }, start: { type: "boolean" } },
                required: ["text"],
                additionalProperties: false,
              },
            },
            edit: {
              type: "array",
              items: {
                type: "object",
                properties: { id: ID_SCHEMA, text: { type: "string" } },
                required: ["id", "text"],
                additionalProperties: false,
              },
            },
            remove: { type: "array", items: ID_SCHEMA },
            group: { type: "string" },
            progress: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  group: { type: "string" },
                  value: { anyOf: [{ type: "number" }, { type: "string", enum: ["auto"] }] },
                },
                required: ["group", "value"],
                additionalProperties: false,
              },
            },
          },
          additionalProperties: false,
        },
        options: { namespace: "task_tracker", codemode: true },
        execute: async (raw, context) => {
          const input = raw as UpdateInput
          const rootID = await rootOf(context.sessionID)
          let board = await load(rootID)

          // Same remedy as the `set` guard: the parent owns the plan and the active marker.
          // Refused whole, after the read but before any mutation, so a call carrying both
          // `add` and `next` cannot half-apply.
          if (rootID !== context.sessionID) {
            const refused = childRefusals(input, board)
            if (refused.length > 0) {
              throw new Error(
                `The board belongs to the session that spawned you, and it owns the plan and the active marker, so a subagent cannot use ${refused.join(" or ")}. Add your own items with add and complete them with done: [id].`,
              )
            }
          }

          // Fixed order so a combined call means one thing: structure first, so an item
          // added here can be started by the same call; then status; then the advance,
          // which reads the status the rest of the call just settled.
          if (input.group !== undefined) board = ensureGroup(board, input.group)
          for (const entry of input.add ?? []) {
            board = addItem(board, entry.text, { group: entry.group, start: entry.start }).board
          }
          for (const entry of input.edit ?? []) board = editItem(board, parseId(entry.id), entry.text)
          if (input.remove) board = removeItems(board, input.remove.map(parseId))
          if (input.undo) board = undo(board, input.undo.map(parseId))
          if (input.done) board = markDone(board, input.done.map(parseId))
          if (input.start) board = setActive(board, input.start.map(parseId))

          let headline: string | undefined
          if (input.next) {
            const result = advance(board)
            board = result.board
            headline = result.started ? `started: ${result.started.text} {#${result.started.id}}` : "all done"
          }

          for (const entry of input.progress ?? []) board = setGroupProgress(board, entry.group, entry.value)

          const rendered = await save(rootID, board)
          return { content: headline === undefined ? rendered : `${headline}\n\n${rendered}` }
        },
      })

      editor.add({
        name: "get",
        description: GET_DESCRIPTION,
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "task_tracker", codemode: true },
        execute: async (_input, context) => {
          const board = await load(await rootOf(context.sessionID))
          return { content: toMarkdown(board) || "(empty board)" }
        },
      })
    }).catch(async (error) => {
      await rpc.dispose()
      throw error
    })

    const agents =
      ctx.options?.instructions === false
        ? undefined
        : await ctx.agent
            .transform((editor) => {
              for (const agent of editor.list()) {
                // `title`, `summary` and `compaction` never call tools
                if (agent.hidden) continue
                editor.update(agent.id, (a) => {
                  a.instructions = withBoardInstructions(a.instructions)
                })
              }
            })
            .catch(async (error) => {
              await Promise.all([rpc.dispose(), tools.dispose()])
              throw error
            })

    return async () => {
      await Promise.all([tools.dispose(), agents?.dispose(), rpc.dispose()])
    }
  },
})

// A child may not touch an item that is currently active, and may not reorder or re-point the
// board. Naming an id is not enough to make a call safe — `done: [4]` is the parent's marker when
// 4 is the active item — so every field that names ids is resolved against the live board rather
// than trusted for being explicit. That resolution is the part that holds: a verb added to this
// tool later is caught by it instead of needing a clause of its own. A child's own items are
// always pending, because `start` never reaches it, so none of this can stop a worker adding
// items and completing its own work.
function childRefusals(input: UpdateInput, board: Board): string[] {
  const refused: string[] = []

  // board-wide: these name no item, or name all of them
  if (input.next) refused.push("next")
  if (input.start !== undefined) refused.push("start")
  if (input.add?.some((entry) => entry.start)) refused.push("start on an added item")
  if (input.done !== undefined && input.done.length === 0) refused.push("done with no ids")
  // `findGroup` resolves on a title prefix, so "P" pins the parent's "Parent"
  if (input.progress !== undefined) refused.push("progress")
  // `ensureGroup` either reorders the parent's plan or leaves an empty group no verb can remove
  if (input.group !== undefined) {
    refused.push(`group (make one with add: [{ text, group: "Mine" }] instead)`)
  }

  const active = activeIds(board)
  for (const [verb, ids] of [
    ["done", input.done],
    ["undo", input.undo],
    ["remove", input.remove],
    ["edit", input.edit?.map((entry) => entry.id)],
  ] as const) {
    const hits = (ids ?? []).map(parseId).filter((id) => active.has(id))
    if (hits.length > 0) refused.push(`${verb} on the active ${hits.map((id) => `{#${id}}`).join(" ")}`)
  }

  return refused
}

function activeIds(board: Board): Set<number> {
  const ids = new Set<number>()
  for (const group of board.groups) {
    for (const item of group.items) if (item.status === "active") ids.add(item.id)
  }
  return ids
}

function withBoardInstructions(existing: Instructions | undefined): Instructions {
  if (existing === undefined) return INSTRUCTIONS
  if (typeof existing === "string") return `${existing}\n\n${INSTRUCTIONS}`
  // `unselected` is the farewell text sent once the session switches away, not standing guidance
  return { ...existing, selected: `${existing.selected}\n\n${INSTRUCTIONS}` }
}
