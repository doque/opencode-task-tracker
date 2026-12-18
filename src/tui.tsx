import { Plugin } from "@opencode/plugin/tui"
import { createEffect, createMemo, createResource, createSignal, For, Show, untrack } from "solid-js"
import type { Store } from "solid-js/store"
import { type Board, emptyBoard, type Group, groupProgress, type Item, type Status } from "./board"
import { TaskTracker } from "./rpc"

type Context = Plugin.Context
type Theme = Context["theme"]
type View = {
  collapsed: Record<string, boolean>
  autoCollapsed: Record<string, boolean>
  // the user has toggled this group since the auto rule last collapsed it, so the state is theirs
  manual: Record<string, boolean>
}
type SetView = (mutation: (draft: View) => void) => Promise<void>
type Part = { text: string; href?: string }

const GLYPH: Record<Status, string> = { pending: "○", active: "◐", done: "●" }

// one nesting level; an item ends up two of them in, aligned under its group's title
const INDENT = 2

// the item glyphs again, so progress reads as the same family: five dots rounded to the
// nearest half, which is fine enough for the half a `groupProgress` gives an active item
const BAR_DOTS = 5

// What the native hyperlink slot takes: `MAX_LINK_URL_BYTES` in @opentui/core's zig.d.ts, whose
// own note is "Longer URLs fail allocation", and no control character, which OSC 8 cannot carry.
// Neither is checked before native, which drops the link without a word, so check them here.
const MAX_LINK_BYTES = 512
const CONTROL = /[\u0000-\u001f\u007f]/
const encoder = new TextEncoder()

// a full PR or issue URL buries the item text, so it renders as the "#123" it stands for.
// the trailing lookahead keeps a half-match off anything longer, like /pull/123/files.
const GITHUB_REF =
  /https?:\/\/(?:www\.)?github\.com\/[^\s/]+\/[^\s/]+\/(?:pull|issues)\/(\d+)\/?(?:\?[^\s#]*)?(?:#[\w.:-]*)?(?![\w/\-#?=&])/g

export default Plugin.define({
  id: "task-tracker.tui",
  async setup(context) {
    const rpc = context.client.rpc(TaskTracker)
    const [revision, setRevision] = createSignal(0)
    const unsubscribe = rpc.events.on("updated", () => {
      setRevision((value) => value + 1)
    })

    const dispose = context.ui.slot({
      append: "sidebar.content",
      render: (input) => <Panel context={context} sessionID={input.sessionID} revision={revision()} />,
    })

    return () => {
      unsubscribe()
      dispose()
    }
  },
})

function Panel(props: { context: Context; sessionID: string; revision: number }) {
  const rpc = props.context.client.rpc(TaskTracker)
  const [view, setView] = props.context.storage.store<View>("view", {
    initial: { collapsed: {}, autoCollapsed: {}, manual: {} },
  })

  // An update event names the ROOT session, while this panel may be rendering a child of it.
  // Refetching lets the server resolve child -> root instead of filtering on the event here.
  const [board] = createResource(
    () => ({ sessionID: props.sessionID, revision: props.revision }),
    async (key) => {
      try {
        const result = (await rpc.get({ sessionID: key.sessionID })) as { board: string }
        return JSON.parse(result.board) as Board
      } catch (error) {
        console.error("Failed to load task tracker board", error)
        return emptyBoard()
      }
    },
  )

  const groups = createMemo(() => board()?.groups ?? [])
  // `parseMarkdown` lets two headings share a title, and a collapse key has to tell them apart.
  // Counting repeats of the title is stable under `ensureGroup` reordering, which an index is not.
  const sections = createMemo(() => {
    const seen = new Map<string, number>()
    return groups().map((group) => {
      const ordinal = seen.get(group.title) ?? 0
      seen.set(group.title, ordinal + 1)
      return { group, ordinal }
    })
  })
  const key = () => `${props.sessionID}:panel`
  const open = () => !view.collapsed[key()]
  const summary = createMemo(() => {
    const items = groups().flatMap((group) => group.items)
    const remaining = items.filter((item) => item.status !== "done").length
    return remaining > 0 ? `${remaining} remaining` : `${items.length} done`
  })

  return (
    <Show when={groups().length > 0}>
      <box>
        <box
          flexDirection="row"
          gap={1}
          onMouseDown={() => {
            const current = key()
            setView((draft) => {
              draft.collapsed[current] = !draft.collapsed[current]
            }).catch((error) => console.error("Failed to persist task tracker sidebar state", error))
          }}
        >
          <text flexShrink={0} fg={props.context.theme.text.base}>
            {open() ? "▼" : "▶"}
          </text>
          <text flexGrow={1} wrapMode="word" fg={props.context.theme.text.base}>
            <b>Task Tracker</b>
            <Show when={!open()}>
              <span style={{ fg: props.context.theme.text.muted }}>{` (${summary()})`}</span>
            </Show>
          </text>
        </box>
        <Show when={open()}>
          <box paddingLeft={INDENT}>
            <For each={sections()}>
              {(section) => (
                <Section
                  theme={props.context.theme}
                  group={section.group}
                  ordinal={section.ordinal}
                  sessionID={props.sessionID}
                  view={view}
                  setView={setView}
                />
              )}
            </For>
          </box>
        </Show>
      </box>
    </Show>
  )
}

function Section(props: {
  theme: Theme
  group: Group
  ordinal: number
  sessionID: string
  view: Store<View>
  setView: SetView
}) {
  // the store is shared by every session, so a bare title would collapse the same group everywhere,
  // and the ordinal keeps two groups of the same title apart without pinning either to a position
  const key = () => `${props.sessionID}:group:${props.group.title}#${props.ordinal}`
  const open = () => !props.view.collapsed[key()]
  const title = () => (props.group.title === "" ? "Tasks" : props.group.title)
  const bar = createMemo(() => renderBar(groupProgress(props.group)))
  const complete = () => props.group.items.length > 0 && props.group.items.every((item) => item.status === "done")
  const summary = createMemo(() => {
    const group = props.group
    // a pinned progress overrides what the items say, so show it instead of a count that disagrees
    if (group.progress !== undefined) return `${Math.round(groupProgress(group) * 100)}%`
    return `${group.items.filter((item) => item.status === "done").length}/${group.items.length}`
  })

  // Collapse a finished group once, on the edge where it finishes, and undo that collapse on the
  // edge where it stops being finished, so work added to a done group is not hidden behind it.
  // `autoCollapsed` makes it once per streak; `manual` says whose the current state is. Collapsing
  // claims the group, any click hands it to the user, and only a group we still own is reopened —
  // so a finished group the user expanded, or re-collapsed by hand, is left exactly as they left it.
  createEffect(() => {
    const finished = complete()
    const current = key()
    const fired = untrack(() => props.view.autoCollapsed?.[current] === true)
    if (finished === fired) return
    const ours = untrack(() => props.view.manual?.[current] !== true)
    props
      .setView((draft) => {
        if (!draft.autoCollapsed) draft.autoCollapsed = {}
        if (!draft.manual) draft.manual = {}
        draft.autoCollapsed[current] = finished
        if (finished) {
          draft.collapsed[current] = true
          draft.manual[current] = false
        } else if (ours) {
          draft.collapsed[current] = false
        }
      })
      .catch((error) => console.error("Failed to persist task tracker sidebar state", error))
  })

  return (
    <box>
      <box
        flexDirection="row"
        gap={1}
        onMouseDown={() => {
          const current = key()
          props
            .setView((draft) => {
              if (!draft.manual) draft.manual = {}
              draft.collapsed[current] = !draft.collapsed[current]
              draft.manual[current] = true
            })
            .catch((error) => console.error("Failed to persist task tracker sidebar state", error))
        }}
      >
        <text flexShrink={0} fg={props.theme.text.base}>
          {open() ? "▼" : "▶"}
        </text>
        <text flexGrow={1} wrapMode="word" fg={props.theme.text.base}>
          <b>{title()}</b>
          <span style={{ fg: props.theme.text.muted }}>{` ${bar().filled}`}</span>
          <span style={{ fg: props.theme.text.faint }}>{bar().empty}</span>
          <span style={{ fg: props.theme.text.muted }}>{` (${summary()})`}</span>
        </text>
      </box>
      <Show when={open()}>
        <box paddingLeft={INDENT}>
          <For each={props.group.items}>{(item) => <Row theme={props.theme} item={item} />}</For>
        </box>
      </Show>
    </box>
  )
}

function Row(props: { theme: Theme; item: Item }) {
  const fg = () => {
    if (props.item.status === "active") return props.theme.text.feedback.warning.base
    if (props.item.status === "done") return props.theme.text.faint
    return props.theme.text.muted
  }
  const parts = createMemo(() => splitLinks(props.item.text))

  return (
    <box flexDirection="row" gap={1}>
      <text flexShrink={0} fg={fg()}>
        {GLYPH[props.item.status]}
      </text>
      <text flexGrow={1} wrapMode="word" fg={fg()}>
        <For each={parts()}>
          {(part) => (
            <Show when={part.href} fallback={<span>{part.text}</span>}>
              {(href) => <a href={href()}>{part.text}</a>}
            </Show>
          )}
        </For>
      </text>
    </box>
  )
}

function renderBar(value: number): { filled: string; empty: string } {
  const halves = Math.round(Math.min(1, Math.max(0, value)) * BAR_DOTS * 2)
  const whole = Math.min(Math.floor(halves / 2), BAR_DOTS)
  const filled = GLYPH.done.repeat(whole) + (whole < BAR_DOTS && halves % 2 === 1 ? GLYPH.active : "")
  return { filled, empty: GLYPH.pending.repeat(BAR_DOTS - [...filled].length) }
}

function splitLinks(text: string): Part[] {
  const parts: Part[] = []
  let cursor = 0
  for (const match of text.matchAll(GITHUB_REF)) {
    const start = match.index
    if (start > cursor) parts.push({ text: text.slice(cursor, start) })
    // a URL the link slot would refuse stays as it was written: shortening it to a "#123" that
    // carries no link would leave the user nothing to read and nothing to copy
    parts.push(linkable(match[0]) ? { text: `#${match[1]}`, href: match[0] } : { text: match[0] })
    cursor = start + match[0].length
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor) })
  return parts
}

function linkable(url: string): boolean {
  return !CONTROL.test(url) && encoder.encode(url).length <= MAX_LINK_BYTES
}
