'use strict';

/**
 * Local BIP32 public derivation: xpub / Ltub + index -> legacy Litecoin address (L...).
 * Uses public data only (no private key, no mnemonic, no API call).
 */
const crypto = require('crypto');

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const checksum = (b) => sha256(sha256(b)).subarray(0, 4);
const toBig = (b) => BigInt('0x' + b.toString('hex'));
const to32 = (n) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
const mod = (a) => ((a % P) + P) % P;

function base58checkDecode(str) {
  let n = 0n;
  for (const c of str) {
    const v = ALPHABET.indexOf(c);
    if (v < 0) throw new Error('Invalid xpub character');
    n = n * 58n + BigInt(v);
  }
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const zeros = str.length - str.replace(/^1+/, '').length;
  const full = Buffer.concat([Buffer.alloc(zeros), Buffer.from(hex, 'hex')]);
  const data = full.subarray(0, -4);
  if (!checksum(data).equals(full.subarray(-4))) throw new Error('Invalid xpub checksum');
  return data;
}

function base58checkEncode(data) {
  const full = Buffer.concat([data, checksum(data)]);
  let n = toBig(full);
  let out = '';
  while (n > 0n) { out = ALPHABET[Number(n % 58n)] + out; n /= 58n; }
  for (let i = 0; i < full.length && full[i] === 0; i++) out = '1' + out;
  return out;
}

function inverse(a) {
  let [r, newR, t, newT] = [P, mod(a), 0n, 1n];
  while (newR !== 0n) {
    const q = r / newR;
    [r, newR] = [newR, r - q * newR];
    [t, newT] = [newT, t - q * newT];
  }
  return mod(t);
}

// secp256k1 point addition (null = point at infinity).
function add(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (a.x === b.x && a.y !== b.y) return null;
  const l = a.x === b.x
    ? mod(3n * a.x * a.x * inverse(2n * a.y))
    : mod((b.y - a.y) * inverse(b.x - a.x));
  const x = mod(l * l - a.x - b.x);
  return { x, y: mod(l * (a.x - x) - a.y) };
}

const toPoint = (uncompressed) => ({
  x: toBig(uncompressed.subarray(1, 33)),
  y: toBig(uncompressed.subarray(33, 65)),
});
const compress = (pt) => Buffer.concat([Buffer.from([pt.y & 1n ? 3 : 2]), to32(pt.x)]);

function deriveChild(xpub, index) {
  const data = base58checkDecode(String(xpub).trim());
  if (data.length !== 78 || (data[45] !== 2 && data[45] !== 3)) throw new Error('LTC_XPUB is not an extended PUBLIC key');
  if (!Number.isInteger(index) || index < 0 || index >= 0x80000000) throw new Error('Invalid derivation index');
  const chainCode = data.subarray(13, 45);
  const parent = data.subarray(45, 78);
  const ser = Buffer.alloc(4);
  ser.writeUInt32BE(index);
  const I = crypto.createHmac('sha512', chainCode).update(Buffer.concat([parent, ser])).digest();
  const il = toBig(I.subarray(0, 32));
  if (il >= N) throw new Error('Invalid child key');

  const ecdh = crypto.createECDH('secp256k1');
  ecdh.setPrivateKey(to32(il));
  const tweak = toPoint(ecdh.getPublicKey(null, 'uncompressed'));
  const parentPoint = toPoint(crypto.ECDH.convertKey(parent, 'secp256k1', undefined, undefined, 'uncompressed'));
  const child = add(tweak, parentPoint);
  if (!child) throw new Error('Invalid child key');
  return compress(child);
}

function ltcAddress(xpub, index) {
  const hash = crypto.createHash('ripemd160').update(sha256(deriveChild(xpub, Number(index)))).digest();
  return base58checkEncode(Buffer.concat([Buffer.from([0x30]), hash]));
}

module.exports = { ltcAddress, deriveChild, base58checkDecode };
