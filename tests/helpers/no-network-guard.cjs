"use strict";
/**
 * Test guard (CommonJS, loaded with `node --require`): records every outbound socket connection and
 * every name resolution of the process it is loaded into, and blocks whatever is not loopback.
 *
 * It exists to prove a negative: that a server run with the optional discovery feature switched off
 * opens no connection at all. Every TCP connection in Node goes through `net.Socket.prototype.connect`
 * (net, http, https, tls, fetch/undici alike), and every name resolution the server code could make
 * goes through `dns.lookup` or `dns.promises.lookup`; recording at these two places sees all of it.
 *
 * X_LIT_TEST_NET_LOG  file the records are appended to (one JSON object per line); no file, no record
 * The same guard is used for a positive control (a process that does make a call), so a missing record
 * cannot be mistaken for "no call was made".
 */

const net = require("node:net");
const dns = require("node:dns");
const fs = require("node:fs");

const LOG = process.env.X_LIT_TEST_NET_LOG;

const loopback = (host) => {
  const text = String(host === undefined || host === null ? "localhost" : host)
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return text === "localhost" || text === "127.0.0.1" || text === "::1" || text.endsWith(".localhost");
};

function record(entry) {
  if (!LOG) return;
  try {
    fs.appendFileSync(LOG, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString(), ...entry })}\n`);
  } catch {
    // the log is evidence, not a function
  }
}

/** what `Socket.prototype.connect` was asked to reach (the shapes net.connect / tls.connect pass) */
function targetOf(args) {
  const first = args[0];
  if (first !== null && typeof first === "object") {
    const options = Array.isArray(first) ? first[0] : first;
    return { host: options?.host, port: options?.port, path: options?.path };
  }
  return { host: typeof args[1] === "string" ? args[1] : "localhost", port: first, path: undefined };
}

const blocked = (what, target) => Object.assign(new Error(`${what} blocked by the test guard: ${target}`), { code: "ENETUNREACH" });

const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function connect(...args) {
  const target = targetOf(args);
  const name = target.path ?? target.host ?? "localhost";
  record({ kind: "connect", host: String(name), port: target.port ?? null });
  if (!loopback(name)) {
    // refused the way a connection fails for the caller: an error on the socket, delivered asynchronously,
    // so the caller's error handling runs its normal course and nothing is ever sent
    const error = blocked("connection", `${name}:${target.port ?? ""}`);
    process.nextTick(() => this.destroy(error));
    return this;
  }
  return originalConnect.apply(this, args);
};

const originalLookup = dns.lookup;
dns.lookup = function lookup(hostname, ...args) {
  const host = String(hostname === undefined || hostname === null ? "" : hostname);
  record({ kind: "lookup", host });
  if (loopback(host)) return originalLookup.apply(this, [hostname, ...args]);
  const error = Object.assign(new Error(`name resolution blocked by the test guard: ${host}`), { code: "ENOTFOUND", errno: -3008, syscall: "getaddrinfo", hostname: host });
  const callback = args.find((candidate) => typeof candidate === "function");
  if (callback !== undefined) {
    process.nextTick(callback, error);
    return undefined;
  }
  throw error;
};

const originalPromiseLookup = dns.promises.lookup;
dns.promises.lookup = function lookup(hostname, ...args) {
  const host = String(hostname === undefined || hostname === null ? "" : hostname);
  record({ kind: "lookup", host });
  if (loopback(host)) return originalPromiseLookup.call(this, hostname, ...args);
  return Promise.reject(Object.assign(new Error(`name resolution blocked by the test guard: ${host}`), { code: "ENOTFOUND", errno: -3008, syscall: "getaddrinfo", hostname: host }));
};
