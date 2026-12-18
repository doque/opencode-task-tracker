export type Status = "pending" | "active" | "done"
export type Item = { id: number; text: string; status: Status }
export type Group = { title: string; progress?: number; items: Item[] }
export type Board = { groups: Group[]; nextId: number }

type DraftItem = { id?: number; text: string; status: Status }
type DraftGroup = { title: string; progress?: number; items: DraftItem[] }

const HEADING = /^(#{1,6})\s*(.*)$/
const BULLET = /^([-*+])\s+(.*)$/
const CHECKBOX = /^\[(.?)\]\s*(.*)$/
const ID_SUFFIX = /\s*\{#(\d+)\}$/
const ID_INPUT = /^\{?#?(\d+)\}?$/

const GLYPH: Record<Status, string> = { pending: " ", active: "~", done: "x" }

const STATUS_ALIASES: Record<string, Status> = {
  pending: "pending",
  active: "active",
  in_progress: "active",
  "in-progress": "active",
  doing: "active",
  working: "active",
  done: "done",
  completed: "done",
  complete: "done",
  checked: "done",
}

export function emptyBoard(): Board {
  return { groups: [], nextId: 1 }
}

export function parseMarkdown(src: string): Board {
  const groups: DraftGroup[] = []
  const lines = src.split("\n")

  for (let n = 0; n < lines.length; n++) {
    const line = lines[n].replace(/\r$/, "")
    if (line.trim() === "") continue
    // flat model: an indented line is sub-detail hanging off an item, and we keep none of it
    if (/^\s/.test(line)) continue

    const heading = HEADING.exec(line)
    if (heading) {
      groups.push({ title: heading[2].trim(), items: [] })
      continue
    }

    const bullet = BULLET.exec(line)
    if (!bullet) throw new Error(`unparseable line ${n + 1}: ${line}`)

    let text = bullet[2].trim()
    let status: Status = "pending"

    const checkbox = CHECKBOX.exec(text)
    if (checkbox) {
      status = checkboxStatus(checkbox[1])
      text = checkbox[2].trim()
    }

    let id: number | undefined
    const suffix = ID_SUFFIX.exec(text)
    if (suffix) {
      id = Number(suffix[1])
      text = text.slice(0, suffix.index).trim()
    }

    if (groups.length === 0) groups.push({ title: "", items: [] })
    groups[groups.length - 1].items.push({ id, text, status })
  }

  return allocate(groups, 1)
}

export function toMarkdown(board: Board, opts?: { ids?: boolean }): string {
  const ids = opts?.ids ?? true
  const lines: string[] = []
  board.groups.forEach((group, index) => {
    // only the first group may run on with no heading; a later untitled one needs a bare "#"
    // or the round trip merges it into the group above
    if (group.title !== "" || index > 0) {
      if (lines.length > 0) lines.push("")
      lines.push(group.title === "" ? "#" : `# ${group.title}`)
    }
    for (const item of group.items) {
      lines.push(`- [${GLYPH[item.status]}] ${item.text}${ids ? ` {#${item.id}}` : ""}`)
    }
  })
  return lines.join("\n")
}

export function normalize(board: Board): Board {
  const groups = board.groups.map((group) => ({
    title: group.title ?? "",
    progress: group.progress,
    items: (group.items ?? []).map((item) => ({
      id: isId(item.id) ? item.id : undefined,
      text: item.text,
      status: coerceStatus(item.status),
    })),
  }))
  return allocate(groups, board.nextId)
}

export function groupProgress(group: Group): number {
  if (group.progress !== undefined) return clamp(group.progress)
  if (group.items.length === 0) return 0
  let done = 0
  let active = 0
  for (const item of group.items) {
    if (item.status === "done") done++
    else if (item.status === "active") active++
  }
  return clamp((done + 0.5 * active) / group.items.length)
}

export function setActive(board: Board, ids: number[], opts?: { also?: boolean }): Board {
  assertIds(board, ids)
  const target = new Set(ids)
  return mapItems(board, (item) => {
    if (target.has(item.id)) return { ...item, status: "active" }
    // single-active invariant: starting an item parks whatever else was running
    if (!opts?.also && item.status === "active") return { ...item, status: "pending" }
    return item
  })
}

export function markDone(board: Board, ids?: number[]): Board {
  if (ids === undefined || ids.length === 0) {
    return mapItems(board, (item) => (item.status === "active" ? { ...item, status: "done" } : item))
  }
  assertIds(board, ids)
  const target = new Set(ids)
  return mapItems(board, (item) => (target.has(item.id) ? { ...item, status: "done" } : item))
}

export function undo(board: Board, ids: number[]): Board {
  assertIds(board, ids)
  const target = new Set(ids)
  return mapItems(board, (item) => (target.has(item.id) ? { ...item, status: "pending" } : item))
}

export function advance(board: Board): { board: Board; started?: Item } {
  const completed = markDone(board)
  for (const group of completed.groups) {
    for (const item of group.items) {
      if (item.status === "pending") {
        return { board: setActive(completed, [item.id]), started: { ...item, status: "active" } }
      }
    }
  }
  return { board: completed }
}

export function addItem(
  board: Board,
  text: string,
  opts?: { group?: string; start?: boolean },
): { board: Board; item: Item } {
  let groups = board.groups
  let index: number

  if (opts?.group === undefined) {
    if (groups.length === 0) groups = [{ title: "", items: [] }]
    index = groups.length - 1
  } else {
    index = findGroup(groups, opts.group)
    if (index === -1) {
      groups = [...groups, { title: opts.group, items: [] }]
      index = groups.length - 1
    }
  }

  const item: Item = { id: board.nextId, text, status: "pending" }
  const next: Board = {
    nextId: board.nextId + 1,
    groups: groups.map((group, i) => (i === index ? { ...group, items: [...group.items, item] } : group)),
  }

  if (!opts?.start) return { board: next, item }
  return { board: setActive(next, [item.id]), item: { ...item, status: "active" } }
}

export function editItem(board: Board, id: number, text: string): Board {
  assertIds(board, [id])
  return mapItems(board, (item) => (item.id === id ? { ...item, text } : item))
}

export function removeItems(board: Board, ids: number[]): Board {
  assertIds(board, ids)
  const target = new Set(ids)
  return {
    ...board,
    groups: board.groups.map((group) => ({ ...group, items: group.items.filter((item) => !target.has(item.id)) })),
  }
}

export function ensureGroup(board: Board, title: string): Board {
  const index = board.groups.findIndex((group) => group.title.toLowerCase() === title.toLowerCase())
  if (index === -1) return { ...board, groups: [...board.groups, { title, items: [] }] }
  // moving the match last is the point of the verb: a later add with no group lands in it
  const groups = [...board.groups]
  const [existing] = groups.splice(index, 1)
  return { ...board, groups: [...groups, existing] }
}

export function setGroupProgress(board: Board, group: string, value: number | "auto"): Board {
  const index = findGroup(board.groups, group)
  if (index === -1) throw new Error(`unknown group: ${group}`)
  return {
    ...board,
    groups: board.groups.map((existing, i) => {
      if (i !== index) return existing
      if (value === "auto") return { title: existing.title, items: existing.items }
      return { ...existing, progress: clamp(value / 100) }
    }),
  }
}

export function parseId(raw: string | number): number {
  if (typeof raw === "number") {
    if (!Number.isInteger(raw)) throw new Error(`invalid item id: ${raw}`)
    return raw
  }
  const match = ID_INPUT.exec(raw.trim())
  if (!match) throw new Error(`invalid item id: ${raw}`)
  return Number(match[1])
}

function allocate(groups: DraftGroup[], nextId: number): Board {
  let next = Number.isFinite(nextId) ? Math.max(1, Math.floor(nextId)) : 1
  for (const group of groups) {
    for (const item of group.items) {
      if (item.id !== undefined && item.id >= next) next = item.id + 1
    }
  }
  // a repeated {#ID} would make every later mutation hit both items, so only the first keeps it
  const used = new Set<number>()
  return {
    groups: groups.map((group) => ({
      ...group,
      items: group.items.map((item) => {
        const id = item.id === undefined || used.has(item.id) ? next++ : item.id
        used.add(id)
        return { id, text: item.text, status: item.status }
      }),
    })),
    nextId: next,
  }
}

function findGroup(groups: Group[], query: string): number {
  const exact = groups.findIndex((group) => group.title === query)
  if (exact !== -1) return exact
  const lower = query.toLowerCase()
  const prefix = groups.findIndex((group) => group.title.toLowerCase().startsWith(lower))
  if (prefix !== -1) return prefix
  const index = Number(query)
  if (Number.isInteger(index) && index >= 1 && index <= groups.length) return index - 1
  return -1
}

function checkboxStatus(marker: string): Status {
  if (marker === "x" || marker === "X") return "done"
  if (marker === "~" || marker === ">" || marker === "/") return "active"
  return "pending"
}

function coerceStatus(raw: unknown): Status {
  if (typeof raw !== "string") return "pending"
  return STATUS_ALIASES[raw.trim().toLowerCase()] ?? "pending"
}

function isId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value)
}

function clamp(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

function assertIds(board: Board, ids: number[]): void {
  const known = new Set<number>()
  for (const group of board.groups) for (const item of group.items) known.add(item.id)
  for (const id of ids) if (!known.has(id)) throw new Error(`unknown item id: ${id}`)
}

function mapItems(board: Board, fn: (item: Item) => Item): Board {
  return { ...board, groups: board.groups.map((group) => ({ ...group, items: group.items.map(fn) })) }
}
