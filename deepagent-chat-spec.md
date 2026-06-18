# Spec: Chat on the opencode Web UI backed by a LangChain DeepAgent

**Version:** 1.1
**Status:** ready for development (from scratch)
**Frontend repository (opencode UI):** https://github.com/anomalyco/opencode — the frontend is used as-is (`packages/app`), no fork.
**Built from scratch:** there is no reference implementation to reuse. The developer **derives the protocol contract from the opencode source** (see Section 0) and confirms it empirically by running `opencode serve`. This document is self-contained.

---

## 0. Repository and protocol sources of truth

The UI and protocol come from the **opencode** repository: https://github.com/anomalyco/opencode

> **Critical:** the v1/"public" protocol has no published specification and **changes between versions**. Therefore:
> 1. **Pin a specific commit/tag** of `packages/app` to develop against (request it from the client; the contract in this document reflects mid-2026).
> 2. **Extract and verify the contract from source** at that commit — files below.
> 3. **Confirm empirically:** build the repo (`bun install`), run `bun run --cwd packages/opencode --conditions=browser src/index.ts serve --port 4096`, and capture real responses/events with `curl` (`/global/config`, `/path`, `/project`, `/agent`, `/provider`, `/session`, and SSE `/global/event`). That is the canonical format reference.

**Where things live in the opencode repo:**
| What | File |
|---|---|
| **Reference minimal server** (which endpoints and response shapes the UI needs) — the most concise spec | `packages/app/e2e/utils/mock-server.ts` |
| Which endpoints the UI calls on load (bootstrap) | `packages/app/src/context/global-sync/bootstrap.ts` |
| v1 schemas: Message/Part (`{info, parts}`), events (`message.updated`, `message.part.updated`, `session.status`, …) | `packages/core/src/v1/session.ts` |
| How the UI consumes SSE (reads `payload.properties`, coalesces deltas) | `packages/app/src/context/server-sdk.tsx` |
| Reactive event handling → store (which fields matter) | `packages/app/src/context/global-sync/event-reducer.ts` |
| v1/public routing + SSE `/event` and `/global/event` | `packages/opencode/src/server/routes/instance/httpapi/public.ts` |
| Generated SDK client (exact method URLs and types) | `packages/sdk/js/src/v2/gen/sdk.gen.ts`, `…/types.gen.ts` |
| UI selectors for e2e (composer/input) and the session URL scheme | `packages/app/e2e/regression/prompt-thinking-level.spec.ts`, `packages/app/playwright.config.ts` |

Sections 3–4 of this document are the extracted contract; if they disagree with source at the pinned commit, **the source is authoritative**.

---

## 1. Goal and context

We need a web chat where:
- the **frontend** is the native opencode web UI (`packages/app`, SolidJS/Vite), without forking it;
- the **backend** is an agent built on **LangChain `deepagents`** (planning, tools, sub-agents, virtual filesystem);
- the **model** is a configurable OpenAI-compatible provider (default OpenAI; must also work with Anthropic/GLM/local models).

The opencode UI talks to its backend over its own **v1/public HTTP+SSE protocol** (not OpenAI). A DeepAgent does not understand that protocol. Therefore an **adapter service ("shim")** sits between them: it implements the opencode protocol and runs the deepagent inside, translating the agent's stream into opencode events.

> **Important (architecture rationale):** the native `opencode serve` does **not** execute the agent loop over HTTP (it loads an instance per request; the execution coordinator is torn down with the request; `session.wait`/`compact` are stubs). So "just swap the model inside opencode" is impossible — a separate service that owns execution is required. This was confirmed empirically.

The minimum is a working **chat**. This document describes taking it to production quality: persistence, rendering the agent's "depth" (tools/plans/sub-agents), reliable streaming, multi-user support, observability, and security.

---

## 2. Architecture

```text
┌─────────────────────┐    v1/public HTTP+SSE     ┌────────────────────┐   LangGraph    ┌──────────────┐
│  opencode web app   │ ───────────────────────▶ │   adapter (shim)   │ ─────────────▶ │  DeepAgent   │
│  packages/app :3002 │ ◀─── SSE events ───────── │   :7700            │ ◀── stream ──  │  (LangChain) │
└─────────────────────┘                            └─────────┬──────────┘                └──────┬───────┘
        ▲ redirect / → new chat                               │                                  │
        │                                                     ▼                                  ▼
   user's browser                                    SQLite (history,                     LLM provider
                                                     sessions, checkpoints)            (OpenAI/Anthropic/…)
```

**Components to build:**
1. **adapter** — an HTTP+SSE service implementing the opencode v1/public protocol (Section 4).
2. **agent** — a wrapper around `deepagents` with per-session state (Section 5).
3. **persistence** — history storage + agent checkpointer (Section 6).
4. **deployment** — running the web app (with a root redirect) + the adapter (Section 8).

**Stack (recommendation):** TypeScript + Bun (or Node ≥20). Agent: `deepagents` (JS, npm) + `@langchain/openai` + `@langchain/langgraph`. Storage: SQLite (`bun:sqlite`/`better-sqlite3`) or Postgres. The adapter may be implemented in any stack (Python/Go) as long as it follows the protocol in Section 4 exactly.

---

## 3. Protocol terminology (fixed from opencode source)

The UI uses the **v1/public** API (paths WITHOUT the `/api` prefix). The reference is `packages/app/e2e/utils/mock-server.ts` and `packages/app/src/context/global-sync/bootstrap.ts`. Schema definitions are in `packages/core/src/v1/session.ts`.

- **IDs:** `ses_*` (session), `msg_*` (message), `prt_*` (part), `evt_*` (event). **IDs MUST be lexicographically increasing** — the UI sorts parts by `id.localeCompare` and locates a session's insert position via `id >= …`. Use a monotonic counter / ULID-like generator.
- **Time:** Unix epoch milliseconds (numbers).
- **Message (`{info, parts}`):**
  - `info` for user: `{id, sessionID, role:"user", time:{created}, agent:string, model:{providerID, modelID, variant?}}`
  - `info` for assistant: `{id, sessionID, role:"assistant", time:{created, completed?}, parentID, modelID, providerID, mode, agent, path:{cwd,root}, cost, tokens:{input,output,reasoning,cache:{read,write}}, finish?, error?}`
  - `parts[]`: text — `{id, sessionID, messageID, type:"text", text}`; also `reasoning`, `tool`, `step-start`, `step-finish`, `file` (see Section 7).
- **Event on the wire:** `{id, type, properties}`.
  - on `GET /event` the frame is `data: {"id","type","properties"}\n\n`;
  - on `GET /global/event` the frame is `data: {"directory","payload":{"id","type","properties"}}\n\n`;
  - the first frame is always `server.connected` (`properties:{}`);
  - the UI reads `payload.properties` (NOT `data`).

---

## 4. Adapter contract (HTTP+SSE)

All responses are `200`, `Content-Type: application/json`, with CORS (`access-control-allow-origin: *`, expose `x-next-cursor`). Handle `OPTIONS` (204). Honor the client's `x-opencode-directory` header (multi-directory — see 4.4).

### 4.1 Bootstrap (read-only, called on load; failures are tolerated — the UI uses `Promise.allSettled`)
| Method | Path | Response |
|---|---|---|
| GET | `/global/health` | `{healthy:true, version:string}` |
| GET | `/global/config` | `{}` (or a config) |
| GET | `/config` | `{}` (or a per-dir config) |
| GET | `/path` | `{state, config, worktree, directory, home}` |
| GET | `/project` | `[{id, worktree, vcs?, name?, time:{created,updated}, sandboxes:[]}]` |
| GET | `/project/current` | a project object |
| GET | `/agent` | `[{name, mode:"primary", description?}]` |
| GET | `/provider` | `{all:[{id,name,models:{<modelID>:{id,name,limit:{context}}}}], connected:[<id>], default:{providerID,modelID}}` |
| GET | `/vcs` | `{branch, default_branch}` |
| GET | `/session` | `[session]` (array) |
| GET | `/session/status` | `{ [sessionID]: {type:"idle"\|"busy"} }` |
| GET | `/skill` `/command` `/lsp` `/formatter` `/permission` `/question` `/vcs/status` `/vcs/diff` | `[]` |
| GET | `/provider/auth` `/mcp` | `{}` |

### 4.2 Sessions and messages
| Method | Path | Semantics |
|---|---|---|
| POST | `/session` | create a session; body may include `{agent?, model?, …}`; return a session object |
| GET | `/session/:id` | a session object |
| GET | `/session/:id/message` | `[{info,parts}]` (full history; pagination via `x-next-cursor` header, params `limit`/`before`) |
| GET | `/session/:id/{children,todo,diff}` | `[]` |
| POST | `/session/:id/prompt_async` | accept a prompt; body `{messageID?, agent?, model?, parts:[{type:"text",text}], variant?}`; **return quickly** (ack), run/stream asynchronously |

**Session object:** `{id, slug, projectID, directory, title, version, agent?, model?, time:{created,updated}}`.

### 4.3 SSE
| Method | Path | Description |
|---|---|---|
| GET | `/global/event` | global stream, frames `{directory, payload:{id,type,properties}}`; **used by the UI** |
| GET | `/event` | single-directory stream, frames `{id,type,properties}` |

SSE headers: `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`. Support reconnection (the UI has a ~15s heartbeat and reconnects). **On reconnect the adapter MUST bring the client up to current state** (see 9.3).

### 4.4 Multi-directory / multi-user
- The adapter must support multiple directories/projects (the `x-opencode-directory` header) and filter events by `location.directory`/`workspaceID` (the UI filters client-side, but events must carry the correct `directory` in the `/global/event` wrapper).
- Decide on user identification/isolation (see "Open questions").

---

## 5. Agent (LangChain DeepAgent)

### 5.1 Creation
```ts
const model = new ChatOpenAI({ model, apiKey, temperature, streaming: true, configuration: { baseURL } })
const agent = createDeepAgent({ model, tools, systemPrompt, subagents })
```
- Provider/model/key/baseURL come from configuration (env/config file); **do not hardcode**. Support at least OpenAI and Anthropic.
- The tool set (`tools`) is configurable. Include deepagents' built-in tools (planning/todo, virtual filesystem, sub-agent spawning). Additional tools (web search, real filesystem/repo access, MCP) per the client's requirements (see "Open questions").

### 5.2 Streaming
```ts
for await (const [namespace, mode, data] of await agent.stream(
  { messages },
  { streamMode: ["updates", "messages", "custom"], subgraphs: true, configurable: { thread_id: sessionID } },
)) { /* … */ }
```
- `mode === "messages"`: assistant text comes from `AIMessageChunk.text` when `tool_call_chunks` is empty; **skip** `ToolMessage` and tool-argument chunks in the main text.
- `tool_call_chunks` → tool events (Section 7).
- `namespace`/`subgraphs` → distinguish the main agent from sub-agents.
- `mode === "updates"` / `custom` → plan/todo/tool progress.

### 5.3 Conversation context
- Pass session history to the agent (prior turns as `messages`) **or** rely on the checkpointer (`thread_id = sessionID`) — see Section 6. Multi-turn continuation must work.

---

## 6. Persistence (required)

> A purely in-memory implementation loses everything on restart. Production requires a durable layer.

### 6.1 History and sessions
- Store sessions and messages (`{info, parts}`) in a database (SQLite minimum; Postgres for multi-instance).
- `GET /session/:id/message` and `GET /session` serve from the database. Survives adapter restart.
- The schema is versioned/migrated. Delete/archive endpoints are optional (see scope).

### 6.2 Agent state
- Wire up a **LangGraph checkpointer** (`SqliteSaver`/`PostgresSaver`) with `thread_id = sessionID`.
- Then the deep agent's graph state (plan, virtual filesystem, intermediate steps, sub-agents) survives restart and is available for continuation/inspection.
- Decide the "source of truth" for history: either the checkpointer + a projection into our `messages`, or our `messages` as canonical with the checkpointer only for agent working state. Fix this in the design.

---

## 7. Rendering the agent's "depth" in the UI (a key feature beyond a bare chat)

A bare chat shows only the final text. We want to surface the deep agent's work using opencode's existing part types (the UI already renders them):
- **reasoning** — `message.part.updated` with `{type:"reasoning", text}`;
- **tool** — a part `{type:"tool", callID, tool:<name>, state:{status:"pending"|"running"|"completed"|"error", input, output?, title?, metadata?, time}}`; update state as the tool executes;
- **step-start / step-finish** — step boundaries;
- **sub-agents** — separate sessions/parts (type `subtask`/`task`) or nested steps; agree on the representation.

Mapping: LangGraph stream events (`updates`/`messages`/`custom`, `tool_call_chunks`, `ToolMessage`, sub-agent namespace) → opencode parts/events. This is the bulk of the integration work.

---

## 8. Deployment and running

### 8.1 Web UI
- Run `packages/app` (Vite). The backend URL is set via `VITE_OPENCODE_SERVER_HOST/PORT` or in the app settings.
- The UI **root `/`** shows the home page ("No sessions found"), not a chat. Provide an entry into a chat:
  - quick option: a middleware redirect `/` → `/{base64(dir)}/session` (a Vite `configureServer` plugin in dev, or a reverse-proxy rule in prod). The "new session" route is `/{base64(directory)}/session` (the UI redirects it to a draft `/new-session?draftId=…` with a composer).
  - production option: to be agreed (redirect to "new chat", or make the home page list the adapter's sessions — which requires the home to serve/group sessions correctly; out of the box it does not show them).
- For a production build: `vite build` + serving static assets behind a reverse proxy; the root redirect at the proxy level.

### 8.2 adapter
- Configuration via env/file: provider/model/key/baseURL, DB path, port, directory(ies), CORS origin, limits.
- **Secrets come only from a secret store / env, never in code or git.**
- Health check, graceful shutdown.

---

## 9. Non-functional requirements and pitfalls (validated in practice)

### 9.1 Busy indicator
On submit the UI optimistically marks the session `busy` and waits for it to clear. **The adapter MUST** send `session.status {sessionID, status:{type:"idle"}}` (and `session.idle {sessionID}`) when a run completes, otherwise the composer is stuck on "Thinking" forever. At run start, send `session.status {type:"busy"}`.

### 9.2 New-chat timing
The "new chat from a draft" flow renders the reply **from live events, not from a re-fetch**. If the reply events are emitted before the client has navigated into the created session and subscribed, the reply will not appear (until a reload). Requirement: guarantee delivery. Acceptable approaches:
- delay emitting until the client has subscribed (a fragile workaround of a few hundred ms — NOT acceptable for production; known to "work in a prototype but unreliably");
- **correct:** implement reliable delivery via 9.3 (catch-up/replay/snapshot) so timing is irrelevant.

### 9.3 Reliable event delivery (requirement)
The adapter must keep the UI consistent regardless of timing/reconnects:
- keep an ordered sequence of events per session (seq/cursor);
- on (re)connect to `/global/event`, or when entering a session, bring the client up to current state (replay missed events or emit a full session snapshot);
- events are idempotent by `id`/key (the UI coalesces `message.part.updated` by `messageID:partID`).

### 9.4 Streaming
- Assistant tokens must appear incrementally. A reliable approach is cumulative `message.part.updated`. For smoother streaming, support `message.part.delta {messageID, partID, field:"text", delta}` (the UI coalesces them) plus a final `message.part.updated` with the full text as the source of truth.

### 9.5 Errors and cancellation
- Model/tool error → `info.error` on the assistant message and/or `session.status` + a clear message; never get stuck in busy.
- Support interruption (the UI sends an abort) — stop the agent run, set idle.
- Timeouts, provider retries, backoff.

### 9.6 Performance/scale
- Concurrent sessions/users; do not block the event loop on long runs.
- Limits: history/context size, context-overflow trimming/summarization (optional).

### 9.7 Security
- Provider key management (secret store), no leaks into logs/the browser.
- Authorization/isolation of users and their sessions (see "Open questions").
- Restrict CORS/access in production.

### 9.8 Observability (desirable)
- Tracing of agent runs (Langfuse/LangSmith via LangChain callbacks), logs, metrics (latency, tokens, cost, errors).

---

## 10. Scope (MVP → Full)

**MVP (chat + persistence + reliability):**
- adapter implementing the protocol in Section 4; chat: create/list/history of sessions, send, text streaming.
- DeepAgent on a configurable provider; multi-turn.
- History persistence + checkpointer (Section 6).
- Busy indicator clears (9.1), reliable delivery (9.3) — without the timing workaround.
- Entry into a chat from the root (8.1).
- Acceptance checks in Section 11 green.

**Full:**
- Rendering of tools/reasoning/plans/sub-agents (Section 7).
- Interruption, errors, context summarization.
- Multi-user/authorization.
- Observability (9.8), additional tools/MCP/repo access.
- Production deployment (build, proxy, containerization).

---

## 11. Acceptance criteria / test plan

Automated tests (Playwright against the real opencode UI — selectors/URL scheme in `packages/app/e2e/regression/prompt-thinking-level.spec.ts`) + manual checks. Run against a real provider.

1. **Opening the app** lands in a working chat (from the root).
2. **Sending a message** → the assistant reply **streams and renders** as a bubble (not just a title).
3. **Markdown** (lists, code, etc.) renders correctly.
4. **The "Thinking" indicator clears** on completion; the composer is active again.
5. **Multi-turn**: the reply accounts for previous messages.
6. **Page reload** — history is preserved (from the DB).
7. **adapter restart** — history is preserved (persistence).
8. **Deep-agent tools** are visible in the UI (Full): tool calls/results/plan/sub-agents.
9. **Error/interruption** is handled, without getting stuck.
10. **No console/page errors** in the browser during the scenarios.
11. **Multiple concurrent sessions** do not interfere; events do not "leak" between sessions.
12. Switching providers (OpenAI↔Anthropic) via config — no code changes.

---

## 12. Deliverables
- adapter + agent + persistence source, configurable.
- Config/launch scripts for the web app (with chat entry) and the adapter; a Docker Compose for local and staging environments.
- DB migrations.
- README: running, configuration, environment variables, protocol schema (reference this document).
- The e2e/integration test suite (Section 11) in CI.
- A short document on the "LangGraph events → opencode parts/events" mapping (Section 7).

---

## 13. Open questions (to agree before starting)
1. **Multi-user/authorization:** single user (local) or multi-tenant with authentication and session isolation? Affects the adapter, DB, and deployment.
2. **Agent access to filesystem/repo:** does the deep agent work with real files/codebase (like opencode) or only a virtual filesystem? Which tools/MCP to wire up?
3. **History source of truth:** our `messages` or the LangGraph checkpointer? (Section 6.2)
4. **Home page vs direct chat:** keep the redirect-to-chat, or make the home page list the adapter's sessions?
5. **Providers/models:** the final list (OpenAI/Anthropic/GLM/local) and the default.
6. **Observability:** is Langfuse/LangSmith required from the start?
7. **opencode UI version:** pin a commit/tag of `packages/app`, since the protocol can change between versions.
8. **Interruption/cost/limits:** policy for timeouts, token budgets, retries.

---

## Appendix A. How to extract and verify the protocol (from scratch)

The approach has already been validated in practice (chat, streaming, markdown, multi-turn, reload, tool use all work on a real OpenAI model), so Sections 3–4 are accurate. Since this is a from-scratch build and the protocol is version-dependent, do the following first:

1. **Build opencode** at the pinned commit: `bun install` at the repo root.
2. **Run the real server:** `bun run --cwd packages/opencode --conditions=browser src/index.ts serve --port 4096`.
3. **Capture reference formats** (use header `x-opencode-directory: /tmp/x` where needed):

   ```bash
   curl -s localhost:4096/global/config
   curl -s localhost:4096/path -H 'x-opencode-directory: /tmp/x'
   curl -s localhost:4096/project
   curl -s localhost:4096/agent -H 'x-opencode-directory: /tmp/x'
   curl -s localhost:4096/provider -H 'x-opencode-directory: /tmp/x'
   curl -s localhost:4096/session -H 'x-opencode-directory: /tmp/x'
   curl -N -s localhost:4096/global/event -H 'x-opencode-directory: /tmp/x'   # first frame: server.connected
   ```

   This gives exact JSON response shapes and the SSE envelope.
4. **Cross-check against schemas** in `packages/core/src/v1/session.ts` (Message/Part/events) and the reference `packages/app/e2e/utils/mock-server.ts`.
5. **Run the UI against your adapter:** `VITE_OPENCODE_SERVER_HOST=… VITE_OPENCODE_SERVER_PORT=… bunx vite` in `packages/app` (or set the server URL in the app), open a chat session at the URL `/{base64(directory)}/session/{sessionID}`, and debug rendering against the events.

> Note: `opencode serve` itself does **not** execute the agent loop over HTTP (see Section 1) — it is useful only as a **format reference** for responses/events, not as an executor. Execution is the adapter's job.
