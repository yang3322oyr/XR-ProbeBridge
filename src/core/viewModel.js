"use strict";

function lastSeenText(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
}

function probeView(probe, selected) {
  const online = probe.online === true;
  return {
    kind: probe.kind,
    kindLabel: probe.kind === "usb" ? "USB CMSIS‑DAP" : "Wi‑Fi/TCP",
    name: probe.serial || probe.name || probe.endpoint,
    serial: probe.serial || "",
    endpoint: probe.endpoint,
    chip: probe.chip || "",
    fw: probe.fw || "",
    online,
    selected: Boolean(selected && String(selected.endpoint).toLowerCase() === String(probe.endpoint).toLowerCase()),
    lastSeenText: lastSeenText(probe.lastSeen),
    source: probe.manual ? "手动/设置保存" : "扫描发现"
  };
}

/**
 * Turn raw extension state into a small, serializable presentation model.
 * Crucially, a persisted `selected` object does not imply online status: only
 * `selected.online === true` (set by a successful scan in this session) does.
 */
function buildViewModel(state, version = "") {
  const selected = state.selected || null;
  const selectedOnline = Boolean(selected && selected.online === true);
  const probes = Array.isArray(state.probes) ? state.probes : [];
  const online = probes.filter((probe) => probe.online === true).map((probe) => probeView(probe, selected));
  const history = probes.filter((probe) => probe.online !== true).map((probe) => probeView(probe, selected));
  let status;
  if (selectedOnline) {
    status = {
      tone: "online",
      heading: "当前在线探针",
      primary: selected.serial || selected.name || selected.endpoint,
      secondary: `${selected.kind === "usb" ? "USB CMSIS‑DAP" : "Wi‑Fi/TCP"} · ${selected.endpoint}`,
      hint: "本次扫描已确认在线，可以作为当前探针。",
      meta: [
        ["端点", selected.endpoint],
        ["类型", selected.kind === "usb" ? "USB" : "Wi‑Fi/TCP"],
        selected.chip ? ["芯片", selected.chip] : null,
        selected.fw ? ["固件", selected.fw] : null
      ].filter(Boolean)
    };
  } else if (selected) {
    const seen = lastSeenText(selected.lastSeen);
    const otherOnline = online.length > 0;
    status = {
      tone: "history",
      heading: state.hasScanned ? (otherOnline ? "当前选择未在线" : "未发现在线 XR 探针") : "尚未确认探针在线",
      primary: `上次选择：${selected.serial || selected.name || selected.endpoint}`,
      secondary: `${selected.kind === "usb" ? "USB CMSIS‑DAP" : "Wi‑Fi/TCP"} · ${selected.endpoint}`,
      hint: state.hasScanned
        ? otherOnline
          ? `本次扫描确认 ${online.length} 个探针在线，请从下方在线列表选择当前探针。上次选择的历史地址不代表已连接。`
          : "本次扫描没有发现它。历史地址不代表已连接，请检查供电、网络或 USB 后重新扫描。"
        : "上次的在线状态不会保留到新会话，请连接探针后重新扫描确认。",
      meta: seen ? [["上次确认在线", seen]] : []
    };
  } else {
    status = {
      tone: "idle",
      heading: state.hasScanned ? (online.length ? `检测到 ${online.length} 个在线探针` : "未发现在线 XR 探针") : "尚未选择 XR 探针",
      primary: state.hasScanned ? (online.length ? "请从下方在线列表选择当前探针" : "请检查探针连接后重新扫描") : "先扫描发现探针，或手动输入地址",
      secondary: "",
      hint: "只有本次扫描实际返回的探针才会进入在线列表。",
      meta: []
    };
  }
  const integrationLevel = state.integration?.level || "info";
  return {
    version,
    hasScanned: state.hasScanned === true,
    status,
    onlineProbes: online,
    historyProbes: history,
    counts: { online: online.length, history: history.length },
    integration: {
      level: integrationLevel,
      label: integrationLevel === "ok" ? "已准备" : integrationLevel === "warning" ? "待检查" : "未准备",
      summary: state.integration?.summary || "未准备"
    },
    canAccessWifi: Boolean(selectedOnline && selected.kind === "wifi"),
    canPrepareOfficial: Boolean(selectedOnline && selected.kind === "wifi"),
    canSelect: online.length > 0
  };
}

module.exports = { buildViewModel, lastSeenText };
