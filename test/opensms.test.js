'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeKenyanMobile, smsParts, sendOpenSms, DEFAULT_ENDPOINT } = require('../opensms');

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

test('sends through OpenSMS HTTP API using documented JSON body', async () => {
  let request;
  const result = await sendOpenSms({
    apiToken: 'test-api-token-123456',
    senderId: 'OPENSMS',
    to: '0712345678',
    message: 'Your rent is due',
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { ok: true, text: async () => JSON.stringify({ status: 'success', data: [{ uid: 'sms-123' }] }) };
    }
  });
  assert.equal(request.url, DEFAULT_ENDPOINT);
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.headers.accept, 'application/json');
  const body = JSON.parse(request.options.body);
  assert.equal(body.api_token, 'test-api-token-123456');
  assert.equal(body.recipient, '254712345678');
  assert.equal(body.sender_id, 'OPENSMS');
  assert.equal(body.type, 'plain');
  assert.equal(body.message, 'Your rent is due');
  assert.equal(result.providerReference, 'sms-123');
  assert.equal(result.smsParts, 1);
});

test('rejects unsuccessful OpenSMS responses', async () => {
  await assert.rejects(sendOpenSms({
    apiToken: 'test-api-token-123456', senderId: 'OPENSMS', to: '0712345678', message: 'Test',
    fetchImpl: async () => ({ ok: true, text: async () => JSON.stringify({ status: 'error', message: 'Insufficient balance' }) })
  }), /Insufficient balance/);
});
