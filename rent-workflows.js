'use strict';
const crypto = require('crypto');
const { sendOpenSms, smsParts } = require('./opensms');
const BACKUP_TABLES=['meters','users','sessions','transactions','admin_actions','rent_settings','rent_backup_runs','rent_backup_tests','properties','property_units','admin_staff','admin_staff_sessions','rent_leases','rent_charges','rent_payments','rent_allocations','rent_receipts','rent_deposit_transactions','rent_approvals','rent_scheduled_changes','rent_settlements','rent_payment_reports','rent_bank_imports','rent_bank_statement_lines','rent_reminder_jobs','rent_followup_tasks','rent_payment_plans','rent_payment_plan_installments','rent_disputes','rent_communication_log','rent_formal_notices','rent_credit_refunds','rent_credit_transfers','rent_waivers','rent_allocation_adjustments','tenancy_agreements'];
function encryptBackup(data,secret){const plain=Buffer.from(JSON.stringify(data)),key=crypto.createHash('sha256').update(secret).digest(),iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key,iv),encrypted=Buffer.concat([cipher.update(plain),cipher.final()]);return Buffer.concat([Buffer.from('MRBK1'),iv,cipher.getAuthTag(),encrypted]);}
function decryptBackup(payload,secret){if(payload.length<33||payload.subarray(0,5).toString()!=='MRBK1')throw new Error('Backup file header is invalid.');const key=crypto.createHash('sha256').update(secret).digest(),iv=payload.subarray(5,17),tag=payload.subarray(17,33),cipher=crypto.createDecipheriv('aes-256-gcm',key,iv);cipher.setAuthTag(tag);return JSON.parse(Buffer.concat([cipher.update(payload.subarray(33)),cipher.final()]).toString('utf8'));}
const sha256 = value => crypto.createHash('sha256').update(String(value)).digest('hex');

const { allocateRentPayment, generateCharges, createReceipt, addMonths, makeReceiptPdf } = require('./rent');
const today = () => new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10);
const dateText = v => v instanceof Date ? v.toISOString().slice(0,10) : String(v||'').slice(0,10);
const validDate = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !Number.isNaN(Date.parse(v + 'T00:00:00Z')) && new Date(v + 'T00:00:00Z').toISOString().slice(0, 10) === v;
const money = n => Number.isSafeInteger(Number(n)) && Number(n) > 0 && Number(n) <= 100000000;
const actor = req => req.adminActor || { id: 'legacy-owner', username: 'owner', displayName: 'Property Owner', role: 'owner', source: 'legacy_key' };
const roles = (...allowed) => (req, res, next) => allowed.includes(actor(req).role) ? next() : res.status(403).json({ ok: false, message: 'Your staff role does not permit this action.' });
const audit = async (pool, req, action, detail, status = 'DONE', meter = null) => {
 const a = actor(req), d = detail && typeof detail === 'object' ? detail : { value: detail };
 const entityId = d.entityId || d.leaseId || d.paymentId || d.settlementId || d.approvalId || d.id || null;
 const entityType = d.entityType || (/SETTLEMENT/.test(action) ? 'settlement' : /APPROVAL/.test(action) ? 'approval' : /PAYMENT|BANK|CREDIT/.test(action) ? 'payment' : /LEASE|TENANCY|NOTICE|TRANSFER|DEPOSIT/.test(action) ? 'tenancy' : /UNIT|PROPERTY/.test(action) ? 'property' : 'operation');
 const beforeAfter = d.beforeAfter || (Object.prototype.hasOwnProperty.call(d, 'before') || Object.prototype.hasOwnProperty.call(d, 'after')
   ? { before: d.before ?? null, after: d.after ?? null } : {});
 const result = await pool.query(
  'INSERT INTO admin_actions(action,meter_number,detail,status,actor_id,actor_name,actor_role,actor_username,actor_source,entity_type,entity_id,before_after) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
  [action, meter, JSON.stringify(d), status, a.id, a.displayName, a.role, a.username || null, a.source || (a.id === 'legacy-owner' ? 'legacy_key' : 'staff_session'), entityType, entityId == null ? null : String(entityId), JSON.stringify(beforeAfter)]);
 req.auditRecorded = true;
 return result;
};
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(e => {
 console.error('rent workflow', req.method, req.path, e.message);
 if (!res.headersSent) res.status(500).json({ ok: false, message: 'Rent workflow failed. No confirmation was recorded; check the audit queue before retrying.' });
});
const requireReason = (v, max = 700) => typeof v === 'string' && v.trim().length >= 5 && v.trim().length <= max;

function parseCsv(text) {
 const rows=[];let row=[],field='',quoted=false;
 for(let i=0;i<text.length;i++){
  const c=text[i];
  if(quoted){if(c==='"'&&text[i+1]==='"'){field+='"';i++;}else if(c==='"')quoted=false;else field+=c;}
  else if(c==='"')quoted=true;
  else if(c===','){row.push(field);field='';}
  else if(c==='\n'){row.push(field);rows.push(row);row=[];field='';}
  else if(c!=='\r')field+=c;
 }
 if(quoted)throw new Error('CSV contains an unclosed quoted field.');
 if(field.length||row.length){row.push(field);rows.push(row);}
 return rows.filter(r=>r.some(x=>String(x).trim()));
}
function csvDate(v){const s=String(v||'').trim();if(validDate(s))return s;const m=s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);if(m){const d=m[1].padStart(2,'0'),mo=m[2].padStart(2,'0'),y=m[3];const iso=`${y}-${mo}-${d}`;if(validDate(iso))return iso;}return null;}


async function allocateRentPaymentInTransaction(client,id){
 const p=(await client.query('SELECT * FROM rent_payments WHERE id=$1 FOR UPDATE',[id])).rows[0];
 if(!p||!p.lease_id||!['confirmed','unallocated','allocated'].includes(p.status))return;
 let left=Number(p.amount)-Number((await client.query('SELECT COALESCE(sum(amount),0)::int n FROM rent_allocations WHERE payment_id=$1 AND reversed_at IS NULL',[id])).rows[0].n);
 const setting=(await client.query('SELECT allocation_rule FROM rent_settings WHERE singleton=true')).rows[0];
 const order=({oldest_due_first:'c.due_date ASC,c.period_start ASC',oldest_period_first:'c.period_start ASC,c.due_date ASC',newest_due_first:'c.due_date DESC,c.period_start DESC'})[setting&&setting.allocation_rule]||'c.due_date ASC,c.period_start ASC';
 const charges=(await client.query('SELECT c.id,c.amount-COALESCE(a.paid,0)::int balance FROM rent_charges c LEFT JOIN (SELECT charge_id,sum(amount) paid FROM rent_allocations WHERE reversed_at IS NULL GROUP BY charge_id) a ON a.charge_id=c.id WHERE c.lease_id=$1 AND c.voided_at IS NULL AND c.due_date<=$2::date AND c.amount>COALESCE(a.paid,0) ORDER BY '+order+' FOR UPDATE OF c',[p.lease_id,today()])).rows;
 for(const c of charges){if(left<=0)break;const amount=Math.min(left,Number(c.balance));if(amount>0){await client.query('INSERT INTO rent_allocations(payment_id,charge_id,amount) VALUES($1,$2,$3) ON CONFLICT(payment_id,charge_id) DO UPDATE SET amount=rent_allocations.amount+EXCLUDED.amount',[id,c.id,amount]);left-=amount;}}
 await client.query("UPDATE rent_payments SET status='allocated',updated_at=now() WHERE id=$1",[id]);
}

async function rentCreditBalance(db,leaseId){const r=await db.query(`SELECT GREATEST(0,COALESCE(sum(p.amount),0)-COALESCE((SELECT sum(a.amount) FROM rent_allocations a JOIN rent_payments x ON x.id=a.payment_id WHERE x.lease_id=$1 AND x.status IN ('confirmed','allocated') AND a.reversed_at IS NULL),0)-COALESCE((SELECT sum(amount) FROM rent_credit_refunds WHERE lease_id=$1 AND status IN ('approved','paid')),0)-COALESCE((SELECT sum(amount) FROM rent_credit_transfers WHERE from_lease_id=$1 AND status='posted'),0)-COALESCE((SELECT sum(amount) FROM rent_service_reallocations WHERE lease_id=$1 AND direction='rent_to_internet'),0))::int balance FROM rent_payments p WHERE p.lease_id=$1 AND p.status IN ('confirmed','allocated')`,[leaseId]);return Number(r.rows[0].balance)||0;}


async function prorateFinalCharge(db,leaseId,endDate,actorId='system',approvalId=null){
 const c=(await db.query("SELECT * FROM rent_charges WHERE lease_id=$1 AND charge_type='rent' AND period_start<=$2::date AND period_end>$2::date ORDER BY period_start DESC LIMIT 1 FOR UPDATE",[leaseId,endDate])).rows[0];
 if(!c)return null;c.paid=Number((await db.query('SELECT COALESCE(sum(amount),0)::int n FROM rent_allocations WHERE charge_id=$1 AND reversed_at IS NULL',[c.id])).rows[0].n);
 const start=dateText(c.period_start),oldEnd=dateText(c.period_end),fullDays=Math.max(1,Math.round((Date.parse(oldEnd+'T00:00:00Z')-Date.parse(start+'T00:00:00Z'))/86400000)+1),occupiedDays=Math.max(1,Math.round((Date.parse(endDate+'T00:00:00Z')-Date.parse(start+'T00:00:00Z'))/86400000)+1),newAmount=Math.max(1,Math.round(Number(c.amount)*occupiedDays/fullDays)),oldPaid=Number(c.paid);
 if(oldPaid>newAmount){
  let remaining=newAmount;const allocations=(await db.query('SELECT * FROM rent_allocations WHERE charge_id=$1 AND reversed_at IS NULL ORDER BY created_at,payment_id',[c.id])).rows;
  for(const a of allocations){const keep=Math.min(Number(a.amount),remaining);remaining-=keep;if(keep!==Number(a.amount)){await db.query('INSERT INTO rent_allocation_adjustments(allocation_id,previous_amount,new_amount,reason,approval_id,created_by) VALUES($1,$2,$3,$4,$5,$6)',[a.id,a.amount,keep,'Final-period rent proration at move-out',approvalId,actorId]);if(keep>0)await db.query('UPDATE rent_allocations SET amount=$2 WHERE id=$1',[a.id,keep]);else await db.query('UPDATE rent_allocations SET reversed_at=now() WHERE id=$1',[a.id]);}}
 }
 await db.query("UPDATE rent_charges SET amount=$2,period_end=$3::date,notes=concat_ws(chr(10),notes,$4::text) WHERE id=$1",[c.id,newAmount,endDate,'Prorated at approved move-out']);
 await db.query("INSERT INTO admin_actions(action,detail,status,actor_id,actor_name,actor_role) VALUES('RENT_FINAL_PERIOD_PRORATED',$1,'DONE',$2,$3,$4)",[JSON.stringify({leaseId,chargeId:c.id,oldAmount:c.amount,newAmount,oldPeriodEnd:oldEnd,newPeriodEnd:endDate,allocatedBefore:oldPaid,creditReleased:Math.max(0,oldPaid-newAmount),approvalId}),actorId,actorId,'system']);
 return {chargeId:c.id,oldAmount:Number(c.amount),newAmount,oldPeriodEnd:oldEnd,allocatedBefore:oldPaid,creditReleased:Math.max(0,oldPaid-newAmount)};
}


async function releaseFutureRentCharges(db,leaseId,endDate,actorId='system',approvalId=null){
 const charges=(await db.query('SELECT * FROM rent_charges WHERE lease_id=$1 AND period_start>$2::date AND voided_at IS NULL FOR UPDATE',[leaseId,endDate])).rows;let released=0;
 for(const c of charges){const allocations=(await db.query('SELECT * FROM rent_allocations WHERE charge_id=$1 AND reversed_at IS NULL FOR UPDATE',[c.id])).rows;for(const a of allocations){released+=Number(a.amount);await db.query('INSERT INTO rent_allocation_adjustments(allocation_id,previous_amount,new_amount,reason,approval_id,created_by) VALUES($1,$2,0,$3,$4,$5)',[a.id,a.amount,'Future rent charge released on tenancy end/transfer',approvalId,actorId]);await db.query('UPDATE rent_allocations SET reversed_at=now() WHERE id=$1',[a.id]);}await db.query("UPDATE rent_charges SET voided_at=now(),void_reason='Future rent charge released on approved tenancy end/transfer' WHERE id=$1",[c.id]);}
 return released;
}


function makeFinalSettlementPdf(data){const fmt=v=>'KSh '+Number(v||0).toLocaleString('en-KE');const lines=['FINAL TENANCY SETTLEMENT','Tenant: '+data.tenant_name,'Unit: '+data.unit_label,'Rent account: '+data.rent_account_ref,'Move-out date: '+dateText(data.effective_date),'Final rent due: '+fmt(data.rent_due),'Security deposit held: '+fmt(data.deposit_balance),'Approved deposit deduction: '+fmt(data.proposed_deduction),'Deposit refund approved: '+fmt(data.proposed_refund),'Deposit refund paid: '+fmt(data.depositRefundPaid||0),'Deposit refund pending payment: '+fmt(data.depositRefundPending||0),'Rent credit at settlement: '+fmt(data.rent_credit_balance),'Rent credit refund proposed: '+fmt(data.proposed_credit_refund),'Rent credit refund paid: '+fmt(data.creditRefundPaid||0),'Rent credit refund pending payment: '+fmt(data.creditRefundPending||0),'Status: '+String(data.status).toUpperCase(),'Statement reference: '+data.id];for(const c of (data.charges||[]).slice(0,5))lines.push('Rent period '+dateText(c.period_start)+' to '+dateText(c.period_end)+': '+fmt(c.amount)+' charged, '+fmt(c.paid)+' allocated.');lines.push('Refunds are not treated as paid until the actual bank/cash reference is recorded.');return makeReceiptPdf(lines);}

async function depositBalance(db, leaseId) {
 const r=await db.query(`SELECT COALESCE(sum(CASE WHEN kind IN ('received','transfer_in') THEN amount ELSE -amount END),0)::int balance FROM rent_deposit_transactions WHERE lease_id=$1`,[leaseId]);
 return Number(r.rows[0].balance)||0;
}

async function createApproval(db, req, actionType, leaseId, payload, reason) {
 const a=actor(req);
 const r=await db.query(`INSERT INTO rent_approvals(action_type,lease_id,payload,reason,requested_by,requested_by_name,requested_by_role)
  VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,[actionType,leaseId,JSON.stringify(payload||{}),reason.trim(),a.id,a.displayName,a.role]);
 return r.rows[0];
}

async function applyApprovedAction(client, approval, approver) {
 const p=approval.payload||{}, leaseId=approval.lease_id;
 if(approval.action_type==='deposit_refund'||approval.action_type==='deposit_deduction'){
  const amount=Number(p.amount);if(!money(amount))throw new Error('Approved deposit amount is invalid.');
  const balance=await depositBalance(client,leaseId);if(amount>balance)throw new Error('Deposit balance is insufficient for this approved transaction.');
  await client.query(`INSERT INTO rent_deposit_transactions(lease_id,kind,amount,reference,note,approval_id,created_by,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[leaseId,approval.action_type==='deposit_refund'?'refund':'deduction',amount,null,p.note||approval.reason,approval.id,approver.id,approval.action_type==='deposit_refund'?'approved_pending':'posted']);
 }
 if(approval.action_type==='deposit_transfer'){
  const amount=Number(p.amount),to=String(p.toLeaseId||'');if(!money(amount)||!to||to===leaseId)throw new Error('Deposit transfer details are invalid.');
  const [fromLease,toLease]=await Promise.all([client.query('SELECT id FROM rent_leases WHERE id=$1 FOR UPDATE',[leaseId]),client.query('SELECT id FROM rent_leases WHERE id=$1 FOR UPDATE',[to])]);
  if(!fromLease.rowCount||!toLease.rowCount)throw new Error('Both tenancies must exist for a deposit transfer.');
  if(amount>await depositBalance(client,leaseId))throw new Error('Deposit balance is insufficient for this transfer.');
  await client.query(`INSERT INTO rent_deposit_transactions(lease_id,kind,amount,note,approval_id,created_by) VALUES($1,'transfer_out',$2,$3,$4,$5),($6,'transfer_in',$2,$3,$4,$5)`,[leaseId,amount,p.note||approval.reason,approval.id,approver.id,to]);
 }
 if(approval.action_type==='rent_credit_transfer'){
  const amount=Number(p.amount),to=String(p.toLeaseId||'');if(!money(amount)||!to||to===leaseId)throw new Error('Rent credit transfer details are invalid.');const available=await rentCreditBalance(client,leaseId);if(amount>available)throw new Error('Available rent credit is insufficient for this transfer.');const dest=(await client.query('SELECT * FROM rent_leases WHERE id=$1 FOR UPDATE',[to])).rows[0];if(!dest||dest.status==='ended'||(dest.end_date&&dateText(dest.end_date)<today()))throw new Error('Destination tenancy is not active.');await client.query("INSERT INTO rent_credit_transfers(from_lease_id,to_lease_id,amount,approval_id,note,created_by) VALUES($1,$2,$3,$4,$5,$6)",[leaseId,to,amount,approval.id,p.note||approval.reason,approver.id]);const payment=(await client.query("INSERT INTO rent_payments(lease_id,rent_account_ref,amount,method,status,transaction_time,external_reference,verified_by,verification_note,notes,raw_payload) VALUES($1,$2,$3,'credit_adjustment','confirmed',$8::date,$4,$5,$6,$6,jsonb_build_object('source','approved_credit_transfer','approvalId',$7::text)) RETURNING id",[to,dest.rent_account_ref,amount,'CREDIT-TRANSFER-'+approval.id,approver.id,p.note||approval.reason,approval.id,today()])).rows[0];await allocateRentPaymentInTransaction(client,payment.id);
 }
 if(approval.action_type==='rent_credit_refund'){
  if(p.settlementId){const settlement=(await client.query('SELECT status FROM rent_settlements WHERE id=$1',[p.settlementId])).rows[0];if(!settlement||settlement.status!=='settled')throw new Error('Approve the final tenancy settlement before approving its rent-credit refund.');}
  const amount=Number(p.amount);if(!money(amount))throw new Error('Rent credit refund amount is invalid.');const available=await rentCreditBalance(client,leaseId);if(amount>available)throw new Error('Available rent credit is insufficient; check allocations and existing refund reservations.');
  await client.query("INSERT INTO rent_credit_refunds(lease_id,amount,status,note,approval_id,requested_by,approved_by) VALUES($1,$2,'approved',$3,$4,$5,$6)",[leaseId,amount,p.note||approval.reason,approval.id,approval.requested_by,approver.id]);
 }
 if(approval.action_type==='rent_to_internet'||approval.action_type==='internet_to_rent'){
  const amount=Number(p.amount),direction=approval.action_type;
  if(!money(amount))throw new Error('Reallocation amount is invalid.');
  await client.query('SELECT id FROM rent_leases WHERE id=$1 FOR UPDATE',[leaseId]);
  if(direction==='rent_to_internet'){
   if(amount>await rentCreditBalance(client,leaseId))throw new Error('Available rent credit is insufficient for this reallocation.');
  }else{
   const service=(await client.query("SELECT GREATEST(0,COALESCE((SELECT sum(amount) FROM rent_service_payments WHERE lease_id=$1),0)+COALESCE((SELECT sum(amount) FROM rent_service_reallocations WHERE lease_id=$1 AND direction='rent_to_internet'),0)-COALESCE((SELECT sum(amount) FROM rent_service_charges WHERE lease_id=$1 AND status='active'),0)-COALESCE((SELECT sum(amount) FROM rent_service_reallocations WHERE lease_id=$1 AND direction='internet_to_rent'),0))::int credit",[leaseId])).rows[0];
   if(amount>Number(service.credit||0))throw new Error('Available internet-service credit is insufficient for this reallocation.');
  }
  await client.query('INSERT INTO rent_service_reallocations(lease_id,direction,amount,approval_id,note,created_by) VALUES($1,$2,$3,$4,$5,$6)',[leaseId,direction,amount,approval.id,p.note||approval.reason,approver.id]);
  if(direction==='internet_to_rent'){
   const lease=(await client.query('SELECT rent_account_ref FROM rent_leases WHERE id=$1',[leaseId])).rows[0];
   const payment=(await client.query("INSERT INTO rent_payments(lease_id,rent_account_ref,amount,method,status,transaction_time,external_reference,verified_by,verification_note,notes,raw_payload,approval_id) VALUES($1,$2,$3,'credit_adjustment','confirmed',$7::date,$4,$5,$6,$6,jsonb_build_object('source','approved_internet_reallocation'),$8) RETURNING id",[leaseId,lease.rent_account_ref,amount,'INTERNET-CREDIT-'+approval.id,approver.id,p.note||approval.reason,today(),approval.id])).rows[0];
   await allocateRentPaymentInTransaction(client,payment.id);
  }
 }
 if(approval.action_type==='payment_reversal'){
  const id=String(p.paymentId||'');
  const pay=(await client.query('SELECT * FROM rent_payments WHERE id=$1 FOR UPDATE',[id])).rows[0];
  if(!pay||pay.lease_id!==leaseId||pay.status==='reversed'||pay.status==='failed'||pay.status==='pending'||pay.status==='review')throw new Error('Only a confirmed payment belonging to this tenancy can be reversed.');
  await client.query("UPDATE rent_payments SET status='reversed',reversed_at=now(),reversal_note=$2,updated_at=now() WHERE id=$1",[id,p.note||approval.reason]);
  await client.query('UPDATE rent_allocations SET reversed_at=now() WHERE payment_id=$1 AND reversed_at IS NULL',[id]);
  await client.query("UPDATE rent_receipts SET status='reversed' WHERE payment_id=$1",[id]);
 }
 if(approval.action_type==='rent_adjustment'||approval.action_type==='opening_balance'){
  const amount=Number(p.amount),kind=p.kind==='credit'?'credit':'debit',date=validDate(p.date)?p.date:today();
  if(!money(amount))throw new Error('Adjustment amount is invalid.');
  if(kind==='debit'){
   const chargeType='adjustment_'+approval.id.replace(/-/g,'');
   await client.query(`INSERT INTO rent_charges(lease_id,period_start,period_end,due_date,amount,charge_type,notes)
    VALUES($1,$2::date,$2::date,$3::date,$4,$5,$6)`,[leaseId,date,p.dueDate&&validDate(p.dueDate)?p.dueDate:date,amount,chargeType,p.note||approval.reason]);
  } else {
   const ref='CREDIT-'+approval.id.replace(/-/g,'').slice(0,20).toUpperCase();
   const pay=(await client.query(`INSERT INTO rent_payments(lease_id,rent_account_ref,amount,method,status,transaction_time,external_reference,verified_by,verification_note,notes,raw_payload,approval_id)
    SELECT id,rent_account_ref,$2,'credit_adjustment','confirmed',$3::date,$4,$5,$6,$6,jsonb_build_object('source','approved_ledger_credit'),$7 FROM rent_leases WHERE id=$1 RETURNING id`,[leaseId,amount,date,ref,approver.id,p.note||approval.reason,approval.id])).rows[0];
   if(pay)await allocateRentPaymentInTransaction(client,pay.id);
  }
 }
 if(approval.action_type==='rent_waiver'){
  const amount=Number(p.amount);
  if(!money(amount))throw new Error('Rent-waiver amount is invalid.');
  const lease=(await client.query('SELECT id,rent_account_ref FROM rent_leases WHERE id=$1 AND status=\'active\' FOR UPDATE',[leaseId])).rows[0];
  if(!lease)throw new Error('Only an active tenancy can receive a rent waiver.');
  const due=(await client.query(`SELECT COALESCE(sum(c.amount-COALESCE(a.paid,0)),0)::int outstanding
   FROM rent_charges c LEFT JOIN (SELECT charge_id,sum(amount) paid FROM rent_allocations WHERE reversed_at IS NULL GROUP BY charge_id) a ON a.charge_id=c.id
   WHERE c.lease_id=$1 AND c.voided_at IS NULL AND c.due_date<=$2::date AND c.amount>COALESCE(a.paid,0)`,[leaseId,today()])).rows[0];
  if(amount>Number(due.outstanding||0))throw new Error('A rent waiver cannot exceed the tenancy’s currently due unpaid rent.');
  const reference='WAIVER-'+approval.id.replace(/-/g,'').slice(0,18).toUpperCase();
  const payment=(await client.query(`INSERT INTO rent_payments(lease_id,rent_account_ref,amount,method,status,transaction_time,external_reference,verified_by,verification_note,notes,raw_payload,approval_id)
   VALUES($1,$2,$3,'credit_adjustment','confirmed',$7::date,$4,$5,$6,$6,jsonb_build_object('source','approved_rent_waiver','approvalId',$8::text),$8::uuid) RETURNING id`,
   [leaseId,lease.rent_account_ref,amount,reference,approver.id,p.note||approval.reason,today(),approval.id])).rows[0];
  await client.query('INSERT INTO rent_waivers(lease_id,payment_id,approval_id,amount,note,created_by) VALUES($1,$2,$3,$4,$5,$6)',
   [leaseId,payment.id,approval.id,amount,p.note||approval.reason,approver.id]);
  await allocateRentPaymentInTransaction(client,payment.id);
  const allocated=Number((await client.query('SELECT COALESCE(sum(amount),0)::int n FROM rent_allocations WHERE payment_id=$1 AND reversed_at IS NULL',[payment.id])).rows[0].n);
  if(allocated!==amount)throw new Error('The approved waiver could not be fully allocated to due rent; the transaction was rolled back.');
 }
 if(approval.action_type==='rent_writeoff'){
  const amount=Number(p.amount);if(!money(amount))throw new Error('Write-off amount is invalid.');
  const ref='WRITEOFF-'+approval.id.replace(/-/g,'').slice(0,16).toUpperCase();
  const pay=(await client.query(`INSERT INTO rent_payments(lease_id,rent_account_ref,amount,method,status,transaction_time,external_reference,verified_by,verification_note,notes,raw_payload,approval_id)
   SELECT id,rent_account_ref,$2,'credit_adjustment','confirmed',$7::date,$3,$4,$5,$5,jsonb_build_object('source','approved_writeoff'),$6 FROM rent_leases WHERE id=$1 RETURNING id`,[leaseId,amount,ref,approver.id,p.note||approval.reason,approval.id,today()])).rows[0];
  if(pay)await allocateRentPaymentInTransaction(client,pay.id);
 }
 if(approval.action_type==='final_settlement'){
  const settledLease=(await client.query('SELECT meter_code FROM rent_leases WHERE id=$1 FOR UPDATE',[leaseId])).rows[0];
  const settlement=(await client.query('SELECT * FROM rent_settlements WHERE id=$1 FOR UPDATE',[p.settlementId])).rows[0];if(!settlement||settlement.status!=='awaiting_approval')throw new Error('Final settlement is no longer awaiting approval.');
  await releaseFutureRentCharges(client,leaseId,dateText(settlement.effective_date),approver.id,approval.id);
  await prorateFinalCharge(client,leaseId,dateText(settlement.effective_date),approver.id,approval.id);
  const currentDue=Number((await client.query(`SELECT GREATEST(0,COALESCE(sum(c.amount-COALESCE(a.paid,0)),0))::int n FROM rent_charges c LEFT JOIN (SELECT charge_id,sum(amount) paid FROM rent_allocations WHERE reversed_at IS NULL GROUP BY charge_id) a ON a.charge_id=c.id WHERE c.lease_id=$1 AND c.voided_at IS NULL AND c.period_start<=$2::date`,[leaseId,dateText(settlement.effective_date)])).rows[0].n),currentCredit=await rentCreditBalance(client,leaseId),deduction=Number(settlement.proposed_deduction),refund=Number(settlement.proposed_refund),balance=await depositBalance(client,leaseId);
  if(currentDue!==Number(settlement.rent_due)||currentCredit!==Number(settlement.rent_credit_balance))throw new Error('The rent balance changed after settlement preparation. Cancel and recalculate the final statement before approval.');
  if(deduction+refund>balance)throw new Error('Deposit ledger changed; recalculate the final settlement before approval.');
  if(deduction)await client.query(`INSERT INTO rent_deposit_transactions(lease_id,kind,amount,note,approval_id,created_by) VALUES($1,'deduction',$2,'Approved final rent settlement deduction',$3,$4)`,[leaseId,deduction,approval.id,approver.id]);
  if(refund)await client.query(`INSERT INTO rent_deposit_transactions(lease_id,kind,amount,note,approval_id,created_by,status) VALUES($1,'refund',$2,'Approved final deposit refund',$3,$4,'approved_pending')`,[leaseId,refund,approval.id,approver.id]);
  if(deduction){const ref='DEPOSIT-'+approval.id.replace(/-/g,'').slice(0,16).toUpperCase();const credit=(await client.query(`INSERT INTO rent_payments(lease_id,rent_account_ref,amount,method,status,transaction_time,external_reference,verified_by,verification_note,notes,raw_payload,approval_id) SELECT id,rent_account_ref,$2,'credit_adjustment','confirmed',$7::date,$3,$4,'Approved deposit applied to final rent settlement',$5,jsonb_build_object('source','deposit_final_settlement'),$6 FROM rent_leases WHERE id=$1 RETURNING id`,[leaseId,deduction,ref,approver.id,'Deposit applied to outstanding rent',approval.id,today()])).rows[0];if(credit)await allocateRentPaymentInTransaction(client,credit.id);}
  await client.query("UPDATE rent_leases SET status='ended',end_date=$2::date,updated_at=now() WHERE id=$1",[leaseId,settlement.effective_date]);
  const revokedUsers=(await client.query('UPDATE users SET disabled=true WHERE rent_lease_id=$1 OR ($2::text IS NOT NULL AND meter_code=$2) RETURNING id',[leaseId,settledLease.meter_code])).rows;
  if(revokedUsers.length)await client.query('DELETE FROM sessions WHERE user_id=ANY($1::uuid[])',[revokedUsers.map(u=>u.id)]);
  await client.query("UPDATE rent_settlements SET status='settled',settled_at=now(),statement=statement||$2::jsonb WHERE id=$1",[settlement.id,JSON.stringify({approvedBy:approver.displayName,settledAt:new Date().toISOString(),remainingRentDue:Math.max(0,Number(settlement.rent_due)-deduction)})]);
 }
 if(approval.action_type==='payment_plan'){
  const plan=(await client.query('SELECT * FROM rent_payment_plans WHERE id=$1 FOR UPDATE',[p.paymentPlanId])).rows[0];if(!plan||plan.status!=='pending_approval')throw new Error('Payment plan is no longer awaiting approval.');
  const count=Math.ceil(Number(plan.total_amount)/Number(plan.installment_amount));let due=new Date(dateText(plan.start_date)+'T00:00:00Z'),left=Number(plan.total_amount);
  for(let i=0;i<count;i++){const amount=Math.min(left,Number(plan.installment_amount));await client.query('INSERT INTO rent_payment_plan_installments(plan_id,due_date,amount) VALUES($1,$2::date,$3) ON CONFLICT(plan_id,due_date) DO NOTHING',[plan.id,due.toISOString().slice(0,10),amount]);left-=amount;if(plan.frequency==='weekly')due.setUTCDate(due.getUTCDate()+7);else if(plan.frequency==='fortnightly')due.setUTCDate(due.getUTCDate()+14);else{const day=due.getUTCDate();due.setUTCDate(1);due.setUTCMonth(due.getUTCMonth()+1);due.setUTCDate(Math.min(day,new Date(Date.UTC(due.getUTCFullYear(),due.getUTCMonth()+1,0)).getUTCDate()));}}
  await client.query("UPDATE rent_payment_plans SET status='active',approved_by=$2,next_due_date=$3::date,updated_at=now() WHERE id=$1",[plan.id,approver.id,plan.start_date]);
 }
 if(approval.action_type==='formal_notice'){
  
  await client.query("UPDATE rent_formal_notices SET status='approved' WHERE id=$1 AND status='pending_approval'",[p.noticeId]);
 }
}

function registerRentWorkflowRoutes({app,pool,env={}}){
 const base='/api/admin/rent',staff='/api/admin/staff';
 const managerFinance=roles('owner','manager','finance'),manager=roles('owner','manager'),finance=roles('owner','finance'),owner=roles('owner'),caretakerRead=roles('owner','manager','finance','caretaker');

 // Staff identities are separate from the legacy owner key. Temporary passwords are returned once.
 app.get(staff+'/me',wrap(async(req,res)=>res.json({ok:true,staff:actor(req)})));
 app.post(staff+'/change-password',wrap(async(req,res)=>{
  const a=actor(req);if(a.role==='owner')return res.status(400).json({ok:false,message:'The owner continues to use the protected ADMIN_KEY.'});
  const old=String(req.body&&req.body.currentPassword||''),next=String(req.body&&req.body.newPassword||'');
  if(next.length<12||next.length>128)return res.status(400).json({ok:false,message:'Choose a password between 12 and 128 characters.'});
  const row=(await pool.query('SELECT password_hash FROM admin_staff WHERE id=$1',[a.id])).rows[0];
  const [alg,salt,hash]=String(row&&row.password_hash||'').split('$');
  const candidate=alg==='scrypt'?crypto.scryptSync(old,Buffer.from(salt,'base64'),64):Buffer.alloc(0);
  if(!row||candidate.length!==Buffer.from(hash||'','base64').length||!crypto.timingSafeEqual(candidate,Buffer.from(hash,'base64')))return res.status(401).json({ok:false,message:'Current password is incorrect.'});
  const saltNew=crypto.randomBytes(16),digest=crypto.scryptSync(next,saltNew,64);
  await pool.query('UPDATE admin_staff SET password_hash=$2,must_change_password=false,updated_at=now() WHERE id=$1',[a.id,`scrypt$${saltNew.toString('base64')}$${digest.toString('base64')}`]);
  res.json({ok:true,message:'Password updated. Sign in again to continue.'});
 }));
 app.post(staff+'/logout',wrap(async(req,res)=>{const token=String(req.get('authorization')||'').replace(/^Bearer\s+/i,'');if(token)await pool.query('DELETE FROM admin_staff_sessions WHERE token_hash=$1',[sha256(token)]);res.json({ok:true});}));
 app.get(staff,owner,wrap(async(_req,res)=>res.json({ok:true,items:(await pool.query('SELECT id,username,display_name,role,active,must_change_password,created_at,last_login_at FROM admin_staff ORDER BY created_at DESC')).rows})));
 app.post(staff,owner,wrap(async(req,res)=>{
  const username=String(req.body&&req.body.username||'').trim().toLowerCase(),display=String(req.body&&req.body.displayName||'').trim(),role=String(req.body&&req.body.role||'');
  if(!/^[a-z0-9._-]{3,40}$/.test(username)||display.length<2||display.length>100||!['manager','finance','caretaker'].includes(role))return res.status(400).json({ok:false,message:'Enter a valid username, display name and staff role.'});
  const password=crypto.randomBytes(18).toString('base64url'),salt=crypto.randomBytes(16),hash=crypto.scryptSync(password,salt,64),encoded=`scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
  try{const staffRow=(await pool.query('INSERT INTO admin_staff(username,display_name,password_hash,role,created_by) VALUES($1,$2,$3,$4,$5) RETURNING id,username,display_name,role,active,created_at',[username,display,encoded,role,actor(req).id])).rows[0];
   await audit(pool,req,'RENT_STAFF_CREATED',{staffId:staffRow.id,username,role});res.status(201).json({ok:true,staff:staffRow,temporaryPassword:password});}
  catch(e){if(e.code==='23505')return res.status(409).json({ok:false,message:'That staff username already exists.'});throw e;}
 }));
 app.patch(staff+'/:id',owner,wrap(async(req,res)=>{const active=req.body&&req.body.active;if(typeof active!=='boolean')return res.status(400).json({ok:false,message:'Set active to true or false.'});await pool.query('UPDATE admin_staff SET active=$2,updated_at=now() WHERE id=$1',[req.params.id,active]);if(!active)await pool.query('DELETE FROM admin_staff_sessions WHERE staff_id=$1',[req.params.id]);await audit(pool,req,'RENT_STAFF_ACCESS_CHANGED',{staffId:req.params.id,active});res.json({ok:true});}));

 // Property and unit registry; Hydro meters remain the immutable device identifier.
 app.get(base+'/meters',managerFinance,wrap(async(req,res)=>{const sql=req.adminActor?.role==='finance'?'SELECT meter_code,flat,tenant_name FROM meters ORDER BY flat,meter_code':'SELECT meter_code,flat,tenant_name,phone,tenant_email FROM meters ORDER BY flat,meter_code';res.json({ok:true,items:(await pool.query(sql)).rows});}));
 app.get(base+'/properties',caretakerRead,wrap(async(req,res)=>{const c=req.adminActor?.role==='caretaker',f=req.adminActor?.role==='finance',sql=c?'SELECT id,name,status FROM properties WHERE id=ANY($1::uuid[]) ORDER BY name':f?'SELECT id,name,status FROM properties ORDER BY name':'SELECT * FROM properties ORDER BY name',params=c?[req.adminActor.assignedPropertyIds||[]]:[];res.json({ok:true,items:(await pool.query(sql,params)).rows});}));
 app.post(base+'/properties',manager,wrap(async(req,res)=>{const name=String(req.body&&req.body.name||'').trim(),address=String(req.body&&req.body.address||'').trim();if(name.length<2||name.length>120||address.length>300)return res.status(400).json({ok:false,message:'Enter a property name and a valid address.'});try{const row=(await pool.query('INSERT INTO properties(name,address) VALUES($1,$2) RETURNING *',[name,address])).rows[0];await audit(pool,req,'RENT_PROPERTY_CREATED',row);res.status(201).json({ok:true,property:row});}catch(e){if(e.code==='23505')return res.status(409).json({ok:false,message:'A property with that name already exists.'});throw e;}}));
 app.get(base+'/units',caretakerRead,wrap(async(req,res)=>{
  const c=req.adminActor?.role==='caretaker',where=c?'WHERE p.id=ANY($2::uuid[])':'',params=c?[today(),req.adminActor.assignedPropertyIds||[]]:[today()];
  const items=(await pool.query(`SELECT u.id,u.property_id,u.unit_label,u.meter_code,u.status,u.notes,p.name property_name,m.flat,m.tenant_name,CASE WHEN EXISTS(SELECT 1 FROM rent_leases l WHERE l.status='active' AND l.start_date<=$1::date AND (l.end_date IS NULL OR l.end_date>=$1::date) AND (l.property_unit_id=u.id OR (l.property_unit_id IS NULL AND l.meter_code=u.meter_code))) THEN 'occupied' ELSE u.status END effective_status FROM property_units u JOIN properties p ON p.id=u.property_id LEFT JOIN meters m ON m.meter_code=u.meter_code ${where} ORDER BY p.name,u.unit_label`,params)).rows;
  res.json({ok:true,items});
 }));
 app.post(base+'/units/sync',manager,wrap(async(req,res)=>{
  const propertyId=String(req.body&&req.body.propertyId||'').trim();
  if(!propertyId)return res.status(400).json({ok:false,message:'Select the property that these unassigned Hydro meters belong to before syncing.'});
  const property=(await pool.query("SELECT id,name FROM properties WHERE id=$1 AND status='active'",[propertyId])).rows[0];
  if(!property)return res.status(404).json({ok:false,message:'Selected active property was not found.'});
  const meters=(await pool.query('SELECT meter_code,flat FROM meters ORDER BY flat,meter_code')).rows;
  const labelCounts=new Map();for(const m of meters){const label=String(m.flat||m.meter_code).trim();labelCounts.set(label,(labelCounts.get(label)||0)+1);}
  let count=0;
  for(const m of meters){
   const raw=String(m.flat||m.meter_code).trim(),label=labelCounts.get(raw)>1?raw+' ('+m.meter_code+')':raw;
   const r=await pool.query("INSERT INTO property_units(property_id,meter_code,unit_label,status) VALUES($1,$2,$3,'available') ON CONFLICT DO NOTHING RETURNING id",[propertyId,m.meter_code,label]);
   count+=r.rowCount;
  }
  const remaining=(await pool.query('SELECT count(*)::int n FROM meters m WHERE NOT EXISTS(SELECT 1 FROM property_units u WHERE u.meter_code=m.meter_code)')).rows[0].n;
  const skipped=meters.length-count;
  await audit(pool,req,'RENT_UNITS_SYNCED',{propertyId,propertyName:property.name,synced:count,skipped,remainingUnassigned:remaining});
  res.json({ok:true,property:property.name,synced:count,skipped,remainingUnassigned:remaining});
 }));
 app.post(base+'/units',manager,wrap(async(req,res)=>{const propertyId=String(req.body&&req.body.propertyId||''),meter=String(req.body&&req.body.meterCode||'').trim()||null,label=String(req.body&&req.body.unitLabel||'').trim(),status=String(req.body&&req.body.status||'available');if(!propertyId||label.length<1||label.length>80||!['available','unavailable'].includes(status))return res.status(400).json({ok:false,message:'Enter property, unit label and available/unavailable status.'});if(!(await pool.query('SELECT 1 FROM properties WHERE id=$1',[propertyId])).rowCount)return res.status(404).json({ok:false,message:'Property not found.'});if(meter&&!(await pool.query('SELECT 1 FROM meters WHERE meter_code=$1',[meter])).rowCount)return res.status(404).json({ok:false,message:'Hydro meter not found.'});if(status==='unavailable'&&meter&&(await pool.query(`SELECT 1 FROM rent_leases WHERE meter_code=$1 AND status='active' AND start_date<=$2::date AND (end_date IS NULL OR end_date>=$2::date) LIMIT 1`,[meter,today()])).rowCount)return res.status(409).json({ok:false,message:'An occupied unit cannot be marked unavailable.'});try{const row=(await pool.query('INSERT INTO property_units(property_id,meter_code,unit_label,status) VALUES($1,$2,$3,$4) RETURNING *',[propertyId,meter,label,status])).rows[0];await audit(pool,req,'RENT_UNIT_CREATED',row);res.status(201).json({ok:true,unit:row});}catch(e){if(e.code==='23505')return res.status(409).json({ok:false,message:'That property/unit label or meter is already registered.'});throw e;}}));
 app.patch(base+'/units/:id',manager,wrap(async(req,res)=>{const b=req.body||{},status=String(b.status||'available'),propertyId=String(b.propertyId||''),unitLabel=String(b.unitLabel||'').trim(),meterCode=String(b.meterCode||'').trim()||null;if(!['available','unavailable'].includes(status)||!propertyId||!unitLabel||unitLabel.length>80)return res.status(400).json({ok:false,message:'Choose a property, valid unit label and availability status.'});if(!(await pool.query('SELECT 1 FROM properties WHERE id=$1',[propertyId])).rowCount)return res.status(404).json({ok:false,message:'Property not found.'});const old=(await pool.query('SELECT * FROM property_units WHERE id=$1',[req.params.id])).rows[0];if(!old)return res.status(404).json({ok:false,message:'Unit not found.'});const changed=String(old.property_id)!==propertyId||old.unit_label!==unitLabel||old.meter_code!==meterCode;if(changed&&(await pool.query(`SELECT 1 FROM rent_leases WHERE status='active' AND start_date<=$2::date AND (end_date IS NULL OR end_date>=$2::date) AND (property_unit_id=$1 OR (property_unit_id IS NULL AND meter_code=$3)) LIMIT 1`,[old.id,today(),old.meter_code])).rowCount)return res.status(409).json({ok:false,message:'An occupied unit cannot be remapped. Complete a tenancy transfer first.'});if(meterCode&&(await pool.query('SELECT 1 FROM meters WHERE meter_code=$1',[meterCode])).rowCount===0)return res.status(404).json({ok:false,message:'Selected Hydro meter is not registered.'});if(status==='unavailable'&&(await pool.query(`SELECT 1 FROM rent_leases WHERE status='active' AND start_date<=$2::date AND (end_date IS NULL OR end_date>=$2::date) AND (property_unit_id=$1 OR (property_unit_id IS NULL AND meter_code=$3)) LIMIT 1`,[old.id,today(),meterCode])).rowCount)return res.status(409).json({ok:false,message:'An occupied unit cannot be marked unavailable.'});try{const row=(await pool.query('UPDATE property_units SET property_id=$2,unit_label=$3,meter_code=$4,status=$5,updated_at=now() WHERE id=$1 RETURNING *',[old.id,propertyId,unitLabel,meterCode,status])).rows[0];await audit(pool,req,'RENT_UNIT_UPDATED',row);res.json({ok:true,unit:row});}catch(e){if(e.code==='23505')return res.status(409).json({ok:false,message:'That property/unit label or meter is already registered.'});throw e;}}));
 app.get(base+'/occupancy',caretakerRead,wrap(async(req,res)=>{const c=req.adminActor?.role==='caretaker',where=c?'WHERE p.id=ANY($2::uuid[])':'',params=c?[today(),req.adminActor.assignedPropertyIds||[]]:[today()];const activeLease=`l.status='active' AND l.start_date<=$1::date AND (l.end_date IS NULL OR l.end_date>=$1::date) AND (l.property_unit_id=u.id OR (l.property_unit_id IS NULL AND l.meter_code=u.meter_code))`;const items=(await pool.query(`SELECT p.name property_name,count(u.id)::int total_units,count(u.id) FILTER(WHERE u.status='unavailable' AND NOT EXISTS(SELECT 1 FROM rent_leases l WHERE ${activeLease}))::int unavailable,count(u.id) FILTER(WHERE EXISTS(SELECT 1 FROM rent_leases l WHERE ${activeLease}))::int occupied,count(u.id) FILTER(WHERE u.status='available' AND NOT EXISTS(SELECT 1 FROM rent_leases l WHERE ${activeLease}))::int vacant FROM properties p LEFT JOIN property_units u ON u.property_id=p.id ${where} GROUP BY p.id ORDER BY p.name`,params)).rows;res.json({ok:true,items});}));

 app.get(base+'/payments/all',managerFinance,wrap(async(req,res)=>{const items=(await pool.query(`SELECT p.id,p.lease_id,p.amount,p.method,p.status,p.mpesa_receipt,p.external_reference,p.transaction_time,p.created_at,l.tenant_name,l.unit_label,l.rent_account_ref,r.receipt_number,r.status receipt_status FROM rent_payments p LEFT JOIN rent_leases l ON l.id=p.lease_id LEFT JOIN rent_receipts r ON r.payment_id=p.id WHERE p.status IN ('confirmed','allocated','reversed') ORDER BY COALESCE(p.transaction_time,p.created_at) DESC LIMIT 500`)).rows;res.json({ok:true,items});}));
 app.get(base+'/reminders',managerFinance,wrap(async(_req,res)=>{const openSmsConfigured=!!(env.OPENSMS_API_TOKEN&&env.OPENSMS_SENDER_ID),webhookConfigured=!!env.RENT_NOTIFICATION_WEBHOOK_URL;res.json({ok:true,items:(await pool.query(`SELECT j.*,l.tenant_name,l.unit_label,l.rent_account_ref FROM rent_reminder_jobs j JOIN rent_leases l ON l.id=j.lease_id ORDER BY j.scheduled_for DESC,j.created_at DESC LIMIT 500`)).rows,configured:openSmsConfigured||webhookConfigured,openSmsConfigured,webhookConfigured,provider:openSmsConfigured?'OpenSMS':webhookConfigured?'Webhook':'Not configured'});}));
 app.post(base+'/reminders/:id/retry',managerFinance,wrap(async(req,res)=>{
  const client=await pool.connect();
  try{
   await client.query('BEGIN');
   const job=(await client.query("SELECT id,status,channel,attempts,last_error FROM rent_reminder_jobs WHERE id=$1 FOR UPDATE",[req.params.id])).rows[0];
   if(!job){await client.query('ROLLBACK');return res.status(404).json({ok:false,message:'Reminder job not found.'});}
   if(job.status!=='failed'||job.channel!=='sms'||!(/not enough balance/i.test(String(job.last_error||'')))){
    await client.query('ROLLBACK');
    return res.status(409).json({ok:false,message:'Only failed SMS reminders blocked by an insufficient OpenSMS balance can be retried here. Confirm the provider balance has been topped up first.'});
   }
   const updated=(await client.query("UPDATE rent_reminder_jobs SET status='queued',attempts=0,last_error=NULL,updated_at=now() WHERE id=$1 RETURNING *",[job.id])).rows[0];
   await audit(client,req,'RENT_REMINDER_REQUEUED',{reminderJobId:job.id,previousAttempts:job.attempts});
   await client.query('COMMIT');
   res.json({ok:true,item:updated,message:'Reminder queued for the next automation run.'});
  }catch(e){await client.query('ROLLBACK').catch(()=>{});req.auditRecorded=false;throw e;}
  finally{client.release();}
 }));

 app.get(base+'/communications',managerFinance,wrap(async(_req,res)=>res.json({ok:true,items:(await pool.query(`SELECT c.*,l.tenant_name,l.unit_label FROM rent_communication_log c LEFT JOIN rent_leases l ON l.id=c.lease_id ORDER BY c.created_at DESC LIMIT 500`)).rows})));
 app.get(base+'/disputes',managerFinance,wrap(async(_req,res)=>res.json({ok:true,items:(await pool.query(`SELECT d.*,l.tenant_name,l.unit_label FROM rent_disputes d JOIN rent_leases l ON l.id=d.lease_id ORDER BY d.follow_up_date,d.created_at DESC LIMIT 300`)).rows})));

 // Deposits, adjustments and payment reversals use maker/checker approvals.
 app.post(base+'/deposits/:leaseId/receive',managerFinance,wrap(async(req,res)=>{const amount=Number(req.body&&req.body.amount),reference=String(req.body&&req.body.reference||'').trim(),note=String(req.body&&req.body.note||'').trim();if(!money(amount)||reference.length<3||reference.length>100||!requireReason(note))return res.status(400).json({ok:false,message:'Enter the verified deposit amount, unique reference and evidence note.'});const l=(await pool.query('SELECT id,meter_code FROM rent_leases WHERE id=$1',[req.params.leaseId])).rows[0];if(!l)return res.status(404).json({ok:false,message:'Tenancy not found.'});try{await pool.query("INSERT INTO rent_deposit_transactions(lease_id,kind,amount,reference,note,created_by) VALUES($1,'received',$2,$3,$4,$5)",[l.id,amount,reference,note,actor(req).id])}catch(e){if(e.code==='23505')return res.status(409).json({ok:false,message:'That deposit reference has already been recorded.'});throw e;};await audit(pool,req,'RENT_DEPOSIT_RECEIVED',{leaseId:l.id,amount,reference,note},'DONE',l.meter_code);res.status(201).json({ok:true,balance:await depositBalance(pool,l.id)});}));
 app.get(base+'/deposits/:leaseId',managerFinance,wrap(async(req,res)=>{const items=(await pool.query('SELECT * FROM rent_deposit_transactions WHERE lease_id=$1 ORDER BY created_at,id',[req.params.leaseId])).rows;const liability=(await pool.query("SELECT COALESCE(sum(CASE WHEN kind IN ('received','transfer_in') THEN amount WHEN kind IN ('deduction','transfer_out') THEN -amount WHEN kind='refund' AND status='paid' THEN -amount ELSE 0 END),0)::int n FROM rent_deposit_transactions WHERE lease_id=$1",[req.params.leaseId])).rows[0].n;res.json({ok:true,items,availableBalance:await depositBalance(pool,req.params.leaseId),liability:Number(liability)});}));
 app.get(base+'/deposits/refunds/pending',managerFinance,wrap(async(_req,res)=>res.json({ok:true,items:(await pool.query(`SELECT d.*,l.tenant_name,l.unit_label FROM rent_deposit_transactions d JOIN rent_leases l ON l.id=d.lease_id WHERE d.kind='refund' AND d.status='approved_pending' ORDER BY d.created_at DESC`)).rows})));
 app.post(base+'/deposits/refunds/:id/mark-paid',finance,wrap(async(req,res)=>{const ref=String(req.body&&req.body.externalReference||'').trim(),note=String(req.body&&req.body.note||'').trim();if(ref.length<3||ref.length>100||!requireReason(note))return res.status(400).json({ok:false,message:'Enter the actual refund transaction reference and verification note.'});try{const row=(await pool.query("UPDATE rent_deposit_transactions SET status='paid',reference=$2,note=note||$3 WHERE id=$1 AND kind='refund' AND status='approved_pending' RETURNING *",[req.params.id,ref,note])).rows[0];if(!row)return res.status(409).json({ok:false,message:'Deposit refund is not awaiting payment or reference is already used.'});await audit(pool,req,'RENT_DEPOSIT_REFUND_PAID',{depositTransactionId:row.id,reference:ref,amount:row.amount});res.json({ok:true,transaction:row});}catch(e){if(e.code==='23505')return res.status(409).json({ok:false,message:'That bank/cash reference has already been used.'});throw e;}}));
 app.post(base+'/approvals',managerFinance,wrap(async(req,res)=>{
  const b=req.body||{},type=String(b.actionType||''),leaseId=String(b.leaseId||''),reason=String(b.reason||'').trim(),payload=b.payload||{};
  const allowed=['deposit_refund','deposit_deduction','deposit_transfer','payment_reversal','rent_adjustment','opening_balance','rent_writeoff','formal_notice','payment_plan', 'rent_credit_refund','rent_credit_transfer','rent_waiver'];
  if(!allowed.includes(type)||!requireReason(reason)||!leaseId)return res.status(400).json({ok:false,message:'Choose a supported action, tenancy and reason of at least five characters.'});
  if(['deposit_refund','deposit_deduction','deposit_transfer','rent_adjustment','opening_balance','rent_writeoff','rent_credit_refund','rent_credit_transfer','rent_waiver'].includes(type)&&!money(payload.amount))return res.status(400).json({ok:false,message:'Enter a valid positive amount.'});
  if(type==='deposit_refund'&&!requireReason(String(payload.note||'')))return res.status(400).json({ok:false,message:'A deposit refund requires a verification note. After approval, record the actual transfer reference to complete it.'});
  if(['rent_credit_refund','rent_credit_transfer'].includes(type)&&!requireReason(String(payload.note||'')))return res.status(400).json({ok:false,message:'A rent credit refund requires a reason and verification note.'});
  if(type==='payment_reversal'&&!payload.paymentId)return res.status(400).json({ok:false,message:'Select the confirmed payment to reverse.'});
  if((type==='deposit_transfer'||type==='rent_credit_transfer')&&!payload.toLeaseId)return res.status(400).json({ok:false,message:'Select the receiving tenancy.'});
  if(['rent_adjustment','opening_balance'].includes(type)&&!['debit','credit'].includes(payload.kind))return res.status(400).json({ok:false,message:'Choose debit (additional rent due) or credit (tenant credit).'});
  const row=await createApproval(pool,req,type,leaseId,payload,reason);await audit(pool,req,'RENT_APPROVAL_REQUESTED',{approvalId:row.id,type,leaseId,payload,reason});res.status(201).json({ok:true,approval:row});
 }));
 app.get(base+'/approvals',managerFinance,wrap(async(req,res)=>{const a=actor(req),managerOnly=a.role==='manager';const sql=managerOnly?`SELECT * FROM rent_approvals WHERE requested_by=$1 AND (status='pending' OR created_at>now()-interval '90 days') ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END,created_at DESC LIMIT 500`:`SELECT * FROM rent_approvals WHERE status='pending' OR created_at>now()-interval '90 days' ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END,created_at DESC LIMIT 500`;const items=(await pool.query(sql,managerOnly?[a.id]:[])).rows;res.json({ok:true,items});}));
 app.post(base+'/approvals/:id/decide',finance,wrap(async(req,res)=>{
  const decision=String(req.body&&req.body.decision||''),note=String(req.body&&req.body.note||'').trim(),a=actor(req);if(!['approved','rejected'].includes(decision)||!requireReason(note))return res.status(400).json({ok:false,message:'Choose approve/reject and provide a decision note.'});
  const client=await pool.connect();let row;
  try{await client.query('BEGIN');row=(await client.query('SELECT * FROM rent_approvals WHERE id=$1 FOR UPDATE',[req.params.id])).rows[0];if(!row){await client.query('ROLLBACK');return res.status(404).json({ok:false,message:'Approval request not found.'});}if(row.status!=='pending'){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'This request has already been decided.'});}if(row.requested_by===a.id){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'The person who requested this action cannot approve or reject it.'});}
   if(decision==='approved')await applyApprovedAction(client,row,a);
   if(decision==='rejected'&&row.action_type==='final_settlement'){const st=(await client.query('SELECT * FROM rent_settlements WHERE id=$1 FOR UPDATE',[row.payload.settlementId])).rows[0];if(st){await client.query('UPDATE rent_leases SET end_date=$2,status=$3,updated_at=now() WHERE id=$1',[row.lease_id,st.statement.previousEndDate||null,st.statement.previousStatus||'active']);for(const access of (st.statement.previousPortalAccess||[])){await client.query('UPDATE users SET disabled=$2 WHERE id=$1',[access.userId,!!access.disabled]);}await client.query("UPDATE rent_settlements SET status='cancelled' WHERE id=$1",[st.id]);if(st.statement.creditRefundApprovalId){await client.query("UPDATE rent_approvals SET status='cancelled',decision_note='Final settlement request was rejected',decided_at=now() WHERE id=$1 AND status='pending'",[st.statement.creditRefundApprovalId]);}if(st.statement.generatedFinalChargeId)await client.query('UPDATE rent_charges SET amount=$2,period_end=$3::date,voided_at=NULL,void_reason=NULL WHERE id=$1',[st.statement.generatedFinalChargeId,st.statement.generatedFinalChargeAmount,st.statement.generatedFinalPeriodEnd]);}}
   row=(await client.query('UPDATE rent_approvals SET status=$2,decided_by=$3,decided_by_name=$4,decided_by_role=$5,decision_note=$6,decided_at=now() WHERE id=$1 RETURNING *',[row.id,decision,a.id,a.displayName,a.role,note])).rows[0];
   await client.query('INSERT INTO admin_actions(action,detail,status,actor_id,actor_name,actor_role) VALUES($1,$2,$3,$4,$5,$6)',[`RENT_APPROVAL_${decision.toUpperCase()}`,JSON.stringify(row),'DONE',a.id,a.displayName,a.role]);await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  if(row.action_type==='final_settlement')await generateCharges(pool,row.lease_id);
  res.json({ok:true,approval:row});
 }));

 app.post(base+'/settlements/:leaseId',managerFinance,wrap(async(req,res)=>{
  const end=String(req.body&&req.body.endDate||'');
  if(!validDate(end)||end>today())return res.status(400).json({ok:false,message:'Enter the actual move-out date (today or earlier).'});
  const client=await pool.connect();
  try{
   await client.query('BEGIN');
   const lease=(await client.query("SELECT * FROM rent_leases WHERE id=$1 AND status='active' FOR UPDATE",[req.params.leaseId])).rows[0];
   if(!lease){await client.query('ROLLBACK');return res.status(404).json({ok:false,message:'Active tenancy not found.'});}
   if(end<dateText(lease.start_date)){await client.query('ROLLBACK');return res.status(400).json({ok:false,message:'Move-out date cannot be before tenancy start.'});}
   const portalUsers=(await client.query('SELECT id,disabled FROM users WHERE rent_lease_id=$1 OR ($2::text IS NOT NULL AND meter_code=$2)',[lease.id,lease.meter_code])).rows;
   if((await client.query("SELECT 1 FROM rent_settlements WHERE lease_id=$1 AND status='awaiting_approval'",[lease.id])).rowCount){
    await client.query('ROLLBACK');
    return res.status(409).json({ok:false,message:'A final settlement is already awaiting approval for this tenancy.'});
   }
   const existingFinal=(await client.query("SELECT id,amount,period_start,period_end FROM rent_charges WHERE lease_id=$1 AND charge_type='rent' AND period_start<=$2::date AND period_end>$2::date ORDER BY period_start DESC LIMIT 1",[lease.id,end])).rows[0]||null;
   await client.query('UPDATE rent_leases SET end_date=$2::date,updated_at=now() WHERE id=$1',[lease.id,end]);
   await generateCharges(client,lease.id);
   const payments=(await client.query("SELECT id FROM rent_payments WHERE lease_id=$1 AND status IN ('confirmed','unallocated','allocated') ORDER BY created_at",[lease.id])).rows;
   for(const payment of payments)await allocateRentPaymentInTransaction(client,payment.id);
   const previewCharge=existingFinal?existingFinal:(await client.query("SELECT id,amount,period_start,period_end FROM rent_charges WHERE lease_id=$1 AND charge_type='rent' AND period_end=$2::date AND period_start<=$2::date ORDER BY period_start DESC LIMIT 1",[lease.id,end])).rows[0]||null;
   let previewDelta=0,previewCredit=0;
   if(existingFinal){
    const periodStart=dateText(existingFinal.period_start||lease.start_date),oldEnd=dateText(existingFinal.period_end);
    const fullDays=Math.max(1,Math.round((Date.parse(oldEnd+'T00:00:00Z')-Date.parse(periodStart+'T00:00:00Z'))/86400000)+1);
    const occupiedDays=Math.max(1,Math.round((Date.parse(end+'T00:00:00Z')-Date.parse(periodStart+'T00:00:00Z'))/86400000)+1);
    const newAmount=Math.max(1,Math.round(Number(existingFinal.amount)*occupiedDays/fullDays));
    const paid=Number((await client.query('SELECT COALESCE(sum(amount),0)::int n FROM rent_allocations WHERE charge_id=$1 AND reversed_at IS NULL',[existingFinal.id])).rows[0].n);
    previewDelta=newAmount-Number(existingFinal.amount);
    previewCredit=Math.max(0,paid-newAmount);
   }
   const futureCredit=Number((await client.query('SELECT COALESCE(sum(a.amount),0)::int n FROM rent_allocations a JOIN rent_charges c ON c.id=a.charge_id WHERE c.lease_id=$1 AND c.period_start>$2::date AND c.voided_at IS NULL AND a.reversed_at IS NULL',[lease.id,end])).rows[0].n);
   const due=Math.max(0,Number((await client.query(`SELECT COALESCE(sum(c.amount-COALESCE(a.paid,0)),0)::int n FROM rent_charges c LEFT JOIN (SELECT charge_id,sum(amount) paid FROM rent_allocations WHERE reversed_at IS NULL GROUP BY charge_id) a ON a.charge_id=c.id WHERE c.lease_id=$1 AND c.voided_at IS NULL AND c.period_start<=$2::date`,[lease.id,end])).rows[0].n)+previewDelta);
   const months={monthly:1,quarterly:3,half_yearly:6,annually:12}[lease.billing_frequency]||1;
   let generatedFinalPeriodEnd=null;
   if(previewCharge&&!existingFinal){const fullEnd=addMonths(dateText(previewCharge.period_start),months);fullEnd.setUTCDate(fullEnd.getUTCDate()-1);generatedFinalPeriodEnd=fullEnd.toISOString().slice(0,10);}
   const deposit=await depositBalance(client,lease.id);
   const deduction=Math.min(deposit,due),refund=deposit-deduction;
   const credit=(await rentCreditBalance(client,lease.id))+previewCredit+futureCredit;
   const settlement=(await client.query(`INSERT INTO rent_settlements(lease_id,effective_date,rent_due,deposit_balance,proposed_deduction,proposed_refund,rent_credit_balance,proposed_credit_refund,status,statement,created_by)
    VALUES($1,$2::date,$3,$4,$5,$6,$7,$7,'awaiting_approval',$8::jsonb,$9) RETURNING *`,[lease.id,end,due,deposit,deduction,refund,credit,JSON.stringify({tenant:lease.tenant_name,unit:lease.unit_label,account:lease.rent_account_ref,depositBalance:deposit,rentDue:due,proposedDeduction:deduction,proposedRefund:refund,rentCreditBalance:credit,proposedCreditRefund:credit,futureAdvanceCredit:futureCredit,previousEndDate:lease.end_date,previousStatus:lease.status,previousPortalAccess:portalUsers.map(u=>({userId:u.id,disabled:!!u.disabled})),generatedFinalChargeId:existingFinal?null:previewCharge&&previewCharge.id,generatedFinalChargeAmount:existingFinal?null:Number(lease.rent_amount),generatedFinalPeriodEnd,existingFinalChargeId:existingFinal&&existingFinal.id}),actor(req).id])).rows[0];
   const approval=await createApproval(client,req,'final_settlement',lease.id,{settlementId:settlement.id},'Approve final rent settlement and deposit refund/deduction for '+lease.tenant_name+' on '+end);
   const creditRefundApproval=credit>0?await createApproval(client,req,'rent_credit_refund',lease.id,{amount:credit,note:'Final tenancy credit refund reservation for settlement '+settlement.id,settlementId:settlement.id},'Approve refund of unallocated rent credit on final settlement '+settlement.id):null;
   await client.query("UPDATE rent_settlements SET status='awaiting_approval',statement=statement||$2::jsonb WHERE id=$1",[settlement.id,JSON.stringify({creditRefundApprovalId:creditRefundApproval&&creditRefundApproval.id})]);
   const revokedPortalUsers=(await client.query('UPDATE users SET disabled=true WHERE rent_lease_id=$1 OR ($2::text IS NOT NULL AND meter_code=$2) RETURNING id',[lease.id,lease.meter_code])).rows;
   if(revokedPortalUsers.length)await client.query('DELETE FROM sessions WHERE user_id=ANY($1::uuid[])',[revokedPortalUsers.map(u=>u.id)]);
   await audit(client,req,'RENT_FINAL_SETTLEMENT_PREPARED',{settlementId:settlement.id,approvalId:approval.id,rentDue:due,deposit,deduction,refund,portalAccessRevoked:revokedPortalUsers.length});
   await client.query('COMMIT');
   res.status(201).json({ok:true,settlement,approval,creditRefundApproval,remainingRentDue:Math.max(0,due-deduction)});
  }catch(e){
   await client.query('ROLLBACK').catch(()=>{});
   req.auditRecorded=false;
   throw e;
  }finally{client.release();}
 }));
 app.get(base+'/settlements',managerFinance,wrap(async(_req,res)=>res.json({ok:true,items:(await pool.query(`SELECT s.*,l.tenant_name,l.unit_label,l.rent_account_ref FROM rent_settlements s JOIN rent_leases l ON l.id=s.lease_id ORDER BY s.created_at DESC LIMIT 300`)).rows})));
 app.get(base+'/settlements/:id/statement.pdf',managerFinance,wrap(async(req,res)=>{const s=(await pool.query('SELECT s.*,l.tenant_name,l.unit_label,l.rent_account_ref FROM rent_settlements s JOIN rent_leases l ON l.id=s.lease_id WHERE s.id=$1',[req.params.id])).rows[0];if(!s)return res.status(404).json({ok:false,message:'Settlement not found.'});const charges=(await pool.query('SELECT c.period_start,c.period_end,c.due_date,c.amount,COALESCE(sum(a.amount) FILTER(WHERE a.reversed_at IS NULL),0)::int paid FROM rent_charges c LEFT JOIN rent_allocations a ON a.charge_id=c.id WHERE c.lease_id=$1 AND c.voided_at IS NULL GROUP BY c.id ORDER BY c.period_start',[s.lease_id])).rows;const deposits=(await pool.query('SELECT kind,amount,reference,note,status,created_at FROM rent_deposit_transactions WHERE lease_id=$1 ORDER BY created_at',[s.lease_id])).rows;const creditRefunds=(await pool.query('SELECT amount,status FROM rent_credit_refunds WHERE lease_id=$1',[s.lease_id])).rows;const depPaid=deposits.filter(x=>x.kind==='refund'&&x.status==='paid').reduce((n,x)=>n+Number(x.amount),0),depPending=deposits.filter(x=>x.kind==='refund'&&x.status==='approved_pending').reduce((n,x)=>n+Number(x.amount),0),crPaid=creditRefunds.filter(x=>x.status==='paid').reduce((n,x)=>n+Number(x.amount),0),crPending=creditRefunds.filter(x=>x.status==='approved').reduce((n,x)=>n+Number(x.amount),0);const pdf=await makeFinalSettlementPdf({...s,charges,deposits,depositRefundPaid:depPaid,depositRefundPending:depPending,creditRefundPaid:crPaid,creditRefundPending:crPending});res.setHeader('Content-Type','application/pdf');res.setHeader('Content-Disposition','attachment; filename="mauriskade-final-settlement-'+s.rent_account_ref+'.pdf"');res.send(pdf);}));
 app.get(base+'/settlements/:id/statement',managerFinance,wrap(async(req,res)=>{const s=(await pool.query('SELECT s.*,l.tenant_name,l.unit_label,l.rent_account_ref FROM rent_settlements s JOIN rent_leases l ON l.id=s.lease_id WHERE s.id=$1',[req.params.id])).rows[0];if(!s)return res.status(404).json({ok:false,message:'Settlement not found.'});const deposits=(await pool.query('SELECT kind,amount,reference,note,status,created_at FROM rent_deposit_transactions WHERE lease_id=$1 ORDER BY created_at',[s.lease_id])).rows;const charges=(await pool.query('SELECT c.period_start,c.period_end,c.due_date,c.amount,COALESCE(sum(a.amount) FILTER(WHERE a.reversed_at IS NULL),0)::int paid FROM rent_charges c LEFT JOIN rent_allocations a ON a.charge_id=c.id WHERE c.lease_id=$1 AND c.voided_at IS NULL GROUP BY c.id ORDER BY c.period_start',[s.lease_id])).rows;const depositRefundRows=deposits.filter(x=>x.kind==='refund');res.json({ok:true,settlement:s,deposits,charges,remainingRentDue:Math.max(0,Number(s.rent_due)-Number(s.proposed_deduction)),depositRefundApproved:s.status==='settled'?Number(s.proposed_refund):null,depositRefundPaid:depositRefundRows.filter(x=>x.status==='paid').reduce((n,x)=>n+Number(x.amount),0),depositRefundPending:depositRefundRows.filter(x=>x.status==='approved_pending').reduce((n,x)=>n+Number(x.amount),0),rentCreditRefund:s.proposed_credit_refund});}));

 app.post(base+'/leases/:leaseId/transfer',manager,wrap(async(req,res)=>{
  const b=req.body||{},propertyUnitId=String(b.newPropertyUnitId||''),requestedMeter=String(b.newMeterCode||'').trim()||null,newUnit=String(b.newUnitLabel||'').trim(),ref=String(b.newRentAccountRef||'').trim().toUpperCase(),start=String(b.startDate||''),amount=Number(b.rentAmount||0),freq=String(b.billingFrequency||'monthly'),day=Number(b.dueDay||1);
  if(!propertyUnitId||!newUnit||!/^RENT-[A-Z0-9]{1,7}$/.test(ref)||!validDate(start)||start<today()||!money(amount)||!['monthly','quarterly','half_yearly','annually'].includes(freq)||day<1||day>28)return res.status(400).json({ok:false,message:'Select a registered destination property unit (Hydro meter optional), transfer date, unique rent reference and valid rent terms.'});
  const client=await pool.connect();let old,next,loginDisabled=false,temporaryCredentials=null,newMeter=null;
  try{
   await client.query('BEGIN');
   old=(await client.query("SELECT * FROM rent_leases WHERE id=$1 AND status='active' FOR UPDATE",[req.params.leaseId])).rows[0];
   if(!old){await client.query('ROLLBACK');return res.status(404).json({ok:false,message:'Active tenancy not found.'});}
   const destination=(await client.query('SELECT * FROM property_units WHERE id=$1 FOR UPDATE',[propertyUnitId])).rows[0];
   if(!destination){await client.query('ROLLBACK');return res.status(404).json({ok:false,message:'Destination property unit not found.'});}
   if(destination.status==='unavailable'){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'Destination unit is marked unavailable.'});}
   newMeter=destination.meter_code||null;
   if(requestedMeter&&requestedMeter!==newMeter){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'The selected Hydro meter does not belong to the selected property unit.'});}
   const policy=(await client.query("SELECT notice_period_months,renewal_term_months,deposit_refund_days,deposit_policy_text,renewal_policy_text,terms_approved_at FROM rent_settings WHERE singleton=true")).rows[0]||{};
   const policyTerms=policy.terms_approved_at?['OWNER-APPROVED TENANCY POLICY SNAPSHOT','Tenant notice period: '+policy.notice_period_months+' calendar month(s).','Default renewal term: '+policy.renewal_term_months+' month(s).','Target deposit refund period: '+policy.deposit_refund_days+' day(s).',policy.deposit_policy_text?'Deposit policy: '+policy.deposit_policy_text:'',policy.renewal_policy_text?'Renewal policy: '+policy.renewal_policy_text:''].filter(Boolean).join('\\n\\n'):String(old.agreement_terms||'');
   if(old.end_date&&dateText(old.end_date)<today()){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'This tenancy has already ended. Use the final settlement record instead of transferring it again.'});}
   const occupied=(await client.query("SELECT 1 FROM rent_leases WHERE id<>$1 AND status='active' AND start_date<=$2::date AND (end_date IS NULL OR end_date>=$2::date) AND (property_unit_id=$3 OR ($4::text IS NOT NULL AND meter_code=$4)) LIMIT 1",[old.id,start,propertyUnitId,newMeter])).rowCount;
   if(occupied){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'The destination property unit is already occupied.'});}
   if((await client.query('SELECT 1 FROM rent_leases WHERE rent_account_ref=$1',[ref])).rowCount){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'The rent reference has already been used.'});}
   const end=new Date(new Date(start+'T00:00:00Z').getTime()-86400000).toISOString().slice(0,10);
   await client.query('UPDATE rent_leases SET end_date=$2::date,updated_at=now() WHERE id=$1',[old.id,end]);
   await generateCharges(client,old.id);
   const oldPayments=(await client.query("SELECT id FROM rent_payments WHERE lease_id=$1 AND status IN ('confirmed','unallocated','allocated') ORDER BY created_at",[old.id])).rows;
   for(const p of oldPayments)await allocateRentPaymentInTransaction(client,p.id);
   await prorateFinalCharge(client,old.id,end,actor(req).id);
   await releaseFutureRentCharges(client,old.id,end,actor(req).id);
   if(newMeter){
    if(newMeter!==old.meter_code){const revoked=(await client.query('UPDATE users SET disabled=true WHERE meter_code=$1 RETURNING id',[newMeter])).rows;if(revoked.length){loginDisabled=true;await client.query('DELETE FROM sessions WHERE user_id=ANY($1::uuid[])',[revoked.map(x=>x.id)]);}}
    await client.query('UPDATE meters SET tenant_name=$2,flat=$3,rent_account_ref=$4,tenant_email=$5 WHERE meter_code=$1',[newMeter,old.tenant_name,newUnit,ref,old.tenant_email]);
   }
   if(end<today()){const outgoing=(await client.query('UPDATE users SET disabled=true WHERE rent_lease_id=$1 OR ($2::text IS NOT NULL AND meter_code=$2) RETURNING id',[old.id,old.meter_code])).rows;if(outgoing.length){loginDisabled=true;await client.query('DELETE FROM sessions WHERE user_id=ANY($1::uuid[])',[outgoing.map(x=>x.id)]);}}
   next=(await client.query("INSERT INTO rent_leases(meter_code,tenant_name,unit_label,rent_account_ref,rent_amount,billing_frequency,start_date,due_day,security_deposit,tenant_email,tenant_phone,property_unit_id,agreement_terms) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$10,$9,$11,$12,$13) RETURNING *",[newMeter,old.tenant_name,newUnit,ref,amount,freq,start,day,old.tenant_email,old.security_deposit,old.tenant_phone,propertyUnitId,policyTerms])).rows[0];
   if(!newMeter){
    if((await client.query('SELECT 1 FROM users WHERE username=$1',[ref])).rowCount){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'That rent account reference is already used as a customer login username.'});}
    const password=crypto.randomBytes(18).toString('base64url'),salt=crypto.randomBytes(16),hash=crypto.scryptSync(password,salt,64),encoded='scrypt'+String.fromCharCode(36)+salt.toString('base64')+String.fromCharCode(36)+hash.toString('base64');
    await client.query('INSERT INTO users(meter_code,rent_lease_id,username,password_hash,must_change,disabled) VALUES(NULL,$1,$2,$3,true,false)',[next.id,ref,encoded]);
    temporaryCredentials={username:ref,password};
   }
   await client.query("UPDATE rent_leases SET status=CASE WHEN $2::date<$3::date THEN 'ended' ELSE 'active' END WHERE id=$1",[old.id,end,today()]);
   await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  await generateCharges(pool,next.id);let depositApproval=null,creditTransferApproval=null;
  const deposit=await depositBalance(pool,old.id);
  if(deposit>0)depositApproval=await createApproval(pool,req,'deposit_transfer',old.id,{amount:deposit,toLeaseId:next.id,note:'Transfer security deposit to new unit tenancy'},'Transfer security deposit following unit transfer.');
  const rentCredit=await rentCreditBalance(pool,old.id);
  if(rentCredit>0)creditTransferApproval=await createApproval(pool,req,'rent_credit_transfer',old.id,{amount:rentCredit,toLeaseId:next.id,note:'Transfer unused rent credit to the new tenancy'},'Transfer rent credit following unit transfer.');
  await audit(pool,req,'RENT_UNIT_TRANSFERRED',{oldLeaseId:old.id,newLeaseId:next.id,oldMeter:old.meter_code,newMeter,propertyUnitId,depositTransferApprovalId:depositApproval&&depositApproval.id,creditTransferApprovalId:creditTransferApproval&&creditTransferApproval.id,previousLoginDisabled:loginDisabled,rentOnlyLoginCreated:!!temporaryCredentials});
  res.status(201).json({ok:true,oldLease:old,newLease:next,depositTransferApproval:depositApproval,creditTransferApproval,previousDestinationLoginDisabled:loginDisabled,temporaryCredentials});
 }));
  // Scheduled rent increases/decreases are applied on the effective date by the worker.
 app.post(base+'/leases/:leaseId/scheduled-changes',manager,wrap(async(req,res)=>{const date=String(req.body&&req.body.effectiveDate||''),amount=Number(req.body&&req.body.newRentAmount);if(!validDate(date)||date<=today()||!money(amount))return res.status(400).json({ok:false,message:'Choose a future effective date and a positive rent amount.'});const row=(await pool.query(`INSERT INTO rent_scheduled_changes(lease_id,effective_date,new_rent_amount,created_by) VALUES($1,$2::date,$3,$4) RETURNING *`,[req.params.leaseId,date,amount,actor(req).id])).rows[0];await audit(pool,req,'RENT_CHANGE_SCHEDULED',row);res.status(201).json({ok:true,change:row});}));
 app.get(base+'/leases/:leaseId/scheduled-changes',managerFinance,wrap(async(req,res)=>res.json({ok:true,items:(await pool.query('SELECT * FROM rent_scheduled_changes WHERE lease_id=$1 ORDER BY effective_date',[req.params.leaseId])).rows})));
 app.post(base+'/leases/:leaseId/notice-date',manager,wrap(async(req,res)=>{const date=String(req.body&&req.body.noticeDate||''),requestedEnd=String(req.body&&req.body.noticeEndDate||'');if(!validDate(date)||(requestedEnd&&!validDate(requestedEnd)))return res.status(400).json({ok:false,message:'Enter valid notice and intended move-out dates.'});const policy=(await pool.query('SELECT notice_period_months FROM rent_settings WHERE singleton=true')).rows[0]||{notice_period_months:1};const minimumEnd=dateText(addMonths(date,Number(policy.notice_period_months)||1));const end=requestedEnd||minimumEnd;if(end<minimumEnd)return res.status(400).json({ok:false,message:'The tenant must give at least one calendar month of notice. The earliest permitted move-out date is '+minimumEnd+'.'});const row=(await pool.query("UPDATE rent_leases SET notice_date=$2::date,notice_end_date=$3::date,updated_at=now() WHERE id=$1 AND status='active' RETURNING id,notice_date,notice_end_date",[req.params.leaseId,date,end])).rows[0];if(!row)return res.status(404).json({ok:false,message:'Active tenancy not found.'});await audit(pool,req,'RENT_NOTICE_DATE_SET',row);res.json({ok:true,lease:row,minimumNoticeEnd:minimumEnd});}));

 // Disputes and instalment plans hold automated collection reminders until follow-up.
 app.post(base+'/disputes/:leaseId',managerFinance,wrap(async(req,res)=>{const desc=String(req.body&&req.body.description||'').trim(),amount=req.body&&req.body.amount!=null?Number(req.body.amount):null,date=String(req.body&&req.body.followUpDate||'');if(!requireReason(desc)|| (amount!==null&&!money(amount)) || !validDate(date)||date<today())return res.status(400).json({ok:false,message:'Enter a dispute description, optional amount and a future follow-up date.'});const row=(await pool.query('INSERT INTO rent_disputes(lease_id,description,disputed_amount,follow_up_date) VALUES($1,$2,$3,$4) RETURNING *',[req.params.leaseId,desc,amount,date])).rows[0];await pool.query("INSERT INTO rent_followup_tasks(lease_id,due_date,task_type,note) VALUES($1,$2,'dispute_review',$3) ON CONFLICT DO NOTHING",[req.params.leaseId,date,desc]);await audit(pool,req,'RENT_DISPUTE_OPENED',row);res.status(201).json({ok:true,dispute:row});}));
 app.patch(base+'/disputes/:id',managerFinance,wrap(async(req,res)=>{const status=String(req.body&&req.body.status||''),note=String(req.body&&req.body.staffNote||'').trim();if(!['investigating','resolved','rejected'].includes(status)||!requireReason(note))return res.status(400).json({ok:false,message:'Choose a valid dispute status and explain the action.'});const row=(await pool.query('UPDATE rent_disputes SET status=$2,staff_note=$3,updated_at=now() WHERE id=$1 RETURNING *',[req.params.id,status,note])).rows[0];if(!row)return res.status(404).json({ok:false,message:'Dispute not found.'});await audit(pool,req,'RENT_DISPUTE_UPDATED',row);res.json({ok:true,dispute:row});}));
 app.post(base+'/payment-plans/:leaseId',managerFinance,wrap(async(req,res)=>{const b=req.body||{},total=Number(b.totalAmount),install=Number(b.installmentAmount),freq=String(b.frequency||'monthly'),start=String(b.startDate||''),reason=String(b.reason||'').trim();if(!money(total)||!money(install)||install>total||!['weekly','fortnightly','monthly'].includes(freq)||!validDate(start)||start<today()||!requireReason(reason))return res.status(400).json({ok:false,message:'Enter valid payment plan amounts, frequency, start date and reason.'});const row=(await pool.query(`INSERT INTO rent_payment_plans(lease_id,total_amount,installment_amount,frequency,start_date,next_due_date,reason,requested_by) VALUES($1,$2,$3,$4,$5,$5,$6,$7) RETURNING *`,[req.params.leaseId,total,install,freq,start,reason,actor(req).id])).rows[0];const approval=await createApproval(pool,req,'payment_plan',req.params.leaseId,{paymentPlanId:row.id},'Payment plan authorization '+row.id+' — '+reason);await audit(pool,req,'RENT_PAYMENT_PLAN_REQUESTED',{planId:row.id,approvalId:approval.id});res.status(201).json({ok:true,plan:row,approval});}));
 app.get(base+'/payment-plans',managerFinance,wrap(async(_req,res)=>res.json({ok:true,items:(await pool.query(`SELECT p.*,l.tenant_name,l.unit_label FROM rent_payment_plans p JOIN rent_leases l ON l.id=p.lease_id ORDER BY p.created_at DESC LIMIT 300`)).rows})));
 app.post(base+'/payment-plans/:planId/installments/:installmentId/mark-paid',finance,wrap(async(req,res)=>{const b=req.body||{},paymentId=String(b.paymentId||''),note=String(b.note||'').trim();if(!paymentId||!requireReason(note))return res.status(400).json({ok:false,message:'Select the confirmed payment and add a verification note.'});const client=await pool.connect();let installment;try{await client.query('BEGIN');const plan=(await client.query('SELECT * FROM rent_payment_plans WHERE id=$1 FOR UPDATE',[req.params.planId])).rows[0];installment=(await client.query('SELECT * FROM rent_payment_plan_installments WHERE id=$1 AND plan_id=$2 FOR UPDATE',[req.params.installmentId,req.params.planId])).rows[0];const payment=(await client.query("SELECT * FROM rent_payments WHERE id=$1 AND lease_id=$2 AND status IN ('confirmed','allocated') AND method<>'credit_adjustment' FOR UPDATE",[paymentId,plan&&plan.lease_id])).rows[0];const allocated=payment?Number((await client.query('SELECT COALESCE(sum(amount),0)::int n FROM rent_allocations WHERE payment_id=$1 AND reversed_at IS NULL',[paymentId])).rows[0].n):0;if(!plan||!installment||installment.status!=='due'||installment.payment_id||!payment||Number(payment.amount)<Number(installment.amount)||allocated<Number(installment.amount)){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'The installment or matching confirmed payment is invalid.'});}await client.query("UPDATE rent_payment_plan_installments SET status='paid',paid_at=now(),payment_id=$2 WHERE id=$1",[installment.id,paymentId]);const next=(await client.query("SELECT due_date FROM rent_payment_plan_installments WHERE plan_id=$1 AND status='due' ORDER BY due_date LIMIT 1",[plan.id])).rows[0];await client.query('UPDATE rent_payment_plans SET next_due_date=$2,status=$3,updated_at=now() WHERE id=$1',[plan.id,next?next.due_date:plan.next_due_date,next?'active':'completed']);await client.query('COMMIT');}catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}await audit(pool,req,'RENT_PLAN_INSTALLMENT_PAID',{planId:req.params.planId,installmentId:installment.id,paymentId,note});res.json({ok:true});}));

 app.get(base+'/followups/assignees',managerFinance,wrap(async(_req,res)=>res.json({ok:true,items:(await pool.query(`SELECT id,display_name,username,role FROM admin_staff WHERE active=true ORDER BY CASE role WHEN 'manager' THEN 0 WHEN 'finance' THEN 1 ELSE 2 END,display_name`)).rows})));
 app.get(base+'/followups',managerFinance,wrap(async(_req,res)=>res.json({ok:true,items:(await pool.query(`SELECT t.*,l.tenant_name,l.unit_label,l.rent_account_ref,s.display_name assignee_name,s.username assignee_username FROM rent_followup_tasks t JOIN rent_leases l ON l.id=t.lease_id LEFT JOIN admin_staff s ON s.id::text=t.assigned_to WHERE t.status IN ('open','in_progress') ORDER BY t.due_date,t.created_at LIMIT 500`)).rows})));
 app.patch(base+'/followups/:id',managerFinance,wrap(async(req,res)=>{const body=req.body||{},hasAssignment=Object.prototype.hasOwnProperty.call(body,'assignedTo'),assignedTo=hasAssignment&&body.assignedTo?String(body.assignedTo):null,status=body.status?String(body.status):null,note=String(body.note||'').trim();if(!hasAssignment&&!status)return res.status(400).json({ok:false,message:'Choose an assignee or a task status update.'});if(status&&(!['in_progress','completed','cancelled'].includes(status)||!requireReason(note)))return res.status(400).json({ok:false,message:'Choose a valid task status and provide a note.'});if(hasAssignment&&!requireReason(note))return res.status(400).json({ok:false,message:'Provide an assignment note.'});if(assignedTo){const staff=(await pool.query('SELECT id FROM admin_staff WHERE id::text=$1 AND active=true',[assignedTo])).rows[0];if(!staff)return res.status(400).json({ok:false,message:'Select an active staff member.'});}const row=(await pool.query(`UPDATE rent_followup_tasks SET assigned_to=CASE WHEN $2 THEN $3 ELSE assigned_to END,status=COALESCE($4,status),note=CASE WHEN $5<>'' THEN concat_ws(E'\\n',note,$5) ELSE note END,completed_at=CASE WHEN $4='completed' THEN now() ELSE completed_at END WHERE id=$1 AND status IN ('open','in_progress') RETURNING *`,[req.params.id,hasAssignment,assignedTo,status,note])).rows[0];if(!row)return res.status(404).json({ok:false,message:'Open follow-up task not found.'});await audit(pool,req,'RENT_FOLLOWUP_UPDATED',row);res.json({ok:true,task:row});}));

 // Formal notices are drafted first and cannot be sent until a second staff member approves.
 app.post(base+'/notices/:leaseId',managerFinance,wrap(async(req,res)=>{const title=String(req.body&&req.body.title||'').trim(),body=String(req.body&&req.body.body||'').trim();if(title.length<3||title.length>150||body.length<20||body.length>5000)return res.status(400).json({ok:false,message:'Enter a clear notice title and body (20–5,000 characters).'});const row=(await pool.query("INSERT INTO rent_formal_notices(lease_id,title,body,status,created_by) VALUES($1,$2,$3,'pending_approval',$4) RETURNING *",[req.params.leaseId,title,body,actor(req).id])).rows[0];const approval=await createApproval(pool,req,'formal_notice',req.params.leaseId,{noticeId:row.id},'Approve formal tenant notice: '+title);await pool.query('UPDATE rent_formal_notices SET approval_id=$2 WHERE id=$1',[row.id,approval.id]);res.status(201).json({ok:true,notice:row,approval});}));
 app.get(base+'/notices',managerFinance,wrap(async(_req,res)=>res.json({ok:true,items:(await pool.query('SELECT * FROM rent_formal_notices ORDER BY created_at DESC LIMIT 300')).rows})));
 app.post(base+'/notices/:id/send',managerFinance,wrap(async(req,res)=>{const row=(await pool.query("SELECT n.*,l.tenant_name,l.tenant_email,m.phone FROM rent_formal_notices n JOIN rent_leases l ON l.id=n.lease_id LEFT JOIN meters m ON m.meter_code=l.meter_code WHERE n.id=$1 AND n.status='approved'",[req.params.id])).rows[0];if(!row)return res.status(409).json({ok:false,message:'Only a second-person-approved notice can be sent.'});const channel=String(req.body&&req.body.channel||'sms'),recipient=channel==='email'?row.tenant_email:row.phone,webhook=String(env.RENT_NOTIFICATION_WEBHOOK_URL||'');if(!['sms','whatsapp','email'].includes(channel)||!recipient||!webhook)return res.status(503).json({ok:false,message:'Configure a supported delivery channel, tenant contact and notification webhook before sending.'});const msg=row.title+'\n\n'+row.body;const comm=(await pool.query("INSERT INTO rent_communication_log(lease_id,channel,recipient,message,status) VALUES($1,$2,$3,$4,'queued') RETURNING id",[row.lease_id,channel,recipient,msg])).rows[0];const headers={'content-type':'application/json'};if(env.RENT_NOTIFICATION_WEBHOOK_SECRET)headers.authorization='Bearer '+env.RENT_NOTIFICATION_WEBHOOK_SECRET;const response=await fetch(webhook,{method:'POST',headers,signal:AbortSignal.timeout(10000),body:JSON.stringify({channel,to:recipient,message:msg,metadata:{noticeId:row.id,communicationId:comm.id,deliveryCallback:env.CALLBACK_BASE_URL?`${env.CALLBACK_BASE_URL}/api/rent/notifications/delivery`:null}})});const raw=await response.text();if(!response.ok){await pool.query("UPDATE rent_communication_log SET status='failed',provider_response=$2::jsonb WHERE id=$1",[comm.id,JSON.stringify({httpStatus:response.status,body:raw.slice(0,500)})]);return res.status(502).json({ok:false,message:'The delivery provider rejected the notice. It remains approved but unsent.'});}let data={};try{data=JSON.parse(raw);}catch{}const ref=String(data.messageId||data.id||'').slice(0,200)||null;await pool.query("UPDATE rent_communication_log SET status='sent',provider_reference=$2,provider_response=$3::jsonb,sent_at=now() WHERE id=$1",[comm.id,ref,JSON.stringify(data)]);await pool.query("UPDATE rent_formal_notices SET status='sent',sent_at=now() WHERE id=$1",[row.id]);await audit(pool,req,'RENT_FORMAL_NOTICE_SENT',{noticeId:row.id,communicationId:comm.id,providerReference:ref});res.json({ok:true,status:'sent',providerReference:ref});}));


 // Owner-configurable tenancy terms; policy text remains blank until the client approves it.
 app.get(base+'/terms',managerFinance,wrap(async(_req,res)=>{
  const settings=(await pool.query("SELECT notice_period_months,renewal_term_months,deposit_refund_days,deposit_policy_text,renewal_policy_text,terms_approved_by,terms_approved_at,updated_at FROM rent_settings WHERE singleton=true")).rows[0]||{};
  res.json({ok:true,settings});
 }));
 app.patch(base+'/terms',owner,wrap(async(req,res)=>{
  const b=req.body||{},notice=Number(b.noticePeriodMonths),renewal=Number(b.renewalTermMonths),refund=Number(b.depositRefundDays),deposit=String(b.depositPolicyText||'').trim(),renewalText=String(b.renewalPolicyText||'').trim();
  if(!Number.isInteger(notice)||notice<1||notice>12||!Number.isInteger(renewal)||renewal<1||renewal>60||!Number.isInteger(refund)||refund<0||refund>180||deposit.length<20||deposit.length>3000||renewalText.length<20||renewalText.length>3000)return res.status(400).json({ok:false,message:'Enter client-approved deposit and renewal policy text (20–3,000 characters each), plus valid notice, renewal and refund periods.'});
  const row=(await pool.query("UPDATE rent_settings SET notice_period_months=$1,renewal_term_months=$2,deposit_refund_days=$3,deposit_policy_text=$4,renewal_policy_text=$5,terms_approved_by=$6,terms_approved_at=now(),updated_by=$6,updated_at=now() WHERE singleton=true RETURNING notice_period_months,renewal_term_months,deposit_refund_days,deposit_policy_text,renewal_policy_text,terms_approved_by,terms_approved_at,updated_at",[notice,renewal,refund,deposit,renewalText,actor(req).id])).rows[0];
  await audit(pool,req,'TENANCY_TERMS_UPDATED',{entityType:'tenancy_policy',after:row});
  res.json({ok:true,settings:row});
 }));

 // Separate internet charges and receipts; Hydro water transactions are intentionally not copied into this ledger.
 app.get(base+'/service-ledger/:leaseId',managerFinance,wrap(async(req,res)=>{
  const lease=(await pool.query('SELECT id,tenant_name,unit_label FROM rent_leases WHERE id=$1',[req.params.leaseId])).rows[0];if(!lease)return res.status(404).json({ok:false,message:'Tenancy not found.'});
  const charges=(await pool.query("SELECT c.*,COALESCE(a.paid,0)::int paid,GREATEST(0,c.amount-COALESCE(a.paid,0))::int balance FROM rent_service_charges c LEFT JOIN (SELECT charge_id,sum(amount) paid FROM rent_service_allocations GROUP BY charge_id) a ON a.charge_id=c.id WHERE c.lease_id=$1 ORDER BY c.due_date,c.created_at",[lease.id])).rows;
  const payments=(await pool.query('SELECT * FROM rent_service_payments WHERE lease_id=$1 ORDER BY payment_date DESC,created_at DESC',[lease.id])).rows;
  const reallocated=(await pool.query('SELECT * FROM rent_service_reallocations WHERE lease_id=$1 ORDER BY created_at DESC',[lease.id])).rows;
  const totals=(await pool.query("SELECT COALESCE((SELECT sum(amount) FROM rent_service_charges WHERE lease_id=$1 AND status='active'),0)::int billed,COALESCE((SELECT sum(amount) FROM rent_service_payments WHERE lease_id=$1),0)::int paid,COALESCE((SELECT sum(CASE WHEN direction='rent_to_internet' THEN amount ELSE -amount END) FROM rent_service_reallocations WHERE lease_id=$1),0)::int transfers",[lease.id])).rows[0];
  res.json({ok:true,lease,charges,payments,reallocations:reallocated,totals,balance:Number(totals.billed)-Number(totals.paid)-Number(totals.transfers)});
 }));
 app.post(base+'/service-charges/:leaseId',manager,wrap(async(req,res)=>{
  const b=req.body||{},amount=Number(b.amount),start=String(b.periodStart||''),end=String(b.periodEnd||''),due=String(b.dueDate||''),description=String(b.description||'').trim();
  if(!money(amount)||!validDate(start)||!validDate(end)||end<start||!validDate(due)||description.length<3||description.length>160)return res.status(400).json({ok:false,message:'Enter a valid internet charge, period, due date and description.'});
  const lease=(await pool.query("SELECT id,meter_code FROM rent_leases WHERE id=$1 AND status='active'",[req.params.leaseId])).rows[0];if(!lease)return res.status(404).json({ok:false,message:'Active tenancy not found.'});
  const row=(await pool.query("INSERT INTO rent_service_charges(lease_id,period_start,period_end,due_date,amount,description,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *",[lease.id,start,end,due,amount,description,actor(req).id])).rows[0];
  await audit(pool,req,'INTERNET_CHARGE_CREATED',{leaseId:lease.id,entityType:'internet_charge',entityId:row.id,after:row},'DONE',lease.meter_code);res.status(201).json({ok:true,charge:row});
 }));
 app.post(base+'/service-payments/:leaseId',finance,wrap(async(req,res)=>{
  const b=req.body||{},amount=Number(b.amount),reference=String(b.reference||'').trim(),method=String(b.method||'mpesa'),date=String(b.paymentDate||today()),note=String(b.note||'').trim();
  if(!money(amount)||reference.length<3||reference.length>100||!['mpesa','bank','other'].includes(method)||!validDate(date)||date>today()||note.length<5||note.length>500)return res.status(400).json({ok:false,message:'Enter verified payment amount, reference, method, date and note.'});
  const client=await pool.connect();let payment;
  try{await client.query('BEGIN');const lease=(await client.query("SELECT id,meter_code FROM rent_leases WHERE id=$1 FOR UPDATE",[req.params.leaseId])).rows[0];if(!lease)throw new Error('Tenancy not found.');const duplicate=(await client.query('SELECT 1 FROM rent_payments WHERE mpesa_receipt=$1 OR external_reference=$1 LIMIT 1',[reference])).rowCount;if(duplicate)throw new Error('That transaction reference has already been recorded against rent.');
   payment=(await client.query("INSERT INTO rent_service_payments(lease_id,amount,method,reference,payment_date,note,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *",[lease.id,amount,method,reference,date,note,actor(req).id])).rows[0];
   let left=amount;const charges=(await client.query("SELECT c.id,c.amount-COALESCE(a.paid,0)::int balance FROM rent_service_charges c LEFT JOIN (SELECT charge_id,sum(amount) paid FROM rent_service_allocations GROUP BY charge_id) a ON a.charge_id=c.id WHERE c.lease_id=$1 AND c.status='active' AND c.due_date<=$2::date AND c.amount>COALESCE(a.paid,0) ORDER BY c.due_date,c.period_start FOR UPDATE OF c",[lease.id,date])).rows;
   for(const c of charges){if(left<=0)break;const part=Math.min(left,Number(c.balance));if(part>0){await client.query('INSERT INTO rent_service_allocations(payment_id,charge_id,amount) VALUES($1,$2,$3)',[payment.id,c.id,part]);left-=part;}}
   await client.query('COMMIT');
   await audit(pool,req,'INTERNET_PAYMENT_RECORDED',{leaseId:lease.id,entityType:'internet_payment',entityId:payment.id,amount,reference,unallocatedCredit:left},'DONE',lease.meter_code);
  }catch(e){await client.query('ROLLBACK').catch(()=>{});if(e.code==='23505')return res.status(409).json({ok:false,message:'That internet payment reference has already been recorded.'});if(e.message==='Tenancy not found.')return res.status(404).json({ok:false,message:e.message});throw e;}finally{client.release();}
  res.status(201).json({ok:true,payment,unallocatedCredit:Math.max(0,amount-Number((await pool.query('SELECT COALESCE(sum(amount),0)::int n FROM rent_service_allocations WHERE payment_id=$1',[payment.id])).rows[0].n))});
 }));
 app.post(base+'/service-reallocations/:leaseId',managerFinance,wrap(async(req,res)=>{
  const b=req.body||{},direction=String(b.direction||''),amount=Number(b.amount),note=String(b.note||'').trim();
  if(!['rent_to_internet','internet_to_rent'].includes(direction)||!money(amount)||note.length<5||note.length>500)return res.status(400).json({ok:false,message:'Choose a valid reallocation direction, amount and reason.'});
  const lease=(await pool.query('SELECT id FROM rent_leases WHERE id=$1',[req.params.leaseId])).rows[0];if(!lease)return res.status(404).json({ok:false,message:'Tenancy not found.'});
  const approval=await createApproval(pool,req,direction,lease.id,{amount,note},note);
  await audit(pool,req,'SERVICE_LEDGER_REALLOCATION_REQUESTED',{leaseId:lease.id,approvalId:approval.id,direction,amount,note});res.status(201).json({ok:true,approval});
 }));

 app.get(base+'/notifications/config',managerFinance,wrap(async(_req,res)=>{
  const channels=String(env.RENT_NOTIFICATION_CHANNELS||'sms').split(',').map(x=>x.trim().toLowerCase()).filter(x=>['sms','whatsapp','email'].includes(x));
  const templates=(await pool.query('SELECT template_key,channel,enabled,approved_by,approved_at,updated_at FROM rent_notification_templates ORDER BY template_key,channel')).rows;
  const trialLimit=Math.max(0,Math.min(200,Number(env.OPENSMS_SMS_PART_LIMIT||200)||200));
  const used=Number((await pool.query("SELECT COALESCE(sum((provider_response->>'smsParts')::int),0)::int n FROM rent_communication_log WHERE provider_response->>'provider'='opensms' AND status IN ('sent','delivered')")).rows[0].n||0);
  res.json({ok:true,providerConfigured:!!((env.OPENSMS_API_TOKEN&&env.OPENSMS_SENDER_ID)||env.RENT_NOTIFICATION_WEBHOOK_URL),webhookConfigured:!!env.RENT_NOTIFICATION_WEBHOOK_URL,openSmsConfigured:!!(env.OPENSMS_API_TOKEN&&env.OPENSMS_SENDER_ID),openSmsSenderConfigured:!!env.OPENSMS_SENDER_ID,trialLimit,trialUsed:used,trialRemaining:Math.max(0,trialLimit-used),secretConfigured:!!env.RENT_NOTIFICATION_WEBHOOK_SECRET,channels,callbackConfigured:!!env.CALLBACK_BASE_URL,templates});
 }));
 app.post(base+'/notifications/test',owner,wrap(async(req,res)=>{
  const to=String(req.body&&req.body.to||''),message=String(req.body&&req.body.message||'Mauriskade SMS test. This is a test notification.');
  if(!env.OPENSMS_API_TOKEN||!env.OPENSMS_SENDER_ID)return res.status(503).json({ok:false,message:'Configure OPENSMS_API_TOKEN and OPENSMS_SENDER_ID in Render first.'});
  if(message.length<1||message.length>1000)return res.status(400).json({ok:false,message:'Test SMS must contain 1–1,000 characters.'});
  const trialLimit=Math.max(0,Math.min(200,Number(env.OPENSMS_SMS_PART_LIMIT||200)||200));
  const used=Number((await pool.query("SELECT COALESCE(sum((provider_response->>'smsParts')::int),0)::int n FROM rent_communication_log WHERE provider_response->>'provider'='opensms' AND status IN ('sent','delivered')")).rows[0].n||0);
  const parts=smsParts(message);if(used+parts>trialLimit)return res.status(429).json({ok:false,message:'The configured OpenSMS SMS-part safety limit has been reached.',trialLimit,trialUsed:used,trialRemaining:Math.max(0,trialLimit-used)});
  const sent=await sendOpenSms({apiToken:env.OPENSMS_API_TOKEN,endpoint:env.OPENSMS_HTTP_URL,senderId:env.OPENSMS_SENDER_ID,to,message});
  const comm=(await pool.query("INSERT INTO rent_communication_log(channel,recipient,message,status,provider_reference,provider_response,sent_at) VALUES('sms',$1,$2,'sent',$3,$4::jsonb,now()) RETURNING id",[sent.mobile,message,sent.providerReference,JSON.stringify({...sent.response,provider:'opensms',smsParts:sent.smsParts})])).rows[0];
  await audit(pool,req,'OPENSMS_TEST_SMS_SENT',{communicationId:comm.id,providerReference:sent.providerReference,smsParts:sent.smsParts,to:sent.mobile});
  res.json({ok:true,status:'sent',providerReference:sent.providerReference,smsParts:sent.smsParts,trialLimit,trialUsed:used+sent.smsParts,trialRemaining:Math.max(0,trialLimit-used-sent.smsParts)});
 }));
 app.get(base+'/notifications/templates',managerFinance,wrap(async(_req,res)=>res.json({ok:true,items:(await pool.query('SELECT * FROM rent_notification_templates ORDER BY template_key,channel')).rows})));
 app.patch(base+'/notifications/templates/:key/:channel',managerFinance,wrap(async(req,res)=>{
  const key=String(req.params.key),channel=String(req.params.channel),body=String(req.body&&req.body.body||'').trim(),subject=String(req.body&&req.body.subject||'').trim();
  if(!['before_due','due_today','overdue_3','overdue_7'].includes(key)||!['sms','whatsapp','email'].includes(channel)||body.length<20||body.length>2000||subject.length>150)return res.status(400).json({ok:false,message:'Enter a valid reminder template.'});
  const row=(await pool.query("INSERT INTO rent_notification_templates(template_key,channel,subject,body,enabled,updated_by,approved_by,approved_at) VALUES($1,$2,$3,$4,false,$5,NULL,NULL) ON CONFLICT(template_key,channel) DO UPDATE SET subject=EXCLUDED.subject,body=EXCLUDED.body,enabled=false,updated_by=EXCLUDED.updated_by,updated_at=now(),approved_by=NULL,approved_at=NULL RETURNING *",[key,channel,subject,body,actor(req).id])).rows[0];
  await audit(pool,req,'NOTIFICATION_TEMPLATE_UPDATED',{entityType:'notification_template',entityId:key+':'+channel,after:{key,channel,enabled:false}});res.json({ok:true,template:row});
 }));
 app.post(base+'/notifications/templates/:key/:channel/approve',owner,wrap(async(req,res)=>{
  const row=(await pool.query('SELECT * FROM rent_notification_templates WHERE template_key=$1 AND channel=$2',[req.params.key,req.params.channel])).rows[0];if(!row)return res.status(404).json({ok:false,message:'Template not found.'});
  if(row.updated_by===actor(req).id)return res.status(409).json({ok:false,message:'A different owner-authorized account must approve this template.'});
  const updated=(await pool.query('UPDATE rent_notification_templates SET enabled=true,approved_by=$3,approved_at=now(),updated_at=now() WHERE template_key=$1 AND channel=$2 RETURNING *',[req.params.key,req.params.channel,actor(req).id])).rows[0];
  await audit(pool,req,'NOTIFICATION_TEMPLATE_APPROVED',{entityType:'notification_template',entityId:req.params.key+':'+req.params.channel});res.json({ok:true,template:updated});
 }));

 // Bank CSV imports are staged; importing a statement never posts a second copy of a payment.
 app.post(base+'/bank-imports',finance,wrap(async(req,res)=>{
  const csv=String(req.body&&req.body.csv||''),name=String(req.body&&req.body.fileName||'bank-statement.csv').slice(0,180);if(!csv||csv.length>2*1024*1024)return res.status(400).json({ok:false,message:'Upload a CSV file up to 2 MB.'});
  const rows=parseCsv(csv);if(rows.length<2)return res.status(400).json({ok:false,message:'The CSV must include a header and at least one transaction row.'});
  const headers=rows.shift().map(x=>String(x).trim().toLowerCase().replace(/[ _-]+/g,''));
  const col=(...names)=>headers.findIndex(x=>names.includes(x));const di=col('date','transactiondate','valuedate'),ai=col('amount','credit','creditamount'),ri=col('reference','transactionreference','receipt','transactionid'),li=col('accountreference','rentaccount','account'),xi=col('description','details','narration');
  if([di,ai,ri].some(x=>x<0))return res.status(400).json({ok:false,message:'CSV headers must include date, amount/credit and reference/transaction ID. Optional: account_reference and description.'});
  const imp=(await pool.query('INSERT INTO rent_bank_imports(file_name,row_count,imported_by) VALUES($1,$2,$3) RETURNING *',[name,rows.length,actor(req).id])).rows[0];let imported=0,invalid=0;
  for(const row of rows){const date=csvDate(row[di]),amount=Number(String(row[ai]||'').replace(/[ ,]/g,'')),ref=String(row[ri]||'').trim(),account=li>=0?String(row[li]||'').trim().toUpperCase():null,desc=xi>=0?String(row[xi]||'').trim():null;if(!date||!money(amount)||!ref){invalid++;continue;}
   const existing=(await pool.query('SELECT id FROM rent_payments WHERE mpesa_receipt=$1 OR external_reference=$1 LIMIT 1',[ref])).rows[0];const lease=account?(await pool.query('SELECT id FROM rent_leases WHERE rent_account_ref=$1 ORDER BY created_at DESC LIMIT 1',[account])).rows[0]:null;
   await pool.query(`INSERT INTO rent_bank_statement_lines(import_id,transaction_date,amount,reference,account_reference,description,status,matched_payment_id,matched_lease_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(import_id,reference,amount) DO NOTHING`,[imp.id,date,amount,ref,account,desc,existing?'duplicate':lease?'matched':'unmatched',existing&&existing.id||null,lease&&lease.id||null]);imported++;
  }
  await audit(pool,req,'RENT_BANK_STATEMENT_IMPORTED',{importId:imp.id,fileName:name,rows:imported,invalid});res.status(201).json({ok:true,importId:imp.id,imported,invalid});
 }));
 app.get(base+'/bank-imports',finance,wrap(async(_req,res)=>res.json({ok:true,items:(await pool.query('SELECT * FROM rent_bank_imports ORDER BY created_at DESC LIMIT 100')).rows})));
 app.get(base+'/bank-imports/:id/lines',finance,wrap(async(req,res)=>res.json({ok:true,items:(await pool.query('SELECT * FROM rent_bank_statement_lines WHERE import_id=$1 ORDER BY transaction_date DESC,created_at DESC',[req.params.id])).rows})));
 app.post(base+'/bank-lines/:id/match',finance,wrap(async(req,res)=>{const leaseId=String(req.body&&req.body.leaseId||''),note=String(req.body&&req.body.note||'').trim();if(!leaseId||!requireReason(note))return res.status(400).json({ok:false,message:'Select a tenancy and explain how the bank transaction was matched.'});const row=(await pool.query("UPDATE rent_bank_statement_lines SET matched_lease_id=$2,status='matched',staff_note=$3 WHERE id=$1 AND status IN ('unmatched','matched') RETURNING *",[req.params.id,leaseId,note])).rows[0];if(!row)return res.status(404).json({ok:false,message:'Unmatched bank statement line not found.'});await audit(pool,req,'RENT_BANK_LINE_MATCHED',row);res.json({ok:true,line:row});}));
 app.post(base+'/bank-lines/:id/post',finance,wrap(async(req,res)=>{const note=String(req.body&&req.body.verificationNote||'').trim();if(!requireReason(note))return res.status(400).json({ok:false,message:'Add a verification note after checking the original bank statement.'});const client=await pool.connect();let pay;try{await client.query('BEGIN');const line=(await client.query("SELECT * FROM rent_bank_statement_lines WHERE id=$1 FOR UPDATE",[req.params.id])).rows[0];if(!line||line.status!=='matched'||!line.matched_lease_id||line.matched_payment_id){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'This line is not eligible for posting. It may already match a recorded payment.'});}const lease=(await client.query('SELECT * FROM rent_leases WHERE id=$1',[line.matched_lease_id])).rows[0];const prior=(await client.query('SELECT id FROM rent_payments WHERE external_reference=$1 OR mpesa_receipt=$1',[line.reference])).rows[0];if(prior){await client.query("UPDATE rent_bank_statement_lines SET status='duplicate',matched_payment_id=$2 WHERE id=$1",[line.id,prior.id]);await client.query('COMMIT');return res.status(409).json({ok:false,message:'That bank reference is already recorded as a payment.'});}pay=(await client.query(`INSERT INTO rent_payments(lease_id,rent_account_ref,amount,method,status,transaction_time,external_reference,verified_by,verification_note,notes,raw_payload)
 VALUES($1,$2,$3,'bank_import','confirmed',$4::date,$5,$6,$7,$7,jsonb_build_object('bankImportLine',$8::text)) RETURNING id`,[lease.id,lease.rent_account_ref,line.amount,line.transaction_date,line.reference,actor(req).id,note,line.id])).rows[0];await client.query("UPDATE rent_bank_statement_lines SET status='posted',staff_note=$2 WHERE id=$1",[line.id,note]);await generateCharges(client,lease.id);await allocateRentPaymentInTransaction(client,pay.id);await createReceipt(client,pay.id);await client.query("UPDATE rent_payment_reports SET status='resolved',staff_note='Matched to verified bank statement payment '||$2::text,updated_at=now() WHERE lease_id=$1 AND upper(transaction_code)=upper($2) AND status IN ('open','investigating')",[lease.id,line.reference]);await client.query('COMMIT');}catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}await audit(pool,req,'RENT_BANK_PAYMENT_POSTED',{lineId:req.params.id,paymentId:pay.id,note});res.json({ok:true,paymentId:pay.id});}));

 // Arrears ageing is based on the live outstanding charge balance, not total historical billing.
 app.get(base+'/reports/ageing',managerFinance,wrap(async(req,res)=>{const property=String(req.query.propertyId||''),unit=String(req.query.unitId||''),from=String(req.query.from||'2000-01-01'),to=String(req.query.to||today());if(!validDate(from)||!validDate(to)||from>to)return res.status(400).json({ok:false,message:'Invalid report date range.'});const rows=(await pool.query(`SELECT l.id lease_id,l.tenant_name,l.unit_label,l.rent_account_ref,p.name property_name,
  COALESCE(sum(c.amount-COALESCE(a.paid,0)) FILTER(WHERE $2::date-c.due_date BETWEEN 0 AND 30),0)::bigint days_0_30,
  COALESCE(sum(c.amount-COALESCE(a.paid,0)) FILTER(WHERE $2::date-c.due_date BETWEEN 31 AND 60),0)::bigint days_31_60,
  COALESCE(sum(c.amount-COALESCE(a.paid,0)) FILTER(WHERE $2::date-c.due_date BETWEEN 61 AND 90),0)::bigint days_61_90,
  COALESCE(sum(c.amount-COALESCE(a.paid,0)) FILTER(WHERE $2::date-c.due_date>90),0)::bigint days_over_90,
  COALESCE(sum(c.amount-COALESCE(a.paid,0)),0)::bigint total_due,min(c.due_date) oldest_due
 FROM rent_leases l JOIN rent_charges c ON c.lease_id=l.id AND c.voided_at IS NULL LEFT JOIN property_units u ON u.id=l.property_unit_id LEFT JOIN properties p ON p.id=u.property_id
 LEFT JOIN (SELECT charge_id,sum(amount) paid FROM rent_allocations WHERE reversed_at IS NULL GROUP BY charge_id) a ON a.charge_id=c.id
 WHERE c.voided_at IS NULL AND c.due_date<$2::date AND c.due_date BETWEEN $1::date AND $2::date AND c.amount>COALESCE(a.paid,0) AND ($3='' OR p.id::text=$3) AND ($4='' OR u.id::text=$4)
 GROUP BY l.id,p.id ORDER BY total_due DESC`,[from,to,property,unit])).rows;res.json({ok:true,from,to,items:rows,totals:rows.reduce((a,x)=>{for(const k of ['days_0_30','days_31_60','days_61_90','days_over_90','total_due'])a[k]=(a[k]||0)+Number(x[k]);return a;},{})});}));

 app.get(base+'/reports/ageing.csv',managerFinance,wrap(async(req,res)=>{const property=String(req.query.propertyId||''),unit=String(req.query.unitId||''),from=String(req.query.from||'2000-01-01'),to=String(req.query.to||today());if(!validDate(from)||!validDate(to)||from>to)return res.status(400).send('Invalid report date range.');const rows=(await pool.query(`SELECT p.name property_name,l.tenant_name,l.unit_label,l.rent_account_ref,c.period_start,c.due_date,c.amount,COALESCE(a.paid,0)::int paid,(c.amount-COALESCE(a.paid,0))::int balance,($2::date-c.due_date)::int days_overdue FROM rent_leases l JOIN rent_charges c ON c.lease_id=l.id AND c.voided_at IS NULL LEFT JOIN property_units u ON u.id=l.property_unit_id LEFT JOIN properties p ON p.id=u.property_id LEFT JOIN (SELECT charge_id,sum(amount) paid FROM rent_allocations WHERE reversed_at IS NULL GROUP BY charge_id) a ON a.charge_id=c.id WHERE c.due_date<$2::date AND c.due_date BETWEEN $1::date AND $2::date AND c.amount>COALESCE(a.paid,0) AND ($3='' OR p.id::text=$3) AND ($4='' OR u.id::text=$4) ORDER BY c.due_date,l.unit_label`,[from,to,property,unit])).rows;await audit(pool,req,'PERSONAL_DATA_REPORT_EXPORTED',{report:'arrears_ageing',from,to,rowCount:rows.length});const cell=v=>'"'+String(v??'').replace(/"/g,'""')+'"';const csv=[['Property','Tenant','Unit','Rent account','Period start','Due date','Charged KSh','Paid KSh','Balance KSh','Days overdue'],...rows.map(x=>[x.property_name,x.tenant_name,x.unit_label,x.rent_account_ref,x.period_start,x.due_date,x.amount,x.paid,x.balance,x.days_overdue])].map(row=>row.map(cell).join(',')).join('\r\n');res.setHeader('Content-Type','text/csv; charset=utf-8');res.setHeader('Content-Disposition','attachment; filename="mauriskade-arrears-ageing-'+from+'-'+to+'.csv"');res.send('\uFEFF'+csv);}));

 app.get(base+'/credit-refunds',managerFinance,wrap(async(_req,res)=>res.json({ok:true,items:(await pool.query(`SELECT r.*,l.tenant_name,l.unit_label,l.rent_account_ref FROM rent_credit_refunds r JOIN rent_leases l ON l.id=r.lease_id ORDER BY r.created_at DESC LIMIT 300`)).rows})));
 app.post(base+'/credit-refunds/:id/mark-paid',finance,wrap(async(req,res)=>{const ref=String(req.body&&req.body.externalReference||'').trim(),note=String(req.body&&req.body.note||'').trim();if(ref.length<3||ref.length>100||!requireReason(note))return res.status(400).json({ok:false,message:'Enter the actual bank/cash refund reference and verification note.'});const row=(await pool.query("UPDATE rent_credit_refunds SET status='paid',external_reference=$2,paid_by=$3,paid_at=now(),note=note||$4 WHERE id=$1 AND status='approved' RETURNING *",[req.params.id,ref,actor(req).id,note])).rows[0];if(!row)return res.status(409).json({ok:false,message:'Refund is not awaiting payment, or the reference has already been used.'});await audit(pool,req,'RENT_CREDIT_REFUND_PAID',{refundId:row.id,reference:ref,amount:row.amount});res.json({ok:true,refund:row});}));
 app.post(base+'/credit-refunds/:id/cancel',manager,wrap(async(req,res)=>{const note=String(req.body&&req.body.note||'').trim();if(!requireReason(note))return res.status(400).json({ok:false,message:'Provide a cancellation reason.'});const row=(await pool.query("UPDATE rent_credit_refunds SET status='cancelled',note=note||$2 WHERE id=$1 AND status='approved' RETURNING *",[req.params.id,note])).rows[0];if(!row)return res.status(409).json({ok:false,message:'Only an unpaid approved refund can be cancelled.'});await audit(pool,req,'RENT_CREDIT_REFUND_CANCELLED',{refundId:row.id,note});res.json({ok:true,refund:row});}));

 // Dashboard additions: previous-period arrears recovered, deposits and property occupancy.
 app.get(base+'/reports/extended',managerFinance,wrap(async(_req,res)=>{
  const month=(await pool.query(`SELECT date_trunc('month',now() AT TIME ZONE 'Africa/Nairobi')::date month_start`)).rows[0].month_start;
  const recovered=(await pool.query(`SELECT COALESCE(sum(a.amount),0)::bigint amount FROM rent_allocations a JOIN rent_charges c ON c.id=a.charge_id JOIN rent_payments p ON p.id=a.payment_id WHERE a.reversed_at IS NULL AND c.voided_at IS NULL AND p.status IN ('confirmed','allocated') AND p.method<>'credit_adjustment' AND p.transaction_time >= $1::date AND c.due_date<$1::date`,[month])).rows[0].amount;
  const cash=(await pool.query("SELECT COALESCE(sum(amount),0)::bigint amount FROM rent_payments WHERE status IN ('confirmed','allocated') AND method<>'credit_adjustment' AND COALESCE(transaction_time,created_at)>=date_trunc('month',now() AT TIME ZONE 'Africa/Nairobi')")).rows[0].amount;
  const deposits=(await pool.query("SELECT COALESCE(sum(CASE WHEN kind IN ('received','transfer_in') THEN amount WHEN kind IN ('deduction','transfer_out') THEN -amount WHEN kind='refund' AND status='paid' THEN -amount ELSE 0 END),0)::bigint balance FROM rent_deposit_transactions")).rows[0].balance;
  res.json({ok:true,priorArrearsRecovered:Number(recovered),cashReceived:Number(cash),depositLiability:Number(deposits)});
 }));

 // Communication delivery callbacks update the immutable message history. Never report sent as delivered.
 app.post('/api/rent/notifications/delivery',wrap(async(req,res)=>{
  if(!env.RENT_NOTIFICATION_WEBHOOK_SECRET||String(req.get('x-notification-secret')||'')!==String(env.RENT_NOTIFICATION_WEBHOOK_SECRET))return res.sendStatus(403);
  const ref=String(req.body&&req.body.providerReference||''),status=String(req.body&&req.body.status||'');if(!ref||!['sent','delivered','failed'].includes(status))return res.status(400).json({ok:false,message:'Invalid provider delivery update.'});
  await pool.query('UPDATE rent_communication_log SET status=$2,delivered_at=CASE WHEN $2=\'delivered\' THEN now() ELSE delivered_at END,provider_response=provider_response||$3::jsonb WHERE provider_reference=$1',[ref,status,JSON.stringify(req.body)]);
  await pool.query('UPDATE rent_reminder_jobs SET status=$2,updated_at=now() WHERE provider_reference=$1',[ref,status]);res.json({ok:true});
 }));

 // Backup export is an encrypted, checksummed data package; it is not stored on Render's ephemeral disk.
 app.get(base+'/backups/export',owner,wrap(async(req,res)=>{
  const secret=String(env.RENT_BACKUP_ENCRYPTION_KEY||'');if(secret.length<32)return res.status(503).json({ok:false,message:'Set RENT_BACKUP_ENCRYPTION_KEY (at least 32 characters) before exporting an encrypted backup.'});
  const tableRows=await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name NOT LIKE 'pg_%' ORDER BY table_name");
  const backupTables=tableRows.rows.map(r=>r.table_name).filter(t=>/^[a-z_][a-z0-9_]*$/.test(t));
  const data={format:'mauriskade-rent-backup-v1',createdAt:new Date().toISOString(),tables:{}};
  for(const t of backupTables)data.tables[t]=(await pool.query('SELECT * FROM public."'+t+'"')).rows;
  const payload=encryptBackup(data,secret),digest=sha256(payload);
  await audit(pool,req,'RENT_BACKUP_EXPORTED',{bytes:payload.length,sha256:digest,createdAt:data.createdAt});res.setHeader('Content-Type','application/octet-stream');res.setHeader('Content-Disposition','attachment; filename="mauriskade-system-backup-'+today()+'.mrbk"');res.setHeader('X-Backup-SHA256',digest);res.send(payload);
 }));
 app.post(base+'/backups/verify',owner,wrap(async(req,res)=>{
  const secret=String(env.RENT_BACKUP_ENCRYPTION_KEY||''),encoded=String(req.body&&req.body.fileBase64||'');if(secret.length<32||!encoded||encoded.length>80*1024*1024)return res.status(400).json({ok:false,message:'Provide a valid encrypted backup file and configured encryption key.'});
  let data,payload;try{payload=Buffer.from(encoded,'base64');data=decryptBackup(payload,secret);}catch(e){return res.status(400).json({ok:false,message:'Backup authentication/decryption failed. The archive may be corrupt or the key may be wrong.'});}
  if(data.format!=='mauriskade-rent-backup-v1'||!data.tables||typeof data.tables!=='object')return res.status(400).json({ok:false,message:'Backup format is not supported.'});
  const tableNames=Object.keys(data.tables).sort();
  if(!tableNames.length||tableNames.some(t=>!/^[a-z_][a-z0-9_]*$/.test(t)))return res.status(400).json({ok:false,message:'Backup contains an invalid or empty table list.'});
  const client=await pool.connect();let rows=0,checked=0;const detail={};
  try{await client.query('BEGIN');for(const t of tableNames){const values=data.tables[t];if(!Array.isArray(values))throw new Error('Missing table in archive: '+t);
    const exists=await client.query("SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name=$1",[t]);if(!exists.rowCount)throw new Error('Backup table is not present in this database: '+t);
    await client.query(`CREATE TEMP TABLE restore_${t} (LIKE public."${t}" INCLUDING ALL) ON COMMIT DROP`);if(values.length)await client.query(`INSERT INTO restore_${t} SELECT * FROM jsonb_populate_recordset(NULL::restore_${t},$1::jsonb)`,[JSON.stringify(values)]);const n=Number((await client.query(`SELECT count(*)::int n FROM restore_${t}`)).rows[0].n);if(n!==values.length)throw new Error('Restore row count mismatch for '+t);rows+=n;checked++;detail[t]=n;}await client.query('COMMIT');}
  catch(e){await client.query('ROLLBACK').catch(()=>{});await pool.query("INSERT INTO rent_backup_tests(file_sha256,tables_tested,rows_tested,status,details,tested_by) VALUES($1,$2,$3,'failed',$4::jsonb,$5)",[sha256(payload),checked,rows,JSON.stringify({error:e.message,detail}),actor(req).id]);return res.status(422).json({ok:false,message:'Staging restore verification failed: '+e.message});}finally{client.release();}
  await pool.query("INSERT INTO rent_backup_tests(file_sha256,tables_tested,rows_tested,status,details,tested_by) VALUES($1,$2,$3,'passed',$4::jsonb,$5)",[sha256(payload),checked,rows,JSON.stringify({format:data.format,createdAt:data.createdAt,detail}),actor(req).id]);await audit(pool,req,'RENT_BACKUP_RESTORE_TEST_PASSED',{sha256:sha256(payload),tables:checked,rows});res.json({ok:true,verified:true,mode:'isolated temporary-table restore test; production records were not modified',tablesTested:checked,rowsTested:rows,sha256:sha256(payload)});
 }));
 app.get(base+'/backups/status',owner,wrap(async(_req,res)=>res.json({ok:true,runs:(await pool.query('SELECT * FROM rent_backup_runs ORDER BY backup_date DESC LIMIT 30')).rows,tests:(await pool.query('SELECT * FROM rent_backup_tests ORDER BY created_at DESC LIMIT 20')).rows,configured:!!(env.SUPABASE_URL&&String(env.SUPABASE_SERVICE_ROLE_KEY||'').length>=20&&String(env.RENT_BACKUP_ENCRYPTION_KEY||'').length>=32)})));
}

let rentAutomationRunning=false;
async function runRentAutomation(pool,env={}){
 if(rentAutomationRunning)return {skipped:true};rentAutomationRunning=true;
 try{
 const day=today();
 const expiredLeaseIds=(await pool.query("SELECT id FROM rent_leases WHERE status='active' AND end_date<$1::date",[day])).rows.map(x=>x.id);const expiringMeters=(await pool.query("SELECT DISTINCT meter_code FROM rent_leases WHERE status='active' AND end_date<$1::date AND meter_code IS NOT NULL",[day])).rows.map(x=>x.meter_code);await pool.query("UPDATE rent_leases SET status='ended',updated_at=now() WHERE status='active' AND end_date<$1::date",[day]);if(expiredLeaseIds.length){const endedUsers=(await pool.query('UPDATE users SET disabled=true WHERE rent_lease_id=ANY($1::uuid[]) RETURNING id',[expiredLeaseIds])).rows;if(endedUsers.length)await pool.query('DELETE FROM sessions WHERE user_id=ANY($1::uuid[])',[endedUsers.map(x=>x.id)]);}if(expiringMeters.length){const stillCurrent=(await pool.query("SELECT DISTINCT meter_code FROM rent_leases WHERE meter_code=ANY($1::text[]) AND status='active' AND start_date<=$2::date AND (end_date IS NULL OR end_date>=$2::date)",[expiringMeters,day])).rows.map(x=>x.meter_code);const revoke=expiringMeters.filter(m=>!stillCurrent.includes(m));if(revoke.length){const users=(await pool.query('UPDATE users SET disabled=true WHERE meter_code=ANY($1::text[]) RETURNING id',[revoke])).rows;if(users.length)await pool.query('DELETE FROM sessions WHERE user_id=ANY($1::uuid[])',[users.map(x=>x.id)]);}}
 // Never assign newly discovered Hydro meters to an arbitrary/default property in a background job.
 // Property mapping is an explicit manager action through POST /rent/units/sync.
 // Backfill only leases whose meter already has an explicit property-unit mapping.
 await pool.query('UPDATE rent_leases l SET property_unit_id=u.id FROM property_units u WHERE l.property_unit_id IS NULL AND u.meter_code=l.meter_code');
 // Apply future-dated rent changes once, without rewriting already allocated charges.
 const changes=(await pool.query("SELECT * FROM rent_scheduled_changes WHERE status='scheduled' AND effective_date<=$1::date ORDER BY effective_date LIMIT 100",[day])).rows;
 for(const c of changes){const client=await pool.connect();try{await client.query('BEGIN');const row=(await client.query("SELECT * FROM rent_scheduled_changes WHERE id=$1 AND status='scheduled' FOR UPDATE",[c.id])).rows[0];if(row){await generateCharges(client,row.lease_id);await client.query('UPDATE rent_leases SET rent_amount=$2,updated_at=now() WHERE id=$1',[row.lease_id,row.new_rent_amount]);await client.query("UPDATE rent_charges SET voided_at=now(),void_reason='Scheduled rent change; future schedule regenerated' WHERE lease_id=$1 AND period_start >= $2::date AND voided_at IS NULL AND NOT EXISTS(SELECT 1 FROM rent_allocations a WHERE a.charge_id=rent_charges.id AND a.reversed_at IS NULL)",[row.lease_id,row.effective_date]);await client.query("UPDATE rent_scheduled_changes SET status='applied',applied_at=now() WHERE id=$1",[row.id]);await client.query("INSERT INTO admin_actions(action,detail,status,actor_id,actor_name,actor_role) VALUES('RENT_SCHEDULED_CHANGE_APPLIED',$1,'DONE','system','Rent scheduler','system')",[JSON.stringify(row)]);}await client.query('COMMIT');}catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}await generateCharges(pool,c.lease_id);}

 // Full database backups are performed by the dedicated GitHub Actions pg_dump workflow.
 // The application scheduler intentionally does not export table-only JSON snapshots.
 // Materialize the four requested reminders from due dates. The unique key prevents repeats on reruns.
 const channels=String(env.RENT_NOTIFICATION_CHANNELS||'sms').split(',').map(x=>x.trim().toLowerCase()).filter(x=>['sms','whatsapp','email'].includes(x));
 const due=(await pool.query(`SELECT c.*,l.tenant_name,l.rent_account_ref,l.id lease_id,l.tenant_email,COALESCE(l.tenant_phone,m.phone) phone FROM rent_charges c JOIN rent_leases l ON l.id=c.lease_id LEFT JOIN meters m ON m.meter_code=l.meter_code WHERE l.status='active' AND c.voided_at IS NULL AND (l.end_date IS NULL OR l.end_date>=$1::date) AND c.due_date BETWEEN $1::date-interval '365 days' AND $1::date+interval '3 days'`,[day])).rows;
 for(const c of due){const d=new Date(c.due_date).toISOString().slice(0,10);const offsets=[['before_due',-3],['due_today',0],['overdue_3',3],['overdue_7',7]];for(const [type,offset] of offsets){const scheduled=new Date(new Date(d+'T00:00:00Z').getTime()+offset*86400000).toISOString().slice(0,10);if(scheduled!==day)continue;for(const channel of channels){await pool.query(`INSERT INTO rent_reminder_jobs(lease_id,charge_id,reminder_type,channel,scheduled_for) VALUES($1,$2,$3,$4,$5) ON CONFLICT(charge_id,reminder_type,channel) DO NOTHING`,[c.lease_id,c.id,type,channel,day]);}}}
 const jobs=(await pool.query("SELECT j.*,c.period_start,c.period_end,c.due_date,c.amount charge_amount,l.tenant_name,l.rent_account_ref,l.tenant_email,COALESCE(l.tenant_phone,m.phone) phone FROM rent_reminder_jobs j JOIN rent_charges c ON c.id=j.charge_id JOIN rent_leases l ON l.id=j.lease_id LEFT JOIN meters m ON m.meter_code=l.meter_code WHERE j.scheduled_for<=$1::date AND j.status IN ('queued','held','blocked_config','failed') AND j.attempts<4 ORDER BY j.scheduled_for,j.created_at LIMIT 100",[day])).rows;
 for(const job of jobs){
  const bal=(await pool.query(`WITH credit AS (SELECT GREATEST(0,COALESCE(sum(p.amount),0)-COALESCE((SELECT sum(a.amount) FROM rent_allocations a JOIN rent_payments x ON x.id=a.payment_id WHERE x.lease_id=$2 AND x.status IN ('confirmed','allocated') AND a.reversed_at IS NULL),0)-COALESCE((SELECT sum(amount) FROM rent_credit_refunds WHERE lease_id=$2 AND status IN ('approved','paid')),0)-COALESCE((SELECT sum(amount) FROM rent_credit_transfers WHERE from_lease_id=$2 AND status='posted'),0)-COALESCE((SELECT sum(amount) FROM rent_service_reallocations WHERE lease_id=$2 AND direction='rent_to_internet'),0))::int amount FROM rent_payments p WHERE p.lease_id=$2 AND p.status IN ('confirmed','allocated')),
   older AS (SELECT COALESCE(sum(c2.amount-COALESCE(a2.paid,0)),0)::int amount FROM rent_charges c2 LEFT JOIN (SELECT charge_id,sum(amount) paid FROM rent_allocations WHERE reversed_at IS NULL GROUP BY charge_id) a2 ON a2.charge_id=c2.id JOIN rent_charges current_charge ON current_charge.id=$1 WHERE c2.lease_id=$2 AND c2.voided_at IS NULL AND (c2.due_date<current_charge.due_date OR (c2.due_date=current_charge.due_date AND c2.period_start<current_charge.period_start)))
   SELECT GREATEST(0,c.amount-COALESCE((SELECT sum(a.amount) FROM rent_allocations a WHERE a.charge_id=c.id AND a.reversed_at IS NULL),0)-GREATEST(0,credit.amount-older.amount))::int balance FROM rent_charges c CROSS JOIN credit CROSS JOIN older WHERE c.id=$1`,[job.charge_id,job.lease_id])).rows[0];
  const amount=Number(bal&&bal.balance||0);if(job.reminder_type==='overdue_7')await pool.query("INSERT INTO rent_followup_tasks(lease_id,charge_id,due_date,task_type,note,assigned_to) VALUES($1,$2,$3,'overdue_followup','Seven-day overdue follow-up required',COALESCE((SELECT id::text FROM admin_staff WHERE active=true AND role='manager' ORDER BY created_at,id LIMIT 1),(SELECT id::text FROM admin_staff WHERE active=true AND role='finance' ORDER BY created_at,id LIMIT 1))) ON CONFLICT DO NOTHING",[job.lease_id,job.charge_id,day]);if(amount<=0){await pool.query("UPDATE rent_reminder_jobs SET status='cancelled',amount_due=0,updated_at=now() WHERE id=$1",[job.id]);continue;}
  const hold=(await pool.query(`SELECT
   EXISTS(SELECT 1 FROM rent_payments WHERE lease_id=$1 AND status IN ('pending','review','unallocated') AND created_at>now()-interval '2 hours') pending,
   EXISTS(SELECT 1 FROM rent_payment_reports WHERE lease_id=$1 AND status IN ('open','investigating')) reported,
   EXISTS(SELECT 1 FROM rent_disputes WHERE lease_id=$1 AND status IN ('open','investigating')) disputed,
   EXISTS(SELECT 1 FROM rent_payment_plans WHERE lease_id=$1 AND status='active' AND next_due_date>=$2::date) planned`,[job.lease_id,day])).rows[0];
  if(hold.pending||hold.reported||hold.disputed||hold.planned){await pool.query("UPDATE rent_reminder_jobs SET status='held',amount_due=$2,last_error=$3,updated_at=now() WHERE id=$1",[job.id,amount,hold.pending?'Pending payment verification':hold.reported?'Tenant reported a missing payment':hold.disputed?'Balance disputed':'Active payment plan']);continue;}
  const recipient=job.channel==='email'?job.tenant_email:job.phone;if(!recipient){await pool.query("UPDATE rent_reminder_jobs SET status='blocked_config',amount_due=$2,last_error=$3,updated_at=now() WHERE id=$1",[job.id,amount,job.channel==='email'?'Tenant email address is missing':'Tenant phone number is missing']);continue;}
  const useOpenSms=job.channel==='sms'&&!!env.OPENSMS_API_TOKEN&&!!env.OPENSMS_SENDER_ID;
  const webhook=String(env.RENT_NOTIFICATION_WEBHOOK_URL||'');if(!useOpenSms&&!webhook){await pool.query("UPDATE rent_reminder_jobs SET status='blocked_config',amount_due=$2,last_error='Configure OpenSMS SMS or the notification webhook',updated_at=now() WHERE id=$1",[job.id,amount]);continue;}
  const period=dateText(job.period_start),dueDate=dateText(job.due_date),typeText=({before_due:'Upcoming rent reminder',due_today:'Rent due today',overdue_3:'Rent overdue by 3 days',overdue_7:'Rent overdue by 7 days'})[job.reminder_type];
  const template=(await pool.query('SELECT subject,body FROM rent_notification_templates WHERE template_key=$1 AND channel=$2 AND enabled=true AND approved_at IS NOT NULL',[job.reminder_type,job.channel])).rows[0];
  if(!template){await pool.query("UPDATE rent_reminder_jobs SET status='blocked_config',amount_due=$2,last_error='No approved notification template for this reminder/channel',updated_at=now() WHERE id=$1",[job.id,amount]);continue;}
  const vars={tenant_name:String(job.tenant_name||''),rent_account_ref:String(job.rent_account_ref||''),amount_due:amount.toLocaleString('en-KE'),period_start:period,period_end:dateText(job.period_end),due_date:dueDate};
  const render=value=>String(value||'').replace(/\{(tenant_name|rent_account_ref|amount_due|period_start|period_end|due_date)\}/g,(_,key)=>vars[key]);
  const message=render(template.body),subject=render(template.subject);
  await pool.query("UPDATE rent_reminder_jobs SET status='queued',amount_due=$2,message=$3,attempts=attempts+1,last_error=NULL,updated_at=now() WHERE id=$1",[job.id,amount,message]);
  const comm=(await pool.query("INSERT INTO rent_communication_log(lease_id,reminder_job_id,channel,recipient,message,status) VALUES($1,$2,$3,$4,$5,'queued') RETURNING id",[job.lease_id,job.id,job.channel,recipient,message])).rows[0];
  try{let data={},ref=null,status='sent';
   if(useOpenSms){
    const trialLimit=Math.max(0,Math.min(200,Number(env.OPENSMS_SMS_PART_LIMIT||200)||200)),parts=smsParts(message);
    const used=Number((await pool.query("SELECT COALESCE(sum((provider_response->>'smsParts')::int),0)::int n FROM rent_communication_log WHERE provider_response->>'provider'='opensms' AND status IN ('sent','delivered')")).rows[0].n||0);
    if(used+parts>trialLimit)throw new Error('OpenSMS configured SMS-part safety limit reached.');
    const sent=await sendOpenSms({apiToken:env.OPENSMS_API_TOKEN,endpoint:env.OPENSMS_HTTP_URL,senderId:env.OPENSMS_SENDER_ID,to:recipient,message});
    data={...sent.response,provider:'opensms',smsParts:sent.smsParts};ref=sent.providerReference;
   }else{
    const headers={'content-type':'application/json'};if(env.RENT_NOTIFICATION_WEBHOOK_SECRET)headers.authorization='Bearer '+env.RENT_NOTIFICATION_WEBHOOK_SECRET;const response=await fetch(webhook,{method:'POST',headers,signal:AbortSignal.timeout(10000),body:JSON.stringify({channel:job.channel,to:recipient,subject,message,metadata:{leaseId:job.lease_id,chargeId:job.charge_id,reminderJobId:job.id,communicationId:comm.id,deliveryCallback:env.CALLBACK_BASE_URL?env.CALLBACK_BASE_URL+'/api/rent/notifications/delivery':null}})});const raw=await response.text();try{data=JSON.parse(raw);}catch{data={body:raw.slice(0,500)};}if(!response.ok)throw new Error('Notification provider HTTP '+response.status);ref=String(data.messageId||data.id||'').slice(0,200)||null;status=data.status==='delivered'?'delivered':'sent';
   }
   await pool.query("UPDATE rent_communication_log SET status=$2,provider_reference=$3,provider_response=$4::jsonb,sent_at=now(),delivered_at=CASE WHEN $2='delivered' THEN now() ELSE NULL END WHERE id=$1",[comm.id,status,ref,JSON.stringify(data)]);await pool.query('UPDATE rent_reminder_jobs SET status=$2,provider_reference=$3,last_error=NULL,updated_at=now() WHERE id=$1',[job.id,status,ref]);
  }catch(e){await pool.query("UPDATE rent_communication_log SET status='failed',provider_response=$2::jsonb WHERE id=$1",[comm.id,JSON.stringify({error:e.message})]);await pool.query("UPDATE rent_reminder_jobs SET status='failed',last_error=$2,updated_at=now() WHERE id=$1",[job.id,e.message]);await pool.query("INSERT INTO rent_followup_tasks(lease_id,charge_id,due_date,task_type,note) VALUES($1,$2,$3,'failed_message',$4) ON CONFLICT DO NOTHING",[job.lease_id,job.charge_id,day,'Failed reminder delivery: '+e.message]);}
 }
 // Plan instalments create staff follow-up tasks and progress their status when due.
 await pool.query("UPDATE rent_payment_plan_installments SET status='missed' WHERE status='due' AND due_date<$1::date",[day]);
 await pool.query("UPDATE rent_payment_plans SET status='defaulted',updated_at=now() WHERE status='active' AND EXISTS(SELECT 1 FROM rent_payment_plan_installments i WHERE i.plan_id=rent_payment_plans.id AND i.status='missed')");
 await pool.query("INSERT INTO rent_followup_tasks(lease_id,due_date,task_type,note) SELECT p.lease_id,p.next_due_date,'payment_plan_check','Payment plan instalment due' FROM rent_payment_plans p WHERE p.status='active' AND p.next_due_date<=$1::date ON CONFLICT DO NOTHING",[day]);
 return {skipped:false,day};
 }finally{rentAutomationRunning=false;}
}

module.exports={registerRentWorkflowRoutes,runRentAutomation,parseCsv,csvDate,depositBalance,prorateFinalCharge,makeFinalSettlementPdf};
