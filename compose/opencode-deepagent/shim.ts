/**
 * opencode web UI  <->  shim (v1/public protocol)  <->  agent
 *
 * The opencode web app (packages/app) speaks opencode's v1 "public" HTTP+SSE protocol
 * (non-/api paths, events shaped `{id,type,properties}`, messages shaped `{info,parts}`).
 * This shim implements just enough of that protocol for a working CHAT, and routes each
 * user prompt to a pluggable agent (Phase 1: a streaming LLM; Phase 2: a LangChain deepagent).
 *
 * Point the web app at this shim:  VITE_OPENCODE_SERVER_PORT=<PORT> bun --cwd packages/app run dev
 */

import { runAgent } from "./agent.ts"

const PORT = Number(process.env.PORT ?? 7700)
const DIR = process.env.OPENCODE_DIRECTORY ?? "/tmp/opencode-chat"
const PROVIDER_ID = process.env.AGENT_PROVIDER ?? "opencode"
const MODEL_ID = process.env.AGENT_MODEL ?? "north-mini-code-free"
const MODEL_NAME = process.env.AGENT_MODEL_NAME ?? "DeepAgent (zen)"

// ---------- sortable id generators ----------
let counter = 0
const seq = () => String(counter++).padStart(10, "0")
const sid = () => `ses_${seq()}`
const mid = () => `msg_${seq()}`
const pid = () => `prt_${seq()}`
const eid = () => `evt_${seq()}`
const now = () => Date.now()

// ---------- in-memory state ----------
type Part = { id: string; sessionID: string; messageID: string; type: "text"; text: string; time?: { start: number; end?: number } }
type Info = Record<string, any> & { id: string; sessionID: string; role: "user" | "assistant" }
type Msg = { info: Info; parts: Part[] }
const sessions = new Map<string, any>()
const messages = new Map<string, Msg[]>()

const project = {
  id: "deepagent",
  worktree: DIR,
  vcs: "git",
  name: "deepagent",
  time: { created: now(), updated: now() },
  sandboxes: [] as string[],
}

function newSession(overrides: any = {}) {
  const id = overrides.id ?? sid()
  const s = {
    id,
    slug: id,
    projectID: project.id,
    directory: DIR,
    title: overrides.title ?? "New chat",
    version: "shim",
    agent: overrides.agent ?? "build",
    model: { providerID: PROVIDER_ID, modelID: MODEL_ID },
    time: { created: now(), updated: now() },
  }
  sessions.set(id, s)
  messages.set(id, [])
  return s
}

// ---------- SSE ----------
const enc = new TextEncoder()
const clients = new Set<ReadableStreamDefaultController>()

function frameGlobal(ev: any) {
  return enc.encode(`data: ${JSON.stringify({ directory: DIR, payload: ev })}\n\n`)
}
function emit(type: string, properties: any) {
  const ev = { id: eid(), type, properties }
  for (const c of clients) {
    try {
      c.enqueue(frameGlobal(ev))
    } catch {}
  }
}

// ---------- http helpers ----------
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
  "access-control-allow-headers": "*",
  "access-control-expose-headers": "x-next-cursor",
}
const json = (data: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(data ?? null), { status: 200, headers: { "content-type": "application/json", ...CORS, ...extra } })

const EMPTY_LIST = new Set(["/skill", "/command", "/lsp", "/formatter", "/permission", "/question", "/vcs/status", "/vcs/diff"])
const EMPTY_OBJ = new Set(["/global/config", "/config", "/provider/auth", "/mcp", "/session/status"])

function parseModel(model: unknown) {
  if (typeof model === "string" && model.includes("/")) {
    const [providerID, ...rest] = model.split("/")
    return { providerID, modelID: rest.join("/") }
  }
  return { providerID: PROVIDER_ID, modelID: MODEL_ID }
}

// ---------- prompt handling ----------
async function handlePrompt(sessionID: string, body: any) {
  const session = sessions.get(sessionID)
  if (!session) return
  const list = messages.get(sessionID)!
  // Give the client a moment to transition into the freshly-created session and subscribe to
  // the event stream before we emit — otherwise the new-chat draft flow misses the reply events.
  await new Promise((r) => setTimeout(r, 700))
  const model = parseModel(body.model)
  const agent = body.agent ?? "build"

  // 1) user message
  const userMsgID = body.messageID ?? mid()
  const inputParts: Part[] = (body.parts ?? [])
    .filter((p: any) => p?.type === "text" && typeof p.text === "string")
    .map((p: any) => ({ id: p.id ?? pid(), sessionID, messageID: userMsgID, type: "text" as const, text: p.text }))
  if (inputParts.length === 0) inputParts.push({ id: pid(), sessionID, messageID: userMsgID, type: "text", text: "" })
  const userText = inputParts.map((p) => p.text).join("\n")
  const userInfo: Info = {
    id: userMsgID,
    sessionID,
    role: "user",
    time: { created: now() },
    agent,
    model: { providerID: model.providerID, modelID: model.modelID, ...(body.variant ? { variant: body.variant } : {}) },
  }
  list.push({ info: userInfo, parts: inputParts })
  emit("message.updated", { sessionID, info: userInfo })
  for (const p of inputParts) emit("message.part.updated", { sessionID, part: p, time: now() })

  if (session.title === "New chat" && userText.trim()) {
    session.title = userText.trim().slice(0, 60)
    session.time.updated = now()
    emit("session.updated", { sessionID, info: session })
  }

  // 2) assistant message (in progress)
  const asstID = mid()
  const asstInfo: Info = {
    id: asstID,
    sessionID,
    role: "assistant",
    time: { created: now() },
    parentID: userMsgID,
    modelID: model.modelID,
    providerID: model.providerID,
    mode: agent,
    agent,
    path: { cwd: DIR, root: DIR },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  }
  const asstMsg: Msg = { info: asstInfo, parts: [] }
  list.push(asstMsg)
  emit("session.status", { sessionID, status: { type: "busy" } })
  emit("message.updated", { sessionID, info: asstInfo })

  // 3) stream the agent reply into a text part (cumulative message.part.updated)
  const partID = pid()
  const part: Part = { id: partID, sessionID, messageID: asstID, type: "text", text: "", time: { start: now() } }
  asstMsg.parts.push(part)
  emit("message.part.updated", { sessionID, part, time: now() })

  const history = list
    .slice(0, -2) // exclude the just-added user + assistant
    .map((m) => ({
      role: m.info.role,
      content: m.parts.filter((p) => p.type === "text").map((p) => p.text).join("\n"),
    }))
    .filter((m) => m.content.trim())

  try {
    let lastEmit = 0
    for await (const chunk of runAgent({ userText, history, model: model.modelID, providerID: model.providerID })) {
      part.text += chunk
      const t = now()
      if (t - lastEmit > 40) {
        lastEmit = t
        emit("message.part.updated", { sessionID, part, time: t })
      }
    }
  } catch (err: any) {
    part.text += `\n\n[agent error: ${err?.message ?? err}]`
  }

  // 4) finalize
  part.time!.end = now()
  emit("message.part.updated", { sessionID, part, time: now() })
  asstInfo.time.completed = now()
  asstInfo.finish = "stop"
  session.time.updated = now()
  emit("message.updated", { sessionID, info: asstInfo })
  emit("session.updated", { sessionID, info: session })
  emit("session.status", { sessionID, status: { type: "idle" } })
  emit("session.idle", { sessionID })
}

// ---------- server ----------
Bun.serve({
  port: PORT,
  idleTimeout: 0,
  async fetch(req) {
    const url = new URL(req.url)
    const path = url.pathname
    const method = req.method

    if (method === "OPTIONS") return new Response(null, { status: 204, headers: CORS })

    // SSE event streams
    if (path === "/event" || path === "/global/event") {
      const wrap = path === "/global/event"
      const stream = new ReadableStream({
        start(controller) {
          const connected = { id: eid(), type: "server.connected", properties: {} }
          controller.enqueue(
            wrap
              ? enc.encode(`data: ${JSON.stringify({ payload: connected })}\n\n`)
              : enc.encode(`data: ${JSON.stringify(connected)}\n\n`),
          )
          clients.add(controller)
        },
        cancel: () => {},
      })
      return new Response(stream, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no", ...CORS },
      })
    }

    // static GETs
    if (method === "GET") {
      if (path === "/global/health") return json({ healthy: true, version: "shim" })
      if (EMPTY_OBJ.has(path)) return json({})
      if (EMPTY_LIST.has(path)) return json([])
      if (path === "/path") return json({ state: DIR, config: DIR, worktree: DIR, directory: DIR, home: DIR })
      if (path === "/project") return json([project])
      if (path === "/project/current") return json(project)
      if (path === "/agent") return json([{ name: "build", mode: "primary", description: "DeepAgent" }])
      if (path === "/vcs") return json({ branch: "main", default_branch: "main" })
      if (path === "/provider")
        return json({
          all: [
            {
              id: PROVIDER_ID,
              name: "DeepAgent",
              models: { [MODEL_ID]: { id: MODEL_ID, name: MODEL_NAME, limit: { context: 200_000 } } },
            },
          ],
          connected: [PROVIDER_ID],
          default: { providerID: PROVIDER_ID, modelID: MODEL_ID },
        })
      if (path === "/session") return json([...sessions.values()])

      const mMatch = path.match(/^\/session\/([^/]+)\/message$/)
      if (mMatch) return json(messages.get(mMatch[1]) ?? [])
      if (/^\/session\/[^/]+\/(children|todo|diff)$/.test(path)) return json([])
      const sMatch = path.match(/^\/session\/([^/]+)$/)
      if (sMatch) return json(sessions.get(sMatch[1]) ?? {})
    }

    // POSTs
    if (method === "POST") {
      const body = await req.json().catch(() => ({}))
      if (path === "/session") {
        const s = newSession(body)
        emit("session.updated", { sessionID: s.id, info: s })
        return json(s)
      }
      const pMatch = path.match(/^\/session\/([^/]+)\/prompt(_async)?$/)
      if (pMatch) {
        const sessionID = pMatch[1]
        if (!sessions.has(sessionID)) newSession({ id: sessionID })
        // Fire-and-forget so the client gets its prompt ack immediately and can transition into
        // the session and subscribe to events. handlePrompt waits briefly before emitting so the
        // new-chat draft flow (which renders from live events, not a re-fetch) is listening.
        handlePrompt(sessionID, body).catch((e) => console.error("prompt failed:", e))
        return json({ messageID: body.messageID })
      }
    }

    return json({})
  },
})

// Seed one session so the home page isn't empty and there's something to click into.
const seeded = newSession({ title: "Chat with DeepAgent" })

const b64dir = Buffer.from(DIR).toString("base64")
console.log(`opencode-deepagent shim on http://localhost:${PORT}  (dir ${DIR}, model ${PROVIDER_ID}/${MODEL_ID})`)
console.log(`open a NEW chat:  http://localhost:3002/${b64dir}/session`)
console.log(`open the seeded chat:  http://localhost:3002/${b64dir}/session/${seeded.id}`)
