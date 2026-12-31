import { execFileSync } from "node:child_process";

const DIRECTORY_TESTS = [
  { prefix: "apps/api/", command: "bun test apps/api" },
  {
    prefix: "apps/web/",
    command:
      "bun scripts/hub-doorbell-diagnostics-bulk.mjs -- bun test --isolate --timeout=15000 apps/web",
  },
  { prefix: "apps/desktop/", command: "bun test apps/desktop/src/main" },
  { prefix: "apps/mobile/", command: "bun run typecheck:mobile" },
  { prefix: "packages/shared/", command: "bun test packages/shared" },
  { prefix: "packages/", command: "bun test packages" },
  { prefix: "scripts/", command: "bun test scripts" },
  { prefix: "migrations/", command: null },
  { prefix: "wrangler.toml", command: null },
  { prefix: "docs/", command: null },
  { prefix: ".github/", command: null },
];

export function selectTests(changedFiles) {
  const commands = ["bun scripts/jys-checks.mjs", "bun test scripts/jys-checks.test.mjs"];
  const seen = new Set(commands);

  for (const file of changedFiles) {
    if (file.endsWith(".md") || file.startsWith("docs/")) continue;
    const rule = DIRECTORY_TESTS.find((item) => file === item.prefix || file.startsWith(item.prefix));
    if (!rule?.command || seen.has(rule.command)) continue;
    seen.add(rule.command);
    commands.push(rule.command);
  }

  return commands;
}

export function listChangedFiles({
  baseRef = process.env.JYS_BASE_REF,
  headRef = "HEAD",
  cwd = process.cwd(),
} = {}) {
  if (!baseRef) {
    throw new Error(
      "Missing base ref for changed-file detection. How to fix: set JYS_BASE_REF to the PR base branch or the previous push SHA.",
    );
  }
  const stdout = execFileSync("git", ["diff", "--name-only", `${baseRef}...${headRef}`], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

if (import.meta.main) {
  try {
    const files = process.argv.includes("--files")
      ? process.argv.slice(process.argv.indexOf("--files") + 1)
      : listChangedFiles();
    for (const command of selectTests(files)) console.log(command);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
