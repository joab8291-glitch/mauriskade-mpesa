'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validDate, validRentReference, addMonths, dueDate, generateCharges, allocateRentPayment, makeReceiptPdf, processRentC2B, registerRentRoutes } = require('../rent');

test('date validation rejects impossible calendar dates', () => {
  assert.equal(validDate('2026-02-28'), true);
  assert.equal(validDate('2026-02-29'), false);
  assert.equal(validDate('2026-13-01'), false);
  assert.equal(validDate('not-a-date'), false);
});

test('rent references use the uppercase RENT prefix and fit the Daraja limit', () => {
  assert.equal(validRentReference('RENT-ROOM1'), true);
  assert.equal(validRentReference('rent-room1'), false);
  assert.equal(validRentReference('RENT-TOO-LONG'), false);
});

test('billing dates clamp month ends without rolling into the next month', () => {
  assert.equal(addMonths('2027-01-31', 1).toISOString().slice(0, 10), '2027-02-28');
  assert.equal(dueDate('2027-02-01', 31), '2027-02-28');
});

test('a partial final rental period is prorated and a rerun cannot duplicate the charge', async () => {
  const inserts = [];
  let duplicate = false;
  const pool = { query: async (sql, args) => {
    if (sql.includes('SELECT * FROM rent_leases')) return { rows: [{ id: 'lease-1', status: 'active', billing_frequency: 'monthly', start_date: '2026-11-01', end_date: '2026-11-15', rent_amount: 30000, due_day: 1 }] };
    if (sql.startsWith('INSERT INTO rent_charges')) { inserts.push(args); return { rowCount: duplicate ? 0 : 1, rows: [] }; }
    if (sql.includes('SELECT id FROM rent_payments')) return { rows: [] };
    throw new Error('Unexpected SQL: ' + sql);
  }};
  assert.equal(await generateCharges(pool, 'lease-1'), 1);
  assert.equal(inserts[0][4], 15000); // 15 of 30 occupied days
  duplicate = true;
  assert.equal(await generateCharges(pool, 'lease-1'), 0);
  assert.equal(inserts.length, 2);
});

test('payment allocation uses the configured oldest-due-first policy', async () => {
  const statements = [], allocations = [];
  const client = { query: async (sql, args) => {
    statements.push(sql);
    if (sql.includes('SELECT * FROM rent_payments')) return { rows: [{ id: 'pay-1', lease_id: 'lease-1', amount: 1500, status: 'confirmed' }] };
    if (sql.includes('SELECT COALESCE(sum(amount)')) return { rows: [{ n: 0 }] };
    if (sql.includes('SELECT allocation_rule')) return { rows: [{ allocation_rule: 'oldest_due_first' }] };
    if (sql.includes('SELECT c.id,c.amount')) return { rows: [{ id: 'charge-old', balance: 1000 }, { id: 'charge-new', balance: 1000 }] };
    if (sql.startsWith('INSERT INTO rent_allocations')) { allocations.push(args); return { rowCount: 1, rows: [] }; }
    return { rowCount: 1, rows: [] };
  }, release() {} };
  await allocateRentPayment({ connect: async () => client }, 'pay-1');
  const chargeQuery = statements.find(x => x.includes('SELECT c.id,c.amount'));
  assert.match(chargeQuery, /ORDER BY c\.due_date ASC,c\.period_start ASC/);
  assert.deepEqual(allocations, [['pay-1', 'charge-old', 1000], ['pay-1', 'charge-new', 500]]);
});

test('receipt generator produces a PDF buffer', () => {
  const pdf = makeReceiptPdf(['RENT PAYMENT RECEIPT', 'Receipt: MR-TEST-001', 'Amount received: KSh 1,500', 'Allocated to 2026-11-01 – 2026-11-30: KSh 1,000']);
  assert.ok(Buffer.isBuffer(pdf));
  assert.equal(pdf.subarray(0, 8).toString(), '%PDF-1.4');
  assert.match(pdf.toString('latin1'), /xref/);
});


test('a Paybill transaction code already used as a manual reference is held for review, not double-posted', async () => {
  const calls = [];
  const pool = { query: async (sql, args) => {
    calls.push(sql);
    if (sql.includes('SELECT * FROM rent_leases')) return { rows: [] };
    if (sql.includes('SELECT id,mpesa_receipt,external_reference')) return { rows: [{ id: 'manual-1', mpesa_receipt: null, external_reference: 'QABC123XYZ' }] };
    if (sql.includes('INSERT INTO admin_actions')) return { rows: [], rowCount: 1 };
    throw new Error('Unexpected SQL: ' + sql);
  }};
  const result = await processRentC2B(pool, { TransID: 'QABC123XYZ', BillRefNumber: 'RENT-ROOM1', TransAmount: 5000 });
  assert.equal(result.referenceCollision, true);
  assert.equal(calls.some(sql => sql.includes('INSERT INTO rent_payments')), false);
});


test('official Mauriskade receipt matches the uploaded receipt fields and spells the amount', () => {
 const {makeOfficialRentReceiptPdf,amountInWords}=require('../rent');
 assert.equal(amountInWords(1500),'One Thousand Five Hundred Kenya Shillings Only');
 const pdf=makeOfficialRentReceiptPdf({receiptNumber:'MKA-2026-000001',tenantName:'Jane Tenant',unitLabel:'A-01',amount:1500,monthlyRent:1500,paymentMethod:'mpesa_stk',paymentCode:'QWERTY123',paymentReference:'RENT-A01',rentalPeriod:'2026-11-01 to 2026-11-30',paidAt:'2026-11-28T10:00:00Z',balanceDue:0});
 assert.ok(Buffer.isBuffer(pdf));
 assert.equal(pdf.subarray(0,8).toString(),'%PDF-1.4');
 const body=pdf.toString('latin1');
 assert.ok(body.includes('/MediaBox [0 0 432 288]'),'receipt should use the uploaded landscape template dimensions');
 const hasTemplate=require('fs').existsSync(require('path').join(__dirname,'../assets/receipt-template.png'));
 if(hasTemplate){
  assert.ok(body.includes('/XObject << /Template 7 0 R >>'),'receipt should embed the uploaded form artwork');
  assert.ok(body.includes('/Subtype /Image'),'receipt background should be an image XObject');
  for(const field of ['MKA-2026-000001','Jane Tenant','A-01','QWERTY123','RENT-A01','One Thousand Five Hundred Kenya Shillings Only'])assert.ok(body.includes(field),'missing stamped receipt value '+field);
 }else{
  for(const field of ['MAURISKADE APARTMENTS','PAYMENT RECEIPT','Received from:','House No.','Monthly Rent','Water bill/deposit','Rent deposit','Garbage fees','Security fees','Others','Total amount received in words:','One Thousand Five Hundred Kenya Shillings Only','Payment method:','Rental period:','Balance due','Landlord/Agent signature:','cash payments not accepted'])assert.ok(body.includes(field),'missing receipt field '+field);
 }
});


test('rent-only tenant identity and account reference cannot be edited without credential rotation', async () => {
  for (const change of [{ tenantName: 'Incoming Tenant' }, { rentAccountRef: 'RENT-NEW1' }]) {
    const statements = [];
    const old = {
      id: 'lease-1', meter_code: null, tenant_name: 'Existing Tenant', unit_label: 'A1',
      rent_account_ref: 'RENT-OLD1', rent_amount: 5000, billing_frequency: 'monthly',
      due_day: 1, status: 'active', end_date: null, security_deposit: 0,
      tenant_email: null, tenant_phone: null, start_date: '2026-01-01', notice_date: null,
      notice_end_date: null, agreement_terms: null
    };
    const client = {
      query: async sql => {
        statements.push(sql);
        if (sql.includes('SELECT * FROM rent_leases WHERE id=$1 FOR UPDATE')) return { rows: [old], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      },
      release() {}
    };
    const pool = { connect: async () => client, query: async () => ({ rows: [], rowCount: 0 }) };
    const routes = {};
    const app = {
      get: (path, ...handlers) => { routes['GET ' + path] = handlers; },
      post: (path, ...handlers) => { routes['POST ' + path] = handlers; },
      patch: (path, ...handlers) => { routes['PATCH ' + path] = handlers; }
    };
    registerRentRoutes({
      app, pool, requireUser: (_req, _res, next) => next(),
      requireReady: (_req, _res, next) => next(), normPhone: () => null,
      darajaPost: async () => ({}), payLimit: null, mpesaShortcode: '000000',
      callbackBaseUrl: 'https://example.invalid', callbackSecret: 'test'
    });
    const handlers = routes['PATCH /api/admin/rent/leases/:id'];
    assert.ok(handlers, 'rent tenancy editor route should be registered');
    const req = {
      params: { id: old.id },
      body: {
        tenantName: change.tenantName || old.tenant_name,
        unitLabel: old.unit_label,
        rentAccountRef: change.rentAccountRef || old.rent_account_ref,
        rentAmount: old.rent_amount, billingFrequency: old.billing_frequency,
        dueDay: old.due_day, status: old.status, securityDeposit: 0
      },
      adminActor: { id: 'owner', username: 'owner', displayName: 'Owner', role: 'owner', source: 'legacy_key' }
    };
    const res = {
      statusCode: 200, body: null,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; }
    };
    await handlers[0](req, res, () => {});
    assert.equal(res.statusCode, 409);
    assert.match(res.body.message, /new tenancy\/transfer/i);
    assert.ok(statements.includes('ROLLBACK'));
    assert.equal(statements.some(sql => /UPDATE users|UPDATE rent_leases/.test(sql)), false,
      'the previous tenant login and tenancy must remain unchanged');
  }
});


test('manual payment retry rejects a reused reference when the original payment was reversed', async () => {
  const calls = [];
  const lease = { id: 'lease-1', rent_account_ref: 'RENT-TEST1', meter_code: null };
  const prior = { id: 'payment-old', lease_id: lease.id, amount: 1500, status: 'reversed' };
  const pool = {
    query: async (sql) => {
      calls.push(sql);
      if (sql.includes('SELECT * FROM rent_leases WHERE id=$1')) return { rows: [lease], rowCount: 1 };
      if (sql.includes('SELECT id,lease_id,amount,status FROM rent_payments')) return { rows: [prior], rowCount: 1 };
      throw new Error('Unexpected SQL: ' + sql);
    }
  };
  const routes = {};
  const app = {
    get: (path, ...handlers) => { routes['GET ' + path] = handlers; },
    post: (path, ...handlers) => { routes['POST ' + path] = handlers; },
    patch: (path, ...handlers) => { routes['PATCH ' + path] = handlers; }
  };
  registerRentRoutes({
    app, pool, requireUser: (_req, _res, next) => next(),
    requireReady: (_req, _res, next) => next(), normPhone: () => null,
    darajaPost: async () => ({}), payLimit: null, mpesaShortcode: '000000',
    callbackBaseUrl: 'https://example.invalid', callbackSecret: 'test'
  });
  const handlers = routes['POST /api/admin/rent/payments/manual'];
  assert.ok(handlers, 'manual rent payment route should be registered');
  const req = {
    body: { leaseId: lease.id, amount: 1500, reference: 'CASH-REUSED-001', note: 'Verified cash receipt against the office cashbook', paymentDate: new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10) },
    adminActor: { id: 'finance-1', username: 'finance-1', displayName: 'Finance', role: 'finance', source: 'staff_session' }
  };
  const res = {
    statusCode: 200, body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
  await handlers[0](req, res, () => {});
  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /already been used/i);
  assert.equal(calls.some(sql => sql.includes('INSERT INTO rent_payments')), false,
    'a reversed payment reference must not be treated as a successful retry');
});


test('rent-only tenancy cannot be reactivated over an occupied property unit', async () => {
  const statements = [];
  const old = {
    id: 'lease-returning', meter_code: null, property_unit_id: 'unit-1',
    tenant_name: 'Returning Tenant', unit_label: 'A1', rent_account_ref: 'RENT-RETURN1',
    rent_amount: 5000, billing_frequency: 'monthly', due_day: 1, status: 'suspended',
    end_date: null, security_deposit: 0, tenant_email: null, tenant_phone: null,
    start_date: '2026-01-01', notice_date: null, notice_end_date: null, agreement_terms: null
  };
  const client = {
    query: async (sql) => {
      statements.push(sql);
      if (sql.includes('SELECT * FROM rent_leases WHERE id=$1 FOR UPDATE')) return { rows: [old], rowCount: 1 };
      if (sql.includes('SELECT notice_period_months FROM rent_settings')) return { rows: [{ notice_period_months: 1 }], rowCount: 1 };
      if (sql.includes('WHERE property_unit_id=$2 AND status=\'active\'')) return { rows: [{ id: 'lease-current' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
    release() {}
  };
  const pool = { connect: async () => client, query: async () => ({ rows: [], rowCount: 0 }) };
  const routes = {};
  const app = {
    get: (path, ...handlers) => { routes['GET ' + path] = handlers; },
    post: (path, ...handlers) => { routes['POST ' + path] = handlers; },
    patch: (path, ...handlers) => { routes['PATCH ' + path] = handlers; }
  };
  registerRentRoutes({
    app, pool, requireUser: (_req, _res, next) => next(),
    requireReady: (_req, _res, next) => next(), normPhone: () => null,
    darajaPost: async () => ({}), payLimit: null, mpesaShortcode: '000000',
    callbackBaseUrl: 'https://example.invalid', callbackSecret: 'test'
  });
  const handlers = routes['PATCH /api/admin/rent/leases/:id'];
  const req = {
    params: { id: old.id },
    body: {
      tenantName: old.tenant_name, unitLabel: old.unit_label, rentAccountRef: old.rent_account_ref,
      rentAmount: old.rent_amount, billingFrequency: old.billing_frequency,
      dueDay: old.due_day, status: 'active', securityDeposit: 0
    },
    adminActor: { id: 'owner', username: 'owner', displayName: 'Owner', role: 'owner', source: 'legacy_key' }
  };
  const res = {
    statusCode: 200, body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
  await handlers[0](req, res, () => {});
  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /property unit.*active tenancy/i);
  assert.ok(statements.includes('ROLLBACK'));
  assert.equal(statements.some(sql => /UPDATE users|UPDATE rent_leases/.test(sql)), false);
});
