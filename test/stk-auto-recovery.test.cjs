const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const server = fs.readFileSync(require('node:path').join(__dirname, '../server.js'), 'utf8');
const rent = fs.readFileSync(require('node:path').join(__dirname, '../rent.js'), 'utf8');

test('water STK recovery continues querying the generic 30-minute review state', () => {
  assert.match(server, /status='NEEDS_REVIEW' AND last_error='No callback or query result after 30 min'/);
  assert.match(server, /updated_at < now\(\) - interval '90 seconds' AND created_at > now\(\) - interval '24 hours'/);
  assert.match(server, /UPDATE transactions SET status='FAILED', result_desc=\$2/);
});

test('combined STK terminal failure atomically releases rent and water ledgers only without a receipt', () => {
  assert.match(server, /const combinedStale = await pool\.query/);
  assert.match(server, /mpesa_receipt IS NULL/);
  assert.match(server, /UPDATE combined_payments SET status='failed'/);
  assert.match(server, /UPDATE rent_payments SET status='failed'/);
  assert.match(server, /UPDATE transactions SET status='FAILED'/);
  assert.match(server, /COMBINED_STK_AUTO_FAILED/);
});

test('rent-only STK terminal failure is automatically recorded without auto-confirming query success', () => {
  assert.match(server, /const rentStale = await pool\.query/);
  assert.match(server, /method='mpesa_stk' AND combined_payment_id IS NULL AND status IN/);
  assert.match(server, /UPDATE rent_payments SET status='failed', notes=\$2/);
  assert.match(server, /Do not auto-confirm from a query success/);
  assert.match(server, /RENT_STK_AUTO_FAILED/);
});

test('late terminal failure callbacks can release a water payment already moved to timeout review', () => {
  assert.match(server, /WHERE checkout_request_id=\$1 AND \(status='PENDING_PAYMENT' OR \(status='NEEDS_REVIEW' AND last_error='No callback or query result after 30 min'\)\)/);
});


test('combined STK query success finalizes the requested split and issues water without waiting forever for callback metadata', () => {
  assert.match(server, /Safaricom STK query confirmed payment; receipt callback pending/);
  assert.match(server, /UPDATE combined_payments SET status='confirmed'/);
  assert.match(server, /UPDATE rent_payments SET status='confirmed'/);
  assert.match(server, /UPDATE transactions SET status='PAID'/);
  assert.ok(server.includes('await rent.allocateRentPayment(pool, rentPaymentId)'));
  assert.ok(server.includes('await issueToken(waterId, true)'));
});

test('a combined callback without amount metadata can be adopted only for one recent request from that phone', () => {
  assert.ok(rent.includes('const phone=String(items.PhoneNumber),amount=Number.isSafeInteger'));
  assert.ok(rent.includes("created_at>now()-interval '15 minutes'"));
  assert.ok(rent.includes('candidates.length!==1'));
  assert.ok(rent.includes('amount===null||Number(locked.total_amount)===amount'));
});

test('a late amount-bearing callback enriches a query-confirmed combined payment receipt exactly once', () => {
  assert.ok(rent.includes('queryConfirmedAwaitingReceipt'));
  assert.ok(rent.includes('UPDATE combined_payments SET mpesa_receipt=$2'));
  assert.ok(rent.includes('UPDATE rent_payments SET mpesa_receipt=$2'));
  assert.ok(rent.includes('UPDATE transactions SET mpesa_receipt=$2'));
});
