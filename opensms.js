'use strict';

const DEFAULT_ENDPOINT = 'https://www.opensms.co.ke/api/http/sms/send';

function normalizeKenyanMobile(value) {
  const digits = String(value || '').replace(/[\\s()+-]/g, '');
  if (/^0[17]\\d{8}$/.test(digits)) return '254' + digits.slice(1);
  if (/^254[17]\\d{8}$/.test(digits)) return digits;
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

async function sendOpenSms({ apiToken, senderId = 'OPENSMS', to, message, endpoint = DEFAULT_ENDPOINT, fetchImpl = fetch }) {
  if (!apiToken || String(apiToken).trim().length < 8) throw new Error('OpenSMS API token is not configured.');
  if (!senderId || !/^[A-Za-z0-9]{3,11}$/.test(String(senderId))) throw new Error('Configure the approved OpenSMS sender ID (maximum 11 alphanumeric characters).');
  const recipient = normalizeKenyanMobile(to);
  const text = String(message || '').trim();
  if (!text) throw new Error('SMS message cannot be empty.');
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ api_token: String(apiToken), recipient, sender_id: String(senderId), type: 'plain', message: text }),
    signal: AbortSignal.timeout(15000)
  });
  const raw = await response.text();
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error('OpenSMS returned an unreadable response.'); }
  if (!response.ok || String(data.status || '').toLowerCase() !== 'success') {
    throw new Error(String(data.message || data.error || 'OpenSMS rejected the SMS request.').slice(0, 300));
  }
  const details = data.data;
  const item = Array.isArray(details) ? details[0] : details;
  const providerReference = item && (item.uid || item.id || item.message_id || item.messageId);
  return {
    provider: 'opensms',
    providerReference: providerReference ? String(providerReference).slice(0, 200) : null,
    mobile: recipient,
    status: 'sent',
    smsParts: smsParts(text),
    response: data
  };
}

module.exports = { normalizeKenyanMobile, smsParts, sendOpenSms, DEFAULT_ENDPOINT };
