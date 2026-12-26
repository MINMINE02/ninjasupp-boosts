'use strict';

/**
 * Sweeps one deposit address to the main address. The transaction is signed locally
 * (the mnemonic never leaves the server) and broadcast through litecoinspace.org.
 */
const crypto = require('crypto');
const { base58checkDecode, ltcAddress } = require('./ltcAddress');

const API = process.env.LTC_API_URL || 'https://litecoinspace.org/api';
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const HARD = 0x80000000;

const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const hmac = (k, d) => crypto.createHmac('sha512', k).update(d).digest();
const hash160 = (b) => crypto.createHash('ripemd160').update(sha256(b)).digest();
const toBig = (b) => BigInt('0x' + b.toString('hex'));
const to32 = (n) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const varint = (n) => (n < 0xfd ? Buffer.from([n]) : Buffer.from([0xfd, n & 255, n >> 8]));
const withLength = (b) => Buffer.concat([varint(b.length), b]);

function publicKey(priv) {
  const e = crypto.createECDH('secp256k1');
  e.setPrivateKey(priv);
  return e.getPublicKey(null, 'compressed');
}

function seedFromMnemonic(mnemonic) {
  const words = mnemonic.normalize('NFKD').trim().split(/\s+/).join(' ');
  return crypto.pbkdf2Sync(words, 'mnemonic', 2048, 64, 'sha512');
}

/** BIP32 private derivation along a list of child numbers. */
function privateKeyAt(seed, path) {
  let I = hmac('Bitcoin seed', seed);
  let key = I.subarray(0, 32);
  let chain = I.subarray(32);
  for (const i of path) {
    const ser = Buffer.alloc(4);
    ser.writeUInt32BE(i);
    const data = i >= HARD ? Buffer.concat([Buffer.alloc(1), key, ser]) : Buffer.concat([publicKey(key), ser]);
    I = hmac(chain, data);
    key = to32((toBig(I.subarray(0, 32)) + toBig(key)) % N);
    chain = I.subarray(32);
  }
  return key;
}

function p2pkhScript(hash) {
  return Buffer.concat([Buffer.from([0x76, 0xa9, 0x14]), hash, Buffer.from([0x88, 0xac])]);
}

/** Output script for an L..., M... or ltc1q... address. */
function outputScript(address) {
  if (address.toLowerCase().startsWith('ltc1q')) {
    const a = address.toLowerCase();
    const values = [...a.slice(4)].map((c) => 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'.indexOf(c));
    let chk = 1;
    const hrp = [3, 3, 3, 0, 12, 20, 3]; // "ltc" expanded
    for (const v of [...hrp, ...values]) {
      const top = chk >>> 25;
      chk = ((chk & 0x1ffffff) << 5) ^ v;
      [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3].forEach((g, i) => { if ((top >>> i) & 1) chk ^= g; });
    }
    if (values.includes(-1) || chk !== 1) throw new Error('Invalid LTC_MAIN_ADDRESS');
    let acc = 0; let bits = 0; const out = [];
    for (const v of values.slice(1, -6)) {
      acc = ((acc << 5) | v) & 0xfff; bits += 5;
      if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); }
    }
    if (out.length !== 20 && out.length !== 32) throw new Error('Invalid LTC_MAIN_ADDRESS');
    return Buffer.from([0, out.length, ...out]);
  }
  const data = base58checkDecode(address);
  const hash = data.subarray(1);
  if (hash.length !== 20) throw new Error('Invalid LTC_MAIN_ADDRESS');
  if (data[0] === 0x30) return p2pkhScript(hash);
  if (data[0] === 0x32) return Buffer.concat([Buffer.from([0xa9, 0x14]), hash, Buffer.from([0x87])]);
  throw new Error('LTC_MAIN_ADDRESS is not a Litecoin address');
}

function derSignature(privateKey, preimage) {
  const pub = publicKey(privateKey);
  const e = crypto.createECDH('secp256k1');
  e.setPrivateKey(privateKey);
  const point = e.getPublicKey(null, 'uncompressed');
  const key = crypto.createPrivateKey({
    format: 'jwk',
    key: { kty: 'EC', crv: 'secp256k1', d: privateKey.toString('base64url'), x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') },
  });
  // sign() hashes once more, which gives the required double SHA-256.
  const raw = crypto.sign('sha256', sha256(preimage), { key, dsaEncoding: 'ieee-p1363' });
  let s = toBig(raw.subarray(32));
  if (s > N / 2n) s = N - s; // low-S, required by the network
  const int = (b) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0 && !(b[i + 1] & 0x80)) i++;
    let v = b.subarray(i);
    if (v[0] & 0x80) v = Buffer.concat([Buffer.alloc(1), v]);
    return Buffer.concat([Buffer.from([2, v.length]), v]);
  };
  const body = Buffer.concat([int(raw.subarray(0, 32)), int(to32(s))]);
  return { sig: Buffer.concat([Buffer.from([0x30, body.length]), body, Buffer.from([1])]), pub };
}

/** Builds and signs a P2PKH transaction with a single output. Values in litoshis. */
function buildTransaction(privateKey, utxos, toAddress, value) {
  const script = p2pkhScript(hash160(publicKey(privateKey)));
  const output = Buffer.concat([varint(1), u64(value), withLength(outputScript(toAddress))]);
  const build = (scripts) => Buffer.concat([
    u32(1), varint(utxos.length),
    ...utxos.map((u, i) => Buffer.concat([
      Buffer.from(u.txid, 'hex').reverse(), u32(u.vout), withLength(scripts[i]), u32(0xffffffff),
    ])),
    output, u32(0),
  ]);
  const signed = utxos.map((_, i) => {
    const preimage = Buffer.concat([build(utxos.map((__, j) => (i === j ? script : Buffer.alloc(0)))), u32(1)]);
    const { sig, pub } = derSignature(privateKey, preimage);
    return Buffer.concat([withLength(sig), withLength(pub)]);
  });
  return build(signed).toString('hex');
}

async function sweep({ mnemonic, xpub, index, toAddress, feeLtc }) {
  const from = ltcAddress(xpub, index);
  const privateKey = privateKeyAt(seedFromMnemonic(mnemonic), [44 + HARD, 2 + HARD, HARD, 0, index]);
  const own = hash160(publicKey(privateKey));
  // Safety check: the mnemonic must control the address the customer paid.
  if (!own.equals(base58checkDecode(from).subarray(1))) throw new Error('LTC_MNEMONIC does not match LTC_XPUB');

  const res = await fetch(`${API}/address/${from}/utxo`, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`utxo lookup failed (${res.status})`);
  const utxos = await res.json();
  const total = utxos.reduce((sum, u) => sum + u.value, 0);
  const value = total - Math.round(Number(feeLtc) * 1e8);
  if (!(value > 5460)) throw new Error('Amount too small to forward after fee');

  const sent = await fetch(`${API}/tx`, {
    method: 'POST', body: buildTransaction(privateKey, utxos, toAddress, value), signal: AbortSignal.timeout(8000),
  });
  const text = (await sent.text()).trim();
  if (!sent.ok) throw new Error(`broadcast failed (${sent.status}): ${text}`);
  return { txId: text };
}

module.exports = { sweep, buildTransaction, privateKeyAt, seedFromMnemonic, publicKey, outputScript };
