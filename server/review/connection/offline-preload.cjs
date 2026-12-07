/* Preload for the connection preview (node -r): refuses every TCP connection to a non-loopback host, so the preview
 * backend cannot reach Binance, Coinbase or anything else. Only host names are counted, never request contents. */
const net = require('net');
const LOOP = /^(127\.\d+\.\d+\.\d+|::1|localhost|::ffff:127\.0\.0\.1)$/;
const blocked = new Map();
const orig = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const o = args[0] && typeof args[0] === 'object' && !Array.isArray(args[0]) ? args[0] : { port: args[0], host: typeof args[1] === 'string' ? args[1] : undefined };
  const host = o.path ? 'unix' : o.host ?? 'localhost';
  if (host !== 'unix' && !LOOP.test(host)) {
    blocked.set(host, (blocked.get(host) ?? 0) + 1);
    const err = Object.assign(new Error(`offline preview: connection to ${host} refused`), { code: 'ECONNREFUSED' });
    process.nextTick(() => this.destroy(err));
    return this;
  }
  return orig.apply(this, args);
};
setInterval(() => { if (blocked.size) console.log(`[offline-preload] blocked non-loopback connections so far: ${JSON.stringify(Object.fromEntries(blocked))}`); }, 60000).unref();
