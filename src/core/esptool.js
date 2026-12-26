"use strict";

const path = require("node:path");

const ESP_PROBE_CHIPS = Object.freeze(["esp32s3", "esp32s2", "esp32c3", "esp32c6", "esp32", "esp32c2"]);
const SERIAL_PORT_RE = /^(?:COM\d+|\/dev\/[A-Za-z0-9._/-]+)$/i;

/**
 * Build arguments for flashing an XR-DAP ESP probe itself (not the target MCU).
 * Caller must spawn with an argument array and shell:false.
 */
function buildEsptoolFlashArgs({ chip, port, firmware, baud = 921600, offset = "0x0" }) {
  if (!ESP_PROBE_CHIPS.includes(chip)) throw new Error(`不支持的探针芯片：${chip}`);
  if (!SERIAL_PORT_RE.test(String(port || ""))) throw new Error("串口名称无效");
  if (!Number.isInteger(baud) || baud < 9600 || baud > 4000000) throw new Error("串口波特率无效");
  if (!/^0x[0-9a-fA-F]+$/.test(String(offset))) throw new Error("烧录偏移必须是 0x 开头的十六进制地址");
  const file = String(firmware || "");
  if (!file || !path.isAbsolute(file)) throw new Error("探针固件必须使用绝对路径");
  return ["-m", "esptool", "--chip", chip, "--port", port, "--baud", String(baud), "write_flash", offset, file];
}

module.exports = { ESP_PROBE_CHIPS, SERIAL_PORT_RE, buildEsptoolFlashArgs };
