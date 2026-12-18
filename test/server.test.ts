import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { Plugin } from "@opencode/plugin"
import plugin, { INSTRUCTIONS } from "../src/index"

type Instructions = string | { selected: string; unselected: string }
type StubAgent = { id: string; hidden: boolean; instructions?: Instructions }
type StubTool = {
  name: string
  execute: (input: unknown, context: { sessionID: string }) => Promise<{ content: string }>
}

type StubInput = {
  parents?: Record<string, string | undefined>
  stored?: Record<string, string>
  agents?: StubAgent[]
  options?: Record<string, unknown>
  fail?: "rpc" | "tool" | "agent"
  defer?: boolean
  onToolsReady?: (tools: StubTool[]) => void
}

function stubContext(input: StubInput = {}) {
  const store = new Map<string, string>(Object.entries(input.stored ?? {}))
  const tools: StubTool[] = []
  const agents = input.agents ?? []
  const emitted: { name: string; data: unknown }[] = []
  const disposed: string[] = []
  let handlers: Record<string, (input: unknown) => Promise<unknown>> = {}

  // Two microtasks late, which holds setup's registration window open long enough
  // for a tool call to land inside it.
  const later = <T>(value: T) =>
    new Promise<T>((resolve) => queueMicrotask(() => queueMicrotask(() => resolve(value))))

  const ctx = {
    options: input.options ?? {},
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        if (input.parents && !(sessionID in input.parents)) throw new Error("no such session")
        return { id: sessionID, parentID: input.parents?.[sessionID] }
      },
    },
    storage: {
      get: async (storageKey: string) => store.get(storageKey),
      set: async (storageKey: string, value: string) => void store.set(storageKey, value),
    },
    rpc: {
      register: async (_definition: unknown, registered: Record<string, (input: unknown) => Promise<unknown>>) => {
        if (input.fail === "rpc") throw new Error("rpc.register failed")
        handlers = registered
        const registration = {
          events: { emit: async (name: string, data: unknown) => void emitted.push({ name, data }) },
          dispose: async () => void disposed.push("rpc"),
        }
        return input.defer ? later(registration) : registration
      },
    },
    tool: {
      transform: async (apply: (editor: { namespace: () => void; add: (tool: StubTool) => void }) => void) => {
        if (input.fail === "tool") throw new Error("tool.transform failed")
        apply({ namespace: () => {}, add: (tool) => void tools.push(tool) })
        input.onToolsReady?.(tools)
        return { dispose: async () => void disposed.push("tools") }
      },
    },
    agent: {
      transform: async (
        apply: (editor: {
          list: () => StubAgent[]
          update: (id: string, mutate: (agent: StubAgent) => void) => void
        }) => void,
      ) => {
        if (input.fail === "agent") throw new Error("agent.transform failed")
        apply({
          list: () => agents,
          update: (id, mutate) => {
            const agent = agents.find((candidate) => candidate.id === id)
            if (agent) mutate(agent)
          },
        })
        const registration = { dispose: async () => void disposed.push("agents") }
        return input.defer ? later(registration) : registration
      },
    },
  }

  return { ctx, tools, agents, emitted, disposed, store, rpc: () => handlers }
}

const start = (stub: ReturnType<typeof stubContext>) =>
  Promise.resolve(plugin.setup(stub.ctx as unknown as Plugin.Context))

async function setup(input: StubInput = {}) {
  const stub = stubContext(input)
  const cleanup = await start(stub)
  return {
    ...stub,
    cleanup: async () => {
      if (typeof cleanup === "function") await cleanup()
    },
  }
}

const call = (tools: StubTool[], name: string, input: unknown, sessionID: string) =>
  tools.find((tool) => tool.name === name)!.execute(input, { sessionID })

const copies = (instructions: Instructions | undefined) =>
  typeof instructions === "string" ? instructions.split(INSTRUCTIONS).length - 1 : 0

const TREE = { root: undefined, child: "root", grand: "child" }

describe("set guard", () => {
  test("refuses a child session and leaves the parent's board untouched", async () => {
    const stub = await setup({ parents: TREE })
    await call(stub.tools, "set", { plan: "# Parent\n- [ ] p1" }, "root")
    const stored = stub.store.get("board/root")

    const refusal = await call(stub.tools, "set", { plan: "# Sub\n- [ ] s1" }, "child").catch((error: Error) => error)
    assert.ok(refusal instanceof Error)
    assert.ok((refusal as Error).message.includes("a subagent cannot replace it"))
    assert.ok((refusal as Error).message.includes("task_tracker_update"))
    assert.ok((refusal as Error).message.includes("tools.task_tracker.update"))

    await assert.rejects(call(stub.tools, "set", { plan: "# Sub\n- [ ] s1" }, "grand"))
    assert.equal(stub.store.get("board/root"), stored!)
    assert.deepEqual([...stub.store.keys()], ["board/root"])
  })

  test("lets the root session replace the whole board", async () => {
    const stub = await setup({ parents: TREE })
    assert.equal((await call(stub.tools, "set", { plan: "# A\n- [ ] a1" }, "root")).content, "# A\n- [ ] a1 {#1}")
    assert.equal((await call(stub.tools, "set", { plan: "# B\n- [ ] b1" }, "root")).content, "# B\n- [ ] b1 {#1}")
  })

  test("a child still contributes through update and reads the shared board", async () => {
    const stub = await setup({ parents: TREE })
    await call(stub.tools, "set", { plan: "# Parent\n- [ ] p1" }, "root")

    const updated = await call(stub.tools, "update", { add: [{ text: "s1" }] }, "child")
    assert.ok(updated.content.includes("p1 {#1}"))
    assert.ok(updated.content.includes("s1 {#2}"))

    assert.equal((await call(stub.tools, "get", {}, "grand")).content, updated.content)
    assert.deepEqual([...stub.store.keys()], ["board/root"])
  })
})

describe("update guard", () => {
  const seeded = async () => {
    const stub = await setup({ parents: TREE })
    await call(stub.tools, "set", { plan: "# Parent\n- [~] p1\n- [ ] p2" }, "root")
    return stub
  }

  // every door onto the board's active marker, including the two that reach it sideways
  for (const [label, input] of [
    ["next", { next: true }],
    ["start", { start: [1] }],
    ["start with no ids, which parks everything", { start: [] }],
    ["done with no ids, which completes whatever is active", { done: [] }],
    ["add's own start flag", { add: [{ text: "mine", start: true }] }],
    ["a combined call that would otherwise half-apply", { add: [{ text: "mine" }], next: true }],
  ] as const) {
    test(`refuses ${label} from a child, leaving the stored board byte-identical`, async () => {
      const stub = await seeded()
      const before = stub.store.get("board/root")!
      const emitted = stub.emitted.length

      await assert.rejects(call(stub.tools, "update", input, "child"), /subagent cannot use/)
      await assert.rejects(call(stub.tools, "update", input, "grand"), /subagent cannot use/)
      assert.equal(stub.store.get("board/root"), before)
      assert.equal(stub.emitted.length, emitted)
    })
  }

  // naming an id is not enough: {#1} is the parent's active item, so these reach its marker
  for (const [label, input] of [
    ["undo", { undo: [1] }],
    ["remove", { remove: [1] }],
    ["done", { done: [1] }],
    ["edit", { edit: [{ id: 1, text: "renamed" }] }],
    ["done alongside an id of its own", { done: [1, 3] }],
  ] as const) {
    test(`refuses ${label} aimed at the parent's active item`, async () => {
      const stub = await seeded()
      await call(stub.tools, "update", { add: [{ text: "mine" }] }, "child")
      const before = stub.store.get("board/root")!
      const emitted = stub.emitted.length

      await assert.rejects(call(stub.tools, "update", input, "child"), /active \{#1\}/)
      assert.equal(stub.store.get("board/root"), before)
      assert.equal(stub.emitted.length, emitted)
    })
  }

  test("the same verbs still work on pending and done items", async () => {
    const stub = await seeded()
    // {#2} is pending; {#3} is the child's own, and completing it makes it done
    await call(stub.tools, "update", { add: [{ text: "mine" }] }, "child")
    assert.ok(
      (await call(stub.tools, "update", { edit: [{ id: 3, text: "mine, renamed" }] }, "child")).content.includes(
        "- [ ] mine, renamed {#3}",
      ),
    )
    assert.ok((await call(stub.tools, "update", { done: [3] }, "child")).content.includes("- [x] mine, renamed {#3}"))
    assert.ok(
      (await call(stub.tools, "update", { edit: [{ id: 3, text: "mine" }] }, "child")).content.includes(
        "- [x] mine {#3}",
      ),
    )
    assert.ok((await call(stub.tools, "update", { undo: [3] }, "child")).content.includes("- [ ] mine {#3}"))
    const removed = await call(stub.tools, "update", { remove: [2, 3] }, "child")

    assert.equal(removed.content, "# Parent\n- [~] p1 {#1}")
  })

  // there is no group-removal verb, so a new group is litter the child cannot undo
  for (const [label, group] of [
    ["matches an existing group", "parent"],
    ["matches nothing", "Mine"],
  ] as const) {
    test(`refuses group from a child when it ${label}`, async () => {
      const stub = await setup({ parents: TREE })
      await call(stub.tools, "set", { plan: "# Parent\n- [~] p1\n\n# Later\n- [ ] l1" }, "root")
      const before = stub.store.get("board/root")!
      const emitted = stub.emitted.length

      await assert.rejects(
        call(stub.tools, "update", { group, add: [{ text: "m1" }] }, "child"),
        /cannot use group/,
      )
      assert.equal(stub.store.get("board/root"), before)
      assert.equal(stub.emitted.length, emitted)
    })
  }

  test("a child makes a group through add instead, as the refusal says to", async () => {
    const stub = await seeded()
    const created = await call(stub.tools, "update", { add: [{ text: "m1", group: "Mine" }] }, "child")
    assert.equal(created.content, "# Parent\n- [~] p1 {#1}\n- [ ] p2 {#2}\n\n# Mine\n- [ ] m1 {#3}")
  })

  test("refuses progress, which resolves on a title prefix", async () => {
    const stub = await seeded()
    const before = stub.store.get("board/root")!

    await assert.rejects(
      call(stub.tools, "update", { progress: [{ group: "P", value: 90 }] }, "child"),
      /progress/,
    )
    assert.equal(stub.store.get("board/root"), before)
    assert.notEqual(
      (await call(stub.tools, "update", { progress: [{ group: "P", value: 90 }] }, "root")).content,
      undefined,
    )
  })

  test("the refusal names every offending verb and what to do instead", async () => {
    const stub = await seeded()
    const refusal = (await call(stub.tools, "update", { next: true, start: [1] }, "child").catch(
      (error: Error) => error,
    )) as Error
    assert.ok(refusal.message.includes("next or start"))
    assert.ok(refusal.message.includes("done: [id]"))
  })

  test("a child still adds, edits and completes its own items", async () => {
    const stub = await seeded()
    assert.ok((await call(stub.tools, "update", { add: [{ text: "mine" }] }, "child")).content.includes("mine {#3}"))
    await call(stub.tools, "update", { edit: [{ id: 3, text: "mine, renamed" }] }, "grand")
    const finished = await call(stub.tools, "update", { done: [3] }, "child")

    assert.ok(finished.content.includes("- [x] mine, renamed {#3}"))
    // the parent's active marker survived all three
    assert.ok(finished.content.includes("- [~] p1 {#1}"))
  })

  test("the root session is held by none of it", async () => {
    const stub = await setup({ parents: TREE })
    await call(stub.tools, "set", { plan: "# Parent\n- [~] p1\n\n# Later\n- [ ] l1" }, "root")

    assert.ok((await call(stub.tools, "update", { undo: [1] }, "root")).content.includes("- [ ] p1 {#1}"))
    await call(stub.tools, "update", { start: [1] }, "root")
    assert.ok((await call(stub.tools, "update", { done: [1] }, "root")).content.includes("- [x] p1 {#1}"))
    assert.ok(
      (await call(stub.tools, "update", { edit: [{ id: 1, text: "renamed" }] }, "root")).content.includes(
        "- [x] renamed {#1}",
      ),
    )
    assert.equal(
      (await call(stub.tools, "update", { group: "parent" }, "root")).content,
      "# Later\n- [ ] l1 {#2}\n\n# Parent\n- [x] renamed {#1}",
    )
    await call(stub.tools, "update", { progress: [{ group: "P", value: 90 }] }, "root")
    assert.equal(
      (await call(stub.tools, "update", { remove: [1] }, "root")).content,
      "# Later\n- [ ] l1 {#2}\n\n# Parent",
    )
  })

  test("the root session still advances and re-points the board", async () => {
    const stub = await seeded()
    const advanced = await call(stub.tools, "update", { next: true }, "root")
    assert.ok(advanced.content.includes("started: p2 {#2}"))
    assert.ok(advanced.content.includes("- [x] p1 {#1}"))

    const started = await call(stub.tools, "update", { start: [1] }, "root")
    assert.equal(started.content, "# Parent\n- [~] p1 {#1}\n- [ ] p2 {#2}")
  })
})

describe("root session resolution", () => {
  test("a grandchild writes to the root's board", async () => {
    const stub = await setup({ parents: TREE })
    await call(stub.tools, "update", { add: [{ text: "from a grandchild" }] }, "grand")
    assert.deepEqual([...stub.store.keys()], ["board/root"])
  })

  test("the rpc handler resolves a child to the root's board", async () => {
    const stub = await setup({ parents: TREE })
    await call(stub.tools, "set", { plan: "# Parent\n- [ ] p1" }, "root")
    const result = (await stub.rpc().get({ sessionID: "grand" })) as { board: string }
    assert.equal(result.board, stub.store.get("board/root")!)
  })

  test("a parentage cycle terminates on one board", async () => {
    const stub = await setup({ parents: { a: "b", b: "a" } })
    await call(stub.tools, "update", { add: [{ text: "x" }] }, "a")
    assert.equal([...stub.store.keys()].length, 1)
    assert.match([...stub.store.keys()][0], /^board\/(a|b)$/)
  })

  test("falls back to the session it was given when session.get rejects", async () => {
    const stub = await setup({ parents: { root: undefined } })
    await call(stub.tools, "set", { plan: "# Parent\n- [ ] p1" }, "root")
    await call(stub.tools, "update", { add: [{ text: "orphan" }] }, "unknown")
    assert.deepEqual([...stub.store.keys()].sort(), ["board/root", "board/unknown"])
    assert.ok(stub.store.get("board/root")!.includes("p1"))
  })
})

describe("instruction injection", () => {
  test("injects into an agent with no instructions", async () => {
    const agents: StubAgent[] = [{ id: "build", hidden: false }]
    await setup({ agents })
    assert.equal(agents[0].instructions, INSTRUCTIONS)
  })

  test("appends to existing instructions without clobbering them", async () => {
    const agents: StubAgent[] = [{ id: "build", hidden: false, instructions: "Be helpful." }]
    await setup({ agents })
    assert.equal(agents[0].instructions, `Be helpful.\n\n${INSTRUCTIONS}`)
  })

  test("appends to the union's selected text and leaves unselected alone", async () => {
    const agents: StubAgent[] = [{ id: "plan", hidden: false, instructions: { selected: "Plan mode.", unselected: "Bye." } }]
    await setup({ agents })
    assert.deepEqual(agents[0].instructions, { selected: `Plan mode.\n\n${INSTRUCTIONS}`, unselected: "Bye." })
  })

  test("skips hidden agents", async () => {
    const agents: StubAgent[] = [
      { id: "build", hidden: false },
      { id: "title", hidden: true },
      { id: "summary", hidden: true, instructions: "Summarise." },
    ]
    await setup({ agents })
    assert.equal(copies(agents[0].instructions), 1)
    assert.equal(agents[1].instructions, undefined)
    assert.equal(agents[2].instructions, "Summarise.")
  })

  test("a reload leaves exactly one copy per agent", async () => {
    const agents: StubAgent[] = [{ id: "build", hidden: false, instructions: "Be helpful." }]
    const stub = await setup({ agents })
    await stub.cleanup()
    // the host hands each transform the agents as configured, not the ones it last handed out
    const reloaded: StubAgent[] = [{ id: "build", hidden: false, instructions: "Be helpful." }]
    await setup({ agents: reloaded })
    assert.equal(copies(agents[0].instructions), 1)
    assert.equal(copies(reloaded[0].instructions), 1)
  })

  test("instructions: false leaves every agent alone and still registers the tools", async () => {
    const agents: StubAgent[] = [{ id: "build", hidden: false }]
    const stub = await setup({ parents: { root: undefined }, agents, options: { instructions: false } })
    assert.equal(agents[0].instructions, undefined)
    assert.equal((await call(stub.tools, "set", { plan: "- [ ] a" }, "root")).content, "- [ ] a {#1}")
  })
})

describe("registration lifecycle", () => {
  test("a tool call landing inside the setup window still saves and emits", async () => {
    let raced: Promise<{ content: string }> | undefined
    const stub = stubContext({
      parents: { root: undefined },
      defer: true,
      onToolsReady: (tools) => void (raced = call(tools, "set", { plan: "- [ ] raced" }, "root")),
    })
    await start(stub)

    assert.equal((await raced!).content, "- [ ] raced {#1}")
    assert.ok(stub.store.get("board/root")!.includes("raced"))
    assert.deepEqual(
      stub.emitted.map((event) => event.name),
      ["updated"],
    )
  })

  test("the cleanup disposes all three registrations", async () => {
    const stub = await setup({ agents: [{ id: "build", hidden: false }] })
    await stub.cleanup()
    assert.deepEqual(stub.disposed.sort(), ["agents", "rpc", "tools"])
  })

  for (const [fail, expected] of [
    ["rpc", []],
    ["tool", ["rpc"]],
    ["agent", ["rpc", "tools"]],
  ] as const) {
    test(`a ${fail} failure disposes what setup already acquired`, async () => {
      const stub = stubContext({ fail })
      const error = await start(stub).then(
        () => undefined,
        (reason: Error) => reason,
      )
      assert.ok(error instanceof Error)
      assert.deepEqual(stub.disposed.sort(), [...expected])
    })
  }
})
