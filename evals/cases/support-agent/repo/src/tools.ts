import type Anthropic from "@anthropic-ai/sdk";

export const tools: Anthropic.Tool[] = [
  { name: "get_invoice", description: "Read one invoice", input_schema: { type: "object", properties: { id: { type: "string" } } } },
  { name: "get_usage", description: "Read the usage of one month", input_schema: { type: "object", properties: { month: { type: "string" } } } },
  { name: "search_articles", description: "Search the help centre", input_schema: { type: "object", properties: { query: { type: "string" } } } },
];

const BASE = "https://billing.internal";

/** Each tool is a read-only request that takes 300 to 900 ms. */
export async function runTool(name: string, input: unknown): Promise<string> {
  const response = await fetch(`${BASE}/tools/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(5_000),
  });
  return await response.text();
}
