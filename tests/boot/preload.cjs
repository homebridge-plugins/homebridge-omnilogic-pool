// Loaded into Homebridge by the boot test. Reports anything that goes wrong
// outside the plugin's own error handling, and any connection that leaves
// this machine: the test must never reach Hayward.
const dns = require('node:dns');
const net = require('node:net');

const local = (host) => /^(localhost|127\.|::1$|0\.0\.0\.0$|::$)/.test(String(host));

process.on('unhandledRejection', (err) => console.log('[boot-test] UNHANDLED', err));
process.on('uncaughtException', (err) => console.log('[boot-test] UNHANDLED', err));

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = (options && typeof options === 'object' && options.host) || 'localhost';
  // BOOT_HANG: a server that accepts the connection and never answers.
  if (process.env.BOOT_HANG && !local(host)) {
    console.log(`[boot-test] ${host} does not answer`);
    return connect.call(this, { host: '127.0.0.1', port: Number(process.env.BOOT_HANG) });
  }
  // Offline, the name lookup below refuses it before anything is sent.
  if (!process.env.BOOT_OFFLINE && !local(host)) console.log(`[boot-test] request to ${host}`);
  return connect.apply(this, args);
};

// BOOT_OFFLINE: as after a power cut, when the router is still starting.
if (process.env.BOOT_OFFLINE) {
  const lookup = dns.lookup;
  dns.lookup = function (host, options, callback) {
    const done = typeof options === 'function' ? options : callback;
    if (local(host) || net.isIP(String(host))) return lookup.call(this, host, options, callback);
    console.log(`[boot-test] offline, so no address for ${host}`);
    const err = Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND', hostname: host });
    process.nextTick(() => done(err));
    return {};
  };
}
