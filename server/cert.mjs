// Self-signed TLS certificate generator (RSA-2048, SHA-256) with no dependencies.
// Writes a minimal X.509 v3 certificate with subjectAltName entries for the given hosts/IPs.
import { generateKeyPairSync, sign, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';

const len = (n) => {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
};
const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p))));
  return Buffer.concat([Buffer.from([tag]), len(body.length), body]);
};
const seq = (...p) => tlv(0x30, ...p);
const set = (...p) => tlv(0x31, ...p);
const int = (buf) => tlv(0x02, buf[0] & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf);
const nul = () => Buffer.from([0x05, 0x00]);
const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'));
const bitString = (buf) => tlv(0x03, Buffer.from([0]), buf);
const octets = (buf) => tlv(0x04, buf);
const bool = (v) => tlv(0x01, Buffer.from([v ? 0xff : 0]));
const oid = (s) => {
  const parts = s.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (const p of parts.slice(2)) {
    const stack = [p & 0x7f];
    let v = p >> 7;
    while (v > 0) { stack.unshift((v & 0x7f) | 0x80); v >>= 7; }
    out.push(...stack);
  }
  return tlv(0x06, Buffer.from(out));
};
const time = (d) => {
  const iso = d.toISOString().replace(/[-:T]/g, '').slice(0, 14) + 'Z';  // YYYYMMDDHHMMSSZ
  return d.getUTCFullYear() < 2050 ? tlv(0x17, iso.slice(2)) : tlv(0x18, iso);
};

export function createSelfSignedCert({ commonName = 'Overscanned', hosts = ['localhost'], days = 825 } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const sigAlg = seq(oid('1.2.840.113549.1.1.11'), nul());  // sha256WithRSAEncryption
  const name = seq(set(seq(oid('2.5.4.3'), utf8(commonName))));
  const now = new Date(Date.now() - 60_000);
  const until = new Date(now.getTime() + days * 86400_000);

  const altNames = [];
  for (const h of new Set(hosts.filter(Boolean))) {
    if (isIP(h) === 4) altNames.push(tlv(0x87, Buffer.from(h.split('.').map(Number))));
    else if (!isIP(h)) altNames.push(tlv(0x82, Buffer.from(h, 'ascii')));
  }
  const extensions = tlv(0xa3, seq(
    seq(oid('2.5.29.19'), bool(true), octets(seq())),                             // basicConstraints: CA false
    seq(oid('2.5.29.15'), bool(true), octets(bitString(Buffer.from([0xa0])))),     // keyUsage: digitalSignature, keyEncipherment
    seq(oid('2.5.29.37'), octets(seq(oid('1.3.6.1.5.5.7.3.1')))),                 // extKeyUsage: serverAuth
    seq(oid('2.5.29.17'), octets(seq(...altNames))),                              // subjectAltName
  ));
  const serial = randomBytes(16);
  serial[0] &= 0x7f;
  const tbs = seq(
    tlv(0xa0, int(Buffer.from([2]))),  // v3
    int(serial),
    sigAlg,
    name,
    seq(time(now), time(until)),
    name,
    spki,
    extensions,
  );
  const signature = sign('sha256', tbs, privateKey);
  const der = seq(tbs, sigAlg, bitString(signature));
  const pem = (label, buf) => `-----BEGIN ${label}-----\n${buf.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;
  return {
    cert: pem('CERTIFICATE', der),
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}
