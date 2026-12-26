'use strict';

const supabase = require('../config/supabase');

/**
 * Adds `delta` (negative = debit) to a wallet without overwriting a concurrent change:
 * the write only applies if the balance is still the one that was read. Never goes below 0.
 */
async function changeBalance(userId, delta) {
  for (let i = 0; i < 8; i += 1) {
    const { data: u, error: readError } = await supabase.from('users').select('balance').eq('id', userId).maybeSingle();
    if (readError) throw readError;
    if (!u) throw new Error('Account not found');
    const before = Number(u.balance || 0);
    const after = Math.max(0, Number((before + delta).toFixed(4)));
    const { data: done, error } = await supabase.from('users').update({ balance: after }).eq('id', userId).eq('balance', u.balance).select('id');
    if (error) throw error;
    if (done && done.length) return { before, after };
  }
  throw new Error('Balance changed too many times, please retry');
}

module.exports = { changeBalance };
