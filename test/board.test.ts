import assert from "node:assert/strict"
import { describe, test } from "node:test"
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
    assert.deepEqual(titles(board), ["Research", "Build"])
    assert.deepEqual(ids(board), [1, 2, 3, 4])
    assert.deepEqual(statuses(board), ["done", "active", "pending", "pending"])
    assert.equal(board.nextId, 5)
    assert.equal(toMarkdown(board), SAMPLE)
    assert.deepEqual(parseMarkdown(toMarkdown(board)), board)
  })

  test("renumbers items whose {#ID} was dropped", () => {
    const board = parseMarkdown("# A\n- [ ] one\n- [ ] two {#7}\n- [ ] three")
    assert.deepEqual(ids(board), [8, 7, 9])
    assert.equal(board.nextId, 10)
  })

  test("puts items before any heading in an implicit untitled group", () => {
    const board = parseMarkdown("- [ ] loose\n# A\n- [x] in a")
    assert.deepEqual(titles(board), ["", "A"])
    assert.equal(toMarkdown(board), "- [ ] loose {#1}\n\n# A\n- [x] in a {#2}")
  })

  test("accepts every bullet and checkbox spelling, and plain bullets", () => {
    const board = parseMarkdown("- [X] a\n* [>] b\n+ [/] c\n- plain d\n- [ ] e")
    assert.deepEqual(statuses(board), ["done", "active", "active", "pending", "pending"])
    assert.equal(board.groups[0].items[3].text, "plain d")
  })

  test("reads an empty checkbox as pending instead of item text", () => {
    const board = parseMarkdown("- [] write it\n- []tight\n- [ ] spaced")
    assert.deepEqual(
      board.groups[0].items.map((i) => i.text),
      ["write it", "tight", "spaced"],
    )
    assert.deepEqual(statuses(board), ["pending", "pending", "pending"])
  })

  test("reallocates a duplicate {#ID} so every id addresses one item", () => {
    const board = parseMarkdown("# A\n- [ ] a {#1}\n- [ ] b {#1}\n- [ ] c {#2}")
    assert.deepEqual(ids(board), [1, 3, 2])
    assert.equal(board.nextId, 4)
    assert.deepEqual(statuses(markDone(board, [1])), ["done", "pending", "pending"])
    assert.deepEqual(
      editItem(board, 1, "X").groups[0].items.map((i) => i.text),
      ["X", "b", "c"],
    )
  })

  test("keeps an untitled group that follows a titled one through the round trip", () => {
    const board: Board = {
      groups: [
        { title: "A", items: [{ id: 1, text: "a", status: "pending" }] },
        { title: "", items: [{ id: 2, text: "loose", status: "pending" }] },
      ],
      nextId: 3,
    }
    assert.equal(toMarkdown(board), "# A\n- [ ] a {#1}\n\n#\n- [ ] loose {#2}")
    assert.deepEqual(parseMarkdown(toMarkdown(board)), board)
    assert.deepEqual(titles(parseMarkdown("# A\n- [ ] a\n#\n- [ ] b")), ["A", ""])
  })

  test("drops indented continuation lines and blank lines", () => {
    const board = parseMarkdown("- [ ] one\n    chatter about one\n\n\t- [ ] nested\n- [ ] two")
    assert.deepEqual(
      board.groups[0].items.map((i) => i.text),
      ["one", "two"],
    )
  })

  test("throws naming the 1-based line number of an unparseable line", () => {
    assert.throws(() => parseMarkdown("# A\n- [ ] ok\nnot a bullet"), /line 3/)
  })

  test("omits ids when asked, and round-trips an empty board", () => {
    const board = parseMarkdown(SAMPLE)
    assert.ok(toMarkdown(board, { ids: false }).includes("- [x] Read the repo\n"))
    assert.ok(!toMarkdown(board, { ids: false }).includes("{#"))
    assert.equal(toMarkdown(emptyBoard()), "")
    assert.deepEqual(parseMarkdown(""), emptyBoard())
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
    assert.deepEqual(statuses(board), [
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
    assert.deepEqual(ids(board), [10, 11, 12, 13, 14, 15, 16, 17, 9])
    assert.equal(board.nextId, 18)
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
    assert.deepEqual(ids(board), [5, 6])
    assert.equal(board.nextId, 7)
  })

  test("never lowers nextId below the ids already in use", () => {
    const board = normalize({ groups: [{ title: "", items: [{ id: 40, text: "a", status: "done" }] }], nextId: 2 })
    assert.equal(board.nextId, 41)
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
    assert.equal(groupProgress(group), 0.625)
    assert.equal(groupProgress({ ...group, progress: 0.9 }), 0.9)
    assert.equal(groupProgress({ ...group, progress: 5 }), 1)
  })

  test("is 0 for an empty group", () => {
    assert.equal(groupProgress({ title: "", items: [] }), 0)
    assert.equal(groupProgress({ title: "", items: [], progress: 0.5 }), 0.5)
  })
})

describe("mutations", () => {
  const board = parseMarkdown("# A\n- [~] a {#1}\n- [ ] b {#2}\n# B\n- [ ] c {#3}")

  test("setActive demotes every other active item", () => {
    assert.deepEqual(statuses(setActive(board, [3])), ["pending", "pending", "active"])
    assert.deepEqual(statuses(setActive(board, [3], { also: true })), ["active", "pending", "active"])
  })

  test("markDone with no ids completes every active item", () => {
    assert.deepEqual(statuses(markDone(board)), ["done", "pending", "pending"])
    assert.deepEqual(statuses(markDone(board, [2, 3])), ["active", "done", "done"])
  })

  test("undo returns items to pending", () => {
    assert.deepEqual(statuses(undo(markDone(board), [1])), ["pending", "pending", "pending"])
  })

  test("advance completes the active item and starts the next pending one", () => {
    const first = advance(board)
    assert.deepEqual(first.started, { id: 2, text: "b", status: "active" })
    assert.deepEqual(statuses(first.board), ["done", "active", "pending"])
  })

  test("advance crosses group boundaries", () => {
    const board = parseMarkdown("# A\n- [x] a {#1}\n- [~] b {#2}\n# B\n- [ ] c {#3}")
    const result = advance(board)
    assert.deepEqual(result.started, { id: 3, text: "c", status: "active" })
    assert.deepEqual(statuses(result.board), ["done", "done", "active"])
  })

  test("advance reports nothing started once the board is finished", () => {
    const result = advance(parseMarkdown("- [~] a {#1}"))
    assert.equal(result.started, undefined)
    assert.deepEqual(statuses(result.board), ["done"])
    assert.equal(advance(result.board).started, undefined)
    assert.equal(advance(emptyBoard()).started, undefined)
  })

  test("editItem and removeItems", () => {
    assert.equal(editItem(board, 2, "renamed").groups[0].items[1].text, "renamed")
    assert.deepEqual(ids(removeItems(board, [1, 3])), [2])
    assert.equal(removeItems(board, [1, 3]).nextId, 4)
  })

  test("throws on an unknown id, before touching the board", () => {
    assert.throws(() => setActive(board, [1, 99]), /unknown item id: 99/)
    assert.throws(() => markDone(board, [99]), /unknown item id: 99/)
    assert.throws(() => undo(board, [99]), /unknown item id: 99/)
    assert.throws(() => editItem(board, 99, "x"), /unknown item id: 99/)
    assert.throws(() => removeItems(board, [1, 99]), /unknown item id: 99/)
    assert.equal(toMarkdown(board), "# A\n- [~] a {#1}\n- [ ] b {#2}\n\n# B\n- [ ] c {#3}")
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
    assert.deepEqual(board, snapshot)
  })

  test("replaces the objects it changes rather than sharing them", () => {
    const started = setActive(board, [3])
    assert.notEqual(started.groups[1], board.groups[1])
    assert.notEqual(started.groups[1].items[0], board.groups[1].items[0])

    const renamed = editItem(board, 1, "renamed")
    assert.notEqual(renamed.groups[0].items[0], board.groups[0].items[0])
    assert.equal(board.groups[0].items[0].text, "a")

    const removed = removeItems(board, [1])
    assert.notEqual(removed.groups[0], board.groups[0])
    assert.notEqual(removed.groups[0].items, board.groups[0].items)

    const added = addItem(board, "d").board
    assert.notEqual(added.groups[1], board.groups[1])
    assert.notEqual(added.groups[1].items, board.groups[1].items)

    const pinned = setGroupProgress(board, "A", 50)
    assert.notEqual(pinned.groups[0], board.groups[0])
    assert.equal(board.groups[0].progress, undefined)
  })
})

describe("addItem", () => {
  const board = parseMarkdown("# Research\n- [ ] a {#1}\n# Build\n- [ ] b {#2}")

  test("appends to the last group when none is named", () => {
    const { board: next, item } = addItem(board, "c")
    assert.deepEqual(item, { id: 3, text: "c", status: "pending" })
    assert.deepEqual(
      next.groups[1].items.map((i) => i.text),
      ["b", "c"],
    )
    assert.equal(next.nextId, 4)
  })

  test("creates an untitled group when the board has none", () => {
    const { board: next } = addItem(emptyBoard(), "first")
    assert.deepEqual(titles(next), [""])
    assert.deepEqual(
      next.groups[0].items.map((i) => i.text),
      ["first"],
    )
  })

  test("resolves a group by case-insensitive title prefix", () => {
    const { board: next } = addItem(board, "c", { group: "res" })
    assert.deepEqual(titles(next), ["Research", "Build"])
    assert.deepEqual(
      next.groups[0].items.map((i) => i.text),
      ["a", "c"],
    )
  })

  test("resolves a group by 1-based index string", () => {
    const { board: next } = addItem(board, "c", { group: "2" })
    assert.deepEqual(titles(next), ["Research", "Build"])
    assert.deepEqual(
      next.groups[1].items.map((i) => i.text),
      ["b", "c"],
    )
  })

  test("creates the group when nothing matches", () => {
    const { board: next } = addItem(board, "c", { group: "Ship" })
    assert.deepEqual(titles(next), ["Research", "Build", "Ship"])
    assert.deepEqual(
      next.groups[2].items.map((i) => i.text),
      ["c"],
    )
  })

  test("start holds the single-active invariant", () => {
    const started = parseMarkdown("- [~] a {#1}")
    const { board: next, item } = addItem(started, "b", { start: true })
    assert.equal(item.status, "active")
    assert.deepEqual(statuses(next), ["pending", "active"])
  })
})

describe("groups", () => {
  const board = parseMarkdown("# A\n- [ ] a {#1}\n# B\n- [ ] b {#2}")

  test("ensureGroup appends a new group", () => {
    assert.deepEqual(titles(ensureGroup(board, "C")), ["A", "B", "C"])
  })

  test("ensureGroup moves a case-insensitive match last so later adds land in it", () => {
    const next = ensureGroup(board, "a")
    assert.deepEqual(titles(next), ["B", "A"])
    assert.deepEqual(
      next.groups[1].items.map((i) => i.text),
      ["a"],
    )
    assert.deepEqual(
      addItem(next, "c").board.groups[1].items.map((i) => i.text),
      ["a", "c"],
    )
  })

  test("setGroupProgress pins 0-100 and auto clears it", () => {
    const pinned = setGroupProgress(board, "A", 50)
    assert.equal(groupProgress(pinned.groups[0]), 0.5)
    assert.equal(groupProgress(setGroupProgress(pinned, "A", 140).groups[0]), 1)
    const auto = setGroupProgress(pinned, "A", "auto")
    assert.equal(auto.groups[0].progress, undefined)
    assert.equal(groupProgress(auto.groups[0]), 0)
  })

  test("setGroupProgress throws on an unknown group", () => {
    assert.throws(() => setGroupProgress(board, "nope", 10), /unknown group: nope/)
  })
})

describe("parseId", () => {
  test("accepts every spelling of an id", () => {
    assert.deepEqual(
      [4, "4", " #4 ", "{#4}"].map((raw) => parseId(raw)),
      [4, 4, 4, 4],
    )
  })

  test("throws on junk", () => {
    assert.throws(() => parseId("abc"), /invalid item id/)
    assert.throws(() => parseId(1.5), /invalid item id/)
  })
})
