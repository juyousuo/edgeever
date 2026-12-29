import { expect, test } from "bun:test";
import { disposeMiniflare } from "./miniflare-dispose.mjs";

test("disposeMiniflare returns when dispose never settles", async () => {
  const started = performance.now();
  await disposeMiniflare({ dispose: () => new Promise(() => {}) }, 50);
  expect(performance.now() - started).toBeLessThan(2_000);
});

test("disposeMiniflare waits for a normal dispose", async () => {
  let disposed = false;
  await disposeMiniflare({
    dispose: async () => { disposed = true; },
  }, 1_000);
  expect(disposed).toBe(true);
});
