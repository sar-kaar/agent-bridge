// The only way out of the sandbox: an HTTP(S) proxy on a unix socket that connects to PUBLIC addresses on ports 80/443.
// Sharing the host network instead would let a model's code reach 127.0.0.1 (the browser hub), Docker and the LAN.
import http from 'node:http'; import net from 'node:net'; import dns from 'node:dns/promises';
const blocked = new net.BlockList();
for (const [a, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) blocked.addSubnet(a, n, 'ipv4');
export const isPublic = (ip) => net.isIPv4(ip) && !blocked.check(ip, 'ipv4');
async function target(host, port) {   // resolve once and connect to that address, so DNS cannot change its mind in between
  if (![80, 443].includes(Number(port))) throw new Error(`port ${port} is not allowed`);
  const { address } = await dns.lookup(host, { family: 4 }); if (!isPublic(address)) throw new Error(`${host} is a private address`); return address;
}
export function startProxy(sock) {
  const live = new Set(), track = (s) => { live.add(s); s.on('close', () => live.delete(s)); s.on('error', () => {}); return s; };
  const srv = http.createServer(async (q, r) => {
    try { const u = new URL(q.url); if (u.protocol !== 'http:') throw new Error('bad request'); const ip = await target(u.hostname, u.port || 80);
      const h = { ...q.headers, host: u.host }; delete h['proxy-connection'];
      const up = http.request({ host: ip, port: u.port || 80, method: q.method, path: u.pathname + u.search, headers: h, agent: false }, (x) => { r.writeHead(x.statusCode, x.headers); x.pipe(r); });
      up.on('error', () => r.destroy()); q.on('error', () => up.destroy()); r.on('close', () => up.destroy()); q.pipe(up);
    } catch (e) { r.writeHead(403); r.end(`blocked: ${e.message}\n`); }
  });
  srv.on('connection', track);
  srv.on('connect', async (q, c, head) => {
    c.on('error', () => {});
    try { const m = /^([^:\[\]]+):(\d+)$/.exec(q.url); if (!m) throw new Error('bad target'); const ip = await target(m[1], m[2]);
      const up = track(net.connect(Number(m[2]), ip, () => { c.write('HTTP/1.1 200 OK\r\n\r\n'); if (head.length) up.write(head); up.pipe(c); c.pipe(up); })); up.on('close', () => c.destroy()); c.on('close', () => up.destroy());
    } catch (e) { c.end(`HTTP/1.1 403 Forbidden\r\n\r\nblocked: ${e.message}\n`); }
  });
  return new Promise((res, rej) => { srv.on('error', rej); srv.listen(sock, () => res(() => { for (const s of live) s.destroy(); srv.close(); })); });
}
// runs inside the sandbox: 127.0.0.1:3128 there -> the unix socket
export const BRIDGE = `const n=require('net');n.createServer(c=>{const u=n.connect('/proxy/s');c.pipe(u);u.pipe(c);const x=()=>{c.destroy();u.destroy()};c.on('error',x);u.on('error',x);c.on('close',x);u.on('close',x)}).listen(3128,'127.0.0.1',()=>console.log('up'))`;
