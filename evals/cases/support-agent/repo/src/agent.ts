import Anthropic from "@anthropic-ai/sdk";
import { runTool, tools } from "./tools.js";
import { HANDBOOK } from "./handbook.js";

const client = new Anthropic({ timeout: 60_000, maxRetries: 2 });

export async function answer(question: string, customer: { name: string; plan: string }): Promise<string> {
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: question }];
  for (let turn = 0; turn < 12; turn++) {
    const reply = await client.messages.create({
      model: "claude-sonnet-4-5",
      max_tokens: 2048,
      system: `Time: ${new Date().toISOString()}. Customer: ${customer.name} (${customer.plan}).\n\n${HANDBOOK}`,
      tools,
      messages,
    });
    messages.push({ role: "assistant", content: reply.content });
    const calls = reply.content.filter((b) => b.type === "tool_use");
    if (!calls.length) return reply.content.map((b) => (b.type === "text" ? b.text : "")).join("");
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const call of calls) {
      results.push({ type: "tool_result", tool_use_id: call.id, content: await runTool(call.name, call.input) });
    }
    messages.push({ role: "user", content: results });
  }
  return "I could not finish this request.";
}
