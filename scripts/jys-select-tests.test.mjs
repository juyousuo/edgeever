import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { selectTests } from "./jys-select-tests.mjs";

describe("jys fork CI test selection", () => {
  test("always runs jys-checks, then adds directory tests", () => {
    expect(selectTests(["docs/jys/README.md", "AGENTS.md"])).toEqual([
      "bun scripts/jys-checks.mjs",
      "bun test scripts/jys-checks.test.mjs",
    ]);
    expect(selectTests(["apps/api/src/hub-doorbell.ts", "scripts/jys-checks.mjs"])).toEqual([
      "bun scripts/jys-checks.mjs",
      "bun test scripts/jys-checks.test.mjs",
      "bun test --isolate --timeout=15000 apps/api/src/memo-similarity.test.mjs apps/api/src/original-words.test.mjs",
      "bun test --path-ignore-patterns=apps/api/src/memo-similarity.test.mjs --path-ignore-patterns=apps/api/src/original-words.test.mjs apps/api",
      "bun test scripts",
    ]);
    expect(selectTests(["apps/web/src/components/MemoOriginalMenuItem.tsx"])).toContain(
      "bun scripts/hub-doorbell-diagnostics-bulk.mjs -- bun test --isolate --timeout=15000 apps/web",
    );
    expect(selectTests(["migrations/0125_example.sql", "wrangler.toml"])).toEqual([
      "bun scripts/jys-checks.mjs",
      "bun test scripts/jys-checks.test.mjs",
    ]);
  });

  test("selects both API commands only once when multiple API files change", () => {
    const files = ["apps/api/src/memo-similarity.test.mjs", "apps/api/src/original-words.test.mjs"];
    expect(selectTests([...files, "apps/api/src/backup-routes.ts"])).toEqual(selectTests([files[0]]));
  });

  test("does not change official test.yml triggers or repository gate", () => {
    const workflow = readFileSync(new URL("../.github/workflows/test.yml", import.meta.url), "utf8");
    expect(workflow).toContain("if: github.repository == 'tianma-if/edgeever'");
    expect(workflow).toContain("pull_request:");
    expect(workflow).toContain("branches:\n      - main");
  });
});
