'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const schema = fs.readFileSync(path.join(root, 'schema.sql'), 'utf8');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const rent = fs.readFileSync(path.join(root, 'rent.js'), 'utf8');

test('payment references are durable and uniquely indexed on all STK ledgers', () => {
  for (const table of ['transactions', 'rent_payments', 'combined_payments']) {
    assert.match(schema, new RegExp(`ALTER TABLE public\\.${table} ADD COLUMN IF NOT EXISTS payment_reference text`));
    assert.match(schema, new RegExp(`${table}_payment_reference_uidx ON public\\.${table}\\(payment_reference\\)`));
  }
});

test('water STK persists a unique reference before calling Daraja and sends it as AccountReference', () => {
  assert.match(server, /const paymentReference = `W\$\{crypto\.randomBytes\(5\)\.toString\('hex'\)\.toUpperCase\(\)\}`/);
  assert.match(server, /INSERT INTO transactions \(meter_number, phone, amount, payment_reference\)/);
  assert.match(server, /AccountReference: String\(paymentReference\)\.slice\(0, 12\)/);
  assert.match(server, /stk = await stkPush\(\{ amount, phone, meter, paymentReference \}\)/);
});

test('rent-only and combined STK references are stored on their payment rows before Daraja is called', () => {
  assert.match(rent, /INSERT INTO rent_payments\([^)]*payment_reference\)/);
  assert.match(rent, /AccountReference:paymentReference,TransactionDesc:'House rent'/);
  assert.match(rent, /INSERT INTO combined_payments\([^)]*payment_reference\)/);
  assert.match(rent, /INSERT INTO rent_payments\([^)]*combined_payment_id,payment_reference\)/);
  assert.match(rent, /INSERT INTO transactions\([^)]*combined_payment_id,payment_reference\)/);
  assert.match(rent, /AccountReference:paymentReference,TransactionDesc:'Rent and water'/);
});

test('uncertain STK responses expose the saved reference so tenants can quote it without retrying', () => {
  assert.match(server, /paymentReference: unconfirmed \? paymentReference : undefined/);
  assert.match(rent, /status:'review',paymentReference,message:/);
});


test('tenant receipt reports are linked to a tenancy-owned payment reference and do not self-confirm', () => {
  assert.match(schema, /ALTER TABLE public\.rent_payment_reports ADD COLUMN IF NOT EXISTS payment_reference text/);
  assert.match(schema, /rent_payment_reports_lease_reference_uidx ON public\.rent_payment_reports\(lease_id,payment_reference\)/);
  assert.match(rent, /SELECT 1 FROM rent_payments WHERE lease_id=\$1 AND payment_reference=\$2 UNION ALL SELECT 1 FROM combined_payments WHERE lease_id=\$1 AND payment_reference=\$2/);
  assert.match(rent, /this submission alone does not confirm payment/);
  assert.match(rent, /Automatically matched to verified STK callback/);
});

test('tenant portal displays durable references and asks for receipt plus payment reference on missing-payment reports', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(html, /Payment reference/);
  assert.match(html, /id=\"rentMissingReference\"/);
  assert.match(html, /Submit receipt for verification/);
  assert.match(html, /paymentReference:\$\('#rentMissingReference'\)\.value/);
});


test('late receipt enrichment for an STK-query-confirmed combined payment also resolves the tenant receipt report', () => {
  assert.match(rent, /Automatically matched to verified late STK callback/);
  assert.ok(rent.indexOf('queryConfirmedAwaitingReceipt') < rent.indexOf('Automatically matched to verified late STK callback'));
});
