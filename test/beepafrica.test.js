'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeKenyanMobile, smsParts, sendBeepAfricaSms } = require('../beepafrica');

test('normalizes Kenyan mobile numbers to international format', () => {
  assert.equal(normalizeKenyanMobile('0712 345 678'), '254712345678');
  assert.equal(normalizeKenyanMobile('+254 112 345 678'), '254112345678');
  assert.throws(() => normalizeKenyanMobile('12345'), /valid Kenyan mobile/);
});

test('counts SMS segments for GSM and Unicode content', () => {
  assert.equal(smsParts('Rent due'), 1);
  assert.equal(smsParts('a'.repeat(161)), 2);
  assert.equal(smsParts('😀'.repeat(71)), 2);
});

test('sends through Beep Africa using API key header and form parameters', async () => {
  let request;
  const result = await sendBeepAfricaSms({
    apiKey: 'test-api-key-123456',
    senderId: 'MAURISKADE',
    to: '0712345678',
    message: 'Your rent is due',
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { ok: true, text: async () => JSON.stringify({ status: 'success', statusCode: '200', transactionId: 'tx-123' }) };
    }
  });
  assert.equal(request.url, 'https://sms.beepafrica.com/SMSApi/send');
  assert.equal(request.options.headers.apikey, 'test-api-key-123456');
  const body = new URLSearchParams(request.options.body);
  assert.equal(body.get('mobile'), '254712345678');
  assert.equal(body.get('senderid'), 'MAURISKADE');
  assert.equal(result.providerReference, 'tx-123');
  assert.equal(result.smsParts, 1);
});

test('rejects unsuccessful provider responses', async () => {
  await assert.rejects(sendBeepAfricaSms({
    apiKey: 'test-api-key-123456', senderId: 'TEST', to: '0712345678', message: 'Test',
    fetchImpl: async () => ({ ok: true, text: async () => JSON.stringify({ status: 'error', reason: 'Insufficient credits' }) })
  }), /Insufficient credits/);
});
