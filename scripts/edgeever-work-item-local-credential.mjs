import process from "node:process";

const credentialPattern = /^eev_[A-Za-z0-9_-]{12,160}$/;
const maxLength = 164;

export const isWorkItemCredential = value => typeof value === "string" && credentialPattern.test(value);

const isCredentialByte = byte => (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122)
  || (byte >= 48 && byte <= 57) || byte === 45 || byte === 95;

/** Local interactive entry only. No secret in arguments, environment, files, child processes or output. */
export function readLocalWorkItemCredential(binding, {
  input = process.stdin, output = process.stderr, signals = process, timeoutMs = 60_000,
} = {}) {
  if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== "function" || input.isRaw
      || input.readableEncoding || input.listenerCount("data") > 0) {
    return Promise.reject(Error("WorkItem credential entry requires an unshared interactive terminal"));
  }
  return new Promise((resolve, reject) => {
    const scratch = Buffer.alloc(maxLength);
    let raw = false, done = false, timer, length = 0;
    const finish = (credential = null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      scratch.fill(0);
      input.off("data", read);
      input.off("end", cancel);
      input.off("close", cancel);
      input.off("error", cancel);
      signals.off("SIGINT", cancel);
      signals.off("SIGTERM", cancel);
      try {
        input.pause();
        if (raw) input.setRawMode(false);
        input.unref?.();
        output.write("\n");
      } catch {
        reject(Error("Could not close the local credential prompt safely"));
        return;
      }
      resolve(credential);
    };
    const cancel = () => finish();
    const read = chunk => {
      if (!Buffer.isBuffer(chunk)) return cancel();
      try {
        for (let i = 0; i < chunk.length; i++) {
          const byte = chunk[i];
          if (byte === 13 || byte === 10) {
            const newlineOnly = chunk.subarray(i + 1).every(b => b === 13 || b === 10);
            const entered = newlineOnly ? scratch.toString("ascii", 0, length) : null;
            finish(isWorkItemCredential(entered) ? entered : null);
            return;
          }
          if (byte === 8 || byte === 127) {
            if (length > 0) scratch[--length] = 0;
          } else if (isCredentialByte(byte) && length < maxLength) {
            scratch[length++] = byte;
          } else {
            // Escape, control sequences, and overlong or malformed input fail closed.
            cancel();
            return;
          }
        }
      } finally { chunk.fill(0); }
    };
    try {
      input.setRawMode(true);
      raw = true;
      input.on("data", read);
      input.once("end", cancel);
      input.once("close", cancel);
      input.once("error", cancel);
      signals.once("SIGINT", cancel);
      signals.once("SIGTERM", cancel);
      timer = setTimeout(cancel, timeoutMs);
      output.write(`EdgeEver ${binding.origin} | WorkItem ${binding.taskId} v${binding.version}\n`
        + "Enter the one-time pilot credential (input hidden; Enter to submit, Esc to cancel): ");
      input.resume();
    } catch { cancel(); }
  });
}
