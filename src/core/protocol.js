"use strict";

const net = require("node:net");

const DAP_MAGIC = Buffer.from("DAP\0", "ascii");
const DAP_HEADER_BYTES = 8;
const DAP_REQUEST_TYPE = 1;
const WIFI_COMMAND = 0x86;
const WIFI_QUERY = 0;
const WIFI_SAVE = 1;
const WIFI_CLEAR = 2;
const WIFI_CLEAR_CONFIRM = 0xa5;
const DEFAULT_TIMEOUT_MS = 4000;
const MAX_FRAME_PAYLOAD = 65535;

class XrProtocolError extends Error {
  constructor(message, code = "XR_PROTOCOL_ERROR") {
    super(message);
    this.name = "XrProtocolError";
    this.code = code;
  }
}

/**
 * Encode one CMSIS-DAP-over-TCP frame used by XR-DAP and OpenOCD.
 * Header: "DAP\0" + u16le payload length + u8 type + u8 flags.
 *
 * @param {Buffer|Uint8Array} payload
 * @param {number} [type=1] 1 = request, 2 = response
 * @returns {Buffer}
 */
function encodeDapTcpFrame(payload, type = DAP_REQUEST_TYPE) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  if (body.length > MAX_FRAME_PAYLOAD) throw new RangeError("DAP TCP payload is too large");
  const frame = Buffer.allocUnsafe(DAP_HEADER_BYTES + body.length);
  frame.write("DAP\0", 0, "ascii");
  frame.writeUInt16LE(body.length, 4);
  frame[6] = type & 0xff;
  frame[7] = 0;
  body.copy(frame, DAP_HEADER_BYTES);
  return frame;
}

/**
 * Streaming decoder for DAP-over-TCP frames. A TCP chunk can contain a partial frame,
 * several frames, or bytes before the first valid magic.
 */
class DapTcpFrameDecoder {
  constructor() {
    this.buffer = Buffer.alloc(0);
  }

  /**
   * @param {Buffer|Uint8Array} chunk
   * @returns {{payload: Buffer, type: number, flags: number}[]}
   */
  push(chunk) {
    const frames = [];
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, incoming]) : incoming;
    for (;;) {
      if (this.buffer.length < DAP_HEADER_BYTES) break;
      if (!this.buffer.subarray(0, 4).equals(DAP_MAGIC)) {
        const next = this.buffer.indexOf(DAP_MAGIC, 1);
        this.buffer = next < 0 ? Buffer.alloc(0) : this.buffer.subarray(next);
        continue;
      }
      const length = this.buffer.readUInt16LE(4);
      if (this.buffer.length < DAP_HEADER_BYTES + length) break;
      const frame = this.buffer.subarray(DAP_HEADER_BYTES, DAP_HEADER_BYTES + length);
      frames.push({ payload: Buffer.from(frame), type: this.buffer[6], flags: this.buffer[7] });
      this.buffer = this.buffer.subarray(DAP_HEADER_BYTES + length);
    }
    return frames;
  }
}

/**
 * Minimal XR vendor-command client for one client at a time.
 * The socket is opened only for the duration of an explicit user command and is closed afterwards.
 */
class XrProbeTcpClient {
  /**
   * @param {{host: string, port?: number, timeoutMs?: number}} options
   */
  constructor({ host, port = 3241, timeoutMs = DEFAULT_TIMEOUT_MS }) {
    this.host = host;
    this.port = port;
    this.timeoutMs = timeoutMs;
    this.socket = null;
    this.decoder = new DapTcpFrameDecoder();
    this.pending = null;
    this.closed = false;
    this._queue = Promise.resolve();
  }

  async connect() {
    if (this.socket) return;
    this.closed = false;
    this._failed = false;
    this.decoder = new DapTcpFrameDecoder();
    const timeout = Math.min(this.timeoutMs, 2500);
    await new Promise((resolve, reject) => {
      let settled = false;
      const socket = net.createConnection({ host: this.host, port: this.port });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error(`连接 XR 探针超时：${this.host}:${this.port}`));
      }, timeout);
      const onError = (error) => {
        if (settled) {
          this._fail(error);
          return;
        }
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(error);
      };
      socket.once("error", onError);
      socket.once("connect", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.removeListener("error", onError);
        socket.setNoDelay(true);
        this.socket = socket;
        socket.on("data", (chunk) => this._onData(chunk));
        socket.on("error", (error) => this._fail(error));
        socket.on("close", () => this._fail(new Error("XR 探针 TCP 连接已关闭")));
        resolve();
      });
    });
  }

  _onData(chunk) {
    let frames;
    try {
      frames = this.decoder.push(chunk);
    } catch (error) {
      this._fail(error);
      return;
    }
    for (const frame of frames) {
      const pending = this.pending;
      if (!pending) continue;
      this.pending = null;
      pending.resolve(frame.payload);
    }
  }

  _fail(error) {
    if (this._failed) return;
    this._failed = true;
    this.closed = true;
    const pending = this.pending;
    this.pending = null;
    if (pending) pending.reject(error instanceof Error ? error : new Error(String(error)));
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch {
        /* ignore cleanup errors */
      }
    }
    this.socket = null;
  }

  /**
   * @param {Buffer} payload
   * @returns {Promise<Buffer>}
   */
  request(payload) {
    if (this.closed || !this.socket) return Promise.reject(new Error("XR 探针未连接"));
    const execute = () =>
      new Promise((resolve, reject) => {
        if (this.closed || !this.socket) {
          reject(new Error("XR 探针未连接"));
          return;
        }
        const timer = setTimeout(() => {
          if (this.pending && this.pending.timer === timer) {
            this.pending = null;
            reject(new Error(`XR 探针请求超时（${this.timeoutMs} ms）`));
          }
        }, this.timeoutMs);
        this.pending = {
          resolve: (response) => {
            clearTimeout(timer);
            resolve(response);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
          timer
        };
        try {
          this.socket.write(encodeDapTcpFrame(payload));
        } catch (error) {
          clearTimeout(timer);
          this.pending = null;
          reject(error);
        }
      });
    const result = this._queue.then(execute, execute);
    this._queue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  async command(payload, expectedCommand, operation) {
    const response = await this.request(payload);
    if (!response.length || response[0] !== expectedCommand) {
      throw new XrProtocolError(`${operation} 返回了意外的数据：${response.subarray(0, 24).toString("hex")}`);
    }
    return response;
  }

  async dapInfo(id = 1) {
    const response = await this.command(Buffer.from([0, id]), 0, "DAP_Info");
    return response.subarray(1).toString("utf8").replace(/\0+$/, "");
  }

  async wifiQuery() {
    const response = await this.command(Buffer.from([WIFI_COMMAND, WIFI_QUERY]), WIFI_COMMAND, "查询 Wi-Fi");
    return parseWifiStatusResponse(response);
  }

  /**
   * The password is only converted to bytes for the wire request. It is never logged.
   * @param {string} ssid
   * @param {string} password
   */
  async wifiSave(ssid, password) {
    const response = await this.command(buildWifiSaveRequest(ssid, password), WIFI_COMMAND, "写入 Wi-Fi");
    assertWifiResponse(response, "写入 Wi-Fi");
    return { ok: true };
  }

  async wifiClear() {
    const response = await this.command(buildWifiClearRequest(), WIFI_COMMAND, "清除 Wi-Fi");
    assertWifiResponse(response, "清除 Wi-Fi");
    return { ok: true };
  }

  close() {
    if (!this.closed) {
      this.closed = true;
      const pending = this.pending;
      this.pending = null;
      if (pending) pending.reject(new Error("XR 探针连接已关闭"));
    }
    this._failed = true;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.destroy();
      } catch {
        /* ignore cleanup errors */
      }
    }
  }
}

/**
 * @param {string} ssid
 * @param {string} password
 * @returns {Buffer}
 */
function buildWifiSaveRequest(ssid, password) {
  const ssidBytes = Buffer.from(String(ssid ?? ""), "utf8");
  const passwordBytes = Buffer.from(String(password ?? ""), "utf8");
  if (!ssidBytes.length || ssidBytes.length > 32) throw new Error("Wi-Fi 名称（SSID）必须是 1–32 字节");
  if (passwordBytes.length && (passwordBytes.length < 8 || passwordBytes.length > 63)) {
    throw new Error("Wi-Fi 密码必须为空（开放网络）或 8–63 字节（WPA2）");
  }
  return Buffer.concat([
    Buffer.from([WIFI_COMMAND, WIFI_SAVE, ssidBytes.length]),
    ssidBytes,
    Buffer.from([passwordBytes.length]),
    passwordBytes
  ]);
}

/** @returns {Buffer} */
function buildWifiClearRequest() {
  return Buffer.from([WIFI_COMMAND, WIFI_CLEAR, WIFI_CLEAR_CONFIRM]);
}

/** @param {Buffer} response */
function assertWifiResponse(response, operation) {
  if (!Buffer.isBuffer(response) || response.length < 2 || response[0] !== WIFI_COMMAND) {
    throw new XrProtocolError(`${operation} 返回了无法识别的数据`, "XR_WIFI_PROTOCOL");
  }
  if (response[1] !== 0) {
    throw new XrProtocolError(`${operation}失败，探针状态码 0x${response[1].toString(16)}`, "XR_WIFI_STATUS");
  }
  return response;
}

/**
 * @param {Buffer} response
 * @returns {{started: boolean, connected: boolean, nvsRepaired: boolean, ip: string, rssi: number, ssid: string, clearReason: number, resetReason: number}}
 */
function parseWifiStatusResponse(response) {
  assertWifiResponse(response, "查询 Wi-Fi");
  if (response.length < 10) throw new XrProtocolError("查询 Wi-Fi 的返回数据过短", "XR_WIFI_PROTOCOL");
  const flags = response[2];
  const ssidLength = response[8];
  if (response.length < 11 + ssidLength) throw new XrProtocolError("查询 Wi-Fi 的 SSID 长度无效", "XR_WIFI_PROTOCOL");
  return {
    started: (flags & 1) !== 0,
    connected: (flags & 2) !== 0,
    nvsRepaired: (flags & 4) !== 0,
    ip: [response[3], response[4], response[5], response[6]].join("."),
    rssi: response.readInt8(7),
    ssid: response.subarray(9, 9 + ssidLength).toString("utf8"),
    clearReason: response[9 + ssidLength],
    resetReason: response[10 + ssidLength]
  };
}

module.exports = {
  DapTcpFrameDecoder,
  XrProbeTcpClient,
  XrProtocolError,
  WIFI_COMMAND,
  assertWifiResponse,
  buildWifiClearRequest,
  buildWifiSaveRequest,
  encodeDapTcpFrame,
  parseWifiStatusResponse
};
