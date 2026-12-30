"use strict";

function lastSeenText(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
}

function probeView(probe, selected) {
  return {
    kind: probe.kind,
    kindLabel: probe.kind === "usb" ? "USB CMSIS‑DAP" : "Wi‑Fi/TCP",
    name: probe.serial || probe.name || probe.endpoint,
    serial: probe.serial || "",
    endpoint: probe.endpoint,
    chip: probe.chip || "",
    fw: probe.fw || "",
    selected: Boolean(selected && String(selected.endpoint).toLowerCase() === String(probe.endpoint).toLowerCase()),
    lastSeenText: lastSeenText(probe.lastSeen)
  };
}

/**
 * Turn raw extension state into a small, serializable presentation model.
 * Only probes verified by the current session's connection/scan are sent to
 * the webview; historical addresses are never displayed.
 */
function buildViewModel(state, version = "") {
  const selected = state.selected || null;
  const selectedOnline = Boolean(selected && selected.online === true);
  const probes = Array.isArray(state.probes) ? state.probes : [];
  const online = probes.filter((probe) => probe.online === true).map((probe) => probeView(probe, selected));
  const activity = state.activity
    ? {
        kind: state.activity.kind || "scanning",
        message: state.activity.message || "正在扫描 USB 和局域网 XR 探针…",
        startedAt: Number(state.activity.startedAt) || Date.now()
      }
    : null;
  let status;
  if (selectedOnline) {
    status = {
      tone: "online",
      heading: "当前在线探针",
      primary: selected.serial || selected.name || selected.endpoint,
      secondary: `${selected.kind === "usb" ? "USB CMSIS‑DAP" : "Wi‑Fi/TCP"} · ${selected.endpoint}`,
      hint: "本次已确认在线，可以直接使用。",
      meta: [
        ["端点", selected.endpoint],
        ["类型", selected.kind === "usb" ? "USB" : "Wi‑Fi/TCP"],
        selected.chip ? ["芯片", selected.chip] : null,
        selected.fw ? ["固件", selected.fw] : null
      ].filter(Boolean)
    };
  } else if (!state.hasScanned || online.length === 0) {
    status = {
      tone: selected ? "history" : "idle",
      heading: state.hasScanned ? "未发现在线 XR 探针" : "尚未确认探针在线",
      primary: state.hasScanned ? "请检查探针供电、网络或 USB 连接" : "正在准备连接上次探针或自动扫描",
      secondary: "",
      hint: state.hasScanned
        ? "探针重新连接后，点击“扫描 XR 探针”即可恢复。"
        : "重载窗口后会自动尝试上次探针；若没有记录会自动扫描 USB 和局域网。",
      meta: []
    };
  } else {
    // Defensive fallback: live probes exist but none has become current yet.
    status = {
      tone: "idle",
      heading: `检测到 ${online.length} 个在线探针`,
      primary: "请从下方在线列表选择当前探针",
      secondary: "",
      hint: "这些探针由本次连接/扫描实际确认。",
      meta: []
    };
  }
  const integrationLevel = state.integration?.level || "info";
  return {
    version,
    hasScanned: state.hasScanned === true,
    status,
    activity,
    onlineProbes: online,
    counts: { online: online.length },
    integration: {
      level: integrationLevel,
      label: integrationLevel === "ok" ? "已准备" : integrationLevel === "warning" ? "待检查" : "未准备",
      summary: state.integration?.summary || "未准备"
    },
    // Wi-Fi credentials are intentionally managed only over the wired USB
    // console. Target flashing supports both USB CMSIS-DAP and Wi-Fi/TCP.
    canAccessWifi: Boolean(selectedOnline && selected.kind === "usb"),
    canPrepareOfficial: Boolean(selectedOnline && selected.kind === "wifi"),
    canFlashTarget: Boolean(selectedOnline),
    canSelect: online.length > 0
  };
}

module.exports = { buildViewModel, lastSeenText };
