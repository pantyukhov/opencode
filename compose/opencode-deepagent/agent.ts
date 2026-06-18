/**
 * Pluggable agent. The shim calls runAgent() and streams the yielded text chunks into the UI.
 *
 * Phase 1 (AGENT_MODE=llm, default): stream from an OpenAI-compatible endpoint.
 *   Defaults to opencode's free zen model (no API key needed) so the chat works out of the box.
 * Phase 2 (AGENT_MODE=deepagent): see agent-deepagent.ts — a LangChain deepagents agent.
 */

export type AgentInput = {
  userText: string
  history: { role: string; content: string }[]
  model: string
  providerID: string
}

const MODE = process.env.AGENT_MODE ?? "llm"
const BASE_URL = process.env.AGENT_BASE_URL ?? "https://opencode.ai/zen/v1"
const API_KEY = process.env.AGENT_API_KEY ?? "public"
const SYSTEM = process.env.AGENT_SYSTEM ?? "You are a helpful assistant running inside the opencode chat UI."

async function* llmStream(input: AgentInput): AsyncGenerator<string> {
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({
      model: input.model,
      stream: true,
      messages: [{ role: "system", content: SYSTEM }, ...input.history, { role: "user", content: input.userText }],
    }),
  })
  if (!res.ok || !res.body) throw new Error(`llm ${res.status}: ${(await res.text()).slice(0, 200)}`)

  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ""
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let i: number
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (!line.startsWith("data:")) continue
      const payload = line.slice(5).trim()
      if (payload === "[DONE]") return
      try {
        const j = JSON.parse(payload)
        const delta = j.choices?.[0]?.delta?.content
        if (delta) yield delta
      } catch {}
    }
  }
}

export async function* runAgent(input: AgentInput): AsyncGenerator<string> {
  if (MODE === "deepagent") {
    const { deepAgentStream } = await import("./agent-deepagent.ts")
    yield* deepAgentStream(input)
    return
  }
  yield* llmStream(input)
}
