#!/usr/bin/env bun
// Regenerates docs/*.svg from the real sidebar panel: `bun run screenshots`.
//
// The panel is mounted through the plugin's own `ui.slot` claim in a headless
// OpenTUI renderer, so the glyphs, indentation, collapse state and colours come
// out of src/tui.tsx rather than being retyped here. `captureSpans()` returns
// the painted cells; the rest of this file only turns those cells into SVG.

import { mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { migrateV1NewDesigns, resolveThemeDocument, type ResolvedTheme } from "@opencode/theme/tui"
import type { ThemeV1Json } from "@opencode/theme/tui/v1"
import type { CapturedFrame } from "@opentui/core"
import { testRender } from "@opentui/solid"
import type { JSX } from "@opentui/solid"
import { createStore, produce } from "solid-js/store"
import { parseMarkdown } from "../src/board"
import tui from "../src/tui"

const COLUMNS = 40
const ROWS = 24

const CELL_WIDTH = 8.4
const LINE_HEIGHT = 18
const FONT_SIZE = 14
const SYMBOL_SIZE = 10
const BASELINE = 13
const PADDING = 14
const FONT_STACK = "ui-monospace, SFMono-Regular, Menlo, Consolas, 'DejaVu Sans Mono', monospace"

// A seed palette in OpenCode's dark register. @opencode/theme derives the tokens
// the panel actually reads (text.base, text.muted, text.faint,
// text.feedback.warning.base) from these, so the ramp is the library's, not ours.
const SEED: Record<string, string> = {
  background: "#0a0a0a",
  backgroundPanel: "#141414",
  backgroundElement: "#1e1e1e",
  text: "#eeeeee",
  textMuted: "#808080",
  primary: "#fab283",
  secondary: "#5c9cf5",
  accent: "#9d7cd8",
  error: "#e06c75",
  warning: "#f5a742",
  success: "#7fd88f",
  info: "#56b6c2",
  border: "#2a2a2a",
  borderActive: "#3a3a3a",
  borderSubtle: "#1f1f1f",
}

const SHARED = [
  "diffAdded",
  "diffRemoved",
  "diffContext",
  "diffHunkHeader",
  "diffHighlightAdded",
  "diffHighlightRemoved",
  "diffAddedBg",
  "diffRemovedBg",
  "diffContextBg",
  "diffLineNumber",
  "diffAddedLineNumberBg",
  "diffRemovedLineNumberBg",
  "markdownText",
  "markdownHeading",
  "markdownLink",
  "markdownLinkText",
  "markdownCode",
  "markdownBlockQuote",
  "markdownEmph",
  "markdownStrong",
  "markdownHorizontalRule",
  "markdownListItem",
  "markdownListEnumeration",
  "markdownImage",
  "markdownImageText",
  "markdownCodeBlock",
  "syntaxComment",
  "syntaxKeyword",
  "syntaxFunction",
  "syntaxVariable",
  "syntaxString",
  "syntaxNumber",
  "syntaxType",
  "syntaxOperator",
  "syntaxPunctuation",
]

function darkTheme(): ResolvedTheme {
  const colors: Record<string, string> = { ...SEED }
  for (const name of SHARED) colors[name] ??= SEED.text
  return resolveThemeDocument(migrateV1NewDesigns({ theme: colors } as unknown as ThemeV1Json), "dark")
}

type Shot = { name: string; plan: string }

const SHOTS: Shot[] = [
  {
    name: "in-progress",
    plan: `# Research
- [x] Read the rexpad source
- [x] Confirm the slot API

# Panel
- [x] Render the sidebar panel
- [x] Indent items under groups
- [~] Collapse finished groups
- [ ] Fix dot rounding https://github.com/doque/opencode-task-tracker/pull/123
- [ ] Write the README`,
  },
  {
    name: "finished",
    plan: `# Research
- [x] Read the rexpad source
- [x] Confirm the slot API

# Panel
- [x] Render the sidebar panel
- [x] Indent items under groups
- [x] Collapse finished groups
- [x] Fix dot rounding https://github.com/doque/opencode-task-tracker/pull/123
- [x] Write the README`,
  },
]

// Enough of the TUI plugin context for src/tui.tsx to run: a theme, an RPC that
// answers one fixed board, solid-backed storage, and a slot that hands back the
// panel the plugin claims with instead of mounting it in a sidebar.
function fakeContext(theme: ResolvedTheme, board: string) {
  let claimed: ((input: { sessionID: string }) => JSX.Element) | undefined
  const rpc = {
    get: async () => ({ board }),
    events: { on: () => () => {} },
  }
  const storage = {
    store<Value extends object>(_key: string, options: { readonly initial: Value }) {
      const [state, setState] = createStore<Value>(structuredClone(options.initial))
      return [state, async (mutation: (draft: Value) => void) => setState(produce(mutation))] as const
    },
    memory<Value extends object>(_key: string, options: { readonly initial: Value }) {
      const [state, setState] = createStore<Value>(structuredClone(options.initial))
      return [state, (mutation: (draft: Value) => void) => setState(produce(mutation))] as const
    },
  }
  const context = {
    theme,
    themeMode: "dark",
    client: { rpc: () => rpc },
    storage,
    ui: {
      slot: (claim: { render: (input: { sessionID: string }) => JSX.Element }) => {
        claimed = claim.render
        return () => {}
      },
    },
  }
  return { context, panel: () => claimed?.({ sessionID: "ses_screenshot" }) }
}

async function capture(theme: ResolvedTheme, shot: Shot): Promise<CapturedFrame> {
  const board = JSON.stringify(parseMarkdown(shot.plan))
  const harness = fakeContext(theme, board)
  const cleanup = await tui.setup(harness.context as never)

  const background = rgb(theme.background.base)
  const renderer = await testRender(
    () => (
      <box width={COLUMNS} height={ROWS} backgroundColor={background}>
        {harness.panel()}
      </box>
    ),
    { width: COLUMNS, height: ROWS },
  )

  await renderer.waitForFrame((frame) => frame.includes("Task Tracker"))
  await renderer.flush()
  await renderer.waitForVisualIdle()
  const frame = renderer.captureSpans()

  await renderer.dispose()
  if (typeof cleanup === "function") await cleanup()
  return frame
}

function rgb(color: { toInts(): [number, number, number, number] }): string {
  const [r, g, b] = color.toInts()
  return `#${[r, g, b].map((value) => value.toString(16).padStart(2, "0")).join("")}`
}

// The status glyphs are drawn as vectors rather than set as text: ● ◐ ○ are the
// one part of the panel every font falls back on differently, and at a sidebar's
// size the fallback either overflows its cell or loses the half. Which glyph goes
// in which cell, and in what colour, still comes from the capture.
type Kind = "full" | "half" | "empty"
const DOT: Record<string, Kind> = { "●": "full", "◐": "half", "○": "empty" }

function dot(kind: Kind, cx: number, cy: number, fill: string): string {
  const x = cx.toFixed(2)
  const y = cy.toFixed(2)
  if (kind === "full") return `  <circle cx="${x}" cy="${y}" r="3" fill="${fill}"/>`
  const ring = `<circle cx="${x}" cy="${y}" r="2.5" fill="none" stroke="${fill}" stroke-width="1"/>`
  if (kind === "empty") return `  ${ring}`
  return `  ${ring}<path d="M${x} ${(cy - 3).toFixed(2)}A3 3 0 0 0 ${x} ${(cy + 3).toFixed(2)}Z" fill="${fill}"/>`
}

type Run = { offset: number; kind: "text" | "symbol" | "dot"; characters: string[] }

function runs(characters: string[]): Run[] {
  const result: Run[] = []
  characters.forEach((character, offset) => {
    const kind =
      DOT[character] !== undefined ? "dot" : (character.codePointAt(0) ?? 0) > 0x2000 ? "symbol" : "text"
    const last = result[result.length - 1]
    if (last !== undefined && last.kind === kind) last.characters.push(character)
    else result.push({ offset, kind, characters: [character] })
  })
  return result
}

function escape(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

function toSvg(frame: CapturedFrame, background: string, title: string): string {
  type Painted = { row: number; column: number; span: CapturedFrame["lines"][number]["spans"][number] }
  const painted: Painted[] = []
  let rows = 0
  let columns = 0

  frame.lines.forEach((line, row) => {
    let column = 0
    for (const span of line.spans) {
      if (span.text.trim() !== "") {
        painted.push({ row, column, span })
        rows = Math.max(rows, row + 1)
        columns = Math.max(columns, column + span.width)
      }
      column += span.width
    }
  })

  const width = Math.round(PADDING * 2 + columns * CELL_WIDTH)
  const height = PADDING * 2 + rows * LINE_HEIGHT
  const body = painted
    .map(({ row, column, span }) => {
      const y = PADDING + row * LINE_HEIGHT + BASELINE
      const bold = span.attributes & 1 ? ` font-weight="bold"` : ""
      const characters = [...span.text]
      // One absolute x per character starts a new text chunk, so `text-anchor`
      // centres every glyph in its own cell the way a terminal does. Spans that
      // hold a double-width glyph fall back to stretching the whole run.
      if (characters.length !== span.width) {
        const x = (PADDING + column * CELL_WIDTH).toFixed(2)
        const length = (span.width * CELL_WIDTH).toFixed(2)
        return `  <text x="${x}" y="${y}" fill="${rgb(span.fg)}"${bold} textLength="${length}" lengthAdjust="spacingAndGlyphs" xml:space="preserve">${escape(span.text)}</text>`
      }
      // Latin glyphs sit at the cell pitch; the arrows a font draws at full em are
      // set smaller so they stay inside their cell, and the status dots are vectors.
      const fill = rgb(span.fg)
      const centre = (index: number) => PADDING + (column + index + 0.5) * CELL_WIDTH
      return runs(characters)
        .map((run) => {
          if (run.kind === "dot") {
            return run.characters
              .map((character, index) => dot(DOT[character], centre(run.offset + index), y - 4.5, fill))
              .join("\n")
          }
          const xs = run.characters.map((_, index) => centre(run.offset + index).toFixed(2)).join(" ")
          const size = run.kind === "symbol" ? ` font-size="${SYMBOL_SIZE}"` : ""
          return `  <text x="${xs}" y="${y}" fill="${fill}"${bold}${size} text-anchor="middle" xml:space="preserve">${escape(run.characters.join(""))}</text>`
        })
        .join("\n")
    })
    .join("\n")

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escape(title)}">
  <title>${escape(title)}</title>
  <rect width="${width}" height="${height}" rx="6" fill="${background}"/>
  <g font-family="${FONT_STACK}" font-size="${FONT_SIZE}">
${body}
  </g>
</svg>
`
}

const theme = darkTheme()
const background = rgb(theme.background.base)
const docs = join(dirname(import.meta.dir), "docs")
await mkdir(docs, { recursive: true })

for (const shot of SHOTS) {
  const frame = await capture(theme, shot)
  const file = join(docs, `${shot.name}.svg`)
  await Bun.write(file, toSvg(frame, background, `Task Tracker sidebar panel, ${shot.name.replace("-", " ")}`))
  console.log(`wrote ${file}`)
}
