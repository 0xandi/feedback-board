---
status: accepted
date: 2026-11-30
---

# One server core, one client store, several ways to show it

The server is one object, `createBoard(config)`, with `handler(Request) -> Response` (web-standard, mounted once in any framework) and `api.*` (direct calls for server rendering, no HTTP round trip). The client is one framework-free store, `createBoardClient()`, that holds all behaviour: optimistic votes with rollback, duplicate hints while typing, limit errors, refresh. Every UI sits on that store: the `<feedback-board>` web component (drop-in, any stack) and React hooks (`feedback-board/react`). Prior art: Better Auth (handler, api, typed client), TanStack (headless core, thin bindings), shadcn (copy-in UI, later).

## Considered options

- **Web component only:** no server rendering, shadow DOM fights host design systems.
- **Typed fetch client only:** every host would rebuild the optimistic and duplicate-hint behaviour.
- **One package per framework with its own logic:** logic drifts between frameworks.

## Consequences

- One package with optional subpath entry points; the core stays dependency-free.
- A public entry point in v1 must be something nuro uses. Copy-in UI, an `init` CLI and Vue/Svelte bindings come later.
- Exception (2026-12-01): the web component ships in v1 although nuro builds on the hooks, because it is the drop-in path for every other host.
- The web component, hooks and later copy-in components behave identically because they share the store.
