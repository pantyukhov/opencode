/**
 * Phase 2 agent: a real LangChain `deepagents` deep agent.
 *
 * The model is an OpenAI-compatible ChatOpenAI pointed at opencode's free zen endpoint by
 * default (no API key), so the deep agent runs without extra credentials. Swap AGENT_BASE_URL /
 * AGENT_API_KEY / AGENT_MODEL to use Anthropic, OpenAI, GLM, etc.
 */

import { ChatOpenAI } from "@langchain/openai"
import { tool } from "@langchain/core/tools"
import { AIMessageChunk } from "@langchain/core/messages"
import { z } from "zod"
import { createDeepAgent } from "deepagents"
import type { AgentInput } from "./agent.ts"

const BASE_URL = process.env.AGENT_BASE_URL ?? "https://opencode.ai/zen/v1"
const API_KEY = process.env.AGENT_API_KEY ?? "public"
const MODEL = process.env.AGENT_MODEL ?? "north-mini-code-free"
const SYSTEM =
  process.env.AGENT_SYSTEM ??
  "You are a deep agent running inside the opencode chat UI. Plan, use your tools when useful, and answer concisely."

// A trivial demo tool so the deep agent actually has something to call.
const wordCount = tool(
  async ({ text }: { text: string }) => `The text has ${text.trim().split(/\s+/).filter(Boolean).length} words.`,
  {
    name: "word_count",
    description: "Count the number of words in a piece of text.",
    schema: z.object({ text: z.string().describe("the text to count words in") }),
  },
)

let agentPromise: Promise<any> | undefined
function getAgent() {
  if (!agentPromise) {
    const model = new ChatOpenAI({
      model: MODEL,
      apiKey: API_KEY,
      temperature: 0,
      streaming: true,
      configuration: { baseURL: BASE_URL },
    })
    agentPromise = Promise.resolve(createDeepAgent({ model, tools: [wordCount], systemPrompt: SYSTEM }))
  }
  return agentPromise
}

export async function* deepAgentStream(input: AgentInput): AsyncGenerator<string> {
  const agent = await getAgent()
  const messages = [
    ...input.history.map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: m.content })),
    { role: "user", content: input.userText },
  ]

  for await (const [, mode, data] of await agent.stream(
    { messages },
    { streamMode: ["messages"], subgraphs: true },
  )) {
    if (mode !== "messages") continue
    const message = Array.isArray(data) ? data[0] : data
    // Only stream the model's own text — skip tool-call argument chunks and tool result messages.
    if (!AIMessageChunk.isInstance(message)) continue
    if (message.tool_call_chunks?.length) continue
    const text = message.text
    if (text) yield text as string
  }
}
