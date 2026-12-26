"use strict";

const { spawn } = require("node:child_process");

/**
 * Run a child process without a shell, forwarding stdout/stderr chunks as text.
 * Cancellation kills only the process started here.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{cwd?: string, env?: NodeJS.ProcessEnv, onOutput?: (text: string) => void, cancellation?: {onCancellationRequested: Function}, windowsHide?: boolean}} [options]
 * @returns {Promise<{code: number, signal: string|null, stdout: string, stderr: string}>}
 */
function runProcess(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env || process.env,
        shell: false,
        windowsHide: options.windowsHide !== false,
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch (error) {
      reject(error);
      return;
    }
    let stdout = "";
    let stderr = "";
    let canceled = false;
    let settled = false;
    let cancellation = null;
    if (options.cancellation && typeof options.cancellation.onCancellationRequested === "function") {
      cancellation = options.cancellation.onCancellationRequested(() => {
        canceled = true;
        try {
          child.kill();
        } catch {
          /* process may already have exited */
        }
      });
    }
    const finish = () => {
      if (settled) return;
      settled = true;
      if (cancellation && typeof cancellation.dispose === "function") cancellation.dispose();
    };
    child.stdout.on("data", (chunk) => {
      const text = String(chunk);
      stdout += text;
      if (stdout.length > 4 * 1024 * 1024) stdout = stdout.slice(-2 * 1024 * 1024);
      options.onOutput?.(text);
    });
    child.stderr.on("data", (chunk) => {
      const text = String(chunk);
      stderr += text;
      if (stderr.length > 4 * 1024 * 1024) stderr = stderr.slice(-2 * 1024 * 1024);
      options.onOutput?.(text);
    });
    child.once("error", (error) => {
      finish();
      if (error && error.code === "ENOENT") reject(new Error(`找不到程序：${command}`));
      else reject(error);
    });
    child.once("close", (code, signal) => {
      finish();
      if (canceled) {
        reject(Object.assign(new Error("操作已取消"), { code: "XR_CANCELED", signal }));
      } else if (code === 0) {
        resolve({ code: 0, signal: signal || null, stdout, stderr });
      } else {
        reject(Object.assign(new Error(tailMessage(stderr || stdout) || `进程退出码 ${code}`), { code: "XR_PROCESS_FAILED", exitCode: code, signal, stdout, stderr }));
      }
    });
  });
}

function tailMessage(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.slice(-4).join(" | ").slice(0, 1000);
}

module.exports = { runProcess, tailMessage };
