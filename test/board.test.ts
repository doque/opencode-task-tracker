import { describe, expect, test } from "bun:test"
import {
  addItem,
  advance,
  type Board,
  editItem,
  emptyBoard,
  ensureGroup,
  type Group,
  groupProgress,
  markDone,
  normalize,
  parseId,
  parseMarkdown,
  removeItems,
  setActive,
  setGroupProgress,
  toMarkdown,
  undo,
} from "../src/board"

const SAMPLE = `# Research
- [x] Read the repo {#1}
- [~] Draft the model {#2}
- [ ] Confirm design {#3}

# Build
- [ ] Write the server {#4}`

const statuses = (board: Board) => board.groups.flatMap((g) => g.items.map((i) => i.status))
const ids = (board: Board) => board.groups.flatMap((g) => g.items.map((i) => i.id))
const titles = (board: Board) => board.groups.map((g) => g.title)

describe("parse / serialise", () => {
  test("round-trips markdown and preserves ids", () => {
    const board = parseMarkdown(SAMPLE)
    expect(titles(board)).toEqual(["Research", "Build"])
    expect(ids(board)).toEqual([1, 2, 3, 4])
    expect(statuses(board)).toEqual(["done", "active", "pending", "pending"])
    expect(board.nextId).toBe(5)
    expect(toMarkdown(board)).toBe(SAMPLE)
    expect(parseMarkdown(toMarkdown(board))).toEqual(board)
  })

  test("renumbers items whose {#ID} was dropped", () => {
    const board = parseMarkdown("# A\n- [ ] one\n- [ ] two {#7}\n- [ ] three")
    expect(ids(board)).toEqual([8, 7, 9])
    expect(board.nextId).toBe(10)
  })

  test("puts items before any heading in an implicit untitled group", () => {
    const board = parseMarkdown("- [ ] loose\n# A\n- [x] in a")
    expect(titles(board)).toEqual(["", "A"])
    expect(toMarkdown(board)).toBe("- [ ] loose {#1}\n\n# A\n- [x] in a {#2}")
  })

  test("accepts every bullet and checkbox spelling, and plain bullets", () => {
    const board = parseMarkdown("- [X] a\n* [>] b\n+ [/] c\n- plain d\n- [ ] e")
    expect(statuses(board)).toEqual(["done", "active", "active", "pending", "pending"])
    expect(board.groups[0].items[3].text).toBe("plain d")
  })

  test("reads an empty checkbox as pending instead of item text", () => {
    const board = parseMarkdown("- [] write it\n- []tight\n- [ ] spaced")
    expect(board.groups[0].items.map((i) => i.text)).toEqual(["write it", "tight", "spaced"])
    expect(statuses(board)).toEqual(["pending", "pending", "pending"])
  })

  test("reallocates a duplicate {#ID} so every id addresses one item", () => {
    const board = parseMarkdown("# A\n- [ ] a {#1}\n- [ ] b {#1}\n- [ ] c {#2}")
    expect(ids(board)).toEqual([1, 3, 2])
    expect(board.nextId).toBe(4)
    expect(statuses(markDone(board, [1]))).toEqual(["done", "pending", "pending"])
    expect(editItem(board, 1, "X").groups[0].items.map((i) => i.text)).toEqual(["X", "b", "c"])
  })

  test("keeps an untitled group that follows a titled one through the round trip", () => {
    const board: Board = {
      groups: [
        { title: "A", items: [{ id: 1, text: "a", status: "pending" }] },
        { title: "", items: [{ id: 2, text: "loose", status: "pending" }] },
      ],
      nextId: 3,
    }
    expect(toMarkdown(board)).toBe("# A\n- [ ] a {#1}\n\n#\n- [ ] loose {#2}")
    expect(parseMarkdown(toMarkdown(board))).toEqual(board)
    expect(titles(parseMarkdown("# A\n- [ ] a\n#\n- [ ] b"))).toEqual(["A", ""])
  })

  test("drops indented continuation lines and blank lines", () => {
    const board = parseMarkdown("- [ ] one\n    chatter about one\n\n\t- [ ] nested\n- [ ] two")
    expect(board.groups[0].items.map((i) => i.text)).toEqual(["one", "two"])
  })

  test("throws naming the 1-based line number of an unparseable line", () => {
    expect(() => parseMarkdown("# A\n- [ ] ok\nnot a bullet")).toThrow(/line 3/)
  })

  test("omits ids when asked, and round-trips an empty board", () => {
    const board = parseMarkdown(SAMPLE)
    expect(toMarkdown(board, { ids: false })).toContain("- [x] Read the repo\n")
    expect(toMarkdown(board, { ids: false })).not.toContain("{#")
    expect(toMarkdown(emptyBoard())).toBe("")
    expect(parseMarkdown("")).toEqual(emptyBoard())
  })
})

describe("normalize", () => {
  test("coerces loose status aliases and backfills ids", () => {
    const loose = {
      groups: [
        {
          title: "Phase",
          items: [
            { text: "a", status: "in_progress" },
            { text: "b", status: "in-progress" },
            { text: "c", status: "doing" },
            { text: "d", status: "working" },
            { text: "e", status: "completed" },
            { text: "f", status: "complete" },
            { text: "g", status: "checked" },
            { text: "h", status: "banana" },
            { id: 9, text: "i", status: "done" },
          ],
        },
      ],
      nextId: 1,
    } as unknown as Board

    const board = normalize(loose)
    expect(statuses(board)).toEqual([
      "active",
      "active",
      "active",
      "active",
      "done",
      "done",
      "done",
      "pending",
      "done",
    ])
    expect(ids(board)).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 9])
    expect(board.nextId).toBe(18)
  })

  test("reallocates ids repeated in a stored board", () => {
    const board = normalize({
      groups: [
        {
          title: "",
          items: [
            { id: 5, text: "a", status: "done" },
            { id: 5, text: "b", status: "pending" },
          ],
        },
      ],
      nextId: 1,
    })
    expect(ids(board)).toEqual([5, 6])
    expect(board.nextId).toBe(7)
  })

  test("never lowers nextId below the ids already in use", () => {
    const board = normalize({ groups: [{ title: "", items: [{ id: 40, text: "a", status: "done" }] }], nextId: 2 })
    expect(board.nextId).toBe(41)
  })
})

describe("groupProgress", () => {
  test("computes (done + half active) / total without an override", () => {
    const group: Group = {
      title: "",
      items: [
        { id: 1, text: "a", status: "done" },
        { id: 2, text: "b", status: "done" },
        { id: 3, text: "c", status: "active" },
        { id: 4, text: "d", status: "pending" },
      ],
    }
    expect(groupProgress(group)).toBe(0.625)
    expect(groupProgress({ ...group, progress: 0.9 })).toBe(0.9)
    expect(groupProgress({ ...group, progress: 5 })).toBe(1)
  })

  test("is 0 for an empty group", () => {
    expect(groupProgress({ title: "", items: [] })).toBe(0)
    expect(groupProgress({ title: "", items: [], progress: 0.5 })).toBe(0.5)
  })
})

describe("mutations", () => {
  const board = parseMarkdown("# A\n- [~] a {#1}\n- [ ] b {#2}\n# B\n- [ ] c {#3}")

  test("setActive demotes every other active item", () => {
    expect(statuses(setActive(board, [3]))).toEqual(["pending", "pending", "active"])
    expect(statuses(setActive(board, [3], { also: true }))).toEqual(["active", "pending", "active"])
  })

  test("markDone with no ids completes every active item", () => {
    expect(statuses(markDone(board))).toEqual(["done", "pending", "pending"])
    expect(statuses(markDone(board, [2, 3]))).toEqual(["active", "done", "done"])
  })

  test("undo returns items to pending", () => {
    expect(statuses(undo(markDone(board), [1]))).toEqual(["pending", "pending", "pending"])
  })

  test("advance completes the active item and starts the next pending one", () => {
    const first = advance(board)
    expect(first.started).toEqual({ id: 2, text: "b", status: "active" })
    expect(statuses(first.board)).toEqual(["done", "active", "pending"])
  })

  test("advance crosses group boundaries", () => {
    const board = parseMarkdown("# A\n- [x] a {#1}\n- [~] b {#2}\n# B\n- [ ] c {#3}")
    const result = advance(board)
    expect(result.started).toEqual({ id: 3, text: "c", status: "active" })
    expect(statuses(result.board)).toEqual(["done", "done", "active"])
  })

  test("advance reports nothing started once the board is finished", () => {
    const result = advance(parseMarkdown("- [~] a {#1}"))
    expect(result.started).toBeUndefined()
    expect(statuses(result.board)).toEqual(["done"])
    expect(advance(result.board).started).toBeUndefined()
    expect(advance(emptyBoard()).started).toBeUndefined()
  })

  test("editItem and removeItems", () => {
    expect(editItem(board, 2, "renamed").groups[0].items[1].text).toBe("renamed")
    expect(ids(removeItems(board, [1, 3]))).toEqual([2])
    expect(removeItems(board, [1, 3]).nextId).toBe(4)
  })

  test("throws on an unknown id, before touching the board", () => {
    expect(() => setActive(board, [1, 99])).toThrow(/unknown item id: 99/)
    expect(() => markDone(board, [99])).toThrow(/unknown item id: 99/)
    expect(() => undo(board, [99])).toThrow(/unknown item id: 99/)
    expect(() => editItem(board, 99, "x")).toThrow(/unknown item id: 99/)
    expect(() => removeItems(board, [1, 99])).toThrow(/unknown item id: 99/)
    expect(toMarkdown(board)).toBe("# A\n- [~] a {#1}\n- [ ] b {#2}\n\n# B\n- [ ] c {#3}")
  })

  test("leaves the input board untouched, down to its nested objects", () => {
    const snapshot = structuredClone(board)
    setActive(board, [3])
    markDone(board)
    undo(board, [1])
    advance(board)
    editItem(board, 2, "renamed")
    removeItems(board, [1])
    addItem(board, "d", { group: "A", start: true })
    ensureGroup(board, "A")
    setGroupProgress(board, "A", 50)
    expect(board).toEqual(snapshot)
  })

  test("replaces the objects it changes rather than sharing them", () => {
    const started = setActive(board, [3])
    expect(started.groups[1]).not.toBe(board.groups[1])
    expect(started.groups[1].items[0]).not.toBe(board.groups[1].items[0])

    const renamed = editItem(board, 1, "renamed")
    expect(renamed.groups[0].items[0]).not.toBe(board.groups[0].items[0])
    expect(board.groups[0].items[0].text).toBe("a")

    const removed = removeItems(board, [1])
    expect(removed.groups[0]).not.toBe(board.groups[0])
    expect(removed.groups[0].items).not.toBe(board.groups[0].items)

    const added = addItem(board, "d").board
    expect(added.groups[1]).not.toBe(board.groups[1])
    expect(added.groups[1].items).not.toBe(board.groups[1].items)

    const pinned = setGroupProgress(board, "A", 50)
    expect(pinned.groups[0]).not.toBe(board.groups[0])
    expect(board.groups[0].progress).toBeUndefined()
  })
})

describe("addItem", () => {
  const board = parseMarkdown("# Research\n- [ ] a {#1}\n# Build\n- [ ] b {#2}")

  test("appends to the last group when none is named", () => {
    const { board: next, item } = addItem(board, "c")
    expect(item).toEqual({ id: 3, text: "c", status: "pending" })
    expect(next.groups[1].items.map((i) => i.text)).toEqual(["b", "c"])
    expect(next.nextId).toBe(4)
  })

  test("creates an untitled group when the board has none", () => {
    const { board: next } = addItem(emptyBoard(), "first")
    expect(titles(next)).toEqual([""])
    expect(next.groups[0].items.map((i) => i.text)).toEqual(["first"])
  })

  test("resolves a group by case-insensitive title prefix", () => {
    const { board: next } = addItem(board, "c", { group: "res" })
    expect(titles(next)).toEqual(["Research", "Build"])
    expect(next.groups[0].items.map((i) => i.text)).toEqual(["a", "c"])
  })

  test("resolves a group by 1-based index string", () => {
    const { board: next } = addItem(board, "c", { group: "2" })
    expect(titles(next)).toEqual(["Research", "Build"])
    expect(next.groups[1].items.map((i) => i.text)).toEqual(["b", "c"])
  })

  test("creates the group when nothing matches", () => {
    const { board: next } = addItem(board, "c", { group: "Ship" })
    expect(titles(next)).toEqual(["Research", "Build", "Ship"])
    expect(next.groups[2].items.map((i) => i.text)).toEqual(["c"])
  })

  test("start holds the single-active invariant", () => {
    const started = parseMarkdown("- [~] a {#1}")
    const { board: next, item } = addItem(started, "b", { start: true })
    expect(item.status).toBe("active")
    expect(statuses(next)).toEqual(["pending", "active"])
  })
})

describe("groups", () => {
  const board = parseMarkdown("# A\n- [ ] a {#1}\n# B\n- [ ] b {#2}")

  test("ensureGroup appends a new group", () => {
    expect(titles(ensureGroup(board, "C"))).toEqual(["A", "B", "C"])
  })

  test("ensureGroup moves a case-insensitive match last so later adds land in it", () => {
    const next = ensureGroup(board, "a")
    expect(titles(next)).toEqual(["B", "A"])
    expect(next.groups[1].items.map((i) => i.text)).toEqual(["a"])
    expect(addItem(next, "c").board.groups[1].items.map((i) => i.text)).toEqual(["a", "c"])
  })

  test("setGroupProgress pins 0-100 and auto clears it", () => {
    const pinned = setGroupProgress(board, "A", 50)
    expect(groupProgress(pinned.groups[0])).toBe(0.5)
    expect(groupProgress(setGroupProgress(pinned, "A", 140).groups[0])).toBe(1)
    const auto = setGroupProgress(pinned, "A", "auto")
    expect(auto.groups[0].progress).toBeUndefined()
    expect(groupProgress(auto.groups[0])).toBe(0)
  })

  test("setGroupProgress throws on an unknown group", () => {
    expect(() => setGroupProgress(board, "nope", 10)).toThrow(/unknown group: nope/)
  })
})

describe("parseId", () => {
  test("accepts every spelling of an id", () => {
    expect([4, "4", " #4 ", "{#4}"].map((raw) => parseId(raw))).toEqual([4, 4, 4, 4])
  })

  test("throws on junk", () => {
    expect(() => parseId("abc")).toThrow(/invalid item id/)
    expect(() => parseId(1.5)).toThrow(/invalid item id/)
  })
})
