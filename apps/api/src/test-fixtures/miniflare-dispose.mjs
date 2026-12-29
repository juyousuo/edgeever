import { readdirSync, readFileSync } from "node:fs";

const DISPOSE_TIMEOUT_MS = 5_000;
const FORCE_CLOSE_WAIT_MS = 1_000;

const readProcField = (pid, file) => {
  try { return readFileSync(`/proc/${pid}/${file}`, "utf8"); }
  catch { return ""; }
};

const descendantPids = (rootPid) => {
  if (process.platform !== "linux") return [];
  const children = new Map();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const stat = readProcField(name, "stat");
    const close = stat.lastIndexOf(")");
    if (close < 0) continue;
    const ppid = Number(stat.slice(close + 2).split(" ")[1]);
    if (!Number.isInteger(ppid)) continue;
    const list = children.get(ppid) ?? [];
    list.push(Number(name));
    children.set(ppid, list);
  }
  const found = [];
  const stack = [...(children.get(rootPid) ?? [])];
  while (stack.length) {
    const pid = stack.pop();
    found.push(pid);
    stack.push(...(children.get(pid) ?? []));
  }
  return found;
};

export const forceCloseWorkerdDescendants = (rootPid = process.pid) => {
  const killed = [];
  for (const pid of descendantPids(rootPid)) {
    const comm = readProcField(pid, "comm").trim();
    if (comm !== "workerd" && !comm.startsWith("workerd")) continue;
    try {
      process.kill(pid, "SIGKILL");
      killed.push(pid);
    } catch { /* already exited */ }
  }
  return killed;
};

const wait = (ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

// Miniflare.dispose() can stall after a successful D1 fixture run. Bound the
// wait, then SIGKILL leftover workerd children so the test process can finish.
export async function disposeMiniflare(worker, timeoutMs = DISPOSE_TIMEOUT_MS) {
  if (!worker?.dispose) return;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
    timer.unref?.();
  });
  try {
    const outcome = await Promise.race([
      Promise.resolve().then(() => worker.dispose()).then(() => "disposed", () => "disposed"),
      timeout,
    ]);
    if (outcome !== "timeout") return;
    console.warn("[miniflare] dispose timed out; force-closing workerd");
    forceCloseWorkerdDescendants();
    await Promise.race([
      Promise.resolve().then(() => worker.dispose()).catch(() => {}),
      wait(FORCE_CLOSE_WAIT_MS),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
