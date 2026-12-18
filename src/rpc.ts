import { Rpc } from "@opencode/plugin/rpc"

// Plain JSON Schema keeps this file dependency-free, but it infers `unknown` on both
// sides — server handlers and TUI consumers must narrow what they receive.
// `board` is a JSON-serialised `Board` from ./board, carried as a string because RPC
// event data has to be a flat object and the board is a nested document.
export const TaskTracker = Rpc.define({
  id: "task_tracker",
  methods: {
    get: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { board: { type: "string" } },
        required: ["board"],
        additionalProperties: false,
      },
    },
  },
  events: {
    // sessionID is the ROOT session the board belongs to, so the TUI can filter.
    updated: {
      schema: {
        type: "object",
        properties: { sessionID: { type: "string" }, board: { type: "string" } },
        required: ["sessionID", "board"],
        additionalProperties: false,
      },
    },
  },
})
