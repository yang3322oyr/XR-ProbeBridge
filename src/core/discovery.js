"use strict";

const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { discoverMdns } = require("./mdns");

const execFileAsync = promisify(execFile);
const USB_VID_PID = "VID_1D50&PID_6199";

function cleanText(value) {
  return String(value ?? "").replace(/\u0000/g, "").trim();
}

function probeIdentity(probe) {
  return `${probe.kind || ""}|${probe.serial || ""}|${String(probe.endpoint || "").toLowerCase()}`;
}

function dedupeProbes(probes) {
  const byEndpoint = new Map();
  for (const original of probes || []) {
    if (!original || !original.endpoint) continue;
    const probe = { ...original };
    const key = String(probe.endpoint).toLowerCase();
    const existing = byEndpoint.get(key);
    if (!existing) {
      byEndpoint.set(key, probe);
      continue;
    }
    // Prefer the richer mDNS entry over a bare manually-entered endpoint.
    const score = (x) => (x.online ? 4 : 0) + (x.manual ? 0 : 2) + (x.serial ? 1 : 0);
    if (score(probe) > score(existing)) byEndpoint.set(key, probe);
  }
  return [...byEndpoint.values()];
}

/**
 * Merge a live scan into remembered/manual addresses without ever promoting a
 * remembered address to "online". Only entries returned by this scan get a
 * fresh `lastSeen`; a remembered-only entry keeps its old timestamp.
 *
 * @param {object[]} remembered previously saved/manual entries
 * @param {object[]} live entries actually returned by mDNS or USB PnP in this scan
 * @param {string} [now] ISO timestamp used for live entries
 * @returns {object[]} persisted probe records including optional `lastSeen`
 */
function mergeScanResults(remembered, live, now = new Date().toISOString()) {
  const merged = new Map();
  for (const raw of remembered || []) {
    const probe = sanitizeProbe(raw);
    if (!probe) continue;
    merged.set(probe.endpoint.toLowerCase(), probe);
  }
  for (const raw of live || []) {
    const fresh = sanitizeProbe(raw);
    if (!fresh) continue;
    const key = fresh.endpoint.toLowerCase();
    const previous = merged.get(key);
    if (!previous) {
      merged.set(key, { ...fresh, lastSeen: now });
      continue;
    }
    const combined = { ...previous, ...fresh, lastSeen: now };
    for (const field of ["serial", "chip", "fw", "name"]) {
      if (!fresh[field] && previous[field]) combined[field] = previous[field];
    }
    if (previous.manual) combined.manual = true;
    merged.set(key, combined);
  }
  return [...merged.values()];
}

/**
 * Enumerate XR USB CMSIS-DAP interfaces through Windows PnP inventory.
 * This only lists devices; it does not claim the probe.
 */
async function scanUsb({ execFileImpl = execFileAsync, platform = process.platform } = {}) {
  if (platform !== "win32") return [];
  const script = [
    "$d = Get-CimInstance Win32_PnPEntity |",
    `Where-Object { $_.PNPDeviceID -match '${USB_VID_PID}' -and $_.PNPDeviceID -notmatch '&MI_' } |`,
    "Select-Object Name,PNPDeviceID;",
    "if ($d) { $d | ConvertTo-Json -Compress }"
  ].join(" ");
  let stdout;
  try {
    const result = await execFileImpl(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: 6000, windowsHide: true, maxBuffer: 1024 * 1024 }
    );
    stdout = result.stdout;
  } catch {
    return [];
  }
  if (!String(stdout || "").trim()) return [];
  let rows;
  try {
    const parsed = JSON.parse(String(stdout));
    rows = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
  return rows
    .map((row) => {
      const deviceId = String(row.PNPDeviceID || "");
      const serial = deviceId.split("\\").pop() || "";
      return {
        kind: "usb",
        name: cleanText(row.Name) || "XR-DAP USB",
        serial,
        host: "",
        port: 0,
        chip: "",
        fw: "",
        endpoint: "usb",
        deviceId,
        detail: serial ? `USB CMSIS-DAP · ${serial}` : "USB CMSIS-DAP"
      };
    })
    .filter((row) => row.serial);
}

/**
 * List serial ports for ESP probe firmware maintenance.
 * Uses PowerShell's SerialPort API; the user can always type a port manually.
 */
async function listSerialPorts({ execFileImpl = execFileAsync, platform = process.platform } = {}) {
  if (platform === "win32") {
    try {
      const result = await execFileImpl(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", "[System.IO.Ports.SerialPort]::GetPortNames()"],
        { timeout: 5000, windowsHide: true, maxBuffer: 64 * 1024 }
      );
      return String(result.stdout || "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  }
  try {
    const entries = await require("node:fs/promises").readdir("/dev");
    return entries.filter((name) => /^(ttyUSB|ttyACM|cu\.|tty\.)/.test(name)).map((name) => `/dev/${name}`);
  } catch {
    return [];
  }
}

/**
 * Run all non-destructive discovery sources. A failing source never hides results
 * from the other sources.
 *
 * @param {{timeoutMs?: number, manual?: object[], mdns?: Function, usb?: Function}} [options]
 */
async function scanProbes({ timeoutMs = 2500, manual = [], mdns = discoverMdns, usb = scanUsb } = {}) {
  const [wifiResult, usbResult] = await Promise.allSettled([
    mdns({ timeoutMs }),
    usb()
  ]);
  const wifi = wifiResult.status === "fulfilled" ? wifiResult.value : [];
  const usbProbes = usbResult.status === "fulfilled" ? usbResult.value : [];
  return dedupeProbes([...(wifi || []), ...(usbProbes || []), ...(manual || [])]);
}

/**
 * Normalize a probe object before storing it in workspaceState.
 */
function sanitizeProbe(input) {
  if (!input || typeof input !== "object") return null;
  const kind = input.kind === "usb" ? "usb" : "wifi";
  const endpoint = cleanText(input.endpoint) || (kind === "usb" ? "usb" : "");
  if (!endpoint) return null;
  const probe = {
    kind,
    name: cleanText(input.name) || cleanText(input.serial) || endpoint,
    serial: cleanText(input.serial),
    host: cleanText(input.host),
    port: Number.isInteger(Number(input.port)) ? Number(input.port) : 0,
    chip: cleanText(input.chip),
    fw: cleanText(input.fw),
    endpoint,
    detail: cleanText(input.detail)
  };
  if (input.manual === true) probe.manual = true;
  if (typeof input.lastSeen === "string" && input.lastSeen.trim()) probe.lastSeen = input.lastSeen.trim();
  return probe;
}

module.exports = {
  USB_VID_PID,
  cleanText,
  dedupeProbes,
  listSerialPorts,
  mergeScanResults,
  probeIdentity,
  sanitizeProbe,
  scanProbes,
  scanUsb
};
