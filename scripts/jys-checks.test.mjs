import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkKeepVars,
  findDuplicateMigrations,
  findHardcodedColors,
  findPublicRepoViolations,
  findUpstreamMigrationCollisions,
  runChecks,
} from "./jys-checks.mjs";

const repoRoot = join(import.meta.dir, "..");

function tempRoot() {
  return mkdtempSync(join(tmpdir(), "jys-checks-"));
}

describe("jys migration checks", () => {
  test("detects duplicate migration numbers inside the fork", () => {
    expect(
      findDuplicateMigrations(["0116_mcp_oauth.sql", "0116_table_row_pages.sql", "0117_ok.sql"]),
    ).toEqual([
      {
        number: "0116",
        files: ["0116_mcp_oauth.sql", "0116_table_row_pages.sql"],
      },
    ]);
  });

  test("detects collisions with upstream migration names", () => {
    expect(
      findUpstreamMigrationCollisions(
        ["0118_resource_download_tokens.sql", "0118_work_item_approvals.sql"],
        ["0118_resource_download_tokens.sql"],
      ),
    ).toEqual([
      {
        number: "0118",
        forkFiles: ["0118_resource_download_tokens.sql", "0118_work_item_approvals.sql"],
        upstreamFiles: ["0118_resource_download_tokens.sql"],
      },
    ]);
  });

  test("detects the live 0116 and 0118 collisions when exceptions are off", () => {
    const result = runChecks({
      root: repoRoot,
      useExceptions: false,
      publicFiles: [],
      forkAddedWebFiles: [],
    });
    const text = result.errors.join("\n");
    expect(result.ok).toBe(false);
    expect(text).toContain("0116");
    expect(text).toContain("0118");
    expect(text).toContain("How to fix:");
  }, 60_000);
});

describe("jys public-repo and wrangler checks", () => {
  test("flags internal IDs, private links, hub marks, and dispatch content", () => {
    const root = tempRoot();
    writeFileSync(
      join(root, "leak.md"),
      [
        "see memo_aaaaaaaaaaaaaaaa",
        "https://github.com/juyousuo/private-notes",
        `[${"中樞"} example`,
        ["DISPATCH", "CONTENT"].join("_"),
      ].join("\n"),
    );
    const violations = findPublicRepoViolations({ root, files: ["leak.md"] });
    const kinds = violations.map((item) => item.kind).sort();
    expect(kinds).toEqual(["dispatch", "hub-mark", "internal-id", "internal-link"]);
    for (const violation of violations) {
      expect(violation.message).toContain("How to fix:");
    }
  });

  test("requires keep_vars = true and explains the fix", () => {
    const findings = checkKeepVars({ wranglerText: 'name = "edgeever"\n' });
    expect(findings).toHaveLength(1);
    expect(findings[0].message).toContain("keep_vars = true");
    expect(findings[0].message).toContain("How to fix:");
  });
});

describe("jys fork-added color check", () => {
  test("flags hex and rgb values in fork-added web files", () => {
    const root = tempRoot();
    mkdirSync(join(root, "apps/web/src"), { recursive: true });
    writeFileSync(join(root, "apps/web/src/NewCard.tsx"), 'const color = "#16a06e";\n');
    const findings = findHardcodedColors({
      root,
      files: ["apps/web/src/NewCard.tsx"],
    });
    expect(findings).toHaveLength(1);
    expect(findings[0].message).toContain("How to fix:");
  });
});

describe("jys live repository gate", () => {
  test("passes on the current fork when temporary exceptions are applied", () => {
    const result = runChecks({ root: repoRoot, useExceptions: true });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  }, 60_000);
});
