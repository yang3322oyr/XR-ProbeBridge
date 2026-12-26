"use strict";

const DEFAULT_PORT = 3241;
const HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;

/**
 * Parse a user-entered TCP endpoint. Accepts "host", "host:port",
 * "tcp:host:port" and "tcp://host:port". IPv6 literals must be bracketed.
 *
 * @param {string} input
 * @param {number} [defaultPort]
 * @returns {{host: string, port: number, endpoint: string, spec: string}}
 */
function parseTcpEndpoint(input, defaultPort = DEFAULT_PORT) {
  let text = String(input ?? "").trim();
  if (!text) throw new Error("请输入探针地址，例如 192.168.1.50:3241");
  if (text.length > 300 || /[\u0000-\u001f\u007f]/.test(text)) throw new Error("探针地址包含非法字符");
  text = text.replace(/^tcp:\/\//i, "").replace(/^tcp:/i, "");
  text = text.replace(/\/+$/, "");

  let host;
  let portText = "";
  if (text.startsWith("[")) {
    const close = text.indexOf("]");
    if (close < 0) throw new Error("IPv6 地址缺少右方括号");
    host = text.slice(1, close);
    const tail = text.slice(close + 1);
    if (tail && !tail.startsWith(":")) throw new Error("探针地址格式无效");
    if (tail.startsWith(":")) portText = tail.slice(1);
    if (!/^[0-9a-fA-F:.]+$/.test(host) || !host.includes(":")) throw new Error("IPv6 地址格式无效");
  } else {
    const colon = text.lastIndexOf(":");
    if (colon > 0 && text.indexOf(":") === colon) {
      host = text.slice(0, colon);
      portText = text.slice(colon + 1);
    } else if (colon === -1) {
      host = text;
    } else {
      throw new Error("IPv6 地址需要用方括号括起来，例如 [fe80::1]:3241");
    }
    if (!host || !HOSTNAME_RE.test(host)) throw new Error("主机名格式无效");
  }

  const port = portText === "" ? defaultPort : Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("端口必须是 1–65535 的整数");
  const renderedHost = host.includes(":") ? `[${host}]` : host;
  const endpoint = `${renderedHost}:${port}`;
  return { host, port, endpoint, spec: `tcp:${endpoint}` };
}

/**
 * Convert a selected probe/endpoint into the official emberprobe.xrdap.spec value.
 * USB entries use "usb" for the currently selected probe or "usb:<serial>" when given.
 *
 * @param {{kind?: string, endpoint?: string, host?: string, port?: number, serial?: string}|string} probe
 * @returns {string}
 */
function toXrdapSpec(probe) {
  if (typeof probe === "string") {
    const text = probe.trim();
    if (/^usb(?::|$)/i.test(text)) {
      const serial = text.slice(4).trim();
      return serial ? `usb:${serial}` : "usb";
    }
    return parseTcpEndpoint(text).spec;
  }
  if (!probe) throw new Error("尚未选择 XR 探针");
  const kind = String(probe.kind || "").toLowerCase();
  if (kind === "usb" || String(probe.endpoint || "").toLowerCase() === "usb") {
    const serial = String(probe.serial || "").trim();
    return serial ? `usb:${serial}` : "usb";
  }
  const endpoint = probe.endpoint || (probe.host ? `${probe.host}:${probe.port || DEFAULT_PORT}` : "");
  return parseTcpEndpoint(endpoint).spec;
}

/**
 * Validate a value for the official xrdap.spec setting.
 *
 * @param {string} value
 * @returns {string}
 */
function validateXrdapSpec(value) {
  const spec = String(value ?? "").trim();
  if (!spec) return "";
  if (spec.length > 300 || /[\u0000-\u001f\u007f]/.test(spec)) throw new Error("XR-DAP 地址包含非法字符");
  if (spec === "usb") return spec;
  if (/^usb:/i.test(spec)) {
    const serial = spec.slice(4).trim();
    if (!serial) throw new Error("usb: 需要探针序列号");
    if (!/^[A-Za-z0-9._:-]+$/.test(serial)) throw new Error("探针序列号包含非法字符");
    return `usb:${serial}`;
  }
  if (/^tcp:/i.test(spec)) return parseTcpEndpoint(spec).spec;
  if (/^(?:serial:|COM\d+$|\/dev\/\S+)/i.test(spec)) return spec;
  throw new Error("xrdap.spec 必须使用 tcp:host:port、usb、usb:<序列号> 或 serial:<设备>");
}

module.exports = {
  DEFAULT_PORT,
  parseTcpEndpoint,
  toXrdapSpec,
  validateXrdapSpec
};
