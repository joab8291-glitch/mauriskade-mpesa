'use strict';

const ENDPOINT = 'https://sms.beepafrica.com/SMSApi/send';

function normalizeKenyanMobile(value) {
  const digits = String(value || '').replace(/[\s()+-]/g, '');
  if (/^0[17]\d{8}$/.test(digits)) return '254' + digits.slice(1);
  if (/^254[17]\d{8}$/.test(digits)) return digits;
  throw new Error('Enter a valid Kenyan mobile number (07… or 01…).');
}

function smsParts(message) {
  const text = String(message || '');
  if (!text) return 0;
  const ascii = Array.from(text).every(ch => ch.charCodeAt(0) <= 127);
  if (!ascii) { const characters = Array.from(text).length; return characters <= 70 ? 1 : Math.ceil(characters / 67); }
  const septets = Array.from(text).reduce((n, ch) => n + ('^{}[]~|€'.includes(ch) || ch.charCodeAt(0) === 92 ? 2 : 1), 0);
  return septets <= 160 ? 1 : Math.ceil(septets / 153);
}

async function sendBeepAfricaSms({ apiKey, senderId, to, message, fetchImpl = fetch }) {
  if (!apiKey || String(apiKey).length < 12) throw new Error('Beep Africa API key is not configured.');
  if (!senderId || !/^[A-Za-z0-9]{3,11}$/.test(String(senderId))) throw new Error('Configure the approved Beep Africa sender ID or test sender.');
  const mobile = normalizeKenyanMobile(to);
  const text = String(message || '').trim();
  if (!text) throw new Error('SMS message cannot be empty.');
  const body = new URLSearchParams({
    sendMethod: 'quick',
    mobile,
    msg: text,
    senderid: String(senderId),
    msgType: 'text',
    output: 'json',
    duplicatecheck: 'true'
  });
  const response = await fetchImpl(ENDPOINT, {
    method: 'POST',
    headers: { apikey: String(apiKey), 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(15000)
  });
  const raw = await response.text();
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error('Beep Africa returned an unreadable response.'); }
  if (!response.ok || data.status !== 'success' || String(data.statusCode || '') !== '200') {
    throw new Error(String(data.reason || data.message || 'Beep Africa rejected the SMS request.').slice(0, 300));
  }
  return {
    provider: 'beepafrica',
    providerReference: String(data.transactionId || '').slice(0, 200) || null,
    mobile,
    status: 'sent',
    smsParts: smsParts(text),
    response: data
  };
}

module.exports = { normalizeKenyanMobile, smsParts, sendBeepAfricaSms };
