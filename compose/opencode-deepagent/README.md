# opencode web UI  ←→  LangChain deepagent

Run **opencode's own web chat UI** (`packages/app`, from this repo) with a **LangChain
`deepagents` agent** as the backend. The chat works end-to-end; agent runs are streamed into
the real UI.

```
packages/app (opencode web UI)  ──v1/public HTTP+SSE──>  shim.ts  ──>  agent
   Vite :3002                       (no /api paths)        :7700        (LLM | deepagent)
```

## Why a shim (and not `opencode serve`)

- The web app speaks opencode's **v1/public** protocol (non-`/api` paths; events shaped
  `{id,type,properties}`; messages shaped `{info,parts}`). The shim implements just enough of
  that for chat and routes each prompt to a pluggable agent.
- `opencode serve` can't back this itself: it loads an **instance per request**, so durable
  agent-loop execution never survives a request (`prompt` only queues; `session.wait` is a
  stub; no events fire). The real desktop app keeps a persistent instance; the bare server
  doesn't. The shim sidesteps this — it owns execution.

## Run

**1. Start the shim with the deep agent** (its own terminal):

```bash
cd compose/opencode-deepagent
bun install
AGENT_MODE=deepagent bun run shim.ts      # or: bun run start:deepagent
```

Defaults to opencode's free **zen** model (`north-mini-code-free`, no API key). The deep agent
is a real `createDeepAgent({ model, tools, systemPrompt })` (see `agent-deepagent.ts`).
`AGENT_MODE=llm` (default) uses a plain streaming LLM instead — handy to sanity-check the UI.

**2. Start the opencode web UI pointed at the shim** (another terminal):

```bash
cd <repo root>/packages/app
VITE_OPENCODE_SERVER_HOST=localhost VITE_OPENCODE_SERVER_PORT=7700 OPENCODE_DIRECTORY=/tmp/opencode-chat \
  bunx vite --config ../../compose/opencode-deepagent/vite.config.ts --port 3002 --host
```

The custom `vite.config.ts` is the stock opencode web app **plus a redirect** so the bare root
lands straight in a new chat. Just open **http://localhost:3002** — you're in a chat with the
**DeepAgent** model; type and talk. (The opencode home page lists real projects/dirs, which this
single-dir shim doesn't populate, so the redirect is what makes "open and chat" work.)

## Configure the model

Env on the shim:

| var | default | meaning |
|-----|---------|---------|
| `AGENT_MODE` | `llm` | `deepagent` = LangChain deep agent; `llm` = plain stream |
| `AGENT_BASE_URL` | `https://opencode.ai/zen/v1` | OpenAI-compatible endpoint |
| `AGENT_API_KEY` | `public` | API key for that endpoint |
| `AGENT_MODEL` | `north-mini-code-free` | model id |
| `AGENT_SYSTEM` | … | system prompt |
| `OPENCODE_DIRECTORY` | `/tmp/opencode-chat` | the "project" dir shown in the UI |

E.g. Anthropic: `AGENT_BASE_URL` + `AGENT_API_KEY=$ANTHROPIC_…` (or edit `agent-deepagent.ts`
to use `ChatAnthropic`).

**`.env` (gitignored) is auto-loaded by Bun** when you run the shim from this directory. A working
prototype config (real OpenAI) looks like:

```
AGENT_MODE=deepagent
AGENT_BASE_URL=https://api.openai.com/v1
AGENT_API_KEY=sk-...
AGENT_MODEL=gpt-4o-mini
AGENT_MODEL_NAME=DeepAgent (OpenAI gpt-4o-mini)
```

Then just `bun run shim.ts` (no extra env on the command line). Verified: the deep agent streams
replies into the opencode UI and calls its tools (e.g. `word_count`) on OpenAI gpt-4o-mini.

## Verify (headless)

```bash
# with shim on :7700 and the web UI on :3002 already running.
# playwright only discovers specs under packages/app/e2e, so copy it in for the run:
cd packages/app
cp ../../compose/opencode-deepagent/e2e/deepagent-chat.spec.ts e2e/smoke/_deepagent.spec.ts
PLAYWRIGHT_PORT=3002 PLAYWRIGHT_SERVER_PORT=7700 \
  bunx playwright test e2e/smoke/_deepagent.spec.ts --project=chromium
rm e2e/smoke/_deepagent.spec.ts
```

The spec opens the **bare root** of the real opencode UI (the realistic user path) and asserts,
against real OpenAI:
- the bare root lands in a new chat, and a streamed reply renders;
- **markdown** (a bulleted list) renders as real `<li>`s;
- the **"Thinking" / working indicator clears** once the run finishes (`session.status: idle`);
- **multi-turn context** works (a follow-up question is answered from prior turns);
- **history persists across a page reload** (re-fetched from `/session/:id/message`);
- **no console/page errors**.

## Scope / limitations

- **Chat only.** Bootstrap extras (file tree, permissions, git, MCP, todos, subagent panels)
  are stubbed empty. The chat path — session create, message list, prompt, and the live event
  stream — is what's implemented faithfully.
- **Streaming** is cumulative `message.part.updated` (reliable), not token deltas.
- Stateless-ish: sessions/messages are kept in memory for the shim's lifetime.
