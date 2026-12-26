'use strict';

const express = require('express');
const QRCode = require('qrcode');
const supabase = require('../config/supabase');
const { requireAuth } = require('../middleware/auth');
const { asyncHandler } = require('../utils/helpers');
const TatumService = require('../services/tatum');
const { changeBalance } = require('../utils/balance');

const router = express.Router();
const tatum = new TatumService();

const CURRENCY = 'LTC';

// BIP21-style payment URI so wallets can pre-fill address + amount.
function paymentUri(address, ltc) {
  return `litecoin:${address}?amount=${ltc}`;
}

async function makeQr(uri) {
  try {
    return await QRCode.toDataURL(uri, { margin: 1, width: 240 });
  } catch {
    return null;
  }
}

function mapDeposit(d) {
  const ltc = d.amount != null ? Number(d.amount) : null;
  const rate = d.rate != null ? Number(d.rate) : null;
  const received = Number(d.received);
  return {
    id: d.id,
    currency: d.currency,
    address: d.address,
    ltcAmount: ltc,
    usdAmount: d.usd_amount != null ? Number(d.usd_amount) : null,
    rate,
    received,
    receivedUsd: rate != null ? Number((received * rate).toFixed(2)) : null,
    status: d.status,
    forwarded: d.forwarded,
    forwardTxId: d.forward_tx_id,
    txId: d.tx_id,
    paymentUri: ltc != null ? paymentUri(d.address, ltc) : null,
    createdAt: d.created_at,
    completedAt: d.completed_at,
  };
}

// ---------------------------------------------------------------------------
// GET /api/wallet — wallet balance + config status.
// ---------------------------------------------------------------------------
router.get(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { data: user } = await supabase
      .from('users')
      .select('balance')
      .eq('id', req.user.id)
      .single();

    // Best-effort live rate so the UI can preview USD -> LTC while typing.
    let ltcRate = null;
    if (tatum.isConfigured()) {
      try { ltcRate = await tatum.getRate('LTC', 'USD'); } catch { ltcRate = null; }
    }

    res.json({
      balance: Number(user?.balance ?? 0),
      currency: 'USD',
      ltcRate,
      topupEnabled: tatum.isConfigured(),
    });
  })
);

// ---------------------------------------------------------------------------
// POST /api/wallet/deposit — create a top-up (new unique deposit address).
// ---------------------------------------------------------------------------
// Creates a pending top-up for `usdAmount` (new unique address). Used by the wallet page and by the
// shop (a Litecoin checkout is a deposit made for one order). Throws { status, message } errors.
async function createDeposit(userId, usdAmount) {
  const fail = (status, message) => Object.assign(new Error(message), { status });
  if (!tatum.isConfigured()) throw fail(503, 'Litecoin top-up is not configured on this server');
  if (!Number.isFinite(usdAmount) || usdAmount <= 0) throw fail(400, 'Enter a valid USD amount');

  let rate;
  try {
    rate = await tatum.getRate('LTC', 'USD');
  } catch (err) {
    console.error('[wallet] rate:', err.message);
    throw fail(502, 'Top-up is temporarily unavailable. Please try again in a few minutes.');
  }
  const ltcAmount = Number((usdAmount / rate).toFixed(8));

  // Next derivation index = max existing + 1. If another request takes it first
  // (unique index on deposits.derivation_index), try again with the next one.
  let address;
  let deposit;
  for (let attempt = 0; ; attempt += 1) {
    const { data: last, error: lastError } = await supabase
      .from('deposits')
      .select('derivation_index')
      .order('derivation_index', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (lastError) throw lastError;

    const index = last ? Number(last.derivation_index) + 1 : tatum.startIndex;

    try {
      address = await tatum.getAddress(index);
    } catch (err) {
      console.error('[wallet] address:', err.message);
      throw fail(502, 'Top-up is temporarily unavailable. Please try again in a few minutes.');
    }

    const { data, error } = await supabase
      .from('deposits')
      .insert({
        user_id: userId,
        currency: CURRENCY,
        address,
        derivation_index: index,
        amount: ltcAmount,
        usd_amount: usdAmount,
        rate,
        status: 'pending',
      })
      .select('*')
      .single();

    if (!error) { deposit = data; break; }
    if (error.code !== '23505' || attempt >= 4) throw error;
  }

  // Best-effort webhook subscription so we get notified automatically.
  try {
    await tatum.subscribeAddress(address);
  } catch { /* polling still works */ }

  const mapped = mapDeposit(deposit);
  const qr = await makeQr(mapped.paymentUri);
  return { deposit: mapped, qr };
}

router.post(
  '/deposit',
  requireAuth,
  asyncHandler(async (req, res) => {
    // The user enters the amount in USD; we convert to the exact LTC amount.
    let created;
    try {
      created = await createDeposit(req.user.id, Number(req.body?.amount));
    } catch (err) {
      if ([400, 502, 503].includes(err.status)) return res.status(err.status).json({ error: err.message });
      throw err;
    }
    res.status(201).json(created);
  })
);

// ---------------------------------------------------------------------------
// GET /api/wallet/deposit/:id — check a deposit (queries Tatum, processes it).
// ---------------------------------------------------------------------------
router.get(
  '/deposit/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { data: deposit } = await supabase
      .from('deposits')
      .select('*')
      .eq('id', req.params.id)
      .maybeSingle();

    if (!deposit) return res.status(404).json({ error: 'Deposit not found' });
    if (deposit.user_id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Not your deposit' });
    }

    const processed = await processDeposit(deposit);

    const { data: user } = await supabase
      .from('users')
      .select('balance')
      .eq('id', deposit.user_id)
      .single();

    res.json({ deposit: mapDeposit(processed), balance: Number(user?.balance ?? 0) });
  })
);

// ---------------------------------------------------------------------------
// GET /api/wallet/deposits — the user's deposit history. Still-pending
// deposits are checked against the chain first, so the history reflects
// live payment status instead of whatever it said the last time the
// individual deposit box happened to be open and polling.
// ---------------------------------------------------------------------------
router.get(
  '/deposits',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { data } = await supabase
      .from('deposits')
      .select('*')
      .eq('user_id', req.user.id)
      .order('created_at', { ascending: false })
      .limit(50);

    const synced = await Promise.all(
      (data || []).map((d) => processDeposit(d).catch(() => d))
    );

    res.json({ deposits: synced.map(mapDeposit) });
  })
);

// ---------------------------------------------------------------------------
// POST /api/wallet/webhook/tatum — Tatum ADDRESS_TRANSACTION webhook (no auth).
// We re-verify against the chain rather than trusting the payload.
// ---------------------------------------------------------------------------
router.post(
  '/webhook/tatum',
  asyncHandler(async (req, res) => {
    const address = req.body?.address;
    if (address) {
      const { data: deposit } = await supabase
        .from('deposits')
        .select('*')
        .eq('address', address)
        .eq('status', 'pending')
        .maybeSingle();
      if (deposit) {
        try { await processDeposit(deposit); } catch { /* logged below */ }
      }
    }
    // Always 200 so Tatum does not retry indefinitely.
    res.json({ ok: true });
  })
);

// ---------------------------------------------------------------------------
// Core: check the chain for a deposit, credit the user and forward funds.
// ---------------------------------------------------------------------------
async function processDeposit(deposit) {
  // Paid but not forwarded yet (earlier failure): try again.
  if (deposit.status === 'completed' && !deposit.forwarded) return forwardDeposit(deposit);
  if (deposit.status !== 'pending') return deposit;

  let balance;
  try {
    balance = await tatum.getAddressBalance(deposit.address);
  } catch {
    return deposit; // upstream hiccup — leave pending
  }

  const received = balance.received;
  const requested = deposit.amount != null ? Number(deposit.amount) : null;

  // Not enough yet: keep the observed amount but stay pending.
  const enough = requested != null ? received >= requested * 0.95 : received > 0;
  if (!enough) {
    if (received !== Number(deposit.received)) {
      const { data: updated } = await supabase
        .from('deposits')
        .update({ received })
        .eq('id', deposit.id)
        .select('*')
        .single();
      return updated || deposit;
    }
    return deposit;
  }

  // Mark completed and credit the user (guard against double processing).
  const { data: completed } = await supabase
    .from('deposits')
    .update({ status: 'completed', received, completed_at: new Date().toISOString() })
    .eq('id', deposit.id)
    .eq('status', 'pending')
    .select('*')
    .maybeSingle();

  if (!completed) {
    // Someone else already processed it.
    const { data: fresh } = await supabase
      .from('deposits')
      .select('*')
      .eq('id', deposit.id)
      .single();
    return fresh;
  }

  // Credit the user's wallet balance in USD (received LTC * locked rate).
  let rate = deposit.rate != null ? Number(deposit.rate) : null;
  if (rate == null) {
    try { rate = await tatum.getRate('LTC', 'USD'); } catch { rate = 0; }
  }
  const creditUsd = Number((received * rate).toFixed(2));

  try {
    await changeBalance(deposit.user_id, creditUsd);
  } catch (err) {
    console.error(`[wallet] CREDIT FAILED: deposit ${deposit.id}, user ${deposit.user_id}, $${creditUsd}:`, err.message);
  }

  // A shop order was waiting for this payment: finish it now that the wallet is credited.
  try {
    await require('../services/shop').onDepositCompleted(deposit.id);
  } catch (err) {
    console.error('[wallet] shop order for deposit', deposit.id, 'failed:', err.message);
  }

  return forwardDeposit(completed);
}

// Sends the funds to the main address (best-effort, retried on the next check).
async function forwardDeposit(deposit) {
  if (!tatum.canForward()) return deposit;
  try {
    const { txId } = await tatum.forwardToMain(deposit.derivation_index);
    const { data: fwd } = await supabase
      .from('deposits')
      .update({ forwarded: true, forward_tx_id: txId })
      .eq('id', deposit.id)
      .select('*')
      .single();
    return fwd || deposit;
  } catch (err) {
    console.warn('[wallet] forwarding failed for deposit', deposit.id, err.message);
    return deposit;
  }
}

module.exports = router;
module.exports.createDeposit = createDeposit;
module.exports.processDeposit = processDeposit;
module.exports.tatum = tatum;
module.exports.mapDeposit = mapDeposit;
module.exports.makeQr = makeQr;
