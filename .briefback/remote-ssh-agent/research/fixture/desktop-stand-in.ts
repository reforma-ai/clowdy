// Stand-in for the desktop: reads agent requests from the relay, says what they are, waits for a "person", forwards to a real agent.
import { createConnection, createServer } from 'node:net';
import { createHash, createPublicKey, verify } from 'node:crypto';
const [,, port, sock, delay = '0', deny = ''] = process.argv;
class R { o = 0; constructor(public b: Buffer) {} u8() { return this.b[this.o++]; } str() { const n = this.b.readUInt32BE(this.o); this.o += 4; const v = this.b.subarray(this.o, this.o + n); this.o += n; if (v.length !== n) throw Error('short'); return v; } }
const fp = (k: Buffer) => 'SHA256:' + createHash('sha256').update(k).digest('base64').replace(/=+$/, '');
function boundOk(host: Buffer, sid: Buffer, sig: Buffer) {
  const h = new R(host), s = new R(sig); if (h.str().toString() !== 'ssh-ed25519') return 'unsupported'; s.str();
  return verify(null, sid, createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: h.str().toString('base64url') }, format: 'jwk' }), s.str());
}
function describe(data: Buffer, binds: Map<string, string>) {
  if (data.subarray(0, 6).toString() === 'SSHSIG') { const r = new R(data); r.o = 6; return { kind: 'signature', namespace: r.str().toString() }; }
  const r = new R(data), sid = r.str(); if (r.u8() !== 50) return { kind: 'unknown' };
  const user = r.str().toString(); r.str(); const method = r.str().toString(); r.u8(); r.str(); r.str();
  const host = r.o < data.length ? fp(r.str()) : undefined;
  return { kind: 'login', user, method, hostKeyInRequest: host, boundHostKey: binds.get(sid.toString('hex')) ?? 'NOT BOUND' };
}
createServer(c => {
  const up = createConnection(sock), binds = new Map<string, string>(); let buf = Buffer.alloc(0), q = Promise.resolve();
  up.pipe(c); c.on('close', () => up.destroy()); up.on('error', () => c.destroy()); c.on('error', () => up.destroy());
  c.on('data', d => { buf = Buffer.concat([buf, d]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) { const m = buf.subarray(0, 4 + buf.readUInt32BE(0)); buf = buf.subarray(m.length); q = q.then(() => one(m)); } });
  async function one(m: Buffer) { const r = new R(m); r.o = 4; const t = r.u8();
    if (t === 27) { const n = r.str().toString(); if (n.startsWith('session-bind')) { const h = r.str(), s = r.str(), g = r.str(), f = r.u8(), ok = boundOk(h, s, g); if (ok === true) binds.set(s.toString('hex'), fp(h)); console.log('BIND', JSON.stringify({ host: fp(h), verified: ok, forwarding: f })); } }
    if (t === 13) { const k = r.str(), info = describe(r.str(), binds); console.log('SIGN', JSON.stringify({ key: fp(k).slice(0, 18), ...info }));
      await Bun.sleep(Number(delay) * 1000);
      if (deny && JSON.stringify(info).includes(deny)) { console.log('DENIED'); return void c.write(Buffer.from([0, 0, 0, 1, 5])); } }
    else console.log('MSG', t);
    up.write(m); }
}).listen(Number(port), '127.0.0.1');
