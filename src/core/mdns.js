"use strict";

const dgram = require("node:dgram");
const os = require("node:os");

const MDNS_ADDRESS = "224.0.0.251";
const MDNS_PORT = 5353;
const SERVICE_NAME = "_xrdap._tcp.local";
const TYPE = Object.freeze({ A: 1, PTR: 12, TXT: 16, AAAA: 28, SRV: 33 });

function encodeDnsName(name) {
  const labels = String(name).replace(/\.$/, "").split(".").filter(Boolean);
  const parts = [];
  for (const label of labels) {
    const bytes = Buffer.from(label, "utf8");
    if (!bytes.length || bytes.length > 63) throw new Error("DNS label length is invalid");
    parts.push(Buffer.from([bytes.length]), bytes);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

/** Build a standard mDNS PTR query for _xrdap._tcp.local. */
function buildPtrQuery(name = SERVICE_NAME) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); // ID 0 is conventional for mDNS queries.
  header.writeUInt16BE(0, 2);
  header.writeUInt16BE(1, 4); // one question
  const question = Buffer.alloc(4);
  question.writeUInt16BE(TYPE.PTR, 0);
  question.writeUInt16BE(1, 2); // IN
  return Buffer.concat([header, encodeDnsName(name), question]);
}

/**
 * Read a possibly-compressed DNS name.
 * @returns {{name: string, next: number}}
 */
function readDnsName(buffer, start) {
  const labels = [];
  let offset = start;
  let next = -1;
  let jumped = false;
  let guard = 0;
  while (offset < buffer.length) {
    if (++guard > 256) throw new Error("DNS name pointer loop");
    const length = buffer[offset];
    if (length === 0) {
      if (!jumped) next = offset + 1;
      break;
    }
    if ((length & 0xc0) === 0xc0) {
      if (offset + 1 >= buffer.length) throw new Error("Truncated DNS pointer");
      const pointer = ((length & 0x3f) << 8) | buffer[offset + 1];
      if (!jumped) next = offset + 2;
      jumped = true;
      offset = pointer;
      continue;
    }
    if ((length & 0xc0) !== 0) throw new Error("Invalid DNS label type");
    offset += 1;
    if (offset + length > buffer.length) throw new Error("Truncated DNS label");
    labels.push(buffer.subarray(offset, offset + length).toString("utf8"));
    offset += length;
    if (!jumped) next = offset;
  }
  if (next < 0) throw new Error("Unterminated DNS name");
  return { name: labels.join("."), next };
}

/**
 * Parse an mDNS packet into a flat record list. Unknown RR types are skipped.
 * @param {Buffer} buffer
 * @returns {{name: string, type: number, class: number, ttl: number, data: any}[]}
 */
function parseDnsMessage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) throw new Error("Invalid DNS packet");
  const questions = buffer.readUInt16BE(4);
  const answerCount = buffer.readUInt16BE(6);
  const authorityCount = buffer.readUInt16BE(8);
  const additionalCount = buffer.readUInt16BE(10);
  let offset = 12;
  for (let i = 0; i < questions; i++) {
    offset = readDnsName(buffer, offset).next;
    if (offset + 4 > buffer.length) throw new Error("Truncated DNS question");
    offset += 4;
  }
  const records = [];
  const recordCount = answerCount + authorityCount + additionalCount;
  for (let i = 0; i < recordCount; i++) {
    const owner = readDnsName(buffer, offset);
    offset = owner.next;
    if (offset + 10 > buffer.length) throw new Error("Truncated DNS record header");
    const type = buffer.readUInt16BE(offset);
    const cls = buffer.readUInt16BE(offset + 2);
    const ttl = buffer.readUInt32BE(offset + 4);
    const length = buffer.readUInt16BE(offset + 8);
    const dataStart = offset + 10;
    const dataEnd = dataStart + length;
    if (dataEnd > buffer.length) throw new Error("Truncated DNS record data");
    let data = null;
    if (type === TYPE.PTR) {
      data = readDnsName(buffer, dataStart).name;
    } else if (type === TYPE.SRV) {
      if (length < 7) throw new Error("Truncated SRV record");
      data = {
        priority: buffer.readUInt16BE(dataStart),
        weight: buffer.readUInt16BE(dataStart + 2),
        port: buffer.readUInt16BE(dataStart + 4),
        target: readDnsName(buffer, dataStart + 6).name
      };
    } else if (type === TYPE.TXT) {
      const entries = [];
      let cursor = dataStart;
      while (cursor < dataEnd) {
        const partLength = buffer[cursor++];
        if (cursor + partLength > dataEnd) throw new Error("Truncated TXT record");
        entries.push(buffer.subarray(cursor, cursor + partLength).toString("utf8"));
        cursor += partLength;
      }
      data = entries;
    } else if (type === TYPE.A) {
      if (length !== 4) throw new Error("Invalid A record");
      data = Array.from(buffer.subarray(dataStart, dataEnd)).join(".");
    } else if (type === TYPE.AAAA) {
      if (length !== 16) throw new Error("Invalid AAAA record");
      const groups = [];
      for (let p = 0; p < 16; p += 2) groups.push(buffer.readUInt16BE(dataStart + p).toString(16));
      data = groups.join(":");
    }
    records.push({ name: owner.name.replace(/\.$/, ""), type, class: cls, ttl, data });
    offset = dataEnd;
  }
  return records;
}

/**
 * Reduce raw mDNS records into XR probe candidates.
 * @param {{name: string, type: number, data: any}[]} records
 */
function recordsToProbes(records) {
  const byName = new Map();
  for (const record of records) {
    const key = record.name.replace(/\.$/, "").toLowerCase();
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(record);
  }
  const address = new Map();
  for (const [name, list] of byName) {
    const a = list.find((record) => record.type === TYPE.A && record.data);
    if (a) address.set(name, a.data);
  }
  const probes = [];
  for (const [name, list] of byName) {
    const srv = list.find((record) => record.type === TYPE.SRV && record.data);
    if (!srv) continue;
    const target = String(srv.data.target || "").replace(/\.$/, "").toLowerCase();
    const host = address.get(target) || String(srv.data.target || "").replace(/\.$/, "");
    if (!host) continue;
    const txt = {};
    for (const record of list) {
      if (record.type !== TYPE.TXT || !Array.isArray(record.data)) continue;
      for (const part of record.data) {
        const index = part.indexOf("=");
        if (index > 0) txt[part.slice(0, index)] = part.slice(index + 1);
      }
    }
    const renderedHost = host.includes(":") ? `[${host}]` : host;
    probes.push({
      kind: "wifi",
      name: txt.serial || name.split(".")[0] || host,
      serial: txt.serial || "",
      host,
      port: srv.data.port || 3241,
      chip: txt.chip || "",
      fw: txt.fw || "",
      endpoint: `${renderedHost}:${srv.data.port || 3241}`,
      detail: `mDNS · ${renderedHost}:${srv.data.port || 3241}`
    });
  }
  const unique = new Map();
  for (const probe of probes) unique.set(probe.endpoint, probe);
  return [...unique.values()];
}

function localIPv4Interfaces() {
  const addresses = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === "IPv4" && !entry.internal) addresses.push(entry.address);
    }
  }
  return [...new Set(addresses)];
}

/**
 * Query _xrdap._tcp.local over mDNS. Does not open a TCP connection to any probe.
 *
 * @param {{timeoutMs?: number, port?: number}} [options]
 * @returns {Promise<object[]>}
 */
function discoverMdns({ timeoutMs = 2500, port = MDNS_PORT } = {}) {
  return new Promise((resolve) => {
    let socket;
    let timer;
    let repeatTimer;
    let finished = false;
    const records = [];
    const finish = () => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      if (repeatTimer) clearInterval(repeatTimer);
      try {
        socket?.close();
      } catch {
        /* ignore socket cleanup */
      }
      let probes = [];
      try {
        probes = recordsToProbes(records);
      } catch {
        probes = [];
      }
      resolve(probes);
    };
    try {
      socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    } catch {
      resolve([]);
      return;
    }
    socket.on("error", finish);
    socket.on("message", (message) => {
      try {
        records.push(...parseDnsMessage(message));
      } catch {
        /* ignore malformed or unrelated mDNS traffic */
      }
    });
    timer = setTimeout(finish, timeoutMs);
    const query = buildPtrQuery();
    const sendQuery = () => {
      if (finished) return;
      const addresses = localIPv4Interfaces();
      for (const address of addresses.length ? addresses : [undefined]) {
        try {
          if (address) socket.setMulticastInterface(address);
        } catch {
          /* some virtual adapters do not support multicast */
        }
        socket.send(query, MDNS_PORT, MDNS_ADDRESS, () => {
          /* best-effort multicast query */
        });
      }
    };
    socket.bind(port, () => {
      try {
        socket.setMulticastTTL(255);
        const addresses = localIPv4Interfaces();
        for (const address of addresses) {
          try {
            socket.addMembership(MDNS_ADDRESS, address);
          } catch {
            /* interface may not support multicast */
          }
        }
        try {
          socket.addMembership(MDNS_ADDRESS);
        } catch {
          /* already joined through a concrete interface */
        }
      } catch {
        /* continue without explicit membership; queries may still receive unicast replies */
      }
      sendQuery();
      repeatTimer = setInterval(sendQuery, 600);
    });
  });
}

module.exports = {
  MDNS_ADDRESS,
  MDNS_PORT,
  SERVICE_NAME,
  buildPtrQuery,
  discoverMdns,
  encodeDnsName,
  parseDnsMessage,
  readDnsName,
  recordsToProbes
};
