// Lets `node --test` load src/ as the hosts do: `node --import ./scripts/resolve-ts.mjs`.
//
// OpenCode and Bun resolve a bare relative specifier the way a bundler does, so src/
// imports its own modules as `./board`, with no extension. Node's ESM resolver wants the
// extension spelled out. This adds it back for the test run rather than writing extensions
// into source the host never asked for.

import { registerHooks } from "node:module"
import { extname } from "node:path"

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && extname(specifier) === "") {
      for (const extension of [".ts", ".tsx"]) {
        try {
          return nextResolve(specifier + extension, context)
        } catch {}
      }
    }
    return nextResolve(specifier, context)
  },
})
