import { Plugin } from "@opencode/plugin"
import { describe, expect, test } from "bun:test"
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
    expect(refusal).toBeInstanceOf(Error)
    expect((refusal as Error).message).toContain("a subagent cannot replace it")
    expect((refusal as Error).message).toContain("task_tracker_update")
    expect((refusal as Error).message).toContain("tools.task_tracker.update")

    await expect(call(stub.tools, "set", { plan: "# Sub\n- [ ] s1" }, "grand")).rejects.toThrow()
    expect(stub.store.get("board/root")).toBe(stored!)
    expect([...stub.store.keys()]).toEqual(["board/root"])
  })

  test("lets the root session replace the whole board", async () => {
    const stub = await setup({ parents: TREE })
    expect((await call(stub.tools, "set", { plan: "# A\n- [ ] a1" }, "root")).content).toBe("# A\n- [ ] a1 {#1}")
    expect((await call(stub.tools, "set", { plan: "# B\n- [ ] b1" }, "root")).content).toBe("# B\n- [ ] b1 {#1}")
  })

  test("a child still contributes through update and reads the shared board", async () => {
    const stub = await setup({ parents: TREE })
    await call(stub.tools, "set", { plan: "# Parent\n- [ ] p1" }, "root")

    const updated = await call(stub.tools, "update", { add: [{ text: "s1" }] }, "child")
    expect(updated.content).toContain("p1 {#1}")
    expect(updated.content).toContain("s1 {#2}")

    expect((await call(stub.tools, "get", {}, "grand")).content).toBe(updated.content)
    expect([...stub.store.keys()]).toEqual(["board/root"])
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

      await expect(call(stub.tools, "update", input, "child")).rejects.toThrow(/subagent cannot use/)
      await expect(call(stub.tools, "update", input, "grand")).rejects.toThrow(/subagent cannot use/)
      expect(stub.store.get("board/root")).toBe(before)
      expect(stub.emitted).toHaveLength(emitted)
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

      await expect(call(stub.tools, "update", input, "child")).rejects.toThrow(/active \{#1\}/)
      expect(stub.store.get("board/root")).toBe(before)
      expect(stub.emitted).toHaveLength(emitted)
    })
  }

  test("the same verbs still work on pending and done items", async () => {
    const stub = await seeded()
    // {#2} is pending; {#3} is the child's own, and completing it makes it done
    await call(stub.tools, "update", { add: [{ text: "mine" }] }, "child")
    expect((await call(stub.tools, "update", { edit: [{ id: 3, text: "mine, renamed" }] }, "child")).content).toContain(
      "- [ ] mine, renamed {#3}",
    )
    expect((await call(stub.tools, "update", { done: [3] }, "child")).content).toContain("- [x] mine, renamed {#3}")
    expect((await call(stub.tools, "update", { edit: [{ id: 3, text: "mine" }] }, "child")).content).toContain(
      "- [x] mine {#3}",
    )
    expect((await call(stub.tools, "update", { undo: [3] }, "child")).content).toContain("- [ ] mine {#3}")
    const removed = await call(stub.tools, "update", { remove: [2, 3] }, "child")

    expect(removed.content).toBe("# Parent\n- [~] p1 {#1}")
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

      await expect(call(stub.tools, "update", { group, add: [{ text: "m1" }] }, "child")).rejects.toThrow(
        /cannot use group/,
      )
      expect(stub.store.get("board/root")).toBe(before)
      expect(stub.emitted).toHaveLength(emitted)
    })
  }

  test("a child makes a group through add instead, as the refusal says to", async () => {
    const stub = await seeded()
    const created = await call(stub.tools, "update", { add: [{ text: "m1", group: "Mine" }] }, "child")
    expect(created.content).toBe("# Parent\n- [~] p1 {#1}\n- [ ] p2 {#2}\n\n# Mine\n- [ ] m1 {#3}")
  })

  test("refuses progress, which resolves on a title prefix", async () => {
    const stub = await seeded()
    const before = stub.store.get("board/root")!

    await expect(call(stub.tools, "update", { progress: [{ group: "P", value: 90 }] }, "child")).rejects.toThrow(
      /progress/,
    )
    expect(stub.store.get("board/root")).toBe(before)
    expect((await call(stub.tools, "update", { progress: [{ group: "P", value: 90 }] }, "root")).content).toBeDefined()
  })

  test("the refusal names every offending verb and what to do instead", async () => {
    const stub = await seeded()
    const refusal = (await call(stub.tools, "update", { next: true, start: [1] }, "child").catch(
      (error: Error) => error,
    )) as Error
    expect(refusal.message).toContain("next or start")
    expect(refusal.message).toContain("done: [id]")
  })

  test("a child still adds, edits and completes its own items", async () => {
    const stub = await seeded()
    expect((await call(stub.tools, "update", { add: [{ text: "mine" }] }, "child")).content).toContain("mine {#3}")
    await call(stub.tools, "update", { edit: [{ id: 3, text: "mine, renamed" }] }, "grand")
    const finished = await call(stub.tools, "update", { done: [3] }, "child")

    expect(finished.content).toContain("- [x] mine, renamed {#3}")
    // the parent's active marker survived all three
    expect(finished.content).toContain("- [~] p1 {#1}")
  })

  test("the root session is held by none of it", async () => {
    const stub = await setup({ parents: TREE })
    await call(stub.tools, "set", { plan: "# Parent\n- [~] p1\n\n# Later\n- [ ] l1" }, "root")

    expect((await call(stub.tools, "update", { undo: [1] }, "root")).content).toContain("- [ ] p1 {#1}")
    await call(stub.tools, "update", { start: [1] }, "root")
    expect((await call(stub.tools, "update", { done: [1] }, "root")).content).toContain("- [x] p1 {#1}")
    expect((await call(stub.tools, "update", { edit: [{ id: 1, text: "renamed" }] }, "root")).content).toContain(
      "- [x] renamed {#1}",
    )
    expect((await call(stub.tools, "update", { group: "parent" }, "root")).content).toBe(
      "# Later\n- [ ] l1 {#2}\n\n# Parent\n- [x] renamed {#1}",
    )
    await call(stub.tools, "update", { progress: [{ group: "P", value: 90 }] }, "root")
    expect((await call(stub.tools, "update", { remove: [1] }, "root")).content).toBe(
      "# Later\n- [ ] l1 {#2}\n\n# Parent",
    )
  })

  test("the root session still advances and re-points the board", async () => {
    const stub = await seeded()
    const advanced = await call(stub.tools, "update", { next: true }, "root")
    expect(advanced.content).toContain("started: p2 {#2}")
    expect(advanced.content).toContain("- [x] p1 {#1}")

    const started = await call(stub.tools, "update", { start: [1] }, "root")
    expect(started.content).toBe("# Parent\n- [~] p1 {#1}\n- [ ] p2 {#2}")
  })
})

describe("root session resolution", () => {
  test("a grandchild writes to the root's board", async () => {
    const stub = await setup({ parents: TREE })
    await call(stub.tools, "update", { add: [{ text: "from a grandchild" }] }, "grand")
    expect([...stub.store.keys()]).toEqual(["board/root"])
  })

  test("the rpc handler resolves a child to the root's board", async () => {
    const stub = await setup({ parents: TREE })
    await call(stub.tools, "set", { plan: "# Parent\n- [ ] p1" }, "root")
    const result = (await stub.rpc().get({ sessionID: "grand" })) as { board: string }
    expect(result.board).toBe(stub.store.get("board/root")!)
  })

  test("a parentage cycle terminates on one board", async () => {
    const stub = await setup({ parents: { a: "b", b: "a" } })
    await call(stub.tools, "update", { add: [{ text: "x" }] }, "a")
    expect([...stub.store.keys()]).toHaveLength(1)
    expect([...stub.store.keys()][0]).toMatch(/^board\/(a|b)$/)
  })

  test("falls back to the session it was given when session.get rejects", async () => {
    const stub = await setup({ parents: { root: undefined } })
    await call(stub.tools, "set", { plan: "# Parent\n- [ ] p1" }, "root")
    await call(stub.tools, "update", { add: [{ text: "orphan" }] }, "unknown")
    expect([...stub.store.keys()].sort()).toEqual(["board/root", "board/unknown"])
    expect(stub.store.get("board/root")).toContain("p1")
  })
})

describe("instruction injection", () => {
  test("injects into an agent with no instructions", async () => {
    const agents: StubAgent[] = [{ id: "build", hidden: false }]
    await setup({ agents })
    expect(agents[0].instructions).toBe(INSTRUCTIONS)
  })

  test("appends to existing instructions without clobbering them", async () => {
    const agents: StubAgent[] = [{ id: "build", hidden: false, instructions: "Be helpful." }]
    await setup({ agents })
    expect(agents[0].instructions).toBe(`Be helpful.\n\n${INSTRUCTIONS}`)
  })

  test("appends to the union's selected text and leaves unselected alone", async () => {
    const agents: StubAgent[] = [{ id: "plan", hidden: false, instructions: { selected: "Plan mode.", unselected: "Bye." } }]
    await setup({ agents })
    expect(agents[0].instructions).toEqual({ selected: `Plan mode.\n\n${INSTRUCTIONS}`, unselected: "Bye." })
  })

  test("skips hidden agents", async () => {
    const agents: StubAgent[] = [
      { id: "build", hidden: false },
      { id: "title", hidden: true },
      { id: "summary", hidden: true, instructions: "Summarise." },
    ]
    await setup({ agents })
    expect(copies(agents[0].instructions)).toBe(1)
    expect(agents[1].instructions).toBeUndefined()
    expect(agents[2].instructions).toBe("Summarise.")
  })

  test("a reload leaves exactly one copy per agent", async () => {
    const agents: StubAgent[] = [{ id: "build", hidden: false, instructions: "Be helpful." }]
    const stub = await setup({ agents })
    await stub.cleanup()
    // the host hands each transform the agents as configured, not the ones it last handed out
    const reloaded: StubAgent[] = [{ id: "build", hidden: false, instructions: "Be helpful." }]
    await setup({ agents: reloaded })
    expect(copies(agents[0].instructions)).toBe(1)
    expect(copies(reloaded[0].instructions)).toBe(1)
  })

  test("instructions: false leaves every agent alone and still registers the tools", async () => {
    const agents: StubAgent[] = [{ id: "build", hidden: false }]
    const stub = await setup({ parents: { root: undefined }, agents, options: { instructions: false } })
    expect(agents[0].instructions).toBeUndefined()
    expect((await call(stub.tools, "set", { plan: "- [ ] a" }, "root")).content).toBe("- [ ] a {#1}")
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

    expect((await raced!).content).toBe("- [ ] raced {#1}")
    expect(stub.store.get("board/root")).toContain("raced")
    expect(stub.emitted.map((event) => event.name)).toEqual(["updated"])
  })

  test("the cleanup disposes all three registrations", async () => {
    const stub = await setup({ agents: [{ id: "build", hidden: false }] })
    await stub.cleanup()
    expect(stub.disposed.sort()).toEqual(["agents", "rpc", "tools"])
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
      expect(error).toBeInstanceOf(Error)
      expect(stub.disposed.sort()).toEqual([...expected])
    })
  }
})
