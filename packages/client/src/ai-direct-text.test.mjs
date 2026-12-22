import { describe, expect, test } from "bun:test";
import { generateDirectAiTextFetch } from "./ai-direct-text.ts";

describe("mobile direct text", () => {
  test("Claude requests omit temperature, which current Claude models reject", async () => {
    const bodies = [];
    const text = await generateDirectAiTextFetch({
      provider: "anthropic", baseUrl: "https://api.anthropic.com/v1", apiKey: "k", modelId: "claude-opus-5-6",
      system: "Suggest tags", prompt: "Note", maxOutputTokens: 300, temperature: 0,
    }, {
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" });
      },
    });
    expect(bodies).toHaveLength(1);
    expect("temperature" in bodies[0]).toBe(false);
    expect(bodies[0].max_tokens).toBe(300);
    expect(text).toContain("ok");
  });
});
