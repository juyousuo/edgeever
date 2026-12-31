import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MIGRATION_FILE = /^(\d{4})_.+\.sql$/;
const INTERNAL_ID = /\b(?:memo|nb|rec)_[0-9a-fA-F]{16,}\b/;
const PRIVATE_FORK_LINK = /https?:\/\/github\.com\/juyousuo\/(?!edgeever(?:\.git)?(?:[/#?]|$))/i;
const COLOR_VALUE =
  /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6})\b|#(?=[0-9a-fA-F]{3,4}\b)(?=[0-9a-fA-F]*[a-fA-F])[0-9a-fA-F]{3,4}\b|(?:rgba?|hsla?)\s*\(/;
const TEXT_EXTENSIONS = new Set([
  ".css",
  ".html",
  ".js",
  ".json",
  ".jsx",
  ".md",
  ".mjs",
  ".svg",
  ".toml",
  ".ts",
  ".tsx",
  ".txt",
  ".yml",
  ".yaml",
]);
const TEST_FILE = /(?:^|\/)(?:tests\/|.+\.test\.[^.]+)$/;
const FORBIDDEN_HUB_MARK = `[${"中樞"}`;
const DISPATCH_MARK = ["DISPATCH", "CONTENT"].join("_");

const defaultRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

export function loadExceptions(root = defaultRoot) {
  const path = join(root, "scripts/jys-checks-exceptions.json");
  if (!existsSync(path)) {
    return { migrationNumbers: {}, forkAddedColorFiles: {} };
  }
  return JSON.parse(readFileSync(path, "utf8"));
}

export function listMigrationFiles(migrationsDir) {
  if (!existsSync(migrationsDir)) return [];
  return readdirSync(migrationsDir)
    .filter((name) => MIGRATION_FILE.test(name))
    .sort();
}

export function groupMigrationsByNumber(files) {
  const groups = new Map();
  for (const file of files) {
    const match = file.match(MIGRATION_FILE);
    if (!match) continue;
    const number = match[1];
    const list = groups.get(number) ?? [];
    list.push(file);
    groups.set(number, list);
  }
  return groups;
}

export function findDuplicateMigrations(files) {
  return [...groupMigrationsByNumber(files).entries()]
    .filter(([, group]) => group.length > 1)
    .map(([number, group]) => ({ number, files: group }));
}

export function findUpstreamMigrationCollisions(forkFiles, upstreamFiles) {
  const fork = groupMigrationsByNumber(forkFiles);
  const upstream = groupMigrationsByNumber(upstreamFiles);
  const collisions = [];
  for (const [number, forkGroup] of fork.entries()) {
    const upstreamGroup = upstream.get(number);
    if (!upstreamGroup) continue;
    const forkOnly = forkGroup.filter((file) => !upstreamGroup.includes(file));
    const upstreamOnly = upstreamGroup.filter((file) => !forkGroup.includes(file));
    if (forkOnly.length > 0 || upstreamOnly.length > 0) {
      collisions.push({
        number,
        forkFiles: forkGroup,
        upstreamFiles: upstreamGroup,
      });
    }
  }
  return collisions;
}

export function ensureUpstreamMain(root = defaultRoot) {
  try {
    execFileSync("git", ["rev-parse", "--verify", "upstream/main"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return;
  } catch {
    // Fetch below.
  }
  try {
    execFileSync("git", ["remote", "get-url", "upstream"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    execFileSync("git", ["remote", "add", "upstream", "https://github.com/tianma-if/edgeever.git"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  execFileSync("git", ["fetch", "upstream", "main"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function readUpstreamMigrationFiles({
  root = defaultRoot,
  upstreamRef = "upstream/main",
  upstreamMigrationFiles,
} = {}) {
  if (upstreamMigrationFiles) return upstreamMigrationFiles;
  if (upstreamRef === "upstream/main") ensureUpstreamMain(root);
  try {
    const stdout = execFileSync("git", ["ls-tree", "--name-only", upstreamRef, "migrations/"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return stdout
      .split("\n")
      .map((line) => line.trim().replace(/^migrations\//, ""))
      .filter((name) => MIGRATION_FILE.test(name))
      .sort();
  } catch (error) {
    const details = String(error.stderr || error.message || error).trim();
    throw new Error(
      [
        `Cannot read migrations from ${upstreamRef}.`,
        "How to fix: git remote add upstream https://github.com/tianma-if/edgeever.git && git fetch upstream main",
        details,
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
}

export function listForkAddedWebFiles({
  root = defaultRoot,
  upstreamRef = "upstream/main",
  forkAddedWebFiles,
} = {}) {
  if (forkAddedWebFiles) return forkAddedWebFiles;
  if (upstreamRef === "upstream/main") ensureUpstreamMain(root);
  try {
    const stdout = execFileSync(
      "git",
      ["diff", "--name-only", "--diff-filter=A", upstreamRef, "HEAD", "--", "apps/web"],
      {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    return stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .sort();
  } catch (error) {
    const details = String(error.stderr || error.message || error).trim();
    throw new Error(
      [
        `Cannot diff apps/web against ${upstreamRef}.`,
        "How to fix: git remote add upstream https://github.com/tianma-if/edgeever.git && git fetch upstream main",
        details,
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
}

function listTrackedFiles(root) {
  try {
    const stdout = execFileSync("git", ["ls-files"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return walkFiles(root);
  }
}

function walkFiles(root, current = root, files = []) {
  for (const entry of readdirSync(current)) {
    if (entry === "node_modules" || entry === ".git" || entry === "dist") continue;
    const full = join(current, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walkFiles(root, full, files);
    else files.push(relative(root, full));
  }
  return files;
}

function isTextFile(path) {
  return TEXT_EXTENSIONS.has(extname(path).toLowerCase());
}

export function findPublicRepoViolations({ root = defaultRoot, files } = {}) {
  const tracked = files ?? listTrackedFiles(root);
  const violations = [];
  for (const file of tracked) {
    if (!isTextFile(file) || TEST_FILE.test(file)) continue;
    const full = join(root, file);
    if (!existsSync(full) || !statSync(full).isFile()) continue;
    const text = readFileSync(full, "utf8");
    const lines = text.split(/\r?\n/);
    lines.forEach((line, index) => {
      const lineNo = index + 1;
      if (INTERNAL_ID.test(line)) {
        violations.push({
          file,
          line: lineNo,
          kind: "internal-id",
          message: `${file}:${lineNo} contains an internal page ID. How to fix: remove the ID and point to a public path or public PR instead.`,
        });
      }
      if (PRIVATE_FORK_LINK.test(line) || (INTERNAL_ID.test(line) && /https?:\/\//.test(line))) {
        violations.push({
          file,
          line: lineNo,
          kind: "internal-link",
          message: `${file}:${lineNo} contains an internal or private link. How to fix: replace it with a public repository URL or a path inside this repository.`,
        });
      }
      if (line.includes(FORBIDDEN_HUB_MARK)) {
        violations.push({
          file,
          line: lineNo,
          kind: "hub-mark",
          message: `${file}:${lineNo} contains a forbidden internal hub mark. How to fix: delete that mark and describe the public rule without it.`,
        });
      }
      if (line.includes(DISPATCH_MARK) || /<!--\s*dispatch\s*-->/i.test(line)) {
        violations.push({
          file,
          line: lineNo,
          kind: "dispatch",
          message: `${file}:${lineNo} contains dispatch content. How to fix: remove the dispatch text from the public repository.`,
        });
      }
    });
  }
  return violations;
}

export function checkKeepVars({ root = defaultRoot, wranglerText } = {}) {
  const path = join(root, "wrangler.toml");
  const text = wranglerText ?? (existsSync(path) ? readFileSync(path, "utf8") : "");
  if (/^\s*keep_vars\s*=\s*true\s*$/m.test(text)) return [];
  return [
    {
      kind: "keep-vars",
      message:
        "wrangler.toml is missing keep_vars = true. How to fix: add `keep_vars = true` at the top level of wrangler.toml so deploys keep dashboard variables.",
    },
  ];
}

export function findHardcodedColors({ root = defaultRoot, files }) {
  const findings = [];
  for (const file of files) {
    if (!isTextFile(file)) continue;
    const full = join(root, file);
    if (!existsSync(full) || !statSync(full).isFile()) continue;
    const lines = readFileSync(full, "utf8").split(/\r?\n/);
    lines.forEach((line, index) => {
      if (!COLOR_VALUE.test(line)) return;
      findings.push({
        file,
        line: index + 1,
        message: `${file}:${index + 1} hardcodes a color value. How to fix: use existing apps/web semantic tokens or CSS variables instead of hex/rgb/hsl literals.`,
      });
    });
  }
  return findings;
}

export function runChecks({
  root = defaultRoot,
  useExceptions = true,
  upstreamRef = "upstream/main",
  upstreamMigrationFiles,
  forkAddedWebFiles,
  publicFiles,
  wranglerText,
} = {}) {
  const errors = [];
  const exceptions = useExceptions ? loadExceptions(root) : { migrationNumbers: {}, forkAddedColorFiles: {} };
  const forkMigrations = listMigrationFiles(join(root, "migrations"));

  for (const duplicate of findDuplicateMigrations(forkMigrations)) {
    if (exceptions.migrationNumbers?.[duplicate.number]) continue;
    errors.push(
      `Migration number ${duplicate.number} is used by more than one file in this fork: ${duplicate.files.join(", ")}. How to fix: keep one file per number. Do not edit applied migrations; add new SQL with a number higher than both this fork and upstream/main.`,
    );
  }

  const upstreamMigrations = readUpstreamMigrationFiles({
    root,
    upstreamRef,
    upstreamMigrationFiles,
  });
  for (const collision of findUpstreamMigrationCollisions(forkMigrations, upstreamMigrations)) {
    if (exceptions.migrationNumbers?.[collision.number]) continue;
    errors.push(
      `Migration number ${collision.number} collides with ${upstreamRef}: fork has ${collision.forkFiles.join(", ")}; upstream has ${collision.upstreamFiles.join(", ")}. How to fix: give new fork migrations a number above both maxima. Do not rename already applied files in a feature PR.`,
    );
  }

  for (const violation of findPublicRepoViolations({ root, files: publicFiles })) {
    errors.push(violation.message);
  }

  for (const finding of checkKeepVars({ root, wranglerText })) {
    errors.push(finding.message);
  }

  const addedWebFiles = listForkAddedWebFiles({ root, upstreamRef, forkAddedWebFiles });
  for (const finding of findHardcodedColors({ root, files: addedWebFiles })) {
    if (exceptions.forkAddedColorFiles?.[finding.file]) continue;
    errors.push(finding.message);
  }

  return { ok: errors.length === 0, errors };
}

function parseArgs(argv) {
  const options = { useExceptions: true, root: defaultRoot };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--no-exceptions") options.useExceptions = false;
    else if (arg === "--root") options.root = resolve(argv[++i]);
    else if (arg === "--upstream-ref") options.upstreamRef = argv[++i];
  }
  return options;
}

if (import.meta.main) {
  try {
    const result = runChecks(parseArgs(process.argv.slice(2)));
    if (!result.ok) {
      for (const error of result.errors) console.error(error);
      process.exit(1);
    }
    console.log("jys-checks: ok");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
