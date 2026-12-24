const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
process.env.NATIONAL_ID_ENCRYPTION_KEY=process.env.NATIONAL_ID_ENCRYPTION_KEY||Buffer.alloc(32,7).toString('base64');
const { decryptNationalId, encryptNationalId } = require('../data-protection');
const { run:runDataRetention } = require('../scripts/run-data-retention');
const { PGlite } = require('@electric-sql/pglite');
const { registerRentWorkflowRoutes, runRentAutomation, parseCsv, csvDate } = require('../rent-workflows');
const { createReceipt, generateCharges, registerRentRoutes } = require('../rent');
const { staffRouteAllowed } = require('../staff-permissions');
const { getAdminSummaryMetrics } = require('../dashboard-summary');

const schema = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
const today = () => new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10);
const addCalendarMonth = value => { const d=new Date(value+'T00:00:00Z'),day=d.getUTCDate();d.setUTCDate(1);d.setUTCMonth(d.getUTCMonth()+1);d.setUTCDate(Math.min(day,new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,0)).getUTCDate()));return d.toISOString().slice(0,10); };

async function fixture(env = {}) {
  const db = new PGlite();
  const query = async (sql, args = []) => {
    const r = await db.query(sql, args);
    return { ...r, rowCount: r.rows.length ? r.rows.length : (r.affectedRows ?? 0) };
  };
  const pool = { query, connect: async () => ({ query, release() {} }) };
  await db.exec('CREATE ROLE anon; CREATE ROLE authenticated;');
  await db.exec(schema);
  const routes = {};
  const app = {
    get: (p, ...h) => routes['GET ' + p] = h,
    post: (p, ...h) => routes['POST ' + p] = h,
    patch: (p, ...h) => routes['PATCH ' + p] = h,
  };
  registerRentWorkflowRoutes({ app, pool, env });
  const registerCoreRentRoutes=()=>registerRentRoutes({app,pool,requireUser:(_req,_res,next)=>next(),requireReady:(_req,_res,next)=>next(),normPhone:()=>null,darajaPost:async()=>({}),payLimit:null,mpesaShortcode:'000000',callbackBaseUrl:'https://example.invalid',callbackSecret:'test'});
  async function call(method, url, body = {}, role = 'manager', id = 'manager-1', headers = {}, assignedPropertyIds = [], user = null) {
    const [pathname, search=''] = url.split('?');
    const query = Object.fromEntries(new URLSearchParams(search));
    const found = Object.entries(routes).find(([key]) => {
      const [m, pattern] = key.split(' ');
      const re = new RegExp('^' + pattern.split('/').map(x => x.startsWith(':') ? '[^/]+' : x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('/') + '$');
      return m === method && re.test(pathname);
    });
    assert.ok(found, `Route not registered: ${method} ${url}`);
    const pattern = found[0].split(' ')[1], actual = pathname.split('/'), params = {};
    pattern.split('/').forEach((part, i) => { if (part.startsWith(':')) params[part.slice(1)] = actual[i]; });
    const req = { body, params, query, user, adminActor: { id, username: id, displayName: id, role, source: 'staff_session', assignedPropertyIds }, get: name => headers[String(name).toLowerCase()] || '' };
    const res = {
      statusCode: 200, body: null, headers: {},
      status(n) { this.statusCode = n; return this; },
      json(v) { this.body = v; return this; },
      send(v) { this.body = v; return this; },
      setHeader(k, v) { this.headers[k] = v; },
    };
    let i = 0;
    const next = async () => { const handler = found[1][i++]; if (handler) await handler(req, res, next); };
    await next();
    return res;
  }
  async function lease({ meter = 'TEST-1', tenant = 'Test Tenant', unit = 'A1', ref = 'RENT-TEST1', rent = 5000, deposit = 0, start = today() } = {}) {
    await query('INSERT INTO meters(meter_code,tenant_name,flat,phone) VALUES($1,$2,$3,$4) ON CONFLICT(meter_code) DO NOTHING', [meter, tenant, unit, '254700000001']);
    return (await query(`INSERT INTO rent_leases(meter_code,tenant_name,unit_label,rent_account_ref,rent_amount,billing_frequency,start_date,due_day,security_deposit)
      VALUES($1,$2,$3,$4,$5,'monthly',$6::date,1,$7) RETURNING *`, [meter, tenant, unit, ref, rent, start, deposit])).rows[0];
  }
  return { db, pool, query, call, lease, registerCoreRentRoutes, close: () => db.close() };
}

test('data-protection database migration is safe to apply after the current schema',async()=>{
 const f=await fixture();try{const migration=fs.readFileSync(path.join(__dirname,'..','migrations','20261222_data_protection_controls.sql'),'utf8');await f.db.exec(migration);const policies=(await f.query('SELECT count(*)::int n FROM privacy_retention_policies',[])).rows[0].n;assert.equal(policies,4);const columns=(await f.query("SELECT count(*)::int n FROM information_schema.columns WHERE table_schema='public' AND table_name='admin_staff' AND column_name='totp_enabled'",[])).rows[0].n;assert.equal(columns,1);}finally{await f.close();}
});

test('CSV statement parser handles quoted fields and rejects malformed dates', () => {
  const rows = parseCsv('date,amount,reference,description\n2026-11-28,1500,ABC-1,"Rent, unit A1"\n2026-11-29,2500,ABC-2,"Quoted ""receipt"""');
  assert.equal(rows.length, 3);
  assert.equal(rows[1][3], 'Rent, unit A1');
  assert.equal(rows[2][3], 'Quoted "receipt"');
  assert.equal(csvDate('28/11/2026'), '2026-11-28');
  assert.equal(csvDate('2026-02-31'), null);
  assert.throws(() => parseCsv('a,b\n"unclosed,1'), /unclosed/);
});

test('tenant data export and privacy requests are authenticated, tracked and reviewed by owner', async()=>{
 const f=await fixture();
 try{
  f.registerCoreRentRoutes();
  const l=await f.lease();
  await f.query('UPDATE rent_leases SET national_id_ciphertext=$2 WHERE id=$1',[l.id,encryptNationalId('87654321')]);
  const user=(await f.query("INSERT INTO users(meter_code,rent_lease_id,username,password_hash) VALUES($1,$2,'tenant.privacy','scrypt$test$hash') RETURNING id",[l.meter_code,l.id])).rows[0];
  const tenant={id:user.id,rent_lease_id:l.id};
  let r=await f.call('POST','/api/me/privacy-requests',{requestType:'export',details:'Please provide a copy of my rent and tenancy data.'},'manager','manager-1',{},[],tenant);
  assert.equal(r.statusCode,201);const requestId=r.body.request.id;
  r=await f.call('GET','/api/me/privacy-export',{},'manager','manager-1',{},[],tenant);
  assert.equal(r.statusCode,200);assert.equal(r.body.data.profile.id,l.id);assert.equal(r.body.data.profile.national_id,'87654321');assert.equal(JSON.stringify(r.body).includes('national_id_ciphertext'),false);
  r=await f.call('GET','/api/admin/rent/privacy-requests',{},'manager','manager-1');assert.equal(r.statusCode,403);
  r=await f.call('POST',`/api/admin/rent/privacy-requests/${requestId}/decision`,{status:'approved',note:'Identity matched to the tenant account records.'},'owner','owner-1');assert.equal(r.statusCode,200);
  r=await f.call('GET',`/api/admin/rent/privacy-requests/${requestId}/export`,{},'owner','owner-1');assert.equal(r.statusCode,200);assert.equal(r.body.data.profile.id,l.id);
  const audit=(await f.query("SELECT count(*)::int n FROM admin_actions WHERE action IN ('TENANT_PRIVACY_REQUEST_SUBMITTED','TENANT_PERSONAL_DATA_EXPORTED','ADMIN_TENANT_PERSONAL_DATA_EXPORTED','PRIVACY_REQUEST_DECIDED')",[])).rows[0].n;assert.equal(audit,4);
 }finally{await f.close();}
});

test('scheduled retention job deletes only enabled expired-session records by default',async()=>{
 const f=await fixture();try{const l=await f.lease();const user=(await f.query("INSERT INTO users(meter_code,rent_lease_id,username,password_hash) VALUES($1,$2,'tenant.retention','scrypt$test$hash') RETURNING id",[l.meter_code,l.id])).rows[0];const staff=(await f.query("INSERT INTO admin_staff(username,display_name,password_hash,role,created_by,must_change_password) VALUES('retention.owner','Retention Owner','hash','owner','test',false) RETURNING id",[])).rows[0];await f.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES('expired-tenant-session',$1,now()-interval '100 days')",[user.id]);await f.query("INSERT INTO admin_staff_sessions(token_hash,staff_id,expires_at) VALUES('expired-staff-session',$1,now()-interval '100 days')",[staff.id]);await f.query("UPDATE rent_leases SET status='ended',end_date='2010-01-01',national_id_ciphertext=$2 WHERE id=$1",[l.id,encryptNationalId('87654321')]);const result=await runDataRetention(f.db);assert.equal(result.results.expired_staff_sessions,2);assert.equal((await f.query("SELECT count(*)::int n FROM sessions WHERE token_hash='expired-tenant-session'",[])).rows[0].n,0);assert.equal((await f.query("SELECT count(*)::int n FROM admin_staff_sessions WHERE token_hash='expired-staff-session'",[])).rows[0].n,0);assert.notEqual((await f.query('SELECT national_id_ciphertext FROM rent_leases WHERE id=$1',[l.id])).rows[0].national_id_ciphertext,null);assert.equal((await f.query("SELECT count(*)::int n FROM admin_actions WHERE action='AUTOMATED_DATA_RETENTION_RUN'",[])).rows[0].n,1);}finally{await f.close();}
});

test('owner can configure retention policies only with a recorded approval reason',async()=>{
 const f=await fixture();try{f.registerCoreRentRoutes();let r=await f.call('GET','/api/admin/rent/privacy-retention-policies',{},'manager','manager-1');assert.equal(r.statusCode,403);r=await f.call('GET','/api/admin/rent/privacy-retention-policies',{},'owner','owner-1');assert.equal(r.statusCode,200);const national=r.body.items.find(x=>x.data_category==='ended_tenancy_national_id');assert.equal(national.enabled,false);r=await f.call('PATCH','/api/admin/rent/privacy-retention-policies/ended_tenancy_national_id',{retentionDays:3650,enabled:true,reason:'Approved by the controller after legal retention review.'},'owner','owner-1');assert.equal(r.statusCode,200);assert.equal(r.body.policy.enabled,true);assert.equal(r.body.policy.retention_days,3650);}finally{await f.close();}
});

test('approved eligible erasure removes direct identifiers and portal access but preserves ledgers',async()=>{
 const f=await fixture();try{f.registerCoreRentRoutes();const l=await f.lease();await f.query("UPDATE rent_leases SET status='ended',end_date='2010-01-01',national_id_ciphertext=$2,tenant_email='tenant@example.com',tenant_phone='254700000001' WHERE id=$1",[l.id,encryptNationalId('12345678')]);await f.query("UPDATE privacy_retention_policies SET enabled=true,retention_days=30 WHERE data_category IN ('ended_tenancy_national_id','ended_tenancy_contact_details')",[]);const user=(await f.query("INSERT INTO users(meter_code,rent_lease_id,username,password_hash) VALUES($1,$2,'tenant.erase.ok','scrypt$test$hash') RETURNING id",[l.meter_code,l.id])).rows[0];await f.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES('erase-session',$1,now()+interval '1 day')",[user.id]);await f.query("INSERT INTO rent_charges(lease_id,period_start,period_end,due_date,amount) VALUES($1,'2010-01-01','2010-01-31','2010-01-01',5000)",[l.id]);await f.query("INSERT INTO rent_communication_log(lease_id,channel,recipient,message,status) VALUES($1,'sms','254700000001','Your rent is due','sent')",[l.id]);const request=(await f.query("INSERT INTO privacy_requests(user_id,lease_id,request_type,status) VALUES($1,$2,'erasure','approved') RETURNING id",[user.id,l.id])).rows[0];const r=await f.call('POST',`/api/admin/rent/privacy-requests/${request.id}/complete-erasure`,{},'owner','owner-1');assert.equal(r.statusCode,200,JSON.stringify(r.body));assert.equal(r.body.financialRecordsPreserved,true);const erased=(await f.query('SELECT tenant_name,national_id_ciphertext,tenant_phone,tenant_email FROM rent_leases WHERE id=$1',[l.id])).rows[0];assert.equal(erased.tenant_name,'Former tenant');assert.equal(erased.national_id_ciphertext,null);assert.equal(erased.tenant_phone,null);assert.equal(erased.tenant_email,null);const account=(await f.query('SELECT disabled,username FROM users WHERE id=$1',[user.id])).rows[0];assert.equal(account.disabled,true);assert.match(account.username,/^erased-/);assert.equal((await f.query("SELECT count(*)::int n FROM sessions WHERE user_id=$1",[user.id])).rows[0].n,0);assert.equal((await f.query('SELECT count(*)::int n FROM rent_charges WHERE lease_id=$1',[l.id])).rows[0].n,1);assert.equal((await f.query('SELECT recipient,message FROM rent_communication_log WHERE lease_id=$1',[l.id])).rows[0].recipient,null);assert.equal((await f.query("SELECT status FROM privacy_requests WHERE id=$1",[request.id])).rows[0].status,'completed');}finally{await f.close();}
});

test('erasure completion cannot delete an active tenancy',async()=>{
 const f=await fixture();
 try{f.registerCoreRentRoutes();const l=await f.lease();const user=(await f.query("INSERT INTO users(meter_code,rent_lease_id,username,password_hash) VALUES($1,$2,'tenant.erase','scrypt$test$hash') RETURNING id",[l.meter_code,l.id])).rows[0];const request=(await f.query("INSERT INTO privacy_requests(user_id,lease_id,request_type,status) VALUES($1,$2,'erasure','approved') RETURNING id",[user.id,l.id])).rows[0];const r=await f.call('POST',`/api/admin/rent/privacy-requests/${request.id}/complete-erasure`,{},'owner','owner-1');assert.equal(r.statusCode,409);assert.match(r.body.message,/not eligible/);assert.equal((await f.query('SELECT tenant_name FROM rent_leases WHERE id=$1',[l.id])).rows[0].tenant_name,'Test Tenant');}finally{await f.close();}
});

test('database rejects a financial approval decided by its own requester',async()=>{
 const f=await fixture();try{const l=await f.lease();await assert.rejects(()=>f.query("INSERT INTO rent_approvals(action_type,lease_id,payload,reason,requested_by,requested_by_name,requested_by_role,status,decided_by,decided_by_name,decided_by_role,decided_at) VALUES('rent_waiver',$1,'{}','test reason','same-actor','Requester','manager','approved','same-actor','Requester','manager',now())",[l.id]),/rent_approvals_independent_approver_check/);}finally{await f.close();}
});

test('deposit refunds require independent approval and actual payment reference', async () => {
  const f = await fixture();
  try {
    const l = await f.lease({ deposit: 10000 });
    let r = await f.call('POST', `/api/admin/rent/deposits/${l.id}/receive`, { amount: 10000, reference: 'DEP-TEST-1', note: 'Matched to verified bank credit' }, 'finance', 'finance-maker');
    assert.equal(r.statusCode, 201);
    r = await f.call('POST', '/api/admin/rent/approvals', { actionType: 'deposit_refund', leaseId: l.id, payload: { amount: 2500, note: 'Approved partial deposit return' }, reason: 'Move-out inspection completed and refund amount confirmed' }, 'manager', 'manager-maker');
    assert.equal(r.statusCode, 201);
    const approvalId = r.body.approval.id;
    r = await f.call('POST', `/api/admin/rent/approvals/${approvalId}/decide`, { decision: 'approved', note: 'Verified inspection and deposit ledger' }, 'manager', 'manager-maker');
    assert.equal(r.statusCode, 403, 'manager cannot make financial approval decisions, including on their own request');
    r = await f.call('POST', `/api/admin/rent/approvals/${approvalId}/decide`, { decision: 'approved', note: 'Verified inspection and deposit ledger' }, 'finance', 'finance-checker');
    assert.equal(r.statusCode, 200);
    let pending = (await f.query("SELECT id FROM rent_deposit_transactions WHERE lease_id=$1 AND kind='refund' AND status='approved_pending'", [l.id])).rows[0];
    assert.ok(pending);
    r = await f.call('POST', `/api/admin/rent/deposits/refunds/${pending.id}/mark-paid`, { externalReference: 'BANK-DEP-REFUND-1', note: 'Bank transfer verified' }, 'finance', 'finance-checker');
    assert.equal(r.statusCode, 200);
    const deposit = (await f.query("SELECT status,reference FROM rent_deposit_transactions WHERE id=$1", [pending.id])).rows[0];
    assert.equal(deposit.status, 'paid');
    assert.equal(deposit.reference, 'BANK-DEP-REFUND-1');
  } finally { await f.close(); }
});

test('approved payment reversal preserves the receipt and releases allocations', async () => {
  const f = await fixture();
  try {
    const l = await f.lease();
    const charge = (await f.query("INSERT INTO rent_charges(lease_id,period_start,period_end,due_date,amount,charge_type) VALUES($1,current_date-interval '1 month',current_date-interval '1 day',current_date-interval '1 month',5000,'rent') RETURNING id", [l.id])).rows[0];
    const pay = (await f.query("INSERT INTO rent_payments(lease_id,rent_account_ref,amount,method,status,transaction_time,external_reference,verified_by,verification_note) VALUES($1,$2,5000,'manual','confirmed',current_date,'REV-TEST-1','finance','Verified') RETURNING id", [l.id, l.rent_account_ref])).rows[0];
    await f.query('INSERT INTO rent_allocations(payment_id,charge_id,amount) VALUES($1,$2,5000)', [pay.id, charge.id]);
    await createReceipt(f.pool, pay.id);
    let r = await f.call('POST', '/api/admin/rent/approvals', { actionType: 'payment_reversal', leaseId: l.id, payload: { paymentId: pay.id }, reason: 'Duplicate bank posting confirmed against original statement' }, 'manager', 'maker-2');
    assert.equal(r.statusCode, 201);
    r = await f.call('POST', `/api/admin/rent/approvals/${r.body.approval.id}/decide`, { decision: 'approved', note: 'Duplicate confirmed; reverse original posting' }, 'finance', 'checker-2');
    assert.equal(r.statusCode, 200);
    assert.equal((await f.query('SELECT status FROM rent_payments WHERE id=$1', [pay.id])).rows[0].status, 'reversed');
    assert.ok((await f.query('SELECT reversed_at FROM rent_allocations WHERE payment_id=$1', [pay.id])).rows[0].reversed_at);
    assert.equal((await f.query('SELECT status FROM rent_receipts WHERE payment_id=$1', [pay.id])).rows[0].status, 'reversed');
  } finally { await f.close(); }
});

test('bank statement import stages, matches and posts verified transactions once', async () => {
  const f = await fixture();
  try {
    const l = await f.lease();
    await f.query("INSERT INTO rent_payment_reports(lease_id,transaction_code,amount,description) VALUES($1,'BANK-TEST-1',3000,'Tenant reported bank transfer')",[l.id]);
    let r = await f.call('POST', '/api/admin/rent/bank-imports', { fileName: 'bank.csv', csv: 'date,amount,reference,account_reference,description\n2026-11-28,3000,BANK-TEST-1,RENT-TEST1,Rent transfer' }, 'finance', 'finance-1');
    assert.equal(r.statusCode, 201);
    const line = (await f.query('SELECT id FROM rent_bank_statement_lines WHERE import_id=$1', [r.body.importId])).rows[0];
    r = await f.call('POST', `/api/admin/rent/bank-lines/${line.id}/match`, { leaseId: l.id, note: 'Account and amount match the original statement' }, 'finance', 'finance-1');
    assert.equal(r.statusCode, 200);
    r = await f.call('POST', `/api/admin/rent/bank-lines/${line.id}/post`, { verificationNote: 'Original bank statement checked and approved' }, 'finance', 'finance-1');
    assert.equal(r.statusCode, 200);
    const payment = (await f.query("SELECT method,status FROM rent_payments WHERE external_reference='BANK-TEST-1'", [])).rows[0];
    assert.equal(payment.method, 'bank_import');
    assert.equal(payment.status, 'allocated');
    assert.equal((await f.query("SELECT status FROM rent_payment_reports WHERE lease_id=$1 AND transaction_code='BANK-TEST-1'",[l.id])).rows[0].status,'resolved');
    assert.equal((await f.query("SELECT count(*)::int n FROM rent_payments WHERE external_reference='BANK-TEST-1'", [])).rows[0].n, 1);
  } finally { await f.close(); }
});

test('final move-out proration releases over-allocation and approved rent credit refund', async () => {
  const f = await fixture();
  try {
    const start = (await f.query("SELECT date_trunc('month',current_date)::date d", [])).rows[0].d;
    const endMonth = (await f.query("SELECT (date_trunc('month',current_date)+interval '1 month - 1 day')::date d", [])).rows[0].d;
    const l = await f.lease({ meter: 'PRORATE-1', ref: 'RENT-PROR1', start });
    const tenantUser=(await f.query("INSERT INTO users(meter_code,rent_lease_id,username,password_hash) VALUES($1,$2,'former.tenant','scrypt$test$hash') RETURNING id",['PRORATE-1',l.id])).rows[0];
    await f.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES('former-tenant-session',$1,now()+interval '1 day')",[tenantUser.id]);
    const charge = (await f.query("INSERT INTO rent_charges(lease_id,period_start,period_end,due_date,amount,charge_type) VALUES($1,$2,$3,$3,5000,'rent') RETURNING id", [l.id, start, endMonth])).rows[0];
    const pay = (await f.query("INSERT INTO rent_payments(lease_id,rent_account_ref,amount,method,status,transaction_time,external_reference,verified_by,verification_note) VALUES($1,$2,5000,'manual','confirmed',current_date,'PRORATE-PAY-1','finance','Full rent received') RETURNING id", [l.id, l.rent_account_ref])).rows[0];
    await f.query('INSERT INTO rent_allocations(payment_id,charge_id,amount) VALUES($1,$2,5000)', [pay.id, charge.id]);
    const futureStart = new Date(new Date(endMonth instanceof Date ? endMonth : endMonth+'T00:00:00Z').getTime()+86400000).toISOString().slice(0,10);
    const futureEnd = new Date(new Date(futureStart+'T00:00:00Z').getTime()+29*86400000).toISOString().slice(0,10);
    const futureCharge=(await f.query("INSERT INTO rent_charges(lease_id,period_start,period_end,due_date,amount,charge_type) VALUES($1,$2::date,$3::date,$2::date,1500,'rent') RETURNING id",[l.id,futureStart,futureEnd])).rows[0];
    const advance=(await f.query("INSERT INTO rent_payments(lease_id,rent_account_ref,amount,method,status,transaction_time,external_reference,verified_by,verification_note) VALUES($1,$2,1500,'manual','confirmed',current_date,'ADVANCE-PRORATE-1','finance','Verified advance rent') RETURNING id",[l.id,l.rent_account_ref])).rows[0];
    await f.query('INSERT INTO rent_allocations(payment_id,charge_id,amount) VALUES($1,$2,1500)',[advance.id,futureCharge.id]);
    const end = (await f.query("SELECT LEAST((date_trunc('month',current_date)+interval '14 days')::date,current_date)::text d", [])).rows[0].d;
    let r = await f.call('POST', `/api/admin/rent/settlements/${l.id}`, { endDate: end }, 'manager', 'settlement-maker');
    assert.equal(r.statusCode, 201);
    assert.equal((await f.query('SELECT disabled FROM users WHERE id=$1',[tenantUser.id])).rows[0].disabled,true,'tenant portal is disabled as soon as move-out settlement is prepared');
    assert.equal((await f.query('SELECT count(*)::int n FROM sessions WHERE user_id=$1',[tenantUser.id])).rows[0].n,0,'all existing tenant sessions are revoked');
    const settlementApproval = r.body.approval.id, creditApproval = r.body.creditRefundApproval.id;
    r = await f.call('POST', `/api/admin/rent/approvals/${settlementApproval}/decide`, { decision: 'approved', note: 'Move-out proration and final ledger checked' }, 'finance', 'settlement-checker');
    assert.equal(r.statusCode, 200);
    assert.equal((await f.query('SELECT disabled FROM users WHERE id=$1',[tenantUser.id])).rows[0].disabled,true,'approved former tenant remains disabled');
    assert.equal((await f.query('SELECT status FROM rent_leases WHERE id=$1',[l.id])).rows[0].status,'ended');
    const pdf = await f.call('GET', `/api/admin/rent/settlements/${r.body.approval?.payload?.settlementId || (await f.query('SELECT id FROM rent_settlements WHERE lease_id=$1',[l.id])).rows[0].id}/statement.pdf`, {}, 'finance', 'settlement-checker');
    assert.equal(pdf.statusCode, 200);
    assert.equal(pdf.body.subarray(0,4).toString(), '%PDF');
    const newCharge = Number((await f.query('SELECT amount FROM rent_charges WHERE id=$1', [charge.id])).rows[0].amount);
    const newAllocation = Number((await f.query('SELECT amount FROM rent_allocations WHERE payment_id=$1 AND charge_id=$2 AND reversed_at IS NULL', [pay.id, charge.id])).rows[0].amount);
    assert.ok(newCharge < 5000);
    assert.equal(newAllocation, newCharge);
    assert.ok((await f.query('SELECT count(*)::int n FROM rent_allocation_adjustments', [])).rows[0].n > 0);
    r = await f.call('POST', `/api/admin/rent/approvals/${creditApproval}/decide`, { decision: 'approved', note: 'Rent credit refund independently approved' }, 'finance', 'settlement-checker');
    assert.equal(r.statusCode, 200);
    const refund = (await f.query('SELECT id,amount FROM rent_credit_refunds WHERE lease_id=$1', [l.id])).rows[0];
    assert.equal(Number(refund.amount), 5000 - newCharge + 1500);
    assert.ok((await f.query('SELECT voided_at FROM rent_charges WHERE id=$1',[futureCharge.id])).rows[0].voided_at);
    assert.ok((await f.query('SELECT reversed_at FROM rent_allocations WHERE payment_id=$1',[advance.id])).rows[0].reversed_at);
    r = await f.call('POST', `/api/admin/rent/credit-refunds/${refund.id}/mark-paid`, { externalReference: 'BANK-PRORATE-REFUND', note: 'Refund transfer checked against bank statement' }, 'finance', 'settlement-checker');
    assert.equal(r.statusCode, 200);
  } finally { await f.close(); }
});

test('reminders are held without a configured provider and seven-day arrears create staff follow-up', async () => {
  const f = await fixture();
  try {
    const l = await f.lease({ meter: 'REMINDER-1', ref: 'RENT-REM1' });
    const manager = (await f.query("INSERT INTO admin_staff(username,display_name,password_hash,role,active) VALUES('rent-manager','Rent Manager','hash','manager',true) RETURNING id", [])).rows[0];
    const due = new Date(new Date(today() + 'T00:00:00Z').getTime() - 7 * 86400000).toISOString().slice(0, 10);
    const start = new Date(new Date(due + 'T00:00:00Z').getTime() - 20 * 86400000).toISOString().slice(0, 10);
    const periodEnd = new Date(new Date(due + 'T00:00:00Z').getTime() - 10 * 86400000).toISOString().slice(0, 10);
    await f.query("INSERT INTO rent_charges(lease_id,period_start,period_end,due_date,amount,charge_type) VALUES($1,$2::date,$3::date,$4::date,3000,'rent')", [l.id, start, periodEnd, due]);
    await runRentAutomation(f.pool, {});
    assert.equal((await f.query("SELECT status FROM rent_reminder_jobs WHERE lease_id=$1 AND reminder_type='overdue_7'", [l.id])).rows[0].status, 'blocked_config');
    const task = (await f.query("SELECT assigned_to FROM rent_followup_tasks WHERE lease_id=$1 AND task_type='overdue_followup'", [l.id])).rows[0];
    assert.equal(task.assigned_to, manager.id);
  } finally { await f.close(); }
});

test('OpenSMS is a valid reminder provider without a webhook URL', async () => {
  const f = await fixture({ OPENSMS_API_TOKEN: 'test-token', OPENSMS_SENDER_ID: 'MAURISKADE' });
  try {
    const reminders = await f.call('GET', '/api/admin/rent/reminders', {}, 'manager', 'manager-1');
    assert.equal(reminders.statusCode, 200);
    assert.equal(reminders.body.configured, true);
    assert.equal(reminders.body.openSmsConfigured, true);
    assert.equal(reminders.body.webhookConfigured, false);
    assert.equal(reminders.body.provider, 'OpenSMS');

    const config = await f.call('GET', '/api/admin/rent/notifications/config', {}, 'manager', 'manager-1');
    assert.equal(config.statusCode, 200);
    assert.equal(config.body.providerConfigured, true);
    assert.equal(config.body.openSmsConfigured, true);
    assert.equal(config.body.webhookConfigured, false);
  } finally { await f.close(); }
});

test('rent credit reallocated to internet does not suppress overdue rent reminders', async () => {
  const f = await fixture();
  try {
    const l = await f.lease({ meter: 'REMINDER-CREDIT-1', ref: 'RENT-RCRD1' });
    const due = new Date(new Date(today() + 'T00:00:00Z').getTime() - 7 * 86400000).toISOString().slice(0, 10);
    const start = new Date(new Date(due + 'T00:00:00Z').getTime() - 20 * 86400000).toISOString().slice(0, 10);
    const periodEnd = new Date(new Date(due + 'T00:00:00Z').getTime() - 10 * 86400000).toISOString().slice(0, 10);
    const charge = (await f.query("INSERT INTO rent_charges(lease_id,period_start,period_end,due_date,amount,charge_type) VALUES($1,$2::date,$3::date,$4::date,3000,'rent') RETURNING id", [l.id, start, periodEnd, due])).rows[0];
    await f.query("INSERT INTO rent_payments(lease_id,rent_account_ref,amount,method,status,transaction_time,external_reference,verified_by,verification_note) VALUES($1,$2,3000,'manual','confirmed',now(),'RCRD-REMINDER-1','finance','Verified rent credit')", [l.id, l.rent_account_ref]);
    const approval = (await f.query("INSERT INTO rent_approvals(action_type,lease_id,payload,reason,requested_by,requested_by_name,requested_by_role,status,decided_by,decided_by_name,decided_by_role,decision_note,decided_at) VALUES('rent_to_internet',$1,'{}'::jsonb,'Approved internet reallocation','owner','Owner','owner','approved','checker','Checker','owner','Approved',now()) RETURNING id", [l.id])).rows[0];
    await f.query("INSERT INTO rent_service_reallocations(lease_id,direction,amount,approval_id,note,created_by) VALUES($1,'rent_to_internet',3000,$2,'Approved rent credit moved to internet','owner')", [l.id, approval.id]);
    await runRentAutomation(f.pool, {});
    const job = (await f.query("SELECT status,amount_due FROM rent_reminder_jobs WHERE charge_id=$1 AND reminder_type='overdue_7'", [charge.id])).rows[0];
    assert.equal(job.status, 'blocked_config');
    assert.equal(Number(job.amount_due), 3000);
  } finally { await f.close(); }
});

test('follow-up tasks can be assigned to an active staff member and audited', async () => {
  const f = await fixture();
  try {
    const l = await f.lease({ meter: 'FOLLOWUP-ASSIGN-1', ref: 'RENT-FUP01' });
    const staff = (await f.query("INSERT INTO admin_staff(username,display_name,password_hash,role,active) VALUES('finance-one','Finance One','hash','finance',true) RETURNING id", [])).rows[0];
    const task = (await f.query("INSERT INTO rent_followup_tasks(lease_id,due_date,task_type,note) VALUES($1,current_date,'overdue_followup','Needs tenant follow-up') RETURNING id", [l.id])).rows[0];
    const options = await f.call('GET', '/api/admin/rent/followups/assignees', {}, 'manager', 'manager-1');
    assert.equal(options.statusCode, 200);
    assert.equal(options.body.items.length, 1);
    const assigned = await f.call('PATCH', '/api/admin/rent/followups/'+task.id, { assignedTo: staff.id, note: 'Assigned to finance for follow-up' }, 'manager', 'manager-1');
    assert.equal(assigned.statusCode, 200);
    assert.equal(assigned.body.task.assigned_to, staff.id);
  } finally { await f.close(); }
});

test('encrypted backup can be decrypted and restored into temporary staging tables', async () => {
  const key = 'test-backup-encryption-key-longer-than-32-chars';
  const f = await fixture({ RENT_BACKUP_ENCRYPTION_KEY: key });
  try {
    const r = await f.call('GET', '/api/admin/rent/backups/export', {}, 'owner', 'legacy-owner');
    assert.equal(r.statusCode, 200);
    assert.ok(Buffer.isBuffer(r.body));
    const verified = await f.call('POST', '/api/admin/rent/backups/verify', { fileBase64: r.body.toString('base64') }, 'owner', 'legacy-owner');
    assert.equal(verified.statusCode, 200);
    assert.equal(verified.body.verified, true);
    assert.match(verified.body.mode, /temporary-table restore test/);
  } finally { await f.close(); }
});

test('unit transfer preserves tenancy history and deposit transfer requires approval', async () => {
  const f = await fixture();
  try {
    await f.query("INSERT INTO meters(meter_code,tenant_name,flat,phone) VALUES('OLD-UNIT','Moving Tenant','A1','254700000011'),('NEW-UNIT','Previous Tenant','A2','254700000012')");
    const property = (await f.query("INSERT INTO properties(name) VALUES('Transfer Property') RETURNING id", [])).rows[0];
    const destinationUnit=(await f.query("INSERT INTO property_units(property_id,meter_code,unit_label) VALUES($1,'OLD-UNIT','A1'),($1,'NEW-UNIT','A2') RETURNING id", [property.id])).rows[1];
    const l = (await f.query("INSERT INTO rent_leases(meter_code,tenant_name,unit_label,rent_account_ref,rent_amount,billing_frequency,start_date,due_day,security_deposit) VALUES('OLD-UNIT','Moving Tenant','A1','RENT-OLD01',5000,'monthly',current_date-interval '20 days',1,5000) RETURNING *", [])).rows[0];
    await f.query("INSERT INTO rent_deposit_transactions(lease_id,kind,amount,reference,note,created_by) VALUES($1,'received',5000,'DEP-OLD-UNIT','Verified security deposit','owner')", [l.id]);
    const moveIn = new Date(Date.now() + 3 * 3600000 + 86400000).toISOString().slice(0, 10);
    const futureEnd = new Date(new Date(moveIn+'T00:00:00Z').getTime()+30*86400000).toISOString().slice(0,10);
    const futureCharge=(await f.query("INSERT INTO rent_charges(lease_id,period_start,period_end,due_date,amount,charge_type) VALUES($1,$2::date,$3::date,$2::date,2000,'rent') RETURNING id",[l.id,moveIn,futureEnd])).rows[0];
    const advance=(await f.query("INSERT INTO rent_payments(lease_id,rent_account_ref,amount,method,status,transaction_time,external_reference,verified_by,verification_note) VALUES($1,$2,2000,'manual','confirmed',current_date,'ADVANCE-OLD-UNIT','finance','Verified advance rent') RETURNING id",[l.id,l.rent_account_ref])).rows[0];
    await f.query('INSERT INTO rent_allocations(payment_id,charge_id,amount) VALUES($1,$2,2000)',[advance.id,futureCharge.id]);
    let r = await f.call('POST', `/api/admin/rent/leases/${l.id}/transfer`, { newPropertyUnitId: destinationUnit.id, newMeterCode: 'NEW-UNIT', newUnitLabel: 'A2', newRentAccountRef: 'RENT-NEW01', rentAmount: 6000, billingFrequency: 'monthly', startDate: moveIn, dueDay: 1 }, 'manager', 'property-manager');
    assert.equal(r.statusCode, 201);
    assert.ok(r.body.depositTransferApproval);
    assert.ok(r.body.creditTransferApproval);
    assert.equal(Number(r.body.newLease.security_deposit), 5000);
    const newLeaseId = r.body.newLease.id;
    r = await f.call('POST', `/api/admin/rent/approvals/${r.body.depositTransferApproval.id}/decide`, { decision: 'approved', note: 'Deposit transfer checked against the old tenancy ledger' }, 'finance', 'finance-checker');
    assert.equal(r.statusCode, 200);
    const oldBalance = (await f.query("SELECT COALESCE(sum(CASE WHEN kind IN ('received','transfer_in') THEN amount ELSE -amount END),0)::int n FROM rent_deposit_transactions WHERE lease_id=$1", [l.id])).rows[0].n;
    const newBalance = (await f.query("SELECT COALESCE(sum(CASE WHEN kind IN ('received','transfer_in') THEN amount ELSE -amount END),0)::int n FROM rent_deposit_transactions WHERE lease_id=$1", [newLeaseId])).rows[0].n;
    assert.equal(Number(oldBalance), 0);
    assert.equal(Number(newBalance), 5000);
    const creditApprovalId = (await f.query("SELECT id FROM rent_approvals WHERE action_type='rent_credit_transfer' AND lease_id=$1 ORDER BY created_at DESC LIMIT 1",[l.id])).rows[0].id;
    r = await f.call('POST', `/api/admin/rent/approvals/${creditApprovalId}/decide`, { decision: 'approved', note: 'Unused rent credit transferred to the new tenancy' }, 'finance', 'finance-checker');
    assert.equal(r.statusCode, 200);
    const newLeaseIdForCredit=(await f.query("SELECT id FROM rent_leases WHERE rent_account_ref='RENT-NEW01'",[])).rows[0].id;
    assert.equal((await f.query("SELECT count(*)::int n FROM rent_credit_transfers WHERE from_lease_id=$1 AND to_lease_id=$2",[l.id,newLeaseIdForCredit])).rows[0].n,1);
    const movedCredit=(await f.query("SELECT COALESCE(sum(amount),0)::int n FROM rent_payments WHERE lease_id=$1 AND method='credit_adjustment'",[newLeaseIdForCredit])).rows[0].n;
    assert.equal(Number(movedCredit),2000);
  } finally { await f.close(); }
});

test('payment plans require approval, generate installments and can be marked paid against allocated payments', async () => {
  const f = await fixture();
  try {
    const l = await f.lease({ meter: 'PLAN-1', ref: 'RENT-PLAN1' });
    const start = today();
    let r = await f.call('POST', `/api/admin/rent/payment-plans/${l.id}`, { totalAmount: 6000, installmentAmount: 3000, frequency: 'weekly', startDate: start, reason: 'Tenant requested a structured arrears repayment schedule' }, 'manager', 'plan-maker');
    assert.equal(r.statusCode, 201);
    const planId = r.body.plan.id, approvalId = r.body.approval.id;
    r = await f.call('POST', `/api/admin/rent/approvals/${approvalId}/decide`, { decision: 'approved', note: 'Repayment schedule reviewed and approved' }, 'finance', 'plan-checker');
    assert.equal(r.statusCode, 200);
    const installments = (await f.query('SELECT * FROM rent_payment_plan_installments WHERE plan_id=$1 ORDER BY due_date', [planId])).rows;
    assert.equal(installments.length, 2);
    const charge = (await f.query("INSERT INTO rent_charges(lease_id,period_start,period_end,due_date,amount,charge_type) VALUES($1,current_date,current_date,current_date,3000,'rent') RETURNING id", [l.id])).rows[0];
    const payment = (await f.query("INSERT INTO rent_payments(lease_id,rent_account_ref,amount,method,status,transaction_time,external_reference,verified_by,verification_note) VALUES($1,$2,3000,'manual','confirmed',current_date,'PLAN-PAY-1','finance','Verified plan installment') RETURNING id", [l.id, l.rent_account_ref])).rows[0];
    await f.query('INSERT INTO rent_allocations(payment_id,charge_id,amount) VALUES($1,$2,3000)', [payment.id, charge.id]);
    r = await f.call('POST', `/api/admin/rent/payment-plans/${planId}/installments/${installments[0].id}/mark-paid`, { paymentId: payment.id, note: 'Confirmed payment allocated to the scheduled installment' }, 'finance', 'finance-checker');
    assert.equal(r.statusCode, 200);
    assert.equal((await f.query('SELECT status FROM rent_payment_plan_installments WHERE id=$1', [installments[0].id])).rows[0].status, 'paid');
  } finally { await f.close(); }
});

test('scheduled rent increase preserves historical billing and changes future periods only', async () => {
  const f = await fixture();
  try {
    const start = (await f.query("SELECT (current_date-interval '60 days')::date d", [])).rows[0].d;
    const l = await f.lease({ meter: 'CHANGE-1', ref: 'RENT-CHANGE1', rent: 5000, start });
    const effective = today();
    let r = await f.call('POST', `/api/admin/rent/leases/${l.id}/scheduled-changes`, { effectiveDate: new Date(Date.now() + 3 * 3600000 + 86400000).toISOString().slice(0, 10), newRentAmount: 7000 }, 'manager', 'rent-manager');
    assert.equal(r.statusCode, 201);
    await f.query('UPDATE rent_scheduled_changes SET effective_date=$2::date WHERE id=$1', [r.body.change.id, effective]);
    await runRentAutomation(f.pool, {});
    const updated = (await f.query('SELECT rent_amount FROM rent_leases WHERE id=$1', [l.id])).rows[0];
    assert.equal(Number(updated.rent_amount), 7000);
    const oldPeriods = (await f.query("SELECT count(*)::int n FROM rent_charges WHERE lease_id=$1 AND period_start<$2::date AND amount=5000", [l.id, effective])).rows[0].n;
    const futurePeriods = (await f.query("SELECT count(*)::int n FROM rent_charges WHERE lease_id=$1 AND period_start>=$2::date AND amount=7000", [l.id, effective])).rows[0].n;
    assert.ok(oldPeriods > 0, 'historical periods remain at the original rent');
    assert.equal(futurePeriods, 0, 'unallocated future periods are voided now and regenerated at the new rate when the next billing period begins');
    assert.ok((await f.query('SELECT count(*)::int n FROM rent_charges WHERE lease_id=$1 AND period_start>=$2::date AND voided_at IS NOT NULL',[l.id,effective])).rows[0].n>0);
    assert.equal((await f.query('SELECT status FROM rent_scheduled_changes WHERE id=$1', [r.body.change.id])).rows[0].status, 'applied');
  } finally { await f.close(); }
});

test('approved formal notices are sent only through a configured provider and delivery callback updates history', async () => {
  const env = { RENT_NOTIFICATION_WEBHOOK_URL: 'https://notification-provider.invalid/send', RENT_NOTIFICATION_WEBHOOK_SECRET: 'notify-secret', CALLBACK_BASE_URL: 'https://api.mauriskade.co.ke' };
  const f = await fixture(env);
  const originalFetch = global.fetch;
  try {
    const l = await f.lease({ meter: 'NOTICE-1', ref: 'RENT-NOTICE1' });
    let r = await f.call('POST', `/api/admin/rent/notices/${l.id}`, { title: 'Rent arrears notice', body: 'Please contact the office about the outstanding rent balance.' }, 'manager', 'notice-maker');
    assert.equal(r.statusCode, 201);
    const noticeId = r.body.notice.id, approvalId = r.body.approval.id;
    r = await f.call('POST', `/api/admin/rent/approvals/${approvalId}/decide`, { decision: 'approved', note: 'Notice text and account balance reviewed' }, 'finance', 'notice-checker');
    assert.equal(r.statusCode, 200);
    global.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ messageId: 'provider-notice-1' }) });
    r = await f.call('POST', `/api/admin/rent/notices/${noticeId}/send`, {}, 'finance', 'notice-checker');
    assert.equal(r.statusCode, 200);
    assert.equal((await f.query("SELECT status FROM rent_communication_log WHERE provider_reference='provider-notice-1'", [])).rows[0].status, 'sent');
    r = await f.call('POST', '/api/rent/notifications/delivery', { providerReference: 'provider-notice-1', status: 'delivered' }, 'manager', 'callback', { 'x-notification-secret': 'notify-secret' });
    assert.equal(r.statusCode, 200);
    assert.equal((await f.query("SELECT status FROM rent_communication_log WHERE provider_reference='provider-notice-1'", [])).rows[0].status, 'delivered');
  } finally { global.fetch = originalFetch; await f.close(); }
});

test('owner can create individual staff accounts with a one-time temporary password', async () => {
  const f = await fixture();
  try {
    const r = await f.call('POST', '/api/admin/staff', { username: 'finance.operator', displayName: 'Finance Operator', role: 'finance' }, 'owner', 'legacy-owner');
    assert.equal(r.statusCode, 201);
    assert.equal(r.body.staff.role, 'finance');
    assert.ok(r.body.temporaryPassword.length >= 20);
    const row = (await f.query("SELECT role,must_change_password,active FROM admin_staff WHERE username='finance.operator'", [])).rows[0];
    assert.equal(row.role, 'finance');
    assert.equal(row.must_change_password, true);
    assert.equal(row.active, true);
  } finally { await f.close(); }
});

test('rejecting a proposed move-out restores the original full-period charge and tenancy dates', async () => {
  const f = await fixture();
  try {
    const start = (await f.query("SELECT (current_date-interval '15 days')::date d", [])).rows[0].d;
    const l = await f.lease({ meter: 'REJECT-SETTLE', ref: 'RENT-REJ01', start, rent: 8000 });
    const tenantUser=(await f.query("INSERT INTO users(meter_code,rent_lease_id,username,password_hash) VALUES($1,$2,'reject.tenant','scrypt$test$hash') RETURNING id",['REJECT-SETTLE',l.id])).rows[0];
    await f.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES('rejected-tenant-session',$1,now()+interval '1 day')",[tenantUser.id]);
    const end = today();
    let r = await f.call('POST', `/api/admin/rent/settlements/${l.id}`, { endDate: end }, 'manager', 'settlement-maker');
    assert.equal(r.statusCode, 201);
    assert.equal((await f.query('SELECT disabled FROM users WHERE id=$1',[tenantUser.id])).rows[0].disabled,true);
    assert.equal((await f.query('SELECT count(*)::int n FROM sessions WHERE user_id=$1',[tenantUser.id])).rows[0].n,0);
    const partial = (await f.query('SELECT id,amount,period_end FROM rent_charges WHERE lease_id=$1 AND voided_at IS NULL ORDER BY period_start DESC LIMIT 1', [l.id])).rows[0];
    assert.ok(Number(partial.amount) < 8000);
    r = await f.call('POST', `/api/admin/rent/approvals/${r.body.approval.id}/decide`, { decision: 'rejected', note: 'Move-out date was entered incorrectly; tenancy continues' }, 'finance', 'settlement-checker');
    assert.equal(r.statusCode, 200);
    const restored = (await f.query('SELECT amount,period_end,voided_at FROM rent_charges WHERE id=$1', [partial.id])).rows[0];
    assert.equal(Number(restored.amount), 8000);
    assert.ok(String(restored.period_end).slice(0, 10) > end);
    assert.equal(restored.voided_at, null);
    const lease = (await f.query('SELECT end_date,status FROM rent_leases WHERE id=$1', [l.id])).rows[0];
    assert.equal(lease.end_date, null);
    assert.equal(lease.status, 'active');
    assert.equal((await f.query('SELECT disabled FROM users WHERE id=$1',[tenantUser.id])).rows[0].disabled,false,'rejected move-out restores the former active login account');
    assert.equal((await f.query('SELECT count(*)::int n FROM sessions WHERE user_id=$1',[tenantUser.id])).rows[0].n,0,'revoked sessions are not resurrected; tenant must sign in again');
  } finally { await f.close(); }
});

test('arrears ageing and CSV export can be filtered by property, unit and date range', async () => {
  const f = await fixture();
  try {
    const property = (await f.query("INSERT INTO properties(name) VALUES('Ageing Test Property') RETURNING id", [])).rows[0];
    await f.query("INSERT INTO meters(meter_code,tenant_name,flat) VALUES('AGE-1','Ageing Tenant','B-01')");
    const unit = (await f.query("INSERT INTO property_units(property_id,meter_code,unit_label) VALUES($1,'AGE-1','B-01') RETURNING id", [property.id])).rows[0];
    const l = (await f.query("INSERT INTO rent_leases(meter_code,tenant_name,unit_label,rent_account_ref,rent_amount,billing_frequency,start_date,due_day,property_unit_id) VALUES('AGE-1','Ageing Tenant','B-01','RENT-AGE01',5000,'monthly',current_date-interval '60 days',1,$1) RETURNING id", [unit.id])).rows[0];
    const due = new Date(new Date(today()+'T00:00:00Z').getTime()-45*86400000).toISOString().slice(0,10);
    const period = new Date(new Date(due+'T00:00:00Z').getTime()-20*86400000).toISOString().slice(0,10);
    const charge = (await f.query("INSERT INTO rent_charges(lease_id,period_start,period_end,due_date,amount,charge_type) VALUES($1,$2::date,$3::date,$4::date,5000,'rent') RETURNING id", [l.id,period,due,due])).rows[0];
    const pay = (await f.query("INSERT INTO rent_payments(lease_id,rent_account_ref,amount,method,status,transaction_time,external_reference,verified_by,verification_note) VALUES($1,'RENT-AGE01',1000,'manual','confirmed',current_date,'AGE-PAY-1','finance','Partial payment') RETURNING id", [l.id])).rows[0];
    await f.query('INSERT INTO rent_allocations(payment_id,charge_id,amount) VALUES($1,$2,1000)', [pay.id,charge.id]);
    const from = new Date(new Date(due+'T00:00:00Z').getTime()-5*86400000).toISOString().slice(0,10), to=today();
    const query = new URLSearchParams({from,to,propertyId:property.id,unitId:unit.id});
    let r = await f.call('GET', '/api/admin/rent/reports/ageing?'+query, {}, 'finance', 'ageing-finance');
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.items.length, 1);
    assert.equal(Number(r.body.items[0].total_due), 4000);
    r = await f.call('GET', '/api/admin/rent/reports/ageing.csv?'+query, {}, 'finance', 'ageing-finance');
    assert.equal(r.statusCode, 200);
    assert.match(r.body, /Ageing Test Property/);
    assert.match(r.body, /Ageing Tenant/);
    assert.match(r.body, /4000/);
  } finally { await f.close(); }
});

test('same-unit renewal keeps the current tenant login active until the renewal start date', async () => {
  const f = await fixture();
  try {
    await f.query("INSERT INTO meters(meter_code,tenant_name,flat) VALUES('RENEW-1','Renewing Tenant','R-01')");
    const property=(await f.query("INSERT INTO properties(name) VALUES('Renewal Property') RETURNING id",[])).rows[0];
    const destinationUnit=(await f.query("INSERT INTO property_units(property_id,meter_code,unit_label) VALUES($1,'RENEW-1','R-01') RETURNING id",[property.id])).rows[0];
    const l = (await f.query("INSERT INTO rent_leases(meter_code,tenant_name,unit_label,rent_account_ref,rent_amount,billing_frequency,start_date,due_day,property_unit_id) VALUES('RENEW-1','Renewing Tenant','R-01','RENT-RENEW1',5000,'monthly',current_date-interval '30 days',1,$1) RETURNING *", [destinationUnit.id])).rows[0];
    const user = (await f.query("INSERT INTO users(meter_code,username,password_hash) VALUES('RENEW-1','renew.user','scrypt$dummy') RETURNING id", [])).rows[0];
    await f.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES('renew-session',$1,now()+interval '1 day')", [user.id]);
    const moveIn = new Date(Date.now()+3*3600000+86400000).toISOString().slice(0,10);
    const r = await f.call('POST', `/api/admin/rent/leases/${l.id}/transfer`, { newPropertyUnitId: destinationUnit.id, newMeterCode: 'RENEW-1', newUnitLabel: 'R-01', newRentAccountRef: 'RENT-RENEW2', rentAmount: 5200, billingFrequency: 'monthly', startDate: moveIn, dueDay: 1 }, 'manager', 'renewal-manager');
    assert.equal(r.statusCode, 201);
    assert.equal(r.body.previousDestinationLoginDisabled, false);
    assert.equal((await f.query('SELECT disabled FROM users WHERE id=$1',[user.id])).rows[0].disabled, false);
    assert.equal((await f.query('SELECT count(*)::int n FROM sessions WHERE user_id=$1',[user.id])).rows[0].n, 1);
    const current = (await f.query("SELECT id FROM rent_leases WHERE meter_code='RENEW-1' AND start_date<=current_date AND (end_date IS NULL OR end_date>=current_date) ORDER BY start_date DESC LIMIT 1", [])).rows[0];
    assert.equal(current.id, l.id);
  } finally { await f.close(); }
});

test('property units can be moved between properties only while vacant and cannot be disabled while occupied', async () => {
  const f = await fixture();
  try {
    const p1 = (await f.query("INSERT INTO properties(name) VALUES('Block A') RETURNING id", [])).rows[0];
    const p2 = (await f.query("INSERT INTO properties(name) VALUES('Block B') RETURNING id", [])).rows[0];
    await f.query("INSERT INTO meters(meter_code,tenant_name,flat) VALUES('UNIT-1','Unit Tenant','A1')");
    let r = await f.call('POST', '/api/admin/rent/units', { propertyId: p1.id, meterCode: 'UNIT-1', unitLabel: 'A1', status: 'available' }, 'manager', 'property-manager');
    assert.equal(r.statusCode, 201);
    const unitId = r.body.unit.id;
    r = await f.call('PATCH', `/api/admin/rent/units/${unitId}`, { propertyId: p2.id, meterCode: 'UNIT-1', unitLabel: 'B1', status: 'available' }, 'manager', 'property-manager');
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.unit.property_id, p2.id);
    const l = (await f.query("INSERT INTO rent_leases(meter_code,tenant_name,unit_label,rent_account_ref,rent_amount,billing_frequency,start_date,due_day,property_unit_id) VALUES('UNIT-1','Unit Tenant','B1','RENT-UNIT01',4000,'monthly',current_date,1,$1) RETURNING id", [unitId])).rows[0];
    r = await f.call('PATCH', `/api/admin/rent/units/${unitId}`, { propertyId: p1.id, meterCode: 'UNIT-1', unitLabel: 'A1', status: 'available' }, 'manager', 'property-manager');
    assert.equal(r.statusCode, 409);
    r = await f.call('PATCH', `/api/admin/rent/units/${unitId}`, { propertyId: p2.id, meterCode: 'UNIT-1', unitLabel: 'B1', status: 'unavailable' }, 'manager', 'property-manager');
    assert.equal(r.statusCode, 409);
    assert.ok(l.id);
  } finally { await f.close(); }
});

test('caretaker role can read occupancy and unit records but cannot edit units', async () => {
  const f = await fixture();
  try {
    const p = (await f.query("INSERT INTO properties(name) VALUES('Caretaker Property') RETURNING id", [])).rows[0];
    const u = (await f.query("INSERT INTO property_units(property_id,unit_label,status) VALUES($1,'C-01','available') RETURNING id", [p.id])).rows[0];
    let r = await f.call('GET', '/api/admin/rent/occupancy', {}, 'caretaker', 'caretaker-1', {}, [p.id]);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.items[0].property_name, 'Caretaker Property');
    r = await f.call('GET', '/api/admin/rent/units', {}, 'caretaker', 'caretaker-1', {}, [p.id]);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.items.length, 1);
    r = await f.call('PATCH', `/api/admin/rent/units/${u.id}`, { propertyId: p.id, unitLabel: 'C-01', status: 'unavailable' }, 'caretaker', 'caretaker-1');
    assert.equal(r.statusCode, 403);
  } finally { await f.close(); }
});

test('cross-unit transfer keeps outgoing access until move-out then scheduled worker revokes it', async () => {
  const f = await fixture();
  try {
    await f.query("INSERT INTO meters(meter_code,tenant_name,flat) VALUES('MOVE-OLD','Moving Tenant','M-01'),('MOVE-NEW','Previous Occupant','M-02')");
    const property=(await f.query("INSERT INTO properties(name) VALUES('Move Property') RETURNING id",[])).rows[0];
    const destinationUnit=(await f.query("INSERT INTO property_units(property_id,meter_code,unit_label) VALUES($1,'MOVE-OLD','M-01'),($1,'MOVE-NEW','M-02') RETURNING id",[property.id])).rows[1];
    const l = (await f.query("INSERT INTO rent_leases(meter_code,tenant_name,unit_label,rent_account_ref,rent_amount,billing_frequency,start_date,due_day,property_unit_id) VALUES('MOVE-OLD','Moving Tenant','M-01','RENT-MOVE01',5000,'monthly',current_date-interval '20 days',1,(SELECT id FROM property_units WHERE meter_code='MOVE-OLD')) RETURNING *", [])).rows[0];
    const oldUser=(await f.query("INSERT INTO users(meter_code,username,password_hash) VALUES('MOVE-OLD','old.tenant','scrypt$dummy') RETURNING id",[])).rows[0];
    const newUser=(await f.query("INSERT INTO users(meter_code,username,password_hash) VALUES('MOVE-NEW','new.previous','scrypt$dummy') RETURNING id",[])).rows[0];
    await f.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES('move-old-session',$1,now()+interval '1 day'),('move-new-session',$2,now()+interval '1 day')",[oldUser.id,newUser.id]);
    const moveIn=new Date(Date.now()+3*3600000+3*86400000).toISOString().slice(0,10);
    const r=await f.call('POST',`/api/admin/rent/leases/${l.id}/transfer`,{newPropertyUnitId:destinationUnit.id,newMeterCode:'MOVE-NEW',newUnitLabel:'M-02',newRentAccountRef:'RENT-MOVE02',rentAmount:5200,billingFrequency:'monthly',startDate:moveIn,dueDay:1},'manager','move-manager');
    assert.equal(r.statusCode,201);
    assert.equal((await f.query('SELECT disabled FROM users WHERE id=$1',[oldUser.id])).rows[0].disabled,false);
    assert.equal((await f.query('SELECT disabled FROM users WHERE id=$1',[newUser.id])).rows[0].disabled,true);
    const yesterday=new Date(new Date(today()+'T00:00:00Z').getTime()-86400000).toISOString().slice(0,10);
    await f.query('UPDATE rent_leases SET end_date=$2::date WHERE id=$1',[l.id,yesterday]);
    await runRentAutomation(f.pool,{});
    assert.equal((await f.query('SELECT disabled FROM users WHERE id=$1',[oldUser.id])).rows[0].disabled,true);
    assert.equal((await f.query('SELECT count(*)::int n FROM sessions WHERE user_id=$1',[oldUser.id])).rows[0].n,0);
  } finally { await f.close(); }
});

test('rent-only tenancy transfer creates a valid customer login without a Hydro meter', async () => {
  const f = await fixture();
  try {
    const property=(await f.query("INSERT INTO properties(name) VALUES('Rent Only Transfer Property') RETURNING id",[])).rows[0];
    const oldUnit=(await f.query("INSERT INTO property_units(property_id,unit_label,status) VALUES($1,'ROOM-OLD','available') RETURNING id",[property.id])).rows[0];
    const newUnit=(await f.query("INSERT INTO property_units(property_id,unit_label,status) VALUES($1,'ROOM-NEW','available') RETURNING id",[property.id])).rows[0];
    const old=(await f.query("INSERT INTO rent_leases(meter_code,tenant_name,unit_label,rent_account_ref,rent_amount,billing_frequency,start_date,due_day,property_unit_id) VALUES(NULL,'Rent Only Tenant','ROOM-OLD','RENT-OLDX',4000,'monthly',current_date-interval '30 days',1,$1) RETURNING *",[oldUnit.id])).rows[0];
    const moveIn=new Date(Date.now()+3*3600000+86400000).toISOString().slice(0,10);
    const r=await f.call('POST',`/api/admin/rent/leases/${old.id}/transfer`,{newPropertyUnitId:newUnit.id,newUnitLabel:'ROOM-NEW',newRentAccountRef:'RENT-NEWX',rentAmount:4500,billingFrequency:'monthly',startDate:moveIn,dueDay:1},'manager','rent-only-transfer-manager');
    assert.equal(r.statusCode,201);
    assert.equal(r.body.newLease.meter_code,null);
    assert.equal(r.body.temporaryCredentials.username,'RENT-NEWX');
    assert.ok(r.body.temporaryCredentials.password.length>=20);
    const login=(await f.query("SELECT password_hash,must_change,disabled,rent_lease_id FROM users WHERE username='RENT-NEWX'",[])).rows[0];
    assert.match(login.password_hash,/^scrypt\$[^$]+\$[^$]+$/);
    assert.equal(login.must_change,true);
    assert.equal(login.disabled,false);
    assert.equal(login.rent_lease_id,r.body.newLease.id);
  } finally { await f.close(); }
});

test('standalone property units support meterless rent tenancies and tenant logins', async () => {
  const f = await fixture();
  try {
    const property = (await f.query("INSERT INTO properties(name,address) VALUES('Standalone Rent Property','Nairobi') RETURNING id")).rows[0];
    const unit = (await f.query("INSERT INTO property_units(property_id,meter_code,unit_label,status) VALUES($1,NULL,'Shop 01','available') RETURNING id", [property.id])).rows[0];
    const lease = (await f.query(`INSERT INTO rent_leases(meter_code,tenant_name,unit_label,rent_account_ref,rent_amount,billing_frequency,start_date,due_day,property_unit_id)
      VALUES(NULL,'Rent Only Tenant','Shop 01','RENT-SHOP1',12000,'monthly',$1::date,1,$2) RETURNING *`, [today(), unit.id])).rows[0];
    const user = (await f.query(`INSERT INTO users(meter_code,rent_lease_id,username,password_hash,must_change)
      VALUES(NULL,$1,'RENT-SHOP1','scrypt$test$hash',true) RETURNING *`, [lease.id])).rows[0];
    await f.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES('rent-only-session',$1,now()+interval '1 day')", [user.id]);
    assert.equal(lease.meter_code, null);
    assert.equal(user.rent_lease_id, lease.id);
    assert.equal((await f.query("SELECT count(*)::int n FROM sessions s JOIN users u ON u.id=s.user_id JOIN rent_leases l ON l.id=u.rent_lease_id WHERE s.token_hash='rent-only-session' AND l.id=$1 AND l.status='active'", [lease.id])).rows[0].n, 1);
    assert.ok(await generateCharges(f.pool, lease.id));
    assert.ok((await f.query('SELECT count(*)::int n FROM rent_charges WHERE lease_id=$1', [lease.id])).rows[0].n > 0);
    await assert.rejects(() => f.query("INSERT INTO users(meter_code,username,password_hash) VALUES(NULL,'INVALID-NO-LEASE','scrypt$test$hash')"), /users_customer_identity_check/);
    await assert.rejects(() => f.query("INSERT INTO rent_leases(meter_code,tenant_name,unit_label,rent_account_ref,rent_amount,billing_frequency,start_date,due_day,property_unit_id) VALUES(NULL,'Second Tenant','Shop 01','RENT-SHOP2',10000,'monthly',$1::date,1,$2)", [today(), unit.id]), /rent_leases_active_property_unit_uidx/);
  } finally { await f.close(); }
});

test('tenancy creation inherits the registered unit meter when the form omits it', async () => {
  const f=await fixture();
  try {
    f.registerCoreRentRoutes();
    const property=(await f.query("INSERT INTO properties(name) VALUES('Meter Mapping Property') RETURNING id",[])).rows[0];
    await f.query("INSERT INTO meters(meter_code,tenant_name,flat,phone) VALUES('UNIT-METER-7','Previous Tenant','U-07','254700000001')",[]);
    const unit=(await f.query("INSERT INTO property_units(property_id,meter_code,unit_label) VALUES($1,'UNIT-METER-7','U-07') RETURNING id",[property.id])).rows[0];
    const r=await f.call('POST','/api/admin/rent/leases',{
      propertyUnitId:unit.id,tenantName:'New Tenant',tenantIdNumber:'12345678',unitLabel:'U-07',rentAccountRef:'RENT-UNIT07',
      rentAmount:7000,billingFrequency:'monthly',startDate:today(),dueDay:1,tenantPhone:'0700000002'
    },'manager','unit-meter-manager');
    assert.equal(r.statusCode,200,JSON.stringify(r.body));
    assert.equal(r.body.lease.meter_code,'UNIT-METER-7');
    assert.equal(r.body.lease.national_id_masked,'•••••678');
    assert.equal(r.body.lease.national_id_ciphertext,undefined);
    const encryptedId=(await f.query('SELECT national_id_ciphertext FROM rent_leases WHERE id=$1',[r.body.lease.id])).rows[0].national_id_ciphertext;
    assert.equal(decryptNationalId(encryptedId),'12345678');
    assert.equal(r.body.temporaryCredentials.username,'RENT-UNIT07');
    const user=(await f.query("SELECT meter_code,rent_lease_id,disabled FROM users WHERE username='RENT-UNIT07'",[])).rows[0];
    assert.equal(user.meter_code,'UNIT-METER-7');
    assert.equal(user.rent_lease_id,r.body.lease.id);
    assert.equal(user.disabled,false);
  } finally { await f.close(); }
});

test('rent reconciliation only accepts unresolved payments and protects receipt history across ledgers', async () => {
  const f=await fixture();
  try {
    f.registerCoreRentRoutes();
    const l=await f.lease({meter:'RECON-METER-1',ref:'RENT-RECON1'});
    await f.query("INSERT INTO transactions(meter_number,phone,amount,status,mpesa_receipt) VALUES('RECON-METER-1','254700000001',5000,'PAID','WATERREC001')",[]);
    const payment=(await f.query("INSERT INTO rent_payments(lease_id,rent_account_ref,payer_phone,amount,method,status) VALUES($1,$2,'254700000001',5000,'mpesa_stk','review') RETURNING id",[l.id,l.rent_account_ref])).rows[0];
    const collision=await f.call('POST','/api/admin/rent/payments/'+payment.id+'/reconcile',{
      rentAccountRef:l.rent_account_ref,verificationNote:'Checked Safaricom statement and confirmed receipt.',
      mpesaReceipt:'WATERREC001',verifiedAmount:5000
    },'finance','finance-reviewer');
    assert.equal(collision.statusCode,409);
    assert.equal((await f.query('SELECT status,mpesa_receipt FROM rent_payments WHERE id=$1',[payment.id])).rows[0].status,'review');

    const accepted=await f.call('POST','/api/admin/rent/payments/'+payment.id+'/reconcile',{
      rentAccountRef:l.rent_account_ref,verificationNote:'Checked Safaricom statement and confirmed receipt.',
      mpesaReceipt:'RENTREC001',verifiedAmount:5000
    },'finance','finance-reviewer');
    assert.equal(accepted.statusCode,200,JSON.stringify(accepted.body));
    const saved=(await f.query('SELECT status,mpesa_receipt FROM rent_payments WHERE id=$1',[payment.id])).rows[0];
    assert.equal(saved.mpesa_receipt,'RENTREC001');
    assert.ok(['allocated','confirmed'].includes(saved.status));
    assert.equal((await f.query('SELECT count(*)::int n FROM rent_receipts WHERE payment_id=$1',[payment.id])).rows[0].n,1);

    const replay=await f.call('POST','/api/admin/rent/payments/'+payment.id+'/reconcile',{
      rentAccountRef:l.rent_account_ref,verificationNote:'Attempted to replace an already verified receipt.',
      mpesaReceipt:'RENTREC002',verifiedAmount:5000
    },'finance','finance-reviewer');
    assert.equal(replay.statusCode,409);
    assert.equal((await f.query('SELECT mpesa_receipt FROM rent_payments WHERE id=$1',[payment.id])).rows[0].mpesa_receipt,'RENTREC001');
    assert.equal((await f.query('SELECT count(*)::int n FROM rent_receipts WHERE payment_id=$1',[payment.id])).rows[0].n,1);
  } finally { await f.close(); }
});

test('tenant move-out notice enforces one calendar month and records the intended end date', async () => {
  const f = await fixture();
  try {
    const l = await f.lease({ meter: 'NOTICE-PERIOD-1', ref: 'RENT-NOTICE1' });
    const noticeDate = today();
    const earliest = addCalendarMonth(noticeDate);
    const tooEarly = new Date(new Date(earliest+'T00:00:00Z').getTime()-86400000).toISOString().slice(0,10);
    let r = await f.call('POST', `/api/admin/rent/leases/${l.id}/notice-date`, { noticeDate, noticeEndDate: tooEarly }, 'manager', 'notice-manager');
    assert.equal(r.statusCode, 400);
    assert.match(r.body.message, /one calendar month/i);
    r = await f.call('POST', `/api/admin/rent/leases/${l.id}/notice-date`, { noticeDate }, 'manager', 'notice-manager');
    assert.equal(r.statusCode, 200);
    assert.equal(new Date(r.body.lease.notice_date).toISOString().slice(0,10), noticeDate);
    assert.equal(new Date(r.body.lease.notice_end_date).toISOString().slice(0,10), earliest);
  } finally { await f.close(); }
});


test('new rent audit events record the authenticated actor and immutable event context', async () => {
  const f = await fixture();
  try {
    const l = await f.lease({ meter: 'AUDIT-ATTR-1', ref: 'RENT-AUDIT1' });
    const r = await f.call('POST', `/api/admin/rent/leases/${l.id}/notice-date`, { noticeDate: today() }, 'manager', 'audit.manager');
    assert.equal(r.statusCode, 200);
    const event = (await f.query("SELECT actor_id,actor_name,actor_role,actor_username,actor_source,entity_type,entity_id,created_at FROM admin_actions WHERE action='RENT_NOTICE_DATE_SET' ORDER BY id DESC LIMIT 1", [])).rows[0];
    assert.equal(event.actor_id, 'audit.manager');
    assert.equal(event.actor_name, 'audit.manager');
    assert.equal(event.actor_role, 'manager');
    assert.equal(event.actor_username, 'audit.manager');
    assert.equal(event.actor_source, 'staff_session');
    assert.equal(event.entity_type, 'tenancy');
    assert.equal(event.entity_id, l.id);
    assert.ok(event.created_at);
  } finally { await f.close(); }
});


test('internet service ledger stays separate and approved internet credit can move to rent', async () => {
 const f=await fixture();try{
  const l=await f.lease();
  const charge=await f.call('POST','/api/admin/rent/service-charges/'+l.id,{amount:1000,description:'Internet — December',periodStart:today(),periodEnd:today(),dueDate:today()},'manager','manager-1');
  assert.equal(charge.statusCode,201);
  const payment=await f.call('POST','/api/admin/rent/service-payments/'+l.id,{amount:1200,method:'mpesa',reference:'INTERNET-MPESA-001',paymentDate:today(),note:'Verified against M-Pesa statement'},'finance','finance-1');
  assert.equal(payment.statusCode,201);
  assert.equal(payment.body.unallocatedCredit,200);
  const request=await f.call('POST','/api/admin/rent/service-reallocations/'+l.id,{direction:'internet_to_rent',amount:150,note:'Tenant requested approved transfer of service credit'},'manager','manager-1');
  assert.equal(request.statusCode,201);
  const approved=await f.call('POST','/api/admin/rent/approvals/'+request.body.approval.id+'/decide',{decision:'approved',note:'Verified service credit and approved'},'finance','finance-2');
  assert.equal(approved.statusCode,200);
  const ledger=await f.call('GET','/api/admin/rent/service-ledger/'+l.id,{},'manager','manager-1');
  assert.equal(ledger.body.balance,-50);
  const rentCredit=await f.query("SELECT COALESCE(sum(amount),0)::int n FROM rent_payments WHERE lease_id=$1 AND method='credit_adjustment'",[l.id]);
  assert.equal(rentCredit.rows[0].n,150);
 }finally{await f.close();}
});

test('tenancy policy settings require complete owner-entered terms and are owner-only', async () => {
 const f=await fixture();try{
  const denied=await f.call('PATCH','/api/admin/rent/terms',{noticePeriodMonths:1,renewalTermMonths:12,depositRefundDays:30,depositPolicyText:'Deposit policy text that is sufficiently long.',renewalPolicyText:'Renewal policy text that is sufficiently long.'},'manager','manager-1');
  assert.equal(denied.statusCode,403);
  const saved=await f.call('PATCH','/api/admin/rent/terms',{noticePeriodMonths:1,renewalTermMonths:12,depositRefundDays:30,depositPolicyText:'Deposit is held separately and only lawful, evidenced deductions may be applied before refund.',renewalPolicyText:'Renewal is subject to written agreement, confirmation of rent and any updated terms before the renewed term begins.'},'owner','owner-1');
  assert.equal(saved.statusCode,200);
  assert.ok(saved.body.settings.terms_approved_at);
  assert.equal(saved.body.settings.notice_period_months,1);
 }finally{await f.close();}
});

test('finance staff cannot edit notification templates or access SMS test controls', () => {
 assert.equal(staffRouteAllowed('finance','PATCH','/rent/notifications/templates/before_due/sms'),false);
 assert.equal(staffRouteAllowed('finance','POST','/rent/notifications/test'),false);
 assert.equal(staffRouteAllowed('manager','PATCH','/rent/notifications/templates/before_due/sms'),true);
 assert.equal(staffRouteAllowed('manager','POST','/rent/notifications/test'),false);
 assert.equal(staffRouteAllowed('owner','POST','/rent/notifications/test'),true);
 assert.equal(staffRouteAllowed('owner','GET','/staff'),true);
 assert.equal(staffRouteAllowed('owner','POST','/staff/mfa/setup'),true);
 assert.equal(staffRouteAllowed('owner','GET','/tenant-accounts'),true);
 assert.equal(staffRouteAllowed('owner','POST','/tenant-accounts/leases/lease-1/create'),true);
 assert.equal(staffRouteAllowed('owner','POST','/tenant-accounts/user-1/reset'),true);
 assert.equal(staffRouteAllowed('owner','POST','/tenant-accounts/user-1/disable'),true);
 assert.equal(staffRouteAllowed('owner','POST','/meters/sync'),true);
 assert.equal(staffRouteAllowed('owner','POST','/logins/create'),true);
 assert.equal(staffRouteAllowed('manager','GET','/tenant-accounts'),false);
 assert.equal(staffRouteAllowed('caretaker','POST','/tenant-accounts/user-1/reset'),false);
});

test('manager cannot access finance-only payment, reconciliation, receipt or reporting routes', () => {
 const deniedGet=[
  '/rent/payments/all','/rent/payments/unallocated','/rent/receipts',
  '/rent/receipts/receipt-1/pdf','/rent/reports','/rent/reports/export',
  '/rent/reports/extended','/rent/deposits/refunds/pending','/rent/credit-refunds'
 ];
 for(const path of deniedGet)assert.equal(staffRouteAllowed('manager','GET',path),false,path);
 const deniedPost=[
  '/rent/payments/manual','/rent/payments/payment-1/reconcile',
  '/rent/deposits/lease-1/receive','/rent/credit-refunds/refund-1/cancel'
 ];
 for(const path of deniedPost)assert.equal(staffRouteAllowed('manager','POST',path),false,path);
 assert.equal(staffRouteAllowed('manager','PATCH','/rent/payments/reports/report-1'),false);
 // Managers retain operational context and can submit requests for independent approval.
 assert.equal(staffRouteAllowed('manager','GET','/rent/payments/reports'),true);
 assert.equal(staffRouteAllowed('manager','GET','/rent/reports/ageing'),true);
 assert.equal(staffRouteAllowed('manager','POST','/rent/approvals'),true);
 assert.equal(staffRouteAllowed('manager','POST','/rent/leases/lease-1/notice-date'),true);
 // Finance retains the finance workflows; caretaker remains restricted.
 assert.equal(staffRouteAllowed('finance','POST','/rent/payments/manual'),true);
 assert.equal(staffRouteAllowed('finance','POST','/rent/payments/payment-1/reconcile'),true);
 assert.equal(staffRouteAllowed('finance','PATCH','/rent/payments/reports/report-1'),true);
 assert.equal(staffRouteAllowed('caretaker','GET','/rent/receipts'),false);
});

test('notification drafts are disabled until separately approved by the owner', async () => {
 const f=await fixture();try{
  const before=await f.call('GET','/api/admin/rent/notifications/config',{},'manager','manager-1');
  assert.equal(before.statusCode,200);
  const draft=await f.call('PATCH','/api/admin/rent/notifications/templates/before_due/sms',{subject:'',body:'Hello {tenant_name}, your rent is due on {due_date}. Reference {rent_account_ref}.'},'manager','manager-1');
  assert.equal(draft.statusCode,200);
  assert.equal(draft.body.template.enabled,false);
  const selfApprove=await f.call('POST','/api/admin/rent/notifications/templates/before_due/sms/approve',{},'owner','manager-1');
  assert.equal(selfApprove.statusCode,409,'notification template approval remains owner-only');
  const approved=await f.call('POST','/api/admin/rent/notifications/templates/before_due/sms/approve',{},'owner','owner-1');
  assert.equal(approved.statusCode,200);
  assert.equal(approved.body.template.enabled,true);
 }finally{await f.close();}
});

test('manager approval inbox is limited to requests they submitted and managers cannot decide requests', async () => {
 const f=await fixture();try{
  const l=await f.lease();
  const own=await f.call('POST','/api/admin/rent/approvals',{actionType:'rent_adjustment',leaseId:l.id,payload:{amount:500,kind:'credit'},reason:'Manager requests a verified rent credit adjustment'},'manager','manager-inbox');
  assert.equal(own.statusCode,201);
  const other=await f.call('POST','/api/admin/rent/approvals',{actionType:'rent_adjustment',leaseId:l.id,payload:{amount:300,kind:'debit'},reason:'Finance records an independent adjustment request'},'finance','finance-inbox');
  assert.equal(other.statusCode,201);
  const managerInbox=await f.call('GET','/api/admin/rent/approvals',{},'manager','manager-inbox');
  assert.equal(managerInbox.statusCode,200);
  assert.deepEqual(managerInbox.body.items.map(x=>x.id),[own.body.approval.id]);
  const financeInbox=await f.call('GET','/api/admin/rent/approvals',{},'finance','finance-inbox');
  assert.equal(financeInbox.statusCode,200);
  assert.ok(financeInbox.body.items.some(x=>x.id===own.body.approval.id));
  assert.ok(financeInbox.body.items.some(x=>x.id===other.body.approval.id));
  const forbidden=await f.call('POST','/api/admin/rent/approvals/'+own.body.approval.id+'/decide',{decision:'approved',note:'Reviewed supporting evidence and approve request'},'manager','manager-reviewer');
  assert.equal(forbidden.statusCode,403);
 }finally{await f.close();}
});

test('rent waivers require independent approval and post a distinct fully allocated ledger transaction', async () => {
 const f=await fixture();try{
  const l=await f.lease({rent:5000,start:today()});
  await generateCharges(f.pool,l.id);
  const request=await f.call('POST','/api/admin/rent/approvals',{
   actionType:'rent_waiver',leaseId:l.id,payload:{amount:1250,note:'Approved partial waiver after documented review'},
   reason:'Owner-approved rent relief for verified tenant hardship'
  },'manager','waiver-maker');
  assert.equal(request.statusCode,201);
  const selfApprove=await f.call('POST','/api/admin/rent/approvals/'+request.body.approval.id+'/decide',
   {decision:'approved',note:'I am the maker and cannot approve'},'manager','waiver-maker');
  assert.equal(selfApprove.statusCode,403,'manager cannot make financial approval decisions');
  const approved=await f.call('POST','/api/admin/rent/approvals/'+request.body.approval.id+'/decide',
   {decision:'approved',note:'Independent approval after reviewing supporting evidence'},'finance','finance-checker');
  assert.equal(approved.statusCode,200);
  const waiver=await f.query('SELECT w.amount,w.note,p.method,p.status,p.raw_payload FROM rent_waivers w JOIN rent_payments p ON p.id=w.payment_id WHERE w.approval_id=$1',[request.body.approval.id]);
  assert.equal(waiver.rows.length,1);
  assert.equal(Number(waiver.rows[0].amount),1250);
  assert.equal(waiver.rows[0].method,'credit_adjustment');
  assert.equal(waiver.rows[0].raw_payload.source,'approved_rent_waiver');
  const allocated=await f.query('SELECT COALESCE(sum(a.amount),0)::int n FROM rent_allocations a JOIN rent_waivers w ON w.payment_id=a.payment_id WHERE w.approval_id=$1 AND a.reversed_at IS NULL',[request.body.approval.id]);
  assert.equal(Number(allocated.rows[0].n),1250);
  const remaining=await f.query('SELECT COALESCE(sum(c.amount-COALESCE(a.paid,0)),0)::int n FROM rent_charges c LEFT JOIN (SELECT charge_id,sum(amount) paid FROM rent_allocations WHERE reversed_at IS NULL GROUP BY charge_id) a ON a.charge_id=c.id WHERE c.lease_id=$1 AND c.voided_at IS NULL AND c.due_date<=$2::date',[l.id,today()]);
  assert.equal(Number(remaining.rows[0].n),3750);
 }finally{await f.close();}
});

test('manager rent permissions use an explicit allowlist and deny sensitive or future routes by default', () => {
 const allowedGet=[
  '/rent/meters','/rent/properties','/rent/units','/rent/occupancy','/rent/leases',
  '/rent/payments/reports','/rent/reports/ageing','/rent/reports/ageing.csv','/rent/disputes','/rent/approvals',
  '/rent/followups','/rent/followups/assignees','/rent/notices','/rent/terms',
  '/rent/notifications/config','/rent/notifications/templates','/rent/service-ledger/lease-1',
  '/rent/leases/lease-1/scheduled-changes','/rent/agreements/lease-1','/rent/agreements/agreement-1/file'
 ];
 for(const path of allowedGet)assert.equal(staffRouteAllowed('manager','GET',path),true,path);
 const deniedGet=[
  '/rent/payments/all','/rent/payments/unallocated','/rent/receipts','/rent/receipts/receipt-1/pdf',
  '/rent/reports','/rent/reports/export','/rent/reports/extended',
  '/rent/deposits/lease-1','/rent/deposits/refunds/pending','/rent/settlements',
  '/rent/settlements/settlement-1/statement','/rent/settlements/settlement-1/statement.pdf',
  '/rent/payment-plans','/rent/credit-refunds','/rent/new-sensitive-endpoint'
 ];
 for(const path of deniedGet)assert.equal(staffRouteAllowed('manager','GET',path),false,path);
 const allowedPost=[
  '/rent/properties','/rent/units','/rent/units/sync','/rent/leases',
  '/rent/leases/lease-1/generate','/rent/leases/lease-1/transfer',
  '/rent/leases/lease-1/scheduled-changes','/rent/leases/lease-1/notice-date',
  '/rent/approvals','/rent/settlements/lease-1','/rent/disputes/lease-1',
  '/rent/payment-plans/lease-1','/rent/notices/lease-1','/rent/notices/notice-1/send',
  '/rent/service-charges/lease-1','/rent/service-reallocations/lease-1',
  '/rent/agreements/lease-1','/rent/agreements/agreement-1/issue'
 ];
 for(const path of allowedPost)assert.equal(staffRouteAllowed('manager','POST',path),true,path);
 const deniedPost=[
  '/rent/payments/manual','/rent/payments/payment-1/reconcile',
  '/rent/deposits/lease-1/receive','/rent/deposits/refunds/refund-1/mark-paid',
  '/rent/approvals/approval-1/decide','/rent/credit-refunds/refund-1/mark-paid',
  '/rent/credit-refunds/refund-1/cancel','/rent/bank-imports',
  '/rent/new-sensitive-endpoint'
 ];
 for(const path of deniedPost)assert.equal(staffRouteAllowed('manager','POST',path),false,path);
 const allowedPatch=[
  '/rent/leases/lease-1','/rent/units/unit-1','/rent/disputes/dispute-1',
  '/rent/followups/followup-1','/rent/notifications/templates/before_due/sms'
 ];
 for(const path of allowedPatch)assert.equal(staffRouteAllowed('manager','PATCH',path),true,path);
 const deniedPatch=[
  '/rent/payments/reports/report-1','/rent/settings','/rent/terms',
  '/rent/notifications/templates/before_due/sms/approve','/rent/new-sensitive-endpoint'
 ];
 for(const path of deniedPatch)assert.equal(staffRouteAllowed('manager','PATCH',path),false,path);
 assert.equal(staffRouteAllowed('manager','DELETE','/rent/leases/lease-1'),false);
 assert.equal(staffRouteAllowed('manager','GET','/rent/new-sensitive-endpoint'),false);
});

test('finance retains finance permissions while caretaker remains assigned-property read-only', () => {
 assert.equal(staffRouteAllowed('finance','POST','/rent/payments/manual'),true);
 assert.equal(staffRouteAllowed('finance','GET','/rent/reports/ageing.csv'),true);
 assert.equal(staffRouteAllowed('finance','GET','/rent/deposits/lease-1'),true);
 assert.equal(staffRouteAllowed('finance','GET','/rent/settlements'),true);
 assert.equal(staffRouteAllowed('caretaker','GET','/rent/leases'),true);
 assert.equal(staffRouteAllowed('caretaker','GET','/rent/payments/all'),false);
 assert.equal(staffRouteAllowed('caretaker','PATCH','/rent/units/unit-1'),false);
});


test('failed final-settlement approval creation rolls back lease end date and generated charges', async () => {
  const f = await fixture();
  try {
    const l = await f.lease({ start: today() });
    const connect = f.pool.connect;
    f.pool.connect = async () => {
      const client = await connect();
      return {
        query: async (sql, args) => {
          if (sql.includes('INSERT INTO rent_approvals')) throw new Error('simulated approval insert failure');
          return client.query(sql, args);
        },
        release: () => client.release()
      };
    };
    const r = await f.call('POST', `/api/admin/rent/settlements/${l.id}`, { endDate: today() }, 'manager', 'settlement-maker');
    assert.equal(r.statusCode, 500);
    const lease = (await f.query('SELECT end_date,status FROM rent_leases WHERE id=$1', [l.id])).rows[0];
    assert.equal(lease.end_date, null, 'failed preparation must not leave a move-out date behind');
    assert.equal(lease.status, 'active');
    assert.equal(Number((await f.query('SELECT count(*)::int n FROM rent_settlements WHERE lease_id=$1', [l.id])).rows[0].n), 0);
    assert.equal(Number((await f.query('SELECT count(*)::int n FROM rent_charges WHERE lease_id=$1', [l.id])).rows[0].n), 0,
      'charges generated during a failed preparation must roll back with the settlement');
  } finally {
    await f.close();
  }
});


test('tenant and CSV rent statements reconcile reversed payments and rent-to-internet transfers', async () => {
  const f = await fixture();
  try {
    const l = await f.lease({ start: '2026-10-01' });
    const charge = (await f.query(`INSERT INTO rent_charges(lease_id,period_start,period_end,due_date,amount,charge_type)
      VALUES($1,'2026-11-01','2026-11-30','2026-11-01',1000,'rent') RETURNING id`, [l.id])).rows[0];
    const payment = (await f.query(`INSERT INTO rent_payments(lease_id,rent_account_ref,amount,method,status,transaction_time,external_reference)
      VALUES($1,$2,1000,'manual','reversed','2026-11-05','MANUAL-REVERSED-1') RETURNING id`, [l.id,l.rent_account_ref])).rows[0];
    await f.query('INSERT INTO rent_allocations(payment_id,charge_id,amount,reversed_at) VALUES($1,$2,1000,now())', [payment.id,charge.id]);
    const approval = (await f.query(`INSERT INTO rent_approvals(action_type,lease_id,reason,requested_by,requested_by_name,requested_by_role,status)
      VALUES('rent_to_internet',$1,'Approved internet reallocation','manager-1','Manager','manager','approved') RETURNING id`, [l.id])).rows[0];
    await f.query(`INSERT INTO rent_service_reallocations(lease_id,direction,amount,approval_id,note,created_by,created_at)
      VALUES($1,'rent_to_internet',200,$2,'Approved transfer to internet','manager-1','2026-11-10T10:00:00Z')`, [l.id,approval.id]);
    const reverseApproval = (await f.query(`INSERT INTO rent_approvals(action_type,lease_id,reason,requested_by,requested_by_name,requested_by_role,status)
      VALUES('internet_to_rent',$1,'Approved internet credit transfer','manager-1','Manager','manager','approved') RETURNING id`, [l.id])).rows[0];
    await f.query(`INSERT INTO rent_payments(lease_id,rent_account_ref,amount,method,status,transaction_time,external_reference)
      VALUES($1,$2,300,'credit_adjustment','confirmed','2026-11-11','INTERNET-CREDIT-TEST')`, [l.id,l.rent_account_ref]);
    await f.query(`INSERT INTO rent_service_reallocations(lease_id,direction,amount,approval_id,note,created_by,created_at)
      VALUES($1,'internet_to_rent',300,$2,'Approved transfer back to rent','manager-1','2026-11-11T10:00:00Z')`, [l.id,reverseApproval.id]);

    const routes = {};
    const app = {
      get: (path, ...handlers) => { routes['GET ' + path] = handlers; },
      post: (path, ...handlers) => { routes['POST ' + path] = handlers; },
      patch: (path, ...handlers) => { routes['PATCH ' + path] = handlers; }
    };
    registerRentRoutes({
      app, pool: f.pool, requireUser: (_req, _res, next) => next(),
      requireReady: (_req, _res, next) => next(), normPhone: () => null,
      darajaPost: async () => ({}), payLimit: null, mpesaShortcode: '000000',
      callbackBaseUrl: 'https://example.invalid', callbackSecret: 'test'
    });
    const invoke = async (key, req) => {
      const handlers = routes[key];
      assert.ok(handlers, 'expected route ' + key);
      const res = {
        statusCode: 200, body: null, headers: {},
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
        send(body) { this.body = body; return this; },
        setHeader(name, value) { this.headers[name] = value; }
      };
      let index = 0;
      const next = async () => { const handler = handlers[index++]; if (handler) await handler(req,res,next); };
      await next();
      return res;
    };
    const statement = await invoke('GET /api/me/rent/statement', {
      user: { rent_lease_id: l.id, meter_code: null }, params: {}, query: {}
    });
    assert.equal(statement.statusCode, 200);
    assert.equal(statement.body.balance, 900,
      'reversed payment must net to zero and the rent-to-internet transfer must remain a rent debit');
    assert.ok(statement.body.entries.some(x => String(x.description).includes('Payment reversal')));
    assert.equal(statement.body.entries.some(x => String(x.description).includes('Internet credit transferred to rent')), false,
      'the internet-to-rent payment credit must not be counted twice in the rent ledger');

    const csv = await invoke('GET /api/admin/rent/reports/export', {
      adminActor: { id: 'owner', role: 'owner', displayName: 'Owner' },
      params: {}, query: { type: 'statements', leaseId: l.id, from: '2026-12-01', to: '2026-12-12' }
    });
    assert.equal(csv.statusCode, 200, JSON.stringify(csv.body));
    assert.match(String(csv.body), /\"Opening balance KSh\",\"900\"/);
    assert.match(String(csv.body), /\"Closing balance KSh\",\"900\"/);
    const periodCsv = await invoke('GET /api/admin/rent/reports/export', {
      adminActor: { id: 'owner', role: 'owner', displayName: 'Owner' },
      params: {}, query: { type: 'statements', leaseId: l.id, from: '2026-11-01', to: '2026-11-30' }
    });
    assert.equal(periodCsv.statusCode, 200, JSON.stringify(periodCsv.body));
    assert.match(String(periodCsv.body), /Rent credit transferred to internet/);
    assert.doesNotMatch(String(periodCsv.body), /Internet credit transferred to rent/,
      'internet-to-rent is represented by its credit-adjustment payment, not a second rent-ledger entry');
    assert.match(String(periodCsv.body), /\"Closing balance KSh\",\"900\"/);
  } finally {
    await f.close();
  }
});


test('manager can requeue an insufficient-balance reminder after provider top-up', async () => {
  const f = await fixture();
  try {
    const l = await f.lease();
    const charge = (await f.query(`INSERT INTO rent_charges(lease_id,period_start,period_end,due_date,amount,charge_type)
      VALUES($1,$2,$2,$2,1000,'rent') RETURNING id`, [l.id,today()])).rows[0];
    const failed = (await f.query(`INSERT INTO rent_reminder_jobs(lease_id,charge_id,reminder_type,channel,scheduled_for,status,attempts,last_error)
      VALUES($1,$2,'overdue_3','sms',$3,'failed',4,'There is not enough balance available to send this message.') RETURNING id`, [l.id,charge.id,today()])).rows[0];
    const r = await f.call('POST', `/api/admin/rent/reminders/${failed.id}/retry`, {}, 'manager', 'manager-1');
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.item.status, 'queued');
    assert.equal(r.body.item.attempts, 0);
    assert.equal(r.body.item.last_error, null);

    const blocked = (await f.query(`INSERT INTO rent_reminder_jobs(lease_id,charge_id,reminder_type,channel,scheduled_for,status,attempts,last_error)
      VALUES($1,$2,'overdue_7','sms',$3,'failed',4,'Provider returned HTTP 503') RETURNING id`, [l.id,charge.id,today()])).rows[0];
    const denied = await f.call('POST', `/api/admin/rent/reminders/${blocked.id}/retry`, {}, 'manager', 'manager-1');
    assert.equal(denied.statusCode, 409);
    assert.equal((await f.query('SELECT status,attempts FROM rent_reminder_jobs WHERE id=$1',[blocked.id])).rows[0].status,'failed');
  } finally {
    await f.close();
  }
});


test('rent admin inline JavaScript parses without syntax errors', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8');
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    .map(match => match[1]).filter(source => source.trim());
  assert.ok(scripts.length > 0, 'admin page should contain its inline application script');
  scripts.forEach((source, index) => new vm.Script(source, { filename: 'admin.html:inline-script-' + index }));
});


test('rent navigation is not duplicated and refresh reloads the active section', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8');
  const nav = html.match(/<nav id="tabs"[\s\S]*?<\/nav>/)?.[0] || '';
  assert.ok(nav, 'admin navigation should exist');
  assert.equal((nav.match(/data-rent-page="tenancies"/g) || []).length, 1,
    'Tenancies & schedules must have exactly one navigation entry');
  assert.doesNotMatch(nav, /<span>Rent management<\/span>/,
    'Rent management should be a section heading, not a second link to the tenancies page');
  assert.match(nav, /side-group-heading rent-nav-heading/);
  assert.equal((html.match(/id="refresh"/g) || []).length, 1,
    'the dashboard refresh control must have a unique id');
  assert.match(html, /async function refreshRentView\(\)/);
  assert.match(html, /else if\(section==='tenantAccounts'\)await loadTenantAccounts\(\)/);
  assert.match(html, /else if\(section==='rent'\)await refreshRentView\(\)/);
  assert.match(html, /Current section refreshed\./);
});

test('manager rent UI does not request finance-only queues or show finance actions', () => {
  const html=fs.readFileSync(path.join(__dirname,'..','admin.html'),'utf8');
  assert.ok(html.includes("manager?Promise.resolve({items:[]}):api('/api/admin/rent/payments/unallocated')"));
  assert.ok(html.includes("manager?Promise.resolve({settings:{allocation_rule:'oldest_due_first'}}):api('/api/admin/rent/settings')"));
  assert.ok(html.includes("const tenancy=a.lease_id?"));
  assert.ok(html.includes("staffRole==='manager'?['create','tenancies','reconcile','agreements','operations','notifications']"));
  assert.ok(html.includes("restrictedManagerPaths=new Set(['/api/admin/rent/payments/all','/api/admin/rent/reports/extended','/api/admin/rent/credit-refunds','/api/admin/rent/deposits/refunds/pending','/api/admin/rent/bank-imports'])"));
  assert.ok(html.includes("if(staffRole==='manager'){['opsDepositSave','opsBankImport','opsRefundRefresh']"));
  assert.ok(html.includes("Read only"));
});

test('an open rent dispute holds reminders until a manager resolves it', async () => {
  const f = await fixture();
  try {
    const l = await f.lease({ start: '2026-01-01' });
    await f.query("UPDATE rent_leases SET tenant_phone='+254700000001' WHERE id=$1", [l.id]);
    await f.query(`INSERT INTO rent_charges(lease_id,period_start,period_end,due_date,amount,charge_type)
      VALUES($1,date_trunc('month',$2::date)::date,(date_trunc('month',$2::date)+interval '1 month - 1 day')::date,$2::date-3,5000,'rent')`, [l.id, today()]);
    const opened = await f.call('POST', `/api/admin/rent/disputes/${l.id}`, {
      description: 'Tenant disputes the outstanding rent balance',
      amount: 5000, followUpDate: today()
    }, 'manager', 'manager-1');
    assert.equal(opened.statusCode, 201);
    await runRentAutomation(f.pool, {});
    let job = (await f.query('SELECT status,last_error FROM rent_reminder_jobs WHERE lease_id=$1',[l.id])).rows[0];
    assert.equal(job.status, 'held');
    assert.equal(job.last_error, 'Balance disputed');

    const resolved = await f.call('PATCH', `/api/admin/rent/disputes/${opened.body.dispute.id}`, {
      status: 'resolved', staffNote: 'Reviewed the ledger and resolved the tenant dispute'
    }, 'manager', 'manager-1');
    assert.equal(resolved.statusCode, 200);
    await runRentAutomation(f.pool, {});
    job = (await f.query('SELECT status,last_error FROM rent_reminder_jobs WHERE lease_id=$1',[l.id])).rows[0];
    assert.equal(job.status, 'blocked_config');
    assert.match(job.last_error, /configure opensms/i);
  } finally {
    await f.close();
  }
});

test('occupancy and rent reports count registered property units, including unmetered and legacy-linked tenancies', async () => {
  const f = await fixture();
  try {
    const property = (await f.query("INSERT INTO properties(name) VALUES('Occupancy Regression Property') RETURNING id", [])).rows[0];
    const first = await f.lease({ meter: 'OCC-REG-1', tenant: 'Occupied Direct', unit: 'A1', ref: 'RENT-OCC001' });
    const second = await f.lease({ meter: 'OCC-REG-2', tenant: 'Occupied Legacy', unit: 'A2', ref: 'RENT-OCC002' });
    const expired = await f.lease({ meter: 'OCC-REG-3', tenant: 'Former Tenant', unit: 'A3', ref: 'RENT-OCC003' });
    await f.query("UPDATE rent_leases SET property_unit_id=NULL WHERE id=$1", [second.id]);
    await f.query("UPDATE rent_leases SET start_date=$2::date,end_date=$3::date WHERE id=$1", [
      expired.id,
      new Date(Date.now() + 3 * 3600000 - 20 * 86400000).toISOString().slice(0, 10),
      new Date(Date.now() + 3 * 3600000 - 86400000).toISOString().slice(0, 10),
    ]);

    const units = (await f.query(
      "INSERT INTO property_units(property_id,meter_code,unit_label,status) VALUES($1,'OCC-REG-1','A1','available'),($1,'OCC-REG-2','A2','available'),($1,'OCC-REG-3','A3','available'),($1,NULL,'A4','unavailable'),($1,NULL,'A5','available'),($1,NULL,'A6','available'),($1,NULL,'A7','available'),($1,NULL,'A8','available'),($1,NULL,'A9','available'),($1,NULL,'A10','available') RETURNING id,unit_label",
      [property.id]
    )).rows;
    const firstUnit = units.find(x => x.unit_label === 'A1');
    await f.query('UPDATE rent_leases SET property_unit_id=$2 WHERE id=$1', [first.id, firstUnit.id]);
    // Simulate a legacy inconsistent state: an occupied unit was previously marked unavailable.
    // Occupancy must take precedence so the dashboard categories never double-count it.
    await f.query("UPDATE property_units SET status='unavailable' WHERE id=$1", [firstUnit.id]);

    await f.registerCoreRentRoutes();
    const report = await f.call('GET', '/api/admin/rent/reports?from=2000-01-01&to=2099-12-31', {}, 'manager', 'occupancy-manager');
    assert.equal(report.statusCode, 200);
    assert.equal(Number(report.body.summary.units), 10, 'all registered property units count, including those without meters');
    assert.equal(Number(report.body.summary.occupied), 2, 'occupied counts distinct units and supports the legacy meter-code link');
    assert.equal(Number(report.body.summary.vacant), 7, 'unavailable and occupied units are not reported vacant');
    assert.equal(Number(report.body.summary.unavailable), 1);

    const occupancy = await f.call('GET', '/api/admin/rent/occupancy', {}, 'manager', 'occupancy-manager');
    assert.equal(occupancy.statusCode, 200);
    const propertyOccupancy = occupancy.body.items.find(x => x.property_name === 'Occupancy Regression Property');
    assert.ok(propertyOccupancy);
    assert.equal(Number(propertyOccupancy.total_units), 10);
    assert.equal(Number(propertyOccupancy.occupied), 2);
    assert.equal(Number(propertyOccupancy.vacant), 7);
    assert.equal(Number(propertyOccupancy.unavailable), 1);

    const rejectedAvailabilityChange = await f.call('PATCH', '/api/admin/rent/units/'+firstUnit.id, {
      propertyId: property.id, unitLabel: 'A1', meterCode: 'OCC-REG-1', status: 'unavailable'
    }, 'manager', 'occupancy-manager');
    assert.equal(rejectedAvailabilityChange.statusCode, 409, 'an occupied unit cannot be marked unavailable');
  } finally {
    await f.close();
  }
});


test('admin dashboard separates meter-linked logins from rent-only tenant accounts', async () => {
  const f = await fixture();
  try {
    await f.query("INSERT INTO meters(meter_code,flat) VALUES('DASH-M1','A1'),('DASH-M2','A2')");
    await f.query("INSERT INTO users(meter_code,username,password_hash) VALUES('DASH-M1','dash.meter','scrypt$test$hash')");
    const property=(await f.query("INSERT INTO properties(name) VALUES('Dashboard Rent Only') RETURNING id")).rows[0];
    const unit=(await f.query("INSERT INTO property_units(property_id,unit_label) VALUES($1,'SHOP-01') RETURNING id",[property.id])).rows[0];
    const lease=(await f.query("INSERT INTO rent_leases(meter_code,tenant_name,unit_label,rent_account_ref,rent_amount,billing_frequency,start_date,due_day,property_unit_id) VALUES(NULL,'Rent Only Dashboard Tenant','SHOP-01','RENT-DASH1',4000,'monthly',current_date,1,$1) RETURNING id",[unit.id])).rows[0];
    await f.query("INSERT INTO users(meter_code,rent_lease_id,username,password_hash) VALUES(NULL,$1,'dash.rentonly','scrypt$test$hash')",[lease.id]);
    const metrics=await getAdminSummaryMetrics(f.pool);
    assert.equal(Number(metrics.meters),2);
    assert.equal(Number(metrics.logins),1,'only meter-linked accounts count as meter logins');
    assert.equal(Number(metrics.rentOnlyAccounts),1,'rent-only tenant accounts are reported separately');
    assert.equal(Number(metrics.withoutLogin),1,'a meter without a linked user remains visible as missing');
  } finally { await f.close(); }
});

test('Hydro meter sync requires an explicit property and never moves an existing meter mapping', async () => {
  const f = await fixture();
  try {
    const p1=(await f.query("INSERT INTO properties(name) VALUES('Sync Property One') RETURNING id")).rows[0];
    const p2=(await f.query("INSERT INTO properties(name) VALUES('Sync Property Two') RETURNING id")).rows[0];
    await f.query("INSERT INTO meters(meter_code,flat) VALUES('SYNC-M1','A1'),('SYNC-M2','A2')");
    const existing=(await f.query("INSERT INTO property_units(property_id,meter_code,unit_label) VALUES($1,'SYNC-M1','A1') RETURNING id",[p1.id])).rows[0];
    let r=await f.call('POST','/api/admin/rent/units/sync',{},'manager','sync-manager');
    assert.equal(r.statusCode,400,'sync without a selected property must not silently use the default property');
    r=await f.call('POST','/api/admin/rent/units/sync',{propertyId:p2.id},'manager','sync-manager');
    assert.equal(r.statusCode,200,JSON.stringify(r.body));
    assert.equal(r.body.property,'Sync Property Two');
    assert.equal(r.body.synced,1);
    assert.equal(r.body.skipped,1);
    assert.equal(r.body.remainingUnassigned,0);
    assert.equal((await f.query("SELECT property_id FROM property_units WHERE meter_code='SYNC-M1'")).rows[0].property_id,p1.id);
    assert.equal((await f.query("SELECT property_id FROM property_units WHERE meter_code='SYNC-M2'")).rows[0].property_id,p2.id);
    assert.ok(existing.id);
  } finally { await f.close(); }
});

test('background rent automation does not assign new Hydro meters to a default property', async () => {
  const f = await fixture();
  try {
    await f.query("INSERT INTO properties(name) VALUES('Second Background Property')");
    await f.query("INSERT INTO meters(meter_code,flat) VALUES('AUTO-UNMAPPED-1','A1')");
    await runRentAutomation(f.pool,{});
    assert.equal((await f.query("SELECT count(*)::int n FROM property_units WHERE meter_code='AUTO-UNMAPPED-1'")).rows[0].n,0);
    assert.equal((await f.query("SELECT count(*)::int n FROM properties WHERE name='Mauriskade Apartments'")).rows[0].n,1);
  } finally { await f.close(); }
});
