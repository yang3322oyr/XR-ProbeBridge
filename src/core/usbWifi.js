"use strict";

const path = require("node:path");
const { spawn } = require("node:child_process");
const {
  WIFI_COMMAND,
  WIFI_QUERY,
  assertWifiResponse,
  buildWifiClearRequest,
  buildWifiSaveRequest,
  parseWifiStatusResponse
} = require("./protocol");

const HELPER = path.join(__dirname, "usbDap.ps1");
const USB_TIMEOUT_MS = 4000;
const HELPER_TIMEOUT_MS = 18000;

class XrUsbWifiError extends Error {
  constructor(message, code = "XR_USB_WIFI_ERROR") {
    super(message);
    this.name = "XrUsbWifiError";
    this.code = code;
  }
}

function powershellPath() {
  const root = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  return path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function runHelper(request, { spawnImpl = spawn, helperTimeoutMs = HELPER_TIMEOUT_MS } = {}) {
  if (process.platform !== "win32") {
    return Promise.reject(new XrUsbWifiError("USB Wi‑Fi 管理目前仅支持 Windows。", "XR_USB_WIFI_UNSUPPORTED"));
  }
  const input = Buffer.from(JSON.stringify(request), "utf8").toString("base64");
  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const child = spawnImpl(
      powershellPath(),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", HELPER],
      { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }
    );
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* already exited */
      }
      finish(new XrUsbWifiError("USB Wi‑Fi 辅助进程超时。", "XR_USB_HELPER_TIMEOUT"));
    }, helperTimeoutMs);
    child.on("error", () => finish(new XrUsbWifiError("无法启动 Windows USB WinUSB 辅助进程。", "XR_USB_HELPER_UNAVAILABLE")));
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("ascii");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.stdin.on("error", () => {
      /* the helper may exit before consuming stdin */
    });
    child.on("close", (code) => {
      if (settled) return;
      let response;
      try {
        response = JSON.parse(Buffer.from(stdout.trim(), "base64").toString("utf8"));
      } catch {
        finish(new XrUsbWifiError(`USB WinUSB 辅助进程返回了无法识别的结果（退出码 ${code}）。`, "XR_USB_HELPER_PROTOCOL"));
        return;
      }
      if (!response || response.ok !== true) {
        finish(
          new XrUsbWifiError(
            response?.kind === "timeout"
              ? "XR 探针的 USB 接口没有在限定时间内响应；请确认探针空闲并已直接连接 USB。"
              : "无法通过 USB 访问 XR 探针；请确认它使用 CMSIS-DAP v2 WinUSB 驱动、直接连接电脑，并先停止官方采样/调试后重试。",
            response?.kind === "timeout" ? "XR_USB_TIMEOUT" : "XR_USB_IO"
          )
        );
        return;
      }
      finish(null, response);
    });
    // Never include payload/password in command-line arguments, stderr logs or files.
    child.stdin.end(input, "ascii");
  });
}

/**
 * Send one CMSIS-DAP v2 USB bulk vendor command to the selected XR-DAP.
 * XR Wi‑Fi uses CMSIS-DAP vendor command 0x86; no serial/COM port is involved.
 */
async function exchangeUsbVendor(serial, payloadBytes, { timeoutMs = USB_TIMEOUT_MS, ...options } = {}) {
  const id = String(serial || "").trim();
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(id)) throw new XrUsbWifiError("USB 探针序列号无效。", "XR_USB_SERIAL_INVALID");
  const payload = Buffer.isBuffer(payloadBytes) ? payloadBytes : Buffer.from(payloadBytes || []);
  if (!payload.length || payload.length > 1500) throw new XrUsbWifiError("USB 厂商命令长度无效。", "XR_USB_PAYLOAD_INVALID");
  const response = await runHelper(
    { serial: id, timeoutMs, payloadBase64: payload.toString("base64") },
    options
  );
  return Buffer.from(String(response.rawBase64 || ""), "base64");
}

/**
 * USB implementation of the same 0x86 Wi-Fi protocol used over TCP.
 * Bytes travel over WinUSB bulk pipes; plaintext credentials never appear in
 * process arguments, logs, error messages, registry or files.
 */
class XrProbeUsbWifi {
  constructor({ serial, timeoutMs = USB_TIMEOUT_MS, exchangeImpl = exchangeUsbVendor } = {}) {
    this.serial = serial;
    this.timeoutMs = timeoutMs;
    this._exchange = exchangeImpl;
  }

  async _request(payload) {
    const raw = await this._exchange(this.serial, payload, { timeoutMs: this.timeoutMs });
    if (!Buffer.isBuffer(raw)) throw new XrUsbWifiError("USB 探针返回了无效响应。", "XR_USB_PROTOCOL");
    return raw;
  }

  async wifiQuery() {
    const response = await this._request(Buffer.from([WIFI_COMMAND, WIFI_QUERY]));
    const status = parseWifiStatusResponse(response);
    // The firmware leaves IP/RSSI fields zeroed while it is still connecting.
    // Only present them as measured values when the link is actually connected.
    return { ...status, ip: status.connected ? status.ip : "", rssi: status.connected ? status.rssi : null };
  }

  async wifiSave(ssid, password) {
    const response = await this._request(buildWifiSaveRequest(ssid, password));
    assertWifiResponse(response, "写入 Wi‑Fi");
    return { ok: true };
  }

  async wifiClear() {
    const response = await this._request(buildWifiClearRequest());
    assertWifiResponse(response, "清除 Wi‑Fi");
    return { ok: true };
  }
}

module.exports = {
  XrProbeUsbWifi,
  XrUsbWifiError,
  exchangeUsbVendor
};
