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
    if (sql.includes("SELECT 'rent_payment' AS source")) return { rows: [{ source:'rent_payment',id:'manual-1',mpesa_receipt:null,external_reference:'QABC123XYZ' }] };
    if (sql.includes('INSERT INTO admin_actions')) return { rows: [], rowCount: 1 };
    throw new Error('Unexpected SQL: ' + sql);
  }};
  const result = await processRentC2B(pool, { TransID: 'QABC123XYZ', BillRefNumber: 'RENT-ROOM1', TransAmount: 5000 });
  assert.equal(result.referenceCollision, true);
  assert.equal(calls.some(sql => sql.includes('INSERT INTO rent_payments')), false);
});


test('a Paybill rent callback rejects a receipt already recorded in the water ledger', async () => {
  const calls=[];
  const pool={query:async(sql,args)=>{
    calls.push(sql);
    if(sql.includes('SELECT * FROM rent_leases'))return {rows:[]};
    if(sql.includes("SELECT 'rent_payment' AS source"))return {rows:[{source:'water_transaction',id:'water-1',mpesa_receipt:'WATERREC001',external_reference:null}]};
    if(sql.includes('INSERT INTO admin_actions'))return {rows:[],rowCount:1};
    throw new Error('Unexpected SQL: '+sql);
  }};
  const result=await processRentC2B(pool,{TransID:'WATERREC001',BillRefNumber:'RENT-ROOM1',TransAmount:5000});
  assert.equal(result.referenceCollision,true);
  assert.equal(calls.some(sql=>sql.includes('INSERT INTO rent_payments')),false);
});

test('generic Mauriskade rent and combined receipts do not depend on revoked artwork', () => {
  const { makeReceiptPdf } = require('../rent');
  const rent = makeReceiptPdf([
    'RENT PAYMENT RECEIPT','Receipt: MKA-2026-000001','Tenant: Jane Tenant','Unit: A-01',
    'Rent amount received: KSh 1,500','Amount received: KSh 1,500','M-Pesa receipt: QWERTY123',
    'Payment date: 12/12/2026','Status: M-Pesa payment confirmed'
  ]);
  const combined = makeReceiptPdf([
    'COMBINED RENT & WATER PAYMENT RECEIPT','Receipt: MKA-2026-000002','Tenant: Jane Tenant','Unit: A-01',
    'Rent amount received: KSh 1,500','Water amount received: KSh 600','Amount received: KSh 2,100',
    'M-Pesa receipt: QWERTY456','Water token status: TOKEN_ISSUED','STS token: 12345678901234567890'
  ]);
  for (const pdf of [rent, combined]) {
    assert.ok(Buffer.isBuffer(pdf));
    assert.equal(pdf.subarray(0, 8).toString(), '%PDF-1.4');
    assert.match(pdf.toString('latin1'), /xref/);
  }
  const body = combined.toString('latin1');
  for (const field of ['COMBINED RENT & WATER RECEIPT','RENT AMOUNT RECEIVED','WATER AMOUNT RECEIVED','2,100','QWERTY456','12345678901234567890']) {
    assert.ok(body.includes(field), 'combined receipt should contain ' + field);
  }
  assert.equal(require('fs').existsSync(require('path').join(__dirname,'../assets/receipt-template.png')), false,
    'the revoked client receipt artwork must no longer be shipped');
});

test('combined M-Pesa callback amount mismatch holds both service ledgers for review and never issues water', async () => {
  const combined = { id:'combined-1',status:'pending',lease_id:'lease-1',rent_payment_id:'rent-1',water_transaction_id:'water-1',total_amount:2100 };
  const statements=[];let issueCalls=0;
  const client={query:async(sql,args)=>{statements.push(sql);if(sql.includes('SELECT * FROM combined_payments WHERE id=$1 FOR UPDATE'))return {rows:[combined]};if(sql.includes('SELECT 1 FROM rent_payments WHERE (mpesa_receipt'))return {rows:[],rowCount:0};return {rows:[],rowCount:1};},release(){}};
  const pool={query:async(sql)=>{if(sql.includes('SELECT * FROM combined_payments WHERE checkout_request_id=$1'))return {rows:[combined]};throw new Error('Unexpected pool query: '+sql);},connect:async()=>client};
  const {processRentStkCallback}=require('../rent');
  await processRentStkCallback(pool,'ws_CO_1',{ResultCode:0,CallbackMetadata:{Item:[{Name:'Amount',Value:2000},{Name:'MpesaReceiptNumber',Value:'QWERTY456'}]}},async()=>{issueCalls++;});
  assert.equal(issueCalls,0);
  assert.ok(statements.some(sql=>sql.includes("combined_payments SET status='review'")));
  assert.ok(statements.some(sql=>sql.includes("rent_payments SET status='review'")));
  assert.ok(statements.some(sql=>sql.includes("transactions SET status='NEEDS_REVIEW'")));
  assert.ok(statements.includes('COMMIT'));
});

test('duplicate combined M-Pesa callback is idempotent and does not issue a second water recharge', async () => {
  const combined = { id:'combined-2',status:'confirmed',lease_id:'lease-1',rent_payment_id:'rent-2',water_transaction_id:'water-2',total_amount:2100 };
  const statements=[];let issueCalls=0;
  const client={query:async(sql)=>{statements.push(sql);if(sql.includes('SELECT * FROM combined_payments WHERE id=$1 FOR UPDATE'))return {rows:[combined]};return {rows:[],rowCount:1};},release(){}};
  const pool={query:async(sql)=>sql.includes('SELECT * FROM combined_payments WHERE checkout_request_id=$1')?{rows:[combined]}:{rows:[],rowCount:0},connect:async()=>client};
  const {processRentStkCallback}=require('../rent');
  await processRentStkCallback(pool,'ws_CO_2',{ResultCode:0,CallbackMetadata:{Item:[{Name:'Amount',Value:2100},{Name:'MpesaReceiptNumber',Value:'QWERTY789'}]}},async()=>{issueCalls++;});
  assert.equal(issueCalls,0);
  assert.deepEqual(statements,['BEGIN','SELECT * FROM combined_payments WHERE id=$1 FOR UPDATE','COMMIT']);
});

test('rent-only STK callback sends a cross-ledger receipt collision to review without allocation', async () => {
  const statements=[];
  const payment={id:'rent-1',lease_id:'lease-1',amount:1500,method:'mpesa_stk',status:'pending',mpesa_receipt:null};
  const pool={query:async(sql,args)=>{
    statements.push(sql);
    if(sql.includes('SELECT * FROM combined_payments WHERE checkout_request_id=$1'))return {rows:[]};
    if(sql.includes('SELECT * FROM rent_payments WHERE checkout_request_id=$1'))return {rows:[payment]};
    if(sql.includes('SELECT 1 FROM rent_payments WHERE (mpesa_receipt'))return {rows:[{exists:1}],rowCount:1};
    if(sql.includes('UPDATE rent_payments SET status=\\'review\\''))return {rows:[],rowCount:1};
    if(sql.includes('INSERT INTO admin_actions'))return {rows:[],rowCount:1};
    throw new Error('Unexpected SQL: '+sql);
  }};
  const {processRentStkCallback}=require('../rent');
  const handled=await processRentStkCallback(pool,'rent-checkout-1',{ResultCode:0,CallbackMetadata:{Item:[{Name:'Amount',Value:1500},{Name:'MpesaReceiptNumber',Value:'DUPLICATE01'}]}},async()=>{throw new Error('rent-only callback must never issue water');});
  assert.equal(handled,true);
  assert.ok(statements.some(sql=>sql.includes("UPDATE rent_payments SET status='review'")));
  assert.equal(statements.some(sql=>sql.includes('INSERT INTO rent_allocations')),false);
});

test('finance staff can view combined rent-water reconciliation while managers cannot', () => {
  const {staffRouteAllowed}=require('../staff-permissions');
  assert.equal(staffRouteAllowed('finance','GET','/rent/combined-payments'),true);
  assert.equal(staffRouteAllowed('finance','GET','/rent/water-transactions/123e4567-e89b-12d3-a456-426614174000/receipt'),true);
  assert.equal(staffRouteAllowed('manager','GET','/rent/combined-payments'),false);
  assert.equal(staffRouteAllowed('manager','GET','/rent/water-transactions/123e4567-e89b-12d3-a456-426614174000/receipt'),false);
  assert.equal(staffRouteAllowed('caretaker','GET','/rent/combined-payments'),false);
  assert.equal(staffRouteAllowed('finance','POST','/rent/combined-payments/123e4567-e89b-42d3-a456-426614174000/reconcile'),true);
  assert.equal(staffRouteAllowed('manager','POST','/rent/combined-payments/123e4567-e89b-42d3-a456-426614174000/reconcile'),false);
});

test('tenant rent API does not infer rent access from a water meter alone', async () => {
  const routes={};const calls=[];
  const pool={query:async(sql)=>{calls.push(sql);return {rows:[]};}};
  const app={get:(path,...handlers)=>{routes['GET '+path]=handlers;},post:(path,...handlers)=>{routes['POST '+path]=handlers;},patch:(path,...handlers)=>{routes['PATCH '+path]=handlers;}};
  const {registerRentRoutes}=require('../rent');
  registerRentRoutes({app,pool,requireUser:(req,res,next)=>next(),requireReady:(req,res,next)=>next(),normPhone:()=>null,darajaPost:async()=>({}),payLimit:null,mpesaShortcode:'000000',callbackBaseUrl:'https://example.invalid',callbackSecret:'test'});
  const handlers=routes['GET /api/me/rent'];
  const req={user:{id:'water-user',meter_code:'MTR-1',rent_lease_id:null}};
  const res={body:null,statusCode:200,json(body){this.body=body;return this;},status(code){this.statusCode=code;return this;}};
  await handlers[2](req,res,()=>{});
  assert.equal(res.body.lease,null);
  assert.deepEqual(calls,[],'a water-only login must not query rent leases by meter');
});



test('combined rent-water checkout creates one STK request and two correctly split service ledger entries', async () => {
  const fs=require('node:fs'),path=require('node:path');const {PGlite}=require('@electric-sql/pglite');const db=new PGlite();
  try{
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated;');await db.exec(fs.readFileSync(path.join(__dirname,'../schema.sql'),'utf8'));
    const query=async(sql,args=[])=>{const r=await db.query(sql,args);return {...r,rowCount:r.rows.length||(r.affectedRows||0)};};const pool={query,connect:async()=>({query,release(){}})};
    await query("INSERT INTO meters(meter_code,tenant_name,flat,water_account_ref) VALUES('MTR-STK-1','Jane Tenant','A-01','WATER-A01')");
    const lease=(await query("INSERT INTO rent_leases(meter_code,tenant_name,unit_label,rent_account_ref,rent_amount,billing_frequency,start_date,due_day,status) VALUES('MTR-STK-1','Jane Tenant','A-01','RENT-A01',1500,'monthly','2026-12-01',1,'active') RETURNING id")).rows[0];
    const routes={};const app={get:(p,...h)=>routes['GET '+p]=h,post:(p,...h)=>routes['POST '+p]=h,patch:(p,...h)=>routes['PATCH '+p]=h};let stkCalls=[];
    const {registerRentRoutes}=require('../rent');
    registerRentRoutes({app,pool,requireUser:(req,res,next)=>next(),requireReady:(req,res,next)=>next(),normPhone:()=> '254712345678',darajaPost:async(path,body)=>{stkCalls.push({path,body});return {ResponseCode:'0',CheckoutRequestID:'ws_CO_SPLIT_1',MerchantRequestID:'merchant-1'};},payLimit:null,mpesaShortcode:'4328771',callbackBaseUrl:'https://api.mauriskade.co.ke',callbackSecret:'secret',lookupOwnedMeter:async()=>({meter_code:'MTR-STK-1'}),validWaterAmount:n=>Number.isInteger(n)&&n>=60&&n<=20000});
    const handlers=routes['POST /api/me/rent/pay-combined'];const req={body:{rentAmount:1500,waterAmount:600,phone:'0712345678'},user:{id:'tenant-1',rent_lease_id:lease.id,meter_code:'MTR-STK-1'}};const res={statusCode:200,body:null,status(n){this.statusCode=n;return this;},json(v){this.body=v;return this;}};
    await handlers[2](req,res,()=>{});
    assert.equal(res.statusCode,200);assert.equal(res.body.ok,true);assert.equal(stkCalls.length,1);assert.equal(stkCalls[0].body.Amount,2100);assert.equal(stkCalls[0].body.TransactionDesc,'Rent and water');
    const cp=(await query('SELECT * FROM combined_payments WHERE id=$1',[res.body.combinedPaymentId])).rows[0];
    const rp=(await query('SELECT * FROM rent_payments WHERE id=$1',[cp.rent_payment_id])).rows[0];
    const wt=(await query('SELECT * FROM transactions WHERE id=$1',[cp.water_transaction_id])).rows[0];
    assert.equal(cp.rent_amount,1500);assert.equal(cp.water_amount,600);assert.equal(cp.total_amount,2100);
    assert.equal(rp.amount,1500);assert.equal(wt.amount,600);assert.equal(rp.checkout_request_id,'ws_CO_SPLIT_1');assert.equal(wt.checkout_request_id,'ws_CO_SPLIT_1');
    assert.equal(rp.combined_payment_id,cp.id);assert.equal(wt.combined_payment_id,cp.id);
    const duplicateRes={statusCode:200,body:null,status(n){this.statusCode=n;return this;},json(v){this.body=v;return this;}};
    await handlers[2](req,duplicateRes,()=>{});
    assert.equal(duplicateRes.statusCode,429,'a second combined prompt must remain blocked while the first is unresolved');
    assert.equal(stkCalls.length,1,'the duplicate request must not call Daraja again');
  }finally{await db.close();}
});

test('successful combined callback posts rent once, records one shared receipt and starts one Hydro issuance', async () => {
  const fs=require('node:fs'),path=require('node:path');
  const {PGlite}=require('@electric-sql/pglite');
  const db=new PGlite();
  try{
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated;');
    await db.exec(fs.readFileSync(path.join(__dirname,'../schema.sql'),'utf8'));
    const query=async(sql,args=[])=>{const r=await db.query(sql,args);return {...r,rowCount:r.rows.length||(r.affectedRows||0)};};
    const pool={query,connect:async()=>({query,release(){}})};
    await query("INSERT INTO meters(meter_code,tenant_name,flat,water_account_ref) VALUES('MTR-COMBO-1','Jane Tenant','A-01','WATER-A01')");
    const lease=(await query("INSERT INTO rent_leases(meter_code,tenant_name,unit_label,rent_account_ref,rent_amount,billing_frequency,start_date,due_day,status) VALUES('MTR-COMBO-1','Jane Tenant','A-01','RENT-A01',1500,'monthly','2026-12-01',1,'active') RETURNING id")).rows[0];
    const combined=(await query("INSERT INTO combined_payments(lease_id,meter_code,phone,rent_amount,water_amount,total_amount) VALUES($1,'MTR-COMBO-1','254712345678',1500,600,2100) RETURNING id",[lease.id])).rows[0];
    const rent=(await query("INSERT INTO rent_payments(lease_id,rent_account_ref,payer_phone,amount,requested_amount,method,status,checkout_request_id,combined_payment_id) VALUES($1,'RENT-A01','254712345678',1500,1500,'mpesa_stk','pending',NULL,$2) RETURNING id",[lease.id,combined.id])).rows[0];
    const water=(await query("INSERT INTO transactions(meter_number,phone,amount,status,checkout_request_id,combined_payment_id) VALUES('MTR-COMBO-1','254712345678',600,'PENDING_PAYMENT',NULL,$1) RETURNING id",[combined.id])).rows[0];
    await query('UPDATE combined_payments SET rent_payment_id=$2,water_transaction_id=$3 WHERE id=$1',[combined.id,rent.id,water.id]);
    const issued=[];const {processRentStkCallback}=require('../rent');
    const callback={ResultCode:0,CallbackMetadata:{Item:[{Name:'Amount',Value:2100},{Name:'MpesaReceiptNumber',Value:'QCOMBO12345'},{Name:'PhoneNumber',Value:254712345678}]}};
    await processRentStkCallback(pool,'ws_CO_COMBO_1',callback,async id=>issued.push(id));
    const state=(await query(`SELECT cp.status,cp.paid_at,rp.status rent_status,rp.mpesa_receipt rent_mpesa_receipt,t.status water_status,t.mpesa_receipt water_mpesa_receipt,
      (SELECT count(*)::int FROM rent_receipts WHERE payment_id=rp.id) receipt_count,
      (SELECT COALESCE(sum(amount),0)::int FROM rent_allocations WHERE payment_id=rp.id AND reversed_at IS NULL) allocated
      FROM combined_payments cp JOIN rent_payments rp ON rp.id=cp.rent_payment_id JOIN transactions t ON t.id=cp.water_transaction_id WHERE cp.id=$1`,[combined.id])).rows[0];
    assert.equal(state.status,'confirmed');assert.ok(state.paid_at);assert.equal(state.rent_status,'allocated');
    assert.equal(state.water_status,'PAID');assert.equal(state.rent_mpesa_receipt,'QCOMBO12345');assert.equal(state.water_mpesa_receipt,'QCOMBO12345');
    assert.equal(state.receipt_count,1);assert.equal(state.allocated,1500);assert.deepEqual(issued,[water.id]);
    await processRentStkCallback(pool,'ws_CO_COMBO_1',callback,async id=>issued.push(id));
    assert.deepEqual(issued,[water.id],'a duplicate callback must not issue a second Hydro recharge');
    const count=(await query('SELECT count(*)::int n FROM rent_receipts WHERE payment_id=$1',[rent.id])).rows[0].n;
    assert.equal(count,1);
    const links=(await query('SELECT cp.checkout_request_id,rp.checkout_request_id rent_checkout,t.checkout_request_id water_checkout FROM combined_payments cp JOIN rent_payments rp ON rp.id=cp.rent_payment_id JOIN transactions t ON t.id=cp.water_transaction_id WHERE cp.id=$1',[combined.id])).rows[0];
    assert.deepEqual(links,{checkout_request_id:'ws_CO_COMBO_1',rent_checkout:'ws_CO_COMBO_1',water_checkout:'ws_CO_COMBO_1'});
  }finally{await db.close();}
});


test('late combined callback safely adopts an uncertain review row and confirms both ledgers once', async () => {
  const fs=require('node:fs'),path=require('node:path');const {PGlite}=require('@electric-sql/pglite');const db=new PGlite();
  try{
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated;');await db.exec(fs.readFileSync(path.join(__dirname,'../schema.sql'),'utf8'));
    const query=async(sql,args=[])=>{const r=await db.query(sql,args);return {...r,rowCount:r.rows.length||(r.affectedRows||0)};};const pool={query,connect:async()=>({query,release(){}})};
    await query("INSERT INTO meters(meter_code,tenant_name,flat,water_account_ref) VALUES('MTR-REC-1','Jane Tenant','A-01','WATER-A01')");
    const lease=(await query("INSERT INTO rent_leases(meter_code,tenant_name,unit_label,rent_account_ref,rent_amount,billing_frequency,start_date,due_day,status) VALUES('MTR-REC-1','Jane Tenant','A-01','RENT-REC1',1500,'monthly','2026-12-01',1,'active') RETURNING id")).rows[0];
    const cp=(await query("INSERT INTO combined_payments(lease_id,meter_code,phone,rent_amount,water_amount,total_amount,status,failure_reason) VALUES($1,'MTR-REC-1','254712345678',1500,600,2100,'review','STK request outcome uncertain; simulated timeout') RETURNING id",[lease.id])).rows[0];
    const rp=(await query("INSERT INTO rent_payments(lease_id,rent_account_ref,payer_phone,amount,requested_amount,method,status,notes,combined_payment_id) VALUES($1,'RENT-REC1','254712345678',1500,1500,'mpesa_stk','review','STK request outcome uncertain; simulated timeout',$2) RETURNING id",[lease.id,cp.id])).rows[0];
    const wt=(await query("INSERT INTO transactions(meter_number,phone,amount,status,result_desc,last_error,combined_payment_id) VALUES('MTR-REC-1','254712345678',600,'NEEDS_REVIEW','uncertain','uncertain',$1) RETURNING id",[cp.id])).rows[0];
    await query('UPDATE combined_payments SET rent_payment_id=$2,water_transaction_id=$3 WHERE id=$1',[cp.id,rp.id,wt.id]);
    const {processRentStkCallback}=require('../rent');let issueArgs=[];
    const callback={ResultCode:0,MerchantRequestID:'merchant-late',CallbackMetadata:{Item:[{Name:'Amount',Value:2100},{Name:'MpesaReceiptNumber',Value:'QLATECOMBO1'},{Name:'PhoneNumber',Value:254712345678}]}};
    await processRentStkCallback(pool,'ws_CO_LATE_COMBO',callback,async(...args)=>issueArgs.push(args));
    const state=(await query("SELECT cp.status,cp.checkout_request_id,rp.status rent_status,rp.checkout_request_id rent_checkout,t.status water_status,t.checkout_request_id water_checkout,(SELECT count(*)::int FROM rent_receipts WHERE payment_id=rp.id) receipt_count FROM combined_payments cp JOIN rent_payments rp ON rp.id=cp.rent_payment_id JOIN transactions t ON t.id=cp.water_transaction_id WHERE cp.id=$1",[cp.id])).rows[0];
    assert.equal(state.status,'confirmed');assert.equal(state.checkout_request_id,'ws_CO_LATE_COMBO');assert.equal(state.rent_status,'allocated');assert.equal(state.rent_checkout,'ws_CO_LATE_COMBO');assert.equal(state.water_status,'PAID');assert.equal(state.water_checkout,'ws_CO_LATE_COMBO');assert.equal(state.receipt_count,1);
    assert.deepEqual(issueArgs,[[wt.id,true]],'combined water token issuance must require Hydro ledger verification');
    await processRentStkCallback(pool,'ws_CO_LATE_COMBO',callback,async(...args)=>issueArgs.push(args));
    assert.equal(issueArgs.length,1,'duplicate callback must not issue another token');
  }finally{await db.close();}
});


test('rent-only STK review reconciliation requires the exact receipt and uses the payment tenancy', async () => {
  const fs=require('node:fs'),path=require('node:path');const {PGlite}=require('@electric-sql/pglite');const db=new PGlite();
  try{
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated;');await db.exec(fs.readFileSync(path.join(__dirname,'../schema.sql'),'utf8'));
    const query=async(sql,args=[])=>{const r=await db.query(sql,args);return {...r,rowCount:r.rows.length||(r.affectedRows||0)};};const pool={query,connect:async()=>({query,release(){}})};
    const lease=(await query("INSERT INTO rent_leases(tenant_name,unit_label,rent_account_ref,rent_amount,billing_frequency,start_date,due_day,status) VALUES('Jane Tenant','A-01','RENT-STK1',1500,'monthly','2026-12-01',1,'active') RETURNING id")).rows[0];
    const payment=(await query("INSERT INTO rent_payments(lease_id,rent_account_ref,payer_phone,amount,requested_amount,method,status,notes) VALUES($1,'RENT-STK1','254712345678',1500,1500,'mpesa_stk','review','STK request outcome uncertain') RETURNING id",[lease.id])).rows[0];
    const routes={};const app={get:(p,...h)=>routes['GET '+p]=h,post:(p,...h)=>routes['POST '+p]=h,patch:(p,...h)=>routes['PATCH '+p]=h};
    const {registerRentRoutes}=require('../rent');
    registerRentRoutes({app,pool,requireUser:(q,r,n)=>n(),requireReady:(q,r,n)=>n(),normPhone:()=>null,darajaPost:async()=>({}),payLimit:null,mpesaShortcode:'4328771',callbackBaseUrl:'https://api.mauriskade.co.ke',callbackSecret:'secret'});
    const handler=routes['POST /api/admin/rent/payments/:id/reconcile'][0];
    const invoke=async(body)=>{const res={statusCode:200,body:null,status(n){this.statusCode=n;return this;},json(v){this.body=v;return this;}};await handler({params:{id:payment.id},body,adminActor:{id:'finance-1',displayName:'Finance Officer',role:'finance',username:'finance',source:'staff_session'}},res);return res;};
    const incomplete=await invoke({rentAccountRef:'RENT-STK1',verificationNote:'Verified statement'});
    assert.equal(incomplete.statusCode,400,'uncertain STK rent cannot be confirmed without receipt and amount');
    const complete=await invoke({rentAccountRef:'RENT-STK1',verificationNote:'Verified against Safaricom statement',mpesaReceipt:'QRENTMAN123',verifiedAmount:1500});
    assert.equal(complete.statusCode,200);
    const state=(await query('SELECT status,mpesa_receipt,verified_by,verification_note FROM rent_payments WHERE id=$1',[payment.id])).rows[0];
    assert.equal(state.status,'allocated');assert.equal(state.mpesa_receipt,'QRENTMAN123');assert.equal(state.verified_by,'finance-1');
    assert.equal(state.verification_note,'Verified against Safaricom statement');
  }finally{await db.close();}
});

test('late rent-only callback adopts one exact uncertain request and refuses ambiguous matches', async () => {
  const fs=require('node:fs'),path=require('node:path');const {PGlite}=require('@electric-sql/pglite');const db=new PGlite();
  try{
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated;');await db.exec(fs.readFileSync(path.join(__dirname,'../schema.sql'),'utf8'));
    const query=async(sql,args=[])=>{const r=await db.query(sql,args);return {...r,rowCount:r.rows.length||(r.affectedRows||0)};};const pool={query,connect:async()=>({query,release(){}})};
    const lease=(await query("INSERT INTO rent_leases(tenant_name,unit_label,rent_account_ref,rent_amount,billing_frequency,start_date,due_day,status) VALUES('Jane Tenant','A-01','RENT-LATE1',1500,'monthly','2026-12-01',1,'active') RETURNING id")).rows[0];
    const p=(await query("INSERT INTO rent_payments(lease_id,rent_account_ref,payer_phone,amount,requested_amount,method,status,notes) VALUES($1,'RENT-LATE1','254712345678',1500,1500,'mpesa_stk','review','STK request outcome uncertain; simulated timeout') RETURNING id",[lease.id])).rows[0];
    const {processRentStkCallback}=require('../rent');
    const callback={ResultCode:0,MerchantRequestID:'merchant-late-rent',CallbackMetadata:{Item:[{Name:'Amount',Value:1500},{Name:'MpesaReceiptNumber',Value:'QLATERENT01'},{Name:'PhoneNumber',Value:254712345678}]}};
    await processRentStkCallback(pool,'ws_CO_LATE_RENT',callback,async()=>{});
    const state=(await query('SELECT status,checkout_request_id,mpesa_receipt FROM rent_payments WHERE id=$1',[p.id])).rows[0];
    assert.equal(state.status,'allocated');assert.equal(state.checkout_request_id,'ws_CO_LATE_RENT');assert.equal(state.mpesa_receipt,'QLATERENT01');
    const p2=(await query("INSERT INTO rent_payments(lease_id,rent_account_ref,payer_phone,amount,requested_amount,method,status,notes) VALUES($1,'RENT-LATE1','254712345678',1500,1500,'mpesa_stk','review','STK request outcome uncertain; duplicate simulation') RETURNING id",[lease.id])).rows[0];
    const p3=(await query("INSERT INTO rent_payments(lease_id,rent_account_ref,payer_phone,amount,requested_amount,method,status,notes) VALUES($1,'RENT-LATE1','254712345678',1500,1500,'mpesa_stk','review','STK request outcome uncertain; duplicate simulation') RETURNING id",[lease.id])).rows[0];
    await processRentStkCallback(pool,'ws_CO_AMBIGUOUS',callback,async()=>{});
    const untouched=(await query('SELECT checkout_request_id,status FROM rent_payments WHERE id=ANY($1::uuid[])',[[p2.id,p3.id]])).rows;
    assert.ok(untouched.every(x=>x.checkout_request_id===null&&x.status==='review'),'ambiguous exact matches must not be auto-adopted');
  }finally{await db.close();}
});

test('admin reconciliation registers auto-load on rent dashboard and remain visible in source', () => {
  const fs=require('node:fs');const html=fs.readFileSync(require('node:path').join(__dirname,'../admin.html'),'utf8');
  assert.match(html,/Combined rent \+ water payments/);
  assert.match(html,/async function loadCombinedPaymentRegister/);
  assert.match(html,/loadPaymentReceiptRegister\(\),loadCombinedPaymentRegister\(\)/);
  assert.match(html,/Combined-payment reconciliation could not load/);
});

test('all STK water issuance paths require a matching Hydro recharge record', () => {
  const fs=require('node:fs');const source=fs.readFileSync(require('node:path').join(__dirname,'../server.js'),'utf8');
  assert.match(source,/await issueToken\(claim\.rows\[0\]\.id, true\)/);
  assert.match(source,/for \(const r of stuckPaid\.rows\) await issueToken\(r\.id, true\)/);
  assert.match(source,/for \(const r of due\.rows\) await issueToken\(r\.id, true\)/);
  assert.match(source,/if \(c\.rows\[0\]\) await issueToken\(r\.id, true\)/);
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
