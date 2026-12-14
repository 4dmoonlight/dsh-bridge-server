// This RPC is reachable only by the dedicated local frps, never through the Hub HTTP router.
import { createHmac, randomBytes, X509Certificate } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readJson, safeEqual, sendJson } from './util.js';

export async function startStcpBroker({ host, port, ca, hookPort }, db) {
  if (!/^[a-zA-Z0-9.-]+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535 ||
      !Number.isInteger(hookPort) || hookPort < 1 || hookPort > 65535) throw Error('Invalid STCP listener configuration');
  new X509Certificate(ca);
  const key = randomBytes(32);
  const derive = (kind, id) => createHmac('sha256', key).update(kind + '/' + id).digest('base64url');
  const profile = id => ({ server: host, port, ca, user: id, ticket: derive('login', id) });
  function allowed(op, content) {
    const client = op === 'Login' ? content : content?.user;
    const id = client?.user;
    if (typeof id !== 'string' || !/^[\w-]{1,200}$/.test(id) || typeof client.metas?.ticket !== 'string' ||
        !safeEqual(client.metas.ticket, derive('login', id)) || !db.findGoogleSubject(id) || !db.deviceKey(id)) return false;
    if (op === 'Login') return true;
    const xtcp = content.proxy_type === 'xtcp';
    return op === 'NewProxy' && (xtcp || content.proxy_type === 'stcp') &&
      content.proxy_name === id + (xtcp ? '.bridge-p2p' : '.bridge') &&
      typeof content.sk === 'string' && safeEqual(content.sk, derive(xtcp ? 'xtcp' : 'service', id));
  }
  const rpc = createServer(async (req, res) => {
    let ok = false;
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'POST' && url.pathname === '/frp') {
        const body = await readJson(req, 16384);
        ok = body.op === url.searchParams.get('op') && allowed(body.op, body.content);
      }
    } catch { /* Missing, malformed and revoked credentials all fail closed. */ }
    sendJson(res, 200, ok ? { reject: false, unchange: true } : { reject: true, reject_reason: 'unauthorized' });
  });
  rpc.listen(hookPort, '127.0.0.1');
  await once(rpc, 'listening');
  return {
    host(id) { return { ...profile(id), secret: derive('service', id), xtcp_secret: derive('xtcp', id) }; },
    visitor(viewer, target, paths) {
      return { ...profile(viewer), target, secret: derive('service', target),
        ...(paths && { xtcp_secret: derive('xtcp', target) }) };
    },
    close() { return new Promise(resolve => rpc.close(resolve)); },
  };
}
