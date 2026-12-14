import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readLocalWorkItemCredential } from "./edgeever-work-item-local-credential.mjs";

const marker = "eev_synthetic_only_2345";
const binding = { origin: "https://workitem.invalid", taskId: "SYNTHETIC-LOCAL-ENTRY", version: 2 };

function terminal() {
  const events = [];
  const input = Object.assign(new EventEmitter(), {
    isTTY: true, isRaw: false,
    setRawMode(on) { this.isRaw = on; events.push(on ? "raw" : "normal"); },
    pause() { events.push("pause"); },
    resume() { events.push("resume"); },
    unref() { events.push("unref"); },
  });
  const output = { isTTY: true, write(text) { events.push(text); } };
  const signals = new EventEmitter();
  return { input, output, signals, events };
}

test("local prompt displays the bound target in raw mode and never echoes input, including backspace", async () => {
  const io = terminal();
  const promise = readLocalWorkItemCredential(binding, io);
  const chunk = Buffer.from(marker + "X\x7f\r");
  io.input.emit("data", chunk);
  expect(await promise).toBe(marker);
  expect(io.events[0]).toBe("raw");
  expect(io.events.join(" ")).toContain("https://workitem.invalid | WorkItem SYNTHETIC-LOCAL-ENTRY v2");
  expect(io.events.join(" ")).not.toContain(marker);
  expect(chunk.every(b => b === 0)).toBe(true);
  expect(io.input.isRaw).toBe(false);
  expect(io.events.slice(-4)).toEqual(["pause", "normal", "unref", "\n"]);
  expect(io.input.listenerCount("data")).toBe(0);
  expect(io.signals.listenerCount("SIGINT")).toBe(0);
});

for (const [name, data] of [
  ["Escape", "\x1b"], ["keyboard interrupt", "\x03"], ["blank", "\r"], ["malformed", "eev_wrong%!\r"],
  ["overlong", "eev_" + "a".repeat(161) + "\r"], ["unexpected input after Enter", marker + "\nextra"],
]) {
  test(`local prompt fails closed on ${name}`, async () => {
    const io = terminal();
    const promise = readLocalWorkItemCredential(binding, io);
    io.input.emit("data", Buffer.from(data));
    expect(await promise).toBeNull();
    expect(io.input.isRaw).toBe(false);
    expect(io.events.join(" ")).not.toContain(marker);
  });
}

test("no local prompt through piped output or an already active terminal reader", async () => {
  const redirected = terminal();
  redirected.output.isTTY = false;
  await expect(readLocalWorkItemCredential(binding, redirected)).rejects.toThrow("interactive terminal");
  expect(redirected.events).toEqual([]);
  const busy = terminal();
  busy.input.on("data", () => {});
  await expect(readLocalWorkItemCredential(binding, busy)).rejects.toThrow("interactive terminal");
  expect(busy.events).toEqual([]);
});

test("timeout, EOF or termination cleans up without a credential", async () => {
  for (const mode of ["timeout", "end", "SIGTERM"]) {
    const io = terminal();
    const p = readLocalWorkItemCredential(binding, { ...io, timeoutMs: 5 });
    io.input.emit("data", Buffer.from(marker));
    if (mode === "end") io.input.emit("end");
    if (mode === "SIGTERM") io.signals.emit("SIGTERM");
    expect(await p).toBeNull();
    expect(io.input.isRaw).toBe(false);
    expect(io.signals.listenerCount("SIGTERM")).toBe(0);
  }
});

test("CLI won't take a noninteractive prompt, preset environment credential or positional credential", () => {
  const folder = mkdtempSync(join(tmpdir(), "edgeever-local-entry-"));
  try {
    const file = fileURLToPath(new URL("./edgeever-work-item-pilot-gate.mjs", import.meta.url));
    const journal = join(folder, "should-not-exist.sqlite");
    const env = { ...process.env,
      EDGE_EVER_PILOT_ORIGIN: binding.origin,
      EDGE_EVER_PILOT_RECEIPT_ID: "wi-12345678-1234-4123-8123-123456789abc",
      EDGE_EVER_PILOT_TASK_ID: binding.taskId, EDGE_EVER_PILOT_VERSION: String(binding.version),
      EDGE_EVER_PILOT_INSTRUCTION_SHA: "1".repeat(64), EDGE_EVER_PILOT_JOURNAL: journal,
    };
    delete env.EDGE_EVER_PILOT_TOKEN;
    for (const [args, candidateEnv] of [
      [[], env], [[], { ...env, EDGE_EVER_PILOT_TOKEN: marker }], [[marker], env],
    ]) {
      const result = spawnSync(process.execPath, [file, "--prompt-once", ...args], {
        env: candidateEnv, input: marker + "\n", encoding: "utf8", timeout: 4000,
      });
      expect(result.status).toBe(2);
      expect(result.stdout + result.stderr).not.toContain(marker);
      expect(result.stdout + result.stderr).not.toContain("Enter the one-time pilot credential");
      expect(existsSync(journal)).toBe(false);
    }
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
