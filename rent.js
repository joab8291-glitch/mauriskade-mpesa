'use strict';
const crypto = require('crypto');
const { normalizeKenyanMobile } = require('./opensms');
const { encryptNationalId, decryptNationalId, maskNationalId } = require('./data-protection');
const FREQUENCIES = {monthly:1,quarterly:3,half_yearly:6,annually:12};
const VALID_DATE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = value => VALID_DATE.test(String(value||'')) && Number.isFinite(Date.parse(String(value)+'T00:00:00Z')) && iso(new Date(String(value)+'T00:00:00Z'))===String(value);
const validRentReference = value => /^RENT-[A-Z0-9]{1,7}$/.test(String(value||''));
const todayNairobi = () => iso(new Date(Date.now()+3*3600000));
const iso = d => { if (!(d instanceof Date) || !Number.isFinite(d.getTime())) throw new TypeError('Invalid date supplied to rent schedule'); return d.toISOString().slice(0,10); };
const dateOnly = value => {
 if (value instanceof Date) return iso(value);
 const s=String(value??'').trim();
 if (s.length===10 && s[4]==='-' && s[7]==='-' && Number.isFinite(Date.parse(s+'T00:00:00Z'))) return s;
 const d=new Date(s);
 if (!Number.isFinite(d.getTime())) throw new TypeError('Invalid tenancy date: '+s);
 return iso(d);
};
const addMonths = (s,n) => { const d=new Date(dateOnly(s)+'T00:00:00Z'),day=d.getUTCDate();d.setUTCDate(1);d.setUTCMonth(d.getUTCMonth()+n);d.setUTCDate(Math.min(day,new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,0)).getUTCDate()));return d; };
const dueDate = (s,day) => {const d=new Date(dateOnly(s)+'T00:00:00Z');d.setUTCDate(Math.min(Number(day)||1,new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,0)).getUTCDate()));return iso(d);};
const esc = v => String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const adminActor = req => req.adminActor || {id:'legacy-owner',username:'owner',displayName:'Property Owner',role:'owner',source:'legacy_key'};
async function recordAdminAction(db, req, action, meter, detail, status='DONE') {
 const a = req && req.adminActor ? req.adminActor : {id:'system',username:'system',displayName:'M-Pesa callback',role:'system',source:'provider_callback'};
 const d = detail && typeof detail === 'object' ? detail : {value:detail};
 const entityId = d.entityId || d.leaseId || d.paymentId || d.agreementId || d.id || null;
 const entityType = /AGREEMENT/.test(action) ? 'agreement' : /SETTLEMENT/.test(action) ? 'settlement' : /PAYMENT|C2B|TRANSACTION/.test(action) ? 'payment' : /LEASE|TENANT|TENANCY/.test(action) ? 'tenancy' : 'operation';
 const result = await db.query(
  'INSERT INTO admin_actions(action,meter_number,detail,status,actor_id,actor_name,actor_role,actor_username,actor_source,entity_type,entity_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
  [action,meter||null,JSON.stringify(d),status,a.id,a.displayName,a.role,a.username||null,a.source||(a.id==='legacy-owner'?'legacy_key':'staff_session'),entityType,entityId==null?null:String(entityId)]);
 if (req && req.adminActor) req.auditRecorded = true;
 return result;
}
const tenantPassword = () => crypto.randomBytes(9).toString('base64url');
const tenantPasswordHash = password => {const salt=crypto.randomBytes(16),hash=crypto.scryptSync(password,salt,64);return 'scrypt'+String.fromCharCode(36)+salt.toString('base64')+String.fromCharCode(36)+hash.toString('base64');};
async function customerLease(pool,user){
 if(!user.rent_lease_id)return null;
 const lease=(await pool.query("SELECT * FROM rent_leases WHERE id=$1 AND status='active' AND start_date<=$2::date AND (end_date IS NULL OR end_date>=$2::date)",[user.rent_lease_id,todayNairobi()])).rows[0]||null;
 // National ID is an admin-only identity field; never expose it in customer portal API payloads.
 if(lease){delete lease.national_id_number;delete lease.national_id_ciphertext;}
 return lease;
}
const wrap = fn => (req,res,next)=>Promise.resolve(fn(req,res,next)).catch(e=>{console.error('rent route',req.method,req.path,e.message);if(!res.headersSent)res.status(500).json({ok:false,message:'Rental service error. Please try again.'});});
async function hasMpesaReceiptCollision(db,receipt,exclude={}){
 const result=await db.query('SELECT 1 FROM rent_payments WHERE (mpesa_receipt=$1 OR external_reference=$1) AND ($2::uuid IS NULL OR id<>$2) UNION ALL SELECT 1 FROM transactions WHERE mpesa_receipt=$1 AND ($3::uuid IS NULL OR id<>$3) UNION ALL SELECT 1 FROM combined_payments WHERE mpesa_receipt=$1 AND ($4::uuid IS NULL OR id<>$4) LIMIT 1',[receipt,exclude.rentPaymentId||null,exclude.waterTransactionId||null,exclude.combinedPaymentId||null]);
 return result.rowCount>0;
}

async function allocateRentPayment(pool,id){
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  const p=(await client.query('SELECT * FROM rent_payments WHERE id=$1 FOR UPDATE',[id])).rows[0];
  if(!p||!p.lease_id||!['confirmed','unallocated','allocated'].includes(p.status)){await client.query('COMMIT');return;}
  let left=Number(p.amount)-Number((await client.query('SELECT COALESCE(sum(amount),0)::int n FROM rent_allocations WHERE payment_id=$1 AND reversed_at IS NULL',[id])).rows[0].n);
  const setting=(await client.query("SELECT allocation_rule FROM rent_settings WHERE singleton=true")).rows[0];
  const orderBy=({oldest_due_first:'c.due_date ASC,c.period_start ASC',oldest_period_first:'c.period_start ASC,c.due_date ASC',newest_due_first:'c.due_date DESC,c.period_start DESC'})[setting&&setting.allocation_rule]||'c.due_date ASC,c.period_start ASC';
  const charges=(await client.query("SELECT c.id,c.amount-COALESCE(a.paid,0)::int balance FROM rent_charges c LEFT JOIN (SELECT charge_id,sum(amount) paid FROM rent_allocations WHERE reversed_at IS NULL GROUP BY charge_id) a ON a.charge_id=c.id WHERE c.lease_id=$1 AND c.voided_at IS NULL AND c.due_date<=$2::date AND c.amount>COALESCE(a.paid,0) ORDER BY "+orderBy+" FOR UPDATE OF c",[p.lease_id,todayNairobi()])).rows;
  for(const c of charges){if(left<=0)break;const n=Math.min(left,Number(c.balance));if(n>0){await client.query('INSERT INTO rent_allocations(payment_id,charge_id,amount) VALUES($1,$2,$3) ON CONFLICT(payment_id,charge_id) DO UPDATE SET amount=rent_allocations.amount+EXCLUDED.amount',[id,c.id,n]);left-=n;}}
  await client.query("UPDATE rent_payments SET status='allocated',updated_at=now() WHERE id=$1",[id]);
  await client.query('COMMIT');
 }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}
async function generateCharges(pool,id){
 const l=(await pool.query("SELECT * FROM rent_leases WHERE id=$1 AND status='active'",[id])).rows[0];if(!l)return 0;
 const step=FREQUENCIES[l.billing_frequency],today=todayNairobi(),horizon=addMonths(today,18);let period=dateOnly(l.start_date),count=0;const leaseEnd=l.end_date?dateOnly(l.end_date):null;
 for(let n=0;n<240;n++){if(new Date(period+'T00:00:00Z')>horizon)break;const next=addMonths(period,step),periodEnd=new Date(next.getTime()-86400000);if(leaseEnd&&period>leaseEnd)break;const end=leaseEnd&&leaseEnd<iso(periodEnd)?new Date(leaseEnd+'T00:00:00Z'):periodEnd;
  const fullDays=Math.max(1,Math.round((next.getTime()-new Date(period+'T00:00:00Z').getTime())/86400000));
  const occupiedDays=Math.max(1,Math.round((end.getTime()-new Date(period+'T00:00:00Z').getTime())/86400000)+1);
  const chargeAmount=occupiedDays<fullDays?Math.max(1,Math.round(Number(l.rent_amount)*occupiedDays/fullDays)):Number(l.rent_amount);
  const r=await pool.query("INSERT INTO rent_charges(lease_id,period_start,period_end,due_date,amount,charge_type) VALUES($1,$2,$3,$4,$5,'rent') ON CONFLICT(lease_id,period_start,charge_type) WHERE voided_at IS NULL DO NOTHING",[id,period,iso(end),dueDate(period,l.due_day),chargeAmount]);count+=r.rowCount;period=iso(next);}
 if(typeof pool.connect==='function'){const ps=(await pool.query("SELECT id FROM rent_payments WHERE lease_id=$1 AND status IN ('confirmed','unallocated','allocated') ORDER BY created_at",[id])).rows;for(const p of ps)await allocateRentPayment(pool,p.id);}return count;
}
async function createReceipt(pool,id){
 const p=(await pool.query('SELECT p.*,l.tenant_name,l.unit_label FROM rent_payments p LEFT JOIN rent_leases l ON l.id=p.lease_id WHERE p.id=$1',[id])).rows[0];
 if(!p||!p.lease_id||!['confirmed','allocated'].includes(p.status)||p.method==='credit_adjustment'||p.status==='reversed')return;
 const existing=(await pool.query('SELECT id FROM rent_receipts WHERE payment_id=$1',[id])).rows[0];if(existing)return;
 const seq=(await pool.query("SELECT nextval('public.rent_receipt_number_seq')::bigint n")).rows[0].n;
 const year=new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Nairobi',year:'numeric'}).format(new Date(p.transaction_time||p.created_at||Date.now()));
 const n='MKA-'+year+'-'+String(seq).padStart(6,'0');
 await pool.query('INSERT INTO rent_receipts(payment_id,receipt_number,paper_receipt_number) VALUES($1,$2,$3) ON CONFLICT(payment_id) DO NOTHING',[id,n,p.paper_receipt_number||null]);
}

function makeReceiptPdf(lines) {
 const nl=String.fromCharCode(10),pageH=842,ops=[];
 const clean=v=>String(v??'').normalize('NFKD').replace(/[^\x20-\x7E]/g,'?').replace(/\\/g,'\\\\').replace(/\(/g,'\\(').replace(/\)/g,'\\)');
 const fill=(r,g,b)=>ops.push(r+' '+g+' '+b+' rg');
 const stroke=(r,g,b)=>ops.push(r+' '+g+' '+b+' RG');
 const rect=(x,top,w,h,r,g,b)=>{fill(r,g,b);ops.push(x+' '+(pageH-top-h)+' '+w+' '+h+' re f');};
 const line=(x1,y1,x2,y2,r,g,b,width)=>{stroke(r,g,b);ops.push(width+' w '+x1+' '+(pageH-y1)+' m '+x2+' '+(pageH-y2)+' l S');};
 const txt=(value,x,top,size,font,color,align)=>{
   const str=clean(value),approx=str.length*size*(font==='F2'?.56:.51),xx=align==='right'?x-approx:align==='center'?x-approx/2:x;
   fill(color[0],color[1],color[2]);ops.push('BT /'+font+' '+size+' Tf 1 0 0 1 '+xx.toFixed(2)+' '+(pageH-top-size).toFixed(2)+' Tm ('+str+') Tj ET');
 };
 const source=Array.isArray(lines)?lines.map(v=>String(v??'')):[];
 const first=source[0]||'PAYMENT RECEIPT',settlement=/SETTLEMENT/i.test(first),combined=/COMBINED/i.test(first),title=settlement?'FINAL TENANCY SETTLEMENT':combined?'COMBINED RENT & WATER RECEIPT':/WATER/i.test(first)?'WATER PAYMENT RECEIPT':'RENT PAYMENT RECEIPT';
 const fields=source.slice(1).map(v=>{const i=v.indexOf(':');return i>0?{label:v.slice(0,i).trim(),value:v.slice(i+1).trim()}:{label:'Details',value:v};});
 const amount=fields.find(x=>/^amount received$/i.test(x.label)||(settlement&&/^final rent due$/i.test(x.label)));
 const details=fields.filter(x=>x!==amount);
 const receipt=fields.find(x=>/^receipt( \/ mpesa code)?$/i.test(x.label));
 const status=fields.find(x=>/^status$/i.test(x.label));
 rect(0,0,595,150,.035,.20,.31);rect(0,140,595,10,.035,.57,.56);
 txt('MAURISKADE MANAGEMENT',42,34,10,'F2',[.63,.94,.91]);
 txt(title,42,64,22,'F2',[1,1,1]);
 txt(settlement?'TENANCY SETTLEMENT STATEMENT':'MAURISKADE PAYMENT RECEIPT',42,101,8,'F1',[.78,.88,.92]);
 rect(433,35,120,28,.08,.34,.31);txt(settlement?'FINAL STATEMENT':'PAYMENT VERIFIED',493,44,7,'F2',[.88,1,.96],'center');
 rect(34,174,527,112,.94,.97,.97);rect(34,174,4,112,.02,.58,.56);
 txt(settlement?'FINAL RENT DUE':'AMOUNT RECEIVED',57,195,8,'F2',[.38,.49,.54]);
 txt(amount?amount.value:'See payment details',57,220,25,'F2',[.035,.28,.36]);
 if(receipt)txt('REFERENCE  '+receipt.value,57,261,8,'F1',[.34,.47,.53]);
 txt('TRANSACTION DETAILS',42,315,9,'F2',[.035,.32,.40]);line(42,337,553,337,.84,.89,.91,.8);
 let y=352;const rowStep=settlement?21:(details.length>12?22:31);
 for(const item of details){
   const val=item.value||'—';
   txt(item.label.toUpperCase(),48,y,settlement?6.4:7.4,'F2',[.43,.53,.58]);
   if(val.length>48){
     const parts=[];for(let i=0;i<val.length;i+=65)parts.push(val.slice(i,i+65));
     txt(parts[0],545,y,settlement?7:8.3,'F1',[.13,.25,.32],'right');
     if(parts[1])txt(parts.slice(1).join(' '),545,y+10,settlement?6.8:8,'F1',[.13,.25,.32],'right');
     y+=settlement?29:40;
   }else{txt(val,545,y,settlement?7.2:8.8,'F1',[.13,.25,.32],'right');y+=rowStep;}
   line(48,y-8,547,y-8,.91,.94,.95,.55);
 }
 const footY=Math.min(786,Math.max(settlement?710:735,y+12));
 rect(34,footY,527,44,.93,.97,.96);
 txt(settlement?'SETTLEMENT SUMMARY':'THANK YOU',50,footY+9,8,'F2',[.04,.42,.39]);
 txt(status?status.value:'Payment recorded successfully.',50,footY+23,7.5,'F1',[.28,.43,.46]);
 txt('Mauriskade Management  |  Keep this receipt for your records',297.5,817,7,'F1',[.48,.56,.60],'center');
 const stream=ops.join(nl);
 const objects=[
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 4 0 R >>',
  '<< /Length '+Buffer.byteLength(stream)+' >>'+nl+'stream'+nl+stream+nl+'endstream',
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>'
 ];
 let pdf='%PDF-1.4'+nl,offsets=[0];
 for(let i=0;i<objects.length;i++){offsets.push(Buffer.byteLength(pdf));pdf+=(i+1)+' 0 obj'+nl+objects[i]+nl+'endobj'+nl;}
 const xref=Buffer.byteLength(pdf);pdf+='xref'+nl+'0 7'+nl+'0000000000 65535 f '+nl;
 for(let i=1;i<offsets.length;i++)pdf+=String(offsets[i]).padStart(10,'0')+' 00000 n '+nl;
 pdf+='trailer'+nl+'<< /Size 7 /Root 1 0 R >>'+nl+'startxref'+nl+xref+nl+'%%EOF';
 return Buffer.from(pdf,'binary');
}
async function adoptUnmatchedCombinedCallback(pool,checkoutId,cb,items){
 // A Daraja timeout can hide the STK response (and therefore CheckoutRequestID), while
 // Safaricom may still deliver a callback. Match by the payer phone and, when present,
 // the callback amount. If metadata is absent, only adopt a single outstanding request
 // for that phone in a short window; never guess between multiple candidate payments.
 if(items.PhoneNumber==null)return null;
 const phone=String(items.PhoneNumber),amount=Number.isSafeInteger(Number(items.Amount))?Number(items.Amount):null;
 const candidates=(await pool.query("SELECT id FROM combined_payments WHERE status IN ('pending','review') AND checkout_request_id IS NULL AND phone=$1 AND ($2::int IS NULL OR total_amount=$2) AND created_at>now()-interval '15 minutes' AND (status='pending' OR failure_reason LIKE 'STK request outcome uncertain%' OR failure_reason LIKE 'No amount-bearing M-Pesa callback%') ORDER BY created_at DESC LIMIT 2",[phone,amount])).rows;
 if(candidates.length!==1)return null;
 const client=await pool.connect();let adoptedId=null;
 try{
  await client.query('BEGIN');
  const locked=(await client.query('SELECT * FROM combined_payments WHERE id=$1 FOR UPDATE',[candidates[0].id])).rows[0];
  const reason=String(locked&&locked.failure_reason||'');
  const recoverable=locked&&(locked.status==='pending'||(locked.status==='review'&&(reason.startsWith('STK request outcome uncertain')||reason.startsWith('No amount-bearing M-Pesa callback'))));
  if(recoverable&&!locked.checkout_request_id&&(amount===null||Number(locked.total_amount)===amount)&&String(locked.phone)===phone){
   await client.query("UPDATE combined_payments SET checkout_request_id=$2,merchant_request_id=$3,status='pending',failure_reason=NULL,updated_at=now() WHERE id=$1",[locked.id,checkoutId,cb.MerchantRequestID||null]);
   await client.query("UPDATE rent_payments SET checkout_request_id=$2,merchant_request_id=$3,status='pending',notes=NULL,updated_at=now() WHERE id=$1 AND combined_payment_id=$4 AND status IN ('pending','review')",[locked.rent_payment_id,checkoutId,cb.MerchantRequestID||null,locked.id]);
   await client.query("UPDATE transactions SET checkout_request_id=$2,merchant_request_id=$3,status='PENDING_PAYMENT',last_error=NULL,result_desc=NULL,updated_at=now() WHERE id=$1 AND combined_payment_id=$4 AND status IN ('PENDING_PAYMENT','NEEDS_REVIEW')",[locked.water_transaction_id,checkoutId,cb.MerchantRequestID||null,locked.id]);
   adoptedId=locked.id;
  }
  await client.query('COMMIT');
 }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
 return adoptedId?(await pool.query('SELECT * FROM combined_payments WHERE id=$1',[adoptedId])).rows[0]||null:null;
}
async function adoptUnmatchedRentCallback(pool,checkoutId,cb,items){
 if(items.PhoneNumber==null||!Number.isSafeInteger(Number(items.Amount)))return null;
 const phone=String(items.PhoneNumber),amount=Number(items.Amount);
 const candidates=(await pool.query("SELECT id FROM rent_payments WHERE combined_payment_id IS NULL AND checkout_request_id IS NULL AND payer_phone=$1 AND amount=$2 AND created_at>now()-interval '24 hours' AND (status='pending' OR (status='review' AND notes LIKE 'STK request outcome uncertain%')) ORDER BY created_at DESC LIMIT 2",[phone,amount])).rows;
 if(candidates.length!==1)return null;
 const client=await pool.connect();let id=null;
 try{
  await client.query('BEGIN');
  const p=(await client.query('SELECT * FROM rent_payments WHERE id=$1 FOR UPDATE',[candidates[0].id])).rows[0];
  if(p&&!p.checkout_request_id&&p.combined_payment_id==null&&String(p.payer_phone)===phone&&Number(p.amount)===amount&&(p.status==='pending'||(p.status==='review'&&String(p.notes||'').startsWith('STK request outcome uncertain')))){
   await client.query("UPDATE rent_payments SET checkout_request_id=$2,merchant_request_id=$3,status='pending',notes=NULL,updated_at=now() WHERE id=$1",[p.id,checkoutId,cb.MerchantRequestID||null]);id=p.id;
  }
  await client.query('COMMIT');
 }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
 return id?(await pool.query('SELECT * FROM rent_payments WHERE id=$1',[id])).rows[0]||null:null;
}
async function processRentStkCallback(pool,checkoutId,cb,issueWaterToken){
 const items=Object.fromEntries(((cb.CallbackMetadata||{}).Item||[]).map(x=>[x.Name,x.Value]));
 let combined=(await pool.query('SELECT * FROM combined_payments WHERE checkout_request_id=$1',[checkoutId])).rows[0];
 if(!combined)combined=await adoptUnmatchedCombinedCallback(pool,checkoutId,cb,items);
 if(combined){
  const code=Number(cb.ResultCode),paid=Number(items.Amount),receipt=items.MpesaReceiptNumber?String(items.MpesaReceiptNumber):null;
  const client=await pool.connect();let waterId=null,leaseId=null,confirmed=false;
  try{
   await client.query('BEGIN');
   const locked=(await client.query('SELECT * FROM combined_payments WHERE id=$1 FOR UPDATE',[combined.id])).rows[0];
   const staleReview=locked&&locked.status==='review'&&(String(locked.failure_reason||'').startsWith('No amount-bearing M-Pesa callback')||String(locked.failure_reason||'').startsWith('STK request outcome uncertain'));
   const queryConfirmedAwaitingReceipt=locked&&locked.status==='confirmed'&&!locked.mpesa_receipt&&String(locked.failure_reason||'').startsWith('Safaricom STK query confirmed payment; receipt callback pending')&&code===0&&receipt&&Number.isSafeInteger(paid)&&paid===Number(locked.total_amount);
   if(queryConfirmedAwaitingReceipt){
    if(await hasMpesaReceiptCollision(client,receipt,{rentPaymentId:locked.rent_payment_id,waterTransactionId:locked.water_transaction_id,combinedPaymentId:locked.id})){
     await client.query("UPDATE combined_payments SET failure_reason='Late M-Pesa receipt collides with another ledger reference; verify statement.',raw_payload=$2,updated_at=now() WHERE id=$1",[locked.id,JSON.stringify(cb)]);
     await client.query('COMMIT');
     await recordAdminAction(pool,null,'MPESA_RECEIPT_COLLISION',null,{receipt,combinedPaymentId:locked.id},'NEEDS_REVIEW');
     return true;
    }
    await client.query("UPDATE combined_payments SET mpesa_receipt=$2,raw_payload=$3,failure_reason=NULL,updated_at=now() WHERE id=$1 AND status='confirmed' AND mpesa_receipt IS NULL",[locked.id,receipt,JSON.stringify(cb)]);
    await client.query("UPDATE rent_payments SET mpesa_receipt=$2,raw_payload=$3,notes=NULL,payer_phone=COALESCE($4,payer_phone),updated_at=now() WHERE id=$1 AND status IN ('confirmed','allocated') AND mpesa_receipt IS NULL",[locked.rent_payment_id,receipt,JSON.stringify(cb),items.PhoneNumber?String(items.PhoneNumber):null]);
    await client.query("UPDATE transactions SET mpesa_receipt=$2,updated_at=now() WHERE id=$1 AND status IN ('PAID','ISSUING','RETRY','TOKEN_ISSUED') AND mpesa_receipt IS NULL",[locked.water_transaction_id,receipt]);
    await client.query('COMMIT');
    await pool.query("UPDATE rent_payment_reports SET status='resolved',staff_note='Automatically matched to verified late STK callback '||$2::text,updated_at=now() WHERE lease_id=$1 AND upper(transaction_code)=upper($2) AND (payment_reference IS NULL OR payment_reference=$3) AND status IN ('open','investigating')",[locked.lease_id,receipt,locked.payment_reference||null]);
    return true;
   }
   if(!locked||(locked.status!=='pending'&&!staleReview)){await client.query('COMMIT');return true;}
   leaseId=locked.lease_id;waterId=locked.water_transaction_id;
   if(code===0&&receipt&&await hasMpesaReceiptCollision(client,receipt,{rentPaymentId:locked.rent_payment_id,waterTransactionId:waterId,combinedPaymentId:locked.id})){
    const reason='M-Pesa receipt is already recorded in another rent, water or combined ledger. Verify the Safaricom statement before allocating or issuing water.';
    await client.query("UPDATE combined_payments SET status='review',failure_reason=$2,raw_payload=$3,updated_at=now() WHERE id=$1",[locked.id,reason,JSON.stringify(cb)]);
    await client.query("UPDATE rent_payments SET status='review',notes=$2,raw_payload=$3,updated_at=now() WHERE id=$1",[locked.rent_payment_id,reason,JSON.stringify(cb)]);
    await client.query("UPDATE transactions SET status='NEEDS_REVIEW',last_error=$2,result_desc=$2,updated_at=now() WHERE id=$1",[waterId,reason]);
    await client.query('COMMIT');
    await recordAdminAction(pool,null,'MPESA_RECEIPT_COLLISION',null,{receipt,combinedPaymentId:locked.id,rentPaymentId:locked.rent_payment_id,waterTransactionId:waterId},'NEEDS_REVIEW');
    return true;
   }
   if(code!==0){
    await client.query("UPDATE combined_payments SET status='failed',failure_reason=$2,raw_payload=$3,updated_at=now() WHERE id=$1",[locked.id,cb.ResultDesc||'M-Pesa payment failed',JSON.stringify(cb)]);
    await client.query("UPDATE rent_payments SET status='failed',notes=$2,raw_payload=$3,updated_at=now() WHERE id=$1 AND (status='pending' OR (status='review' AND (notes LIKE 'Combined payment callback missing%' OR notes LIKE 'STK request outcome uncertain%')))",[locked.rent_payment_id,cb.ResultDesc||'M-Pesa payment failed',JSON.stringify(cb)]);
    await client.query("UPDATE transactions SET status='FAILED',result_desc=$2,updated_at=now() WHERE id=$1 AND (status='PENDING_PAYMENT' OR (status='NEEDS_REVIEW' AND (last_error LIKE 'Combined payment callback missing%' OR last_error LIKE 'STK request outcome uncertain%')))",[waterId,cb.ResultDesc||'M-Pesa payment failed']);
   }else if(!receipt||!Number.isSafeInteger(paid)||paid!==Number(locked.total_amount)){
    const reason=(!receipt||!Number.isSafeInteger(paid))
    ? 'No amount-bearing M-Pesa callback metadata received; verifying the exact STK checkout with Safaricom before allocating rent or issuing water.'
    : 'Combined payment amount/receipt mismatch; expected KSh '+locked.total_amount+', callback amount '+(Number.isFinite(paid)?paid:'unknown')+'. Verify before allocating rent or issuing water.';
    await client.query("UPDATE combined_payments SET status='review',failure_reason=$2,mpesa_receipt=COALESCE(mpesa_receipt,$3),raw_payload=$4,updated_at=now() WHERE id=$1",[locked.id,reason,receipt,JSON.stringify(cb)]);
    await client.query("UPDATE rent_payments SET status='review',notes=$2,mpesa_receipt=COALESCE(mpesa_receipt,$3),raw_payload=$4,updated_at=now() WHERE id=$1 AND (status='pending' OR (status='review' AND (notes LIKE 'Combined payment callback missing%' OR notes LIKE 'STK request outcome uncertain%')))",[locked.rent_payment_id,reason,receipt,JSON.stringify(cb)]);
    await client.query("UPDATE transactions SET status='NEEDS_REVIEW',last_error=$2,mpesa_receipt=COALESCE(mpesa_receipt,$3),updated_at=now() WHERE id=$1 AND (status='PENDING_PAYMENT' OR (status='NEEDS_REVIEW' AND (last_error LIKE 'Combined payment callback missing%' OR last_error LIKE 'STK request outcome uncertain%')))",[waterId,reason,receipt]);
   }else{
    await client.query("UPDATE combined_payments SET status='confirmed',paid_at=now(),mpesa_receipt=$2,raw_payload=$3,updated_at=now() WHERE id=$1",[locked.id,receipt,JSON.stringify(cb)]);
    await client.query("UPDATE rent_payments SET status='confirmed',transaction_time=now(),mpesa_receipt=$2,payer_phone=COALESCE($3,payer_phone),raw_payload=$4,updated_at=now() WHERE id=$1 AND (status='pending' OR (status='review' AND (notes LIKE 'Combined payment callback missing%' OR notes LIKE 'STK request outcome uncertain%')))",[locked.rent_payment_id,receipt,items.PhoneNumber?String(items.PhoneNumber):null,JSON.stringify(cb)]);
    await client.query("UPDATE transactions SET status='PAID',paid_at=now(),mpesa_receipt=$2,updated_at=now() WHERE id=$1 AND (status='PENDING_PAYMENT' OR (status='NEEDS_REVIEW' AND (last_error LIKE 'Combined payment callback missing%' OR last_error LIKE 'STK request outcome uncertain%')))",[waterId,receipt]);
    confirmed=true;
   }
   await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  if(confirmed){await pool.query("UPDATE rent_payment_reports SET status='resolved',staff_note='Automatically matched to verified STK callback '||$2::text,updated_at=now() WHERE lease_id=$1 AND upper(transaction_code)=upper($2) AND (payment_reference IS NULL OR payment_reference=$3) AND status IN ('open','investigating')",[leaseId,receipt,combined.payment_reference||null]);await generateCharges(pool,leaseId);await allocateRentPayment(pool,combined.rent_payment_id);await createReceipt(pool,combined.rent_payment_id);if(typeof issueWaterToken==='function')await issueWaterToken(waterId,true);}
  return true;
 }
 let p=(await pool.query('SELECT * FROM rent_payments WHERE checkout_request_id=$1',[checkoutId])).rows[0];if(!p)p=await adoptUnmatchedRentCallback(pool,checkoutId,cb,items);if(!p)return false;
 if(Number(cb.ResultCode)!==0){await pool.query("UPDATE rent_payments SET status='failed',raw_payload=$2,notes=$3,updated_at=now() WHERE id=$1 AND (status='pending' OR (status='review' AND notes LIKE 'STK request outcome uncertain%'))",[p.id,JSON.stringify(cb),cb.ResultDesc||'M-Pesa payment failed']);return true;}
 const amount=Number(items.Amount),receipt=items.MpesaReceiptNumber?String(items.MpesaReceiptNumber):null;
 if(receipt&&((p.mpesa_receipt&&p.mpesa_receipt!==receipt)||await hasMpesaReceiptCollision(pool,receipt,{rentPaymentId:p.id}))){
  const reason='M-Pesa receipt is already recorded against another rent, water or combined payment. Verify the Safaricom statement before allocation.';
  await pool.query("UPDATE rent_payments SET status='review',notes=$2,raw_payload=$3,updated_at=now() WHERE id=$1 AND (status='pending' OR (status='review' AND notes LIKE 'STK request outcome uncertain%'))",[p.id,reason,JSON.stringify(cb)]);
  await recordAdminAction(pool,null,'MPESA_RECEIPT_COLLISION',null,{receipt,rentPaymentId:p.id},'NEEDS_REVIEW');return true;
 }
 if(amount!==Number(p.amount)||!receipt){await pool.query("UPDATE rent_payments SET status='review',requested_amount=COALESCE(requested_amount,amount),amount=CASE WHEN $4::int IS NOT NULL THEN $4 ELSE amount END,mpesa_receipt=COALESCE(mpesa_receipt,$2),raw_payload=$3,notes=$5,updated_at=now() WHERE id=$1",[p.id,receipt,JSON.stringify(cb),Number.isFinite(amount)?amount:null,'M-Pesa amount/receipt mismatch; requested KSh '+p.amount+', callback amount '+(Number.isFinite(amount)?amount:'unknown')+'. Verify before allocating.']);return true;}
 await pool.query("UPDATE rent_payments SET status='confirmed',transaction_time=now(),mpesa_receipt=$2,payer_phone=COALESCE($3,payer_phone),raw_payload=$4,updated_at=now() WHERE id=$1 AND (status='pending' OR (status='review' AND notes LIKE 'STK request outcome uncertain%'))",[p.id,receipt,items.PhoneNumber?String(items.PhoneNumber):null,JSON.stringify(cb)]);
 await allocateRentPayment(pool,p.id);await createReceipt(pool,p.id);if(p.lease_id)await pool.query("UPDATE rent_payment_reports SET status='resolved',staff_note='Automatically matched to verified STK callback '||$2::text,updated_at=now() WHERE lease_id=$1 AND upper(transaction_code)=upper($2) AND (payment_reference IS NULL OR payment_reference=$3) AND status IN ('open','investigating')",[p.lease_id,receipt,p.payment_reference||null]);return true;
}

function registerRentRoutes({app,pool,requireUser,requireReady,normPhone,darajaPost,payLimit,mpesaShortcode,callbackBaseUrl,callbackSecret,lookupOwnedMeter,validWaterAmount,issueWaterToken}){
 const customer=[requireUser,requireReady],admin='/api/admin/rent';
 const privacyAudit=async(req,action,detail={})=>{const a=req.user||{};await pool.query("INSERT INTO admin_actions(action,detail,status,actor_id,actor_name,actor_role,actor_source,entity_type,entity_id) VALUES($1,$2,'DONE',$3,$4,'tenant','customer_session','privacy_request',$5)",[action,JSON.stringify(detail),String(a.id||'unknown'),'Tenant self-service',String(detail.requestId||detail.leaseId||a.id||'unknown')]);};
 const tenantPrivacyData=async(user)=>{
  const lease=user?.rent_lease_id?(await pool.query('SELECT * FROM rent_leases WHERE id=$1',[user.rent_lease_id])).rows[0]||null:null;
  const leaseId=lease?.id||null,meterCode=lease?.meter_code||user?.meter_code||null;
  const [charges,payments,receipts,agreements,deposits,waterTransactions,combinedPayments,communications]=await Promise.all([
   leaseId?pool.query('SELECT period_start,period_end,due_date,amount,created_at FROM rent_charges WHERE lease_id=$1 ORDER BY period_start',[leaseId]):Promise.resolve({rows:[]}),
   leaseId?pool.query('SELECT amount,method,status,mpesa_receipt,external_reference,transaction_time,created_at FROM rent_payments WHERE lease_id=$1 ORDER BY created_at',[leaseId]):Promise.resolve({rows:[]}),
   leaseId?pool.query('SELECT r.receipt_number,r.issued_at,r.status,p.amount,p.mpesa_receipt FROM rent_receipts r JOIN rent_payments p ON p.id=r.payment_id WHERE p.lease_id=$1 ORDER BY r.issued_at',[leaseId]):Promise.resolve({rows:[]}),
   leaseId?pool.query('SELECT title,version,status,issued_at,created_at FROM tenancy_agreements WHERE lease_id=$1 ORDER BY version',[leaseId]):Promise.resolve({rows:[]}),
   leaseId?pool.query('SELECT kind,amount,reference,note,status,created_at FROM rent_deposit_transactions WHERE lease_id=$1 ORDER BY created_at',[leaseId]):Promise.resolve({rows:[]}),
   meterCode?pool.query('SELECT amount,status,mpesa_receipt,hydro_recharge_no,water_volume,paid_at,created_at FROM transactions WHERE meter_number=$1 ORDER BY created_at',[meterCode]):Promise.resolve({rows:[]}),
   leaseId?pool.query('SELECT rent_amount,water_amount,total_amount,status,mpesa_receipt,created_at,paid_at FROM combined_payments WHERE lease_id=$1 ORDER BY created_at',[leaseId]):Promise.resolve({rows:[]}),
   leaseId?pool.query('SELECT channel,message,status,sent_at,delivered_at,created_at FROM rent_communication_log WHERE lease_id=$1 ORDER BY created_at',[leaseId]):Promise.resolve({rows:[]})
  ]);
  if(lease){lease.national_id=lease.national_id_ciphertext?decryptNationalId(lease.national_id_ciphertext):null;delete lease.national_id_ciphertext;delete lease.national_id_number;}
  return {profile:lease,charges:charges.rows,payments:payments.rows,receipts:receipts.rows,agreements:agreements.rows,depositTransactions:deposits.rows,waterTransactions:waterTransactions.rows,combinedPayments:combinedPayments.rows,communications:communications.rows};
 };
 app.post('/api/me/privacy-requests',...customer,wrap(async(req,res)=>{
  const type=String(req.body?.requestType||'').toLowerCase(),details=String(req.body?.details||'').trim().slice(0,2000);
  if(!['access','export','correction','erasure','restriction'].includes(type))return res.status(400).json({ok:false,message:'Choose a valid personal-data request type.'});
  const lease=await customerLease(pool,req.user);
  const existing=(await pool.query("SELECT id FROM privacy_requests WHERE user_id=$1 AND request_type=$2 AND status NOT IN ('completed','rejected') LIMIT 1",[req.user.id,type])).rows[0];
  if(existing)return res.status(409).json({ok:false,message:'You already have an open request of this type.',requestId:existing.id});
  const item=(await pool.query('INSERT INTO privacy_requests(user_id,lease_id,request_type,details) VALUES($1,$2,$3,$4) RETURNING id,request_type,status,requested_at',[req.user.id,lease?.id||null,type,details||null])).rows[0];
  await privacyAudit(req,'TENANT_PRIVACY_REQUEST_SUBMITTED',{requestId:item.id,requestType:type});res.status(201).json({ok:true,request:item});
 }));
 app.get('/api/me/privacy-requests',...customer,wrap(async(req,res)=>{const items=(await pool.query('SELECT id,request_type,status,details,response_note,requested_at,reviewed_at,completed_at FROM privacy_requests WHERE user_id=$1 ORDER BY requested_at DESC LIMIT 50',[req.user.id])).rows;res.json({ok:true,items});}));
 app.get('/api/me/privacy-export',...customer,wrap(async(req,res)=>{const data=await tenantPrivacyData(req.user);await privacyAudit(req,'TENANT_PERSONAL_DATA_EXPORTED',{leaseId:data.profile?.id||null,format:'json'});res.setHeader('Cache-Control','no-store, private');res.setHeader('Content-Disposition','attachment; filename=mauriskade-personal-data.json');res.json({ok:true,exportedAt:new Date().toISOString(),data});}));
 app.get(admin+'/privacy-retention-policies',wrap(async(req,res)=>{if(req.adminActor?.role!=='owner')return res.status(403).json({ok:false,message:'Owner account required.'});const items=(await pool.query('SELECT data_category,retention_days,action,enabled,updated_by,updated_at FROM privacy_retention_policies ORDER BY data_category')).rows;await recordAdminAction(pool,req,'PRIVACY_RETENTION_POLICY_VIEWED',null,{count:items.length});res.json({ok:true,items});}));
 app.patch(admin+'/privacy-retention-policies/:category',wrap(async(req,res)=>{if(req.adminActor?.role!=='owner')return res.status(403).json({ok:false,message:'Owner account required.'});const days=Number(req.body?.retentionDays),enabled=req.body?.enabled,reason=String(req.body?.reason||'').trim(),category=String(req.params.category);const allowed={expired_staff_sessions:'delete',failed_auth_audit:'delete',ended_tenancy_national_id:'delete',ended_tenancy_contact_details:'anonymise'};if(!Object.prototype.hasOwnProperty.call(allowed,category)||!Number.isInteger(days)||days<30||days>36500||typeof enabled!=='boolean'||reason.length<10)return res.status(400).json({ok:false,message:'Choose a supported policy, 30–36,500 retention days, enabled state and a reason of at least 10 characters.'});const row=(await pool.query('UPDATE privacy_retention_policies SET retention_days=$2,action=$3,enabled=$4,updated_by=$5,updated_at=now() WHERE data_category=$1 RETURNING *',[category,days,allowed[category],enabled,req.adminActor.id])).rows[0];if(!row)return res.status(404).json({ok:false,message:'Retention policy not found.'});await recordAdminAction(pool,req,'PRIVACY_RETENTION_POLICY_UPDATED',null,{category,retentionDays:days,enabled,reason});res.json({ok:true,policy:row});}));
 app.get(admin+'/privacy-requests',wrap(async(req,res)=>{if(req.adminActor?.role!=='owner')return res.status(403).json({ok:false,message:'Owner account required.'});const items=(await pool.query('SELECT r.id,r.request_type,r.status,r.details,r.response_note,r.requested_at,r.reviewed_at,r.completed_at,u.username,l.tenant_name,l.unit_label,l.rent_account_ref FROM privacy_requests r JOIN users u ON u.id=r.user_id LEFT JOIN rent_leases l ON l.id=r.lease_id ORDER BY r.requested_at DESC LIMIT 200')).rows;await recordAdminAction(pool,req,'PRIVACY_REQUEST_QUEUE_VIEWED',null,{count:items.length});res.json({ok:true,items});}));
 app.get(admin+'/privacy-requests/:id/export',wrap(async(req,res)=>{
  if(req.adminActor?.role!=='owner')return res.status(403).json({ok:false,message:'Owner account required.'});
  const r=(await pool.query('SELECT * FROM privacy_requests WHERE id=$1',[req.params.id])).rows[0];
  if(!r||!['access','export'].includes(r.request_type)||!['approved','in_review'].includes(r.status))return res.status(409).json({ok:false,message:'Only an access/export request under review or approved can be exported.'});
  const user=(await pool.query('SELECT id,rent_lease_id,meter_code FROM users WHERE id=$1',[r.user_id])).rows[0];
  if(!user)return res.status(404).json({ok:false,message:'Tenant account no longer exists.'});
  const data=await tenantPrivacyData(user);
  await recordAdminAction(pool,req,'ADMIN_TENANT_PERSONAL_DATA_EXPORTED',data.profile?.meter_code,{requestId:r.id,leaseId:r.lease_id,format:'json'});
  res.setHeader('Cache-Control','no-store, private');res.setHeader('Content-Disposition','attachment; filename=mauriskade-tenant-export-'+r.id+'.json');res.json({ok:true,exportedAt:new Date().toISOString(),data});
 }));
 app.post(admin+'/privacy-requests/:id/complete',wrap(async(req,res)=>{if(req.adminActor?.role!=='owner')return res.status(403).json({ok:false,message:'Owner account required.'});const row=(await pool.query("UPDATE privacy_requests SET status='completed',completed_at=now(),updated_at=now(),reviewed_by=$2,reviewed_at=COALESCE(reviewed_at,now()) WHERE id=$1 AND request_type IN ('access','export') AND status IN ('approved','in_review') RETURNING id,request_type,status",[req.params.id,req.adminActor.id])).rows[0];if(!row)return res.status(409).json({ok:false,message:'Only an approved access/export request can be completed.'});await recordAdminAction(pool,req,'PRIVACY_REQUEST_COMPLETED',null,{requestId:row.id,requestType:row.request_type});res.json({ok:true,request:row});}));
 app.post(admin+'/privacy-requests/:id/decision',wrap(async(req,res)=>{if(req.adminActor?.role!=='owner')return res.status(403).json({ok:false,message:'Owner account required.'});const status=String(req.body?.status||''),note=String(req.body?.note||'').trim();if(!['in_review','approved','rejected','identity_check'].includes(status)||note.length<5)return res.status(400).json({ok:false,message:'Choose a valid decision and enter a note of at least five characters.'});const item=(await pool.query("UPDATE privacy_requests SET status=$2,response_note=$3,reviewed_by=$4,reviewed_at=now(),updated_at=now() WHERE id=$1 AND status NOT IN ('completed','rejected') RETURNING *",[req.params.id,status,note,req.adminActor.id])).rows[0];if(!item)return res.status(404).json({ok:false,message:'Open privacy request not found.'});await recordAdminAction(pool,req,'PRIVACY_REQUEST_DECIDED',null,{requestId:item.id,status,requestType:item.request_type});res.json({ok:true,request:item});}));
 app.post(admin+'/privacy-requests/:id/complete-erasure',wrap(async(req,res)=>{if(req.adminActor?.role!=='owner')return res.status(403).json({ok:false,message:'Owner account required.'});const client=await pool.connect();try{await client.query('BEGIN');const r=(await client.query('SELECT * FROM privacy_requests WHERE id=$1 FOR UPDATE',[req.params.id])).rows[0];if(!r||r.request_type!=='erasure'||r.status!=='approved'){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'Only an approved erasure request can be completed.'});}const l=(await client.query('SELECT * FROM rent_leases WHERE id=$1 FOR UPDATE',[r.lease_id])).rows[0];const policies=(await client.query("SELECT data_category,retention_days,enabled FROM privacy_retention_policies WHERE data_category IN ('ended_tenancy_national_id','ended_tenancy_contact_details')")).rows;const idPolicy=policies.find(x=>x.data_category==='ended_tenancy_national_id'),contactPolicy=policies.find(x=>x.data_category==='ended_tenancy_contact_details'),requiredDays=Math.max(Number(idPolicy?.retention_days||0),Number(contactPolicy?.retention_days||0));if(!l||l.status!=='ended'||!l.end_date||!idPolicy?.enabled||!contactPolicy?.enabled||new Date(l.end_date)>new Date(Date.now()-requiredDays*86400000)){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'Erasure is not eligible yet: the approved retention policies are not enabled, the tenancy period has not elapsed, or the tenancy is still active.'});}if((await client.query("SELECT 1 FROM rent_disputes WHERE lease_id=$1 AND status IN (\'open\',\'investigating\') UNION ALL SELECT 1 FROM rent_approvals WHERE lease_id=$1 AND status=\'pending\' UNION ALL SELECT 1 FROM rent_payments WHERE lease_id=$1 AND status IN (\'pending\',\'review\') UNION ALL SELECT 1 FROM combined_payments WHERE lease_id=$1 AND status IN (\'pending\',\'review\') UNION ALL SELECT 1 FROM transactions WHERE meter_number=$2 AND status IN (\'PENDING_PAYMENT\',\'NEEDS_REVIEW\',\'RETRY\',\'PAID\',\'ISSUING\') LIMIT 1",[l.id,l.meter_code])).rowCount){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'A dispute, pending approval or unresolved rent/water payment is still open. Resolve it before erasure.'});}await client.query("UPDATE rent_leases SET tenant_name='Former tenant',national_id_ciphertext=NULL,tenant_phone=NULL,tenant_email=NULL,updated_at=now() WHERE id=$1",[l.id]);if(l.meter_code)await client.query("UPDATE meters SET tenant_name='Former tenant',phone=NULL,tenant_email=NULL WHERE meter_code=$1",[l.meter_code]);const users=(await client.query("UPDATE users SET disabled=true,username='erased-'||id::text,password_hash='disabled' WHERE rent_lease_id=$1 RETURNING id",[l.id])).rows;if(users.length)await client.query('DELETE FROM sessions WHERE user_id=ANY($1::uuid[])',[users.map(x=>x.id)]);await client.query("UPDATE rent_communication_log SET recipient=NULL,message='Personal communication content erased under approved data-subject request.',provider_response='{}'::jsonb WHERE lease_id=$1",[l.id]);await client.query("UPDATE admin_actions SET detail=detail-'tenant'-'tenantName'-'previousTenant'-'newTenant'-'phone'-'email',before_after='{}'::jsonb WHERE entity_id=$1 OR detail->>'leaseId'=$1",[String(l.id)]);await client.query("UPDATE privacy_requests SET status='completed',completed_at=now(),updated_at=now() WHERE id=$1",[r.id]);await client.query("INSERT INTO admin_actions(action,detail,status,actor_id,actor_name,actor_role,actor_source,entity_type,entity_id) VALUES('PERSONAL_DATA_ERASURE_COMPLETED',$1,'DONE',$2,$3,'owner','staff_session','tenancy',$4)",[JSON.stringify({requestId:r.id,leaseId:l.id,fields:['tenant_name','national_id_ciphertext','tenant_phone','tenant_email','meter.tenant_name','meter.phone','portal_access']}),req.adminActor.id,req.adminActor.displayName,l.id]);await client.query('COMMIT');res.json({ok:true,completed:true,financialRecordsPreserved:true});}catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}}));
 app.get('/api/me/rent',...customer,wrap(async(req,res)=>{
  const l=await customerLease(pool,req.user);
  if(!l)return res.json({ok:true,lease:null,charges:[],payments:[],credit:0,arrears:0});
  await generateCharges(pool,l.id);
  const charges=(await pool.query('SELECT c.id,c.period_start,c.period_end,c.due_date,c.amount,(c.due_date<$2::date) AS overdue,COALESCE(sum(a.amount),0)::int paid,(c.amount-COALESCE(sum(a.amount),0))::int balance FROM rent_charges c LEFT JOIN rent_allocations a ON a.charge_id=c.id AND a.reversed_at IS NULL WHERE c.lease_id=$1 AND c.voided_at IS NULL GROUP BY c.id ORDER BY c.period_start DESC LIMIT 36',[l.id,todayNairobi()])).rows;
  const payments=(await pool.query("SELECT p.id,p.amount,p.method,p.status,p.mpesa_receipt,p.external_reference,p.payment_reference,p.created_at,r.id receipt_id,r.receipt_number,r.status receipt_status,cp.water_amount combined_water_amount,cp.total_amount combined_total_amount,cp.status combined_status,t.status water_status FROM rent_payments p LEFT JOIN rent_receipts r ON r.payment_id=p.id LEFT JOIN combined_payments cp ON cp.id=p.combined_payment_id LEFT JOIN transactions t ON t.id=cp.water_transaction_id WHERE p.lease_id=$1 AND p.method<>'credit_adjustment' ORDER BY p.created_at DESC LIMIT 50",[l.id])).rows;
  const credit=(await pool.query("SELECT GREATEST(0,COALESCE(sum(p.amount),0)-COALESCE((SELECT sum(a.amount) FROM rent_allocations a JOIN rent_payments x ON x.id=a.payment_id WHERE x.lease_id=$1 AND x.status IN ('confirmed','allocated') AND a.reversed_at IS NULL),0)-COALESCE((SELECT sum(amount) FROM rent_credit_refunds WHERE lease_id=$1 AND status IN ('approved','paid')),0)-COALESCE((SELECT sum(amount) FROM rent_credit_transfers WHERE from_lease_id=$1 AND status='posted'),0)-COALESCE((SELECT sum(amount) FROM rent_service_reallocations WHERE lease_id=$1 AND direction='rent_to_internet'),0)) n FROM rent_payments p WHERE p.lease_id=$1 AND p.status IN ('confirmed','allocated')",[l.id])).rows[0].n;
  const arrears=(await pool.query("SELECT COALESCE(sum(c.amount-COALESCE(a.paid,0)),0)::bigint n FROM rent_charges c LEFT JOIN (SELECT charge_id,sum(amount) paid FROM rent_allocations WHERE reversed_at IS NULL GROUP BY charge_id) a ON a.charge_id=c.id WHERE c.lease_id=$1 AND c.voided_at IS NULL AND c.due_date<$2::date AND c.amount>COALESCE(a.paid,0)",[l.id,todayNairobi()])).rows[0].n;
  const agreement=(await pool.query("SELECT id,title,version,issued_at,COALESCE(file_mime,CASE WHEN body LIKE 'MAURISKADE_AGREEMENT_FILE_V1%' THEN split_part(body,'|',2) END) AS file_mime,COALESCE(file_name,CASE WHEN body LIKE 'MAURISKADE_AGREEMENT_FILE_V1%' THEN split_part(body,'|',3) END) AS file_name FROM tenancy_agreements WHERE lease_id=$1 AND status='issued' AND (storage_path IS NOT NULL OR body LIKE 'MAURISKADE_AGREEMENT_FILE_V1%') ORDER BY version DESC LIMIT 1",[l.id])).rows[0]||null;
  const internetCharges=(await pool.query("SELECT c.id,c.description,c.period_start,c.period_end,c.due_date,c.amount,COALESCE(a.paid,0)::int paid,GREATEST(0,c.amount-COALESCE(a.paid,0))::int balance FROM rent_service_charges c LEFT JOIN (SELECT charge_id,sum(amount) paid FROM rent_service_allocations GROUP BY charge_id) a ON a.charge_id=c.id WHERE c.lease_id=$1 AND c.status='active' ORDER BY c.due_date DESC LIMIT 36",[l.id])).rows;
  const internetSummary=(await pool.query("SELECT COALESCE((SELECT sum(amount) FROM rent_service_charges WHERE lease_id=$1 AND status='active'),0)::int billed,COALESCE((SELECT sum(amount) FROM rent_service_payments WHERE lease_id=$1),0)::int paid,COALESCE((SELECT sum(CASE WHEN direction='rent_to_internet' THEN amount ELSE -amount END) FROM rent_service_reallocations WHERE lease_id=$1),0)::int transfers",[l.id])).rows[0];
  const internetBalance=Number(internetSummary.billed)-Number(internetSummary.paid)-Number(internetSummary.transfers);
  res.json({ok:true,lease:l,charges,payments,agreement,credit:Number(credit)||0,paybill:mpesaShortcode,arrears:Number(arrears)||0,internet:{charges:internetCharges,billed:Number(internetSummary.billed),paid:Number(internetSummary.paid),balance:internetBalance,credit:Math.max(0,-internetBalance),amountDue:Math.max(0,internetBalance)}});

 }));
 app.get('/api/me/rent/statement',...customer,wrap(async(req,res)=>{
  const l=await customerLease(pool,req.user);if(!l)return res.json({ok:true,lease:null,entries:[],balance:0});
  const rows=(await pool.query(`SELECT date,description,amount,reference,allocated FROM (
   SELECT c.period_start::date date,'Rent charge '||to_char(c.period_start,'YYYY-MM-DD') description,c.amount::bigint amount,NULL::text reference,COALESCE((SELECT sum(a.amount) FROM rent_allocations a WHERE a.charge_id=c.id AND a.reversed_at IS NULL),0)::bigint allocated FROM rent_charges c WHERE c.lease_id=$1 AND c.voided_at IS NULL
   UNION ALL
   SELECT COALESCE(p.transaction_time,p.created_at)::date,CASE WHEN p.raw_payload->>'source'='approved_rent_waiver' THEN 'Approved rent waiver' WHEN p.method='credit_adjustment' THEN 'Approved ledger credit' ELSE 'Payment · '||p.method END,-p.amount::bigint,COALESCE(p.mpesa_receipt,p.external_reference),COALESCE((SELECT sum(a.amount) FROM rent_allocations a WHERE a.payment_id=p.id AND a.reversed_at IS NULL),0)::bigint FROM rent_payments p WHERE p.lease_id=$1 AND p.status IN ('confirmed','allocated','reversed')
   UNION ALL
   SELECT created_at::date,'Rent credit refund ('||status||')',amount::bigint,external_reference,0::bigint FROM rent_credit_refunds WHERE lease_id=$1 AND status IN ('approved','paid')
   UNION ALL
   SELECT created_at::date,'Rent credit transfer out',amount::bigint,NULL::text,0::bigint FROM rent_credit_transfers WHERE from_lease_id=$1 AND status='posted'
   UNION ALL
   SELECT created_at::date,CASE WHEN direction='rent_to_internet' THEN 'Rent credit transferred to internet' ELSE 'Internet credit transferred to rent' END,CASE WHEN direction='rent_to_internet' THEN amount::bigint ELSE -amount::bigint END,NULL::text,0::bigint FROM rent_service_reallocations WHERE lease_id=$1 AND direction='rent_to_internet'
   UNION ALL
   SELECT COALESCE(p.transaction_time,p.created_at)::date,'Payment reversal · '||COALESCE(p.mpesa_receipt,p.external_reference),p.amount::bigint,COALESCE(p.mpesa_receipt,p.external_reference),0::bigint FROM rent_payments p WHERE p.lease_id=$1 AND p.status='reversed'
  ) ledger ORDER BY date,CASE WHEN amount>0 THEN 0 ELSE 1 END`,[l.id])).rows;
  let balance=0;const entries=rows.map(x=>{balance+=Number(x.amount);return {...x,running_balance:balance};});
  res.json({ok:true,lease:{tenant_name:l.tenant_name,unit_label:l.unit_label,rent_account_ref:l.rent_account_ref},entries,balance,credit:Math.max(0,-balance),amount_due:Math.max(0,balance)});
 }));
 app.get('/api/me/rent/internet-statement',...customer,wrap(async(req,res)=>{
  const l=await customerLease(pool,req.user);if(!l)return res.json({ok:true,lease:null,entries:[],balance:0,credit:0,amountDue:0});
  const rows=(await pool.query(`SELECT date,description,amount,reference FROM (
   SELECT c.due_date::date date,c.description, c.amount::bigint amount,NULL::text reference FROM rent_service_charges c WHERE c.lease_id=$1 AND c.status='active'
   UNION ALL SELECT p.payment_date::date,'Internet payment',-p.amount::bigint,p.reference FROM rent_service_payments p WHERE p.lease_id=$1
   UNION ALL SELECT r.created_at::date,CASE WHEN r.direction='rent_to_internet' THEN 'Approved rent credit transferred to internet' ELSE 'Approved internet credit transferred to rent' END,CASE WHEN r.direction='rent_to_internet' THEN -r.amount::bigint ELSE r.amount::bigint END,NULL::text FROM rent_service_reallocations r WHERE r.lease_id=$1
  ) ledger ORDER BY date,CASE WHEN amount>0 THEN 0 ELSE 1 END`,[l.id])).rows;
  let balance=0;const entries=rows.map(x=>{balance+=Number(x.amount);return {...x,running_balance:balance};});
  res.json({ok:true,lease:{tenant_name:l.tenant_name,unit_label:l.unit_label},entries,balance,credit:Math.max(0,-balance),amountDue:Math.max(0,balance)});
 }));
 app.post('/api/me/rent/pay',...customer,...(payLimit?[payLimit]:[]),wrap(async(req,res)=>{
  const amount=Number(req.body&&req.body.amount),phone=normPhone(req.body&&req.body.phone);
  if(!Number.isSafeInteger(amount)||amount<1||amount>1000000)return res.status(400).json({ok:false,message:'Enter a valid rent amount.'});
  if(!phone)return res.status(400).json({ok:false,message:'Enter a valid Safaricom number.'});
  const l=await customerLease(pool,req.user);if(!l)return res.status(404).json({ok:false,message:'No active rent account is linked to this login.'});if((await pool.query("SELECT 1 FROM rent_settlements WHERE lease_id=$1 AND status='awaiting_approval'",[l.id])).rowCount)return res.status(409).json({ok:false,message:'Your final rent settlement is being reviewed. Please contact the property office before making another payment.'});
  await generateCharges(pool,l.id);
  const paymentReference='R'+crypto.randomBytes(5).toString('hex').toUpperCase();
  const client=await pool.connect();let id;
  try{await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',['combined:'+l.id]);
   const pending=(await client.query("SELECT 1 FROM rent_payments WHERE lease_id=$1 AND status IN ('pending','review') AND method='mpesa_stk' AND reversed_at IS NULL",[l.id])).rowCount;
   if(pending){await client.query('ROLLBACK');return res.status(429).json({ok:false,message:'A previous rent payment is still awaiting confirmation or review. Do not pay again until it is reconciled by the property office.'});}
   id=(await client.query("INSERT INTO rent_payments(lease_id,rent_account_ref,payer_phone,amount,requested_amount,method,status,payment_reference) VALUES($1,$2,$3,$4,$4,'mpesa_stk','pending',$5) RETURNING id",[l.id,l.rent_account_ref,phone,amount,paymentReference])).rows[0].id;await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  try{const stamp=new Date(Date.now()+10800000).toISOString().replace(/[-:T]/g,'').slice(0,14),pass=Buffer.from(String(mpesaShortcode)+process.env.MPESA_PASSKEY+stamp).toString('base64');
   const j=await darajaPost('/mpesa/stkpush/v1/processrequest',{BusinessShortCode:mpesaShortcode,Password:pass,Timestamp:stamp,TransactionType:process.env.MPESA_TXN_TYPE||'CustomerPayBillOnline',Amount:amount,PartyA:phone,PartyB:process.env.MPESA_PARTYB||mpesaShortcode,PhoneNumber:phone,CallBackURL:callbackBaseUrl.replace(/\/$/,'')+'/api/mpesa/callback/'+callbackSecret,AccountReference:paymentReference,TransactionDesc:'House rent'});
   if(String(j.ResponseCode)!=='0'){const rejected=new Error(j.errorMessage||j.ResponseDescription||'M-Pesa rejected the request.');rejected.definite=true;throw rejected;}if(!j.CheckoutRequestID)throw new Error('Safaricom response did not include a checkout reference.');
   await pool.query('UPDATE rent_payments SET checkout_request_id=$2,merchant_request_id=$3,updated_at=now() WHERE id=$1',[id,j.CheckoutRequestID,j.MerchantRequestID||null]);res.json({ok:true,paymentId:id,paymentReference});
  }catch(e){
   console.error(new Date().toISOString(),'RENT_STK_PUSH_FAILED',{paymentId:id,phone:String(phone).slice(0,5)+'****'+String(phone).slice(-3),definite:e.definite===true,error:e.message});
   const uncertain=e.definite!==true;
   await pool.query("UPDATE rent_payments SET status=$2,notes=$3,updated_at=now() WHERE id=$1 AND status='pending'",[id,uncertain?'review':'failed',uncertain?'STK request outcome uncertain; the prompt may have reached the phone. Do not retry until Safaricom callback or statement verification. '+e.message:e.message]);
   const latest=(await pool.query('SELECT status FROM rent_payments WHERE id=$1',[id])).rows[0];
   if(latest&&['confirmed','allocated'].includes(latest.status))return res.json({ok:true,paymentId:id,recovered:true});
   if(uncertain)return res.status(202).json({ok:true,paymentId:id,status:'review',paymentReference,message:'We could not confirm whether Safaricom sent the prompt. Check your phone and do not start another payment. The property office can reconcile this request.'});
   res.status(502).json({ok:false,message:'Safaricom rejected the rent payment request. No payment was started. You may try again.'});
  }
 }));
 app.post('/api/me/rent/pay-combined',...customer,...(payLimit?[payLimit]:[]),wrap(async(req,res)=>{
  const rentAmount=Number(req.body&&req.body.rentAmount),waterAmount=Number(req.body&&req.body.waterAmount),phone=normPhone(req.body&&req.body.phone);
  if(!Number.isSafeInteger(rentAmount)||rentAmount<1||rentAmount>1000000)return res.status(400).json({ok:false,message:'Enter a valid rent amount.'});
  if(!Number.isSafeInteger(waterAmount)||waterAmount<60||waterAmount>20000)return res.status(400).json({ok:false,message:'Water payment must be a whole amount from KSh 60 to KSh 20,000.'});
  if(!phone)return res.status(400).json({ok:false,message:'Enter a valid Safaricom number.'});
  const l=await customerLease(pool,req.user);if(!l)return res.status(404).json({ok:false,message:'No active rent account is linked to this login.'});
  const meter=String(req.user.meter_code||'');if(!meter||String(l.meter_code||'')!==meter)return res.status(403).json({ok:false,message:'This rent account is not linked to the signed-in Hydro meter. Combined payment is unavailable.'});
  if(typeof validWaterAmount==='function'&&!validWaterAmount(waterAmount))return res.status(400).json({ok:false,message:'Enter a valid water top-up amount within the configured water payment limits.'});
  if(typeof lookupOwnedMeter==='function'){let owned;try{owned=await lookupOwnedMeter(meter);}catch{return res.status(502).json({ok:false,message:'We could not verify the Hydro meter. Please try again shortly.'});}if(!owned)return res.status(409).json({ok:false,message:'Your Hydro meter is not currently available. Contact the property office.'});}
  if((await pool.query("SELECT 1 FROM rent_settlements WHERE lease_id=$1 AND status='awaiting_approval'",[l.id])).rowCount)return res.status(409).json({ok:false,message:'Your final rent settlement is being reviewed. Please contact the property office before making another payment.'});
  await generateCharges(pool,l.id);const total=rentAmount+waterAmount;if(!Number.isSafeInteger(total)||total>1020000)return res.status(400).json({ok:false,message:'Combined payment total is outside the allowed range.'});
  const paymentReference='C'+crypto.randomBytes(5).toString('hex').toUpperCase();
  const client=await pool.connect();let combinedId,rentPaymentId,waterTransactionId;
  try{
   await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',['combined:'+l.id]);await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',['stk:'+meter]);
   const pendingRent=(await client.query("SELECT 1 FROM rent_payments WHERE lease_id=$1 AND status IN ('pending','review') AND method='mpesa_stk' AND reversed_at IS NULL",[l.id])).rowCount;
   const pendingWater=(await client.query("SELECT 1 FROM transactions WHERE meter_number=$1 AND (status IN ('PENDING_PAYMENT','NEEDS_REVIEW') OR (status='FAILED' AND result_desc LIKE 'stk push unconfirmed%')) AND combined_payment_id IS NULL",[meter])).rowCount;
   const pendingCombined=(await client.query("SELECT 1 FROM combined_payments WHERE lease_id=$1 AND status IN ('pending','review')",[l.id])).rowCount;
   if(pendingRent||pendingWater||pendingCombined){await client.query('ROLLBACK');return res.status(429).json({ok:false,message:'A previous rent or water payment is still awaiting confirmation or review. Do not pay again until it is reconciled by the property office.'});}
   combinedId=(await client.query("INSERT INTO combined_payments(lease_id,meter_code,phone,rent_amount,water_amount,total_amount,payment_reference) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id",[l.id,meter,phone,rentAmount,waterAmount,total,paymentReference])).rows[0].id;
   rentPaymentId=(await client.query("INSERT INTO rent_payments(lease_id,rent_account_ref,payer_phone,amount,requested_amount,method,status,combined_payment_id,payment_reference) VALUES($1,$2,$3,$4,$4,'mpesa_stk','pending',$5,$6) RETURNING id",[l.id,l.rent_account_ref,phone,rentAmount,combinedId,paymentReference])).rows[0].id;
   waterTransactionId=(await client.query("INSERT INTO transactions(meter_number,phone,amount,status,combined_payment_id,payment_reference) VALUES($1,$2,$3,'PENDING_PAYMENT',$4,$5) RETURNING id",[meter,phone,waterAmount,combinedId,paymentReference])).rows[0].id;
   await client.query('UPDATE combined_payments SET rent_payment_id=$2,water_transaction_id=$3 WHERE id=$1',[combinedId,rentPaymentId,waterTransactionId]);await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  try{
   const stamp=new Date(Date.now()+10800000).toISOString().replace(/[-:T]/g,'').slice(0,14),pass=Buffer.from(String(mpesaShortcode)+process.env.MPESA_PASSKEY+stamp).toString('base64');
   const j=await darajaPost('/mpesa/stkpush/v1/processrequest',{BusinessShortCode:mpesaShortcode,Password:pass,Timestamp:stamp,TransactionType:process.env.MPESA_TXN_TYPE||'CustomerPayBillOnline',Amount:total,PartyA:phone,PartyB:process.env.MPESA_PARTYB||mpesaShortcode,PhoneNumber:phone,CallBackURL:callbackBaseUrl.replace(/\/$/,'')+'/api/mpesa/callback/'+callbackSecret,AccountReference:paymentReference,TransactionDesc:'Rent and water'});
   if(String(j.ResponseCode)!=='0'){const rejected=new Error(j.errorMessage||j.ResponseDescription||'M-Pesa rejected the request.');rejected.definite=true;throw rejected;}if(!j.CheckoutRequestID)throw new Error('Safaricom response did not include a checkout reference.');
   await pool.query('UPDATE combined_payments SET checkout_request_id=$2,merchant_request_id=$3,updated_at=now() WHERE id=$1',[combinedId,j.CheckoutRequestID,j.MerchantRequestID||null]);
   await pool.query('UPDATE rent_payments SET checkout_request_id=$2,merchant_request_id=$3,updated_at=now() WHERE id=$1',[rentPaymentId,j.CheckoutRequestID,j.MerchantRequestID||null]);
   await pool.query('UPDATE transactions SET checkout_request_id=$2,merchant_request_id=$3,updated_at=now() WHERE id=$1',[waterTransactionId,j.CheckoutRequestID,j.MerchantRequestID||null]);
   res.json({ok:true,combinedPaymentId:combinedId,paymentReference});
  }catch(e){
   console.error(new Date().toISOString(),'COMBINED_STK_PUSH_FAILED',{combinedPaymentId:combinedId,error:e.message});
   const uncertain=e.definite!==true;const reason=uncertain?'STK request outcome uncertain; the prompt may have reached the phone. Do not retry until Safaricom callback or statement verification. '+e.message:e.message;
   await pool.query("UPDATE combined_payments SET status=$2,failure_reason=$3,updated_at=now() WHERE id=$1 AND status='pending'",[combinedId,uncertain?'review':'failed',reason]);
   await pool.query("UPDATE rent_payments SET status=$2,notes=$3,updated_at=now() WHERE id=$1 AND status='pending'",[rentPaymentId,uncertain?'review':'failed',reason]);
   await pool.query("UPDATE transactions SET status=$2,result_desc=$3,last_error=$3,updated_at=now() WHERE id=$1 AND status='PENDING_PAYMENT'",[waterTransactionId,uncertain?'NEEDS_REVIEW':'FAILED',reason]);
   const latest=(await pool.query('SELECT status FROM combined_payments WHERE id=$1',[combinedId])).rows[0];
   if(latest&&latest.status==='confirmed')return res.json({ok:true,combinedPaymentId:combinedId,recovered:true});
   if(uncertain)return res.status(202).json({ok:true,combinedPaymentId:combinedId,status:'review',paymentReference,message:'We could not confirm whether Safaricom sent the prompt. Check your phone and do not start another payment. The property office can reconcile this request.'});
   res.status(502).json({ok:false,message:'Safaricom rejected the combined payment request. No payment was started. You may try again.'});
  }
 }));
 app.get('/api/me/rent/combined-payment/:id',...customer,wrap(async(req,res)=>{
  const lease=await customerLease(pool,req.user);
  const p=lease?(await pool.query(`SELECT cp.id,cp.status,cp.rent_amount,cp.water_amount,cp.total_amount,cp.mpesa_receipt,cp.payment_reference,cp.failure_reason,COALESCE(cp.paid_at,cp.created_at) created_at,rr.id receipt_id,t.status water_status,t.token,t.water_volume
    FROM combined_payments cp JOIN rent_payments rp ON rp.id=cp.rent_payment_id LEFT JOIN rent_receipts rr ON rr.payment_id=rp.id
    LEFT JOIN transactions t ON t.id=cp.water_transaction_id WHERE cp.id=$1 AND cp.lease_id=$2`,[req.params.id,lease.id])).rows[0]:null;
  if(!p)return res.status(404).json({ok:false,message:'Combined payment not found.'});res.json({ok:true,payment:p});
 }));
 app.get('/api/me/rent/payment/:id',...customer,wrap(async(req,res)=>{const lease=await customerLease(pool,req.user);const p=lease?(await pool.query('SELECT id,status,amount,mpesa_receipt,payment_reference,notes,created_at FROM rent_payments WHERE id=$1 AND lease_id=$2',[req.params.id,lease.id])).rows[0]:null;if(!p)return res.status(404).json({ok:false,message:'Rent payment not found.'});res.json({ok:true,payment:p});}));
 app.get('/api/me/rent/receipt/:id',...customer,wrap(async(req,res)=>{
  const lease=await customerLease(pool,req.user);const p=lease?(await pool.query(`SELECT p.*,r.receipt_number,r.status receipt_status,l.tenant_name,l.unit_label,l.rent_account_ref,cp.water_amount combined_water_amount,cp.meter_code combined_meter_code,m.water_account_ref,t.status water_status,t.token water_token,t.water_volume,t.hydro_recharge_no FROM rent_payments p JOIN rent_receipts r ON r.payment_id=p.id JOIN rent_leases l ON l.id=p.lease_id LEFT JOIN combined_payments cp ON cp.id=p.combined_payment_id LEFT JOIN meters m ON m.meter_code=cp.meter_code LEFT JOIN transactions t ON t.id=cp.water_transaction_id WHERE r.id=$1 AND l.id=$2`,[req.params.id,lease.id])).rows[0]:null;if(!p)return res.status(404).send('Receipt not found');
  const allocations=(await pool.query('SELECT c.period_start,c.period_end,a.amount FROM rent_allocations a JOIN rent_charges c ON c.id=a.charge_id WHERE a.payment_id=$1 AND a.reversed_at IS NULL ORDER BY c.period_start',[p.id])).rows;
  const allocated=allocations.reduce((n,a)=>n+Number(a.amount),0);
  const due=(await pool.query("SELECT GREATEST(0,COALESCE(sum(c.amount-COALESCE(a.paid,0)),0))::int balance FROM rent_charges c LEFT JOIN (SELECT charge_id,sum(amount) paid FROM rent_allocations WHERE reversed_at IS NULL GROUP BY charge_id) a ON a.charge_id=c.id WHERE c.lease_id=$1 AND c.voided_at IS NULL",[p.lease_id])).rows[0].balance;
  const combined=Number(p.combined_water_amount||0)>0;const pdf=makeReceiptPdf([combined?'COMBINED RENT & WATER PAYMENT RECEIPT':'RENT PAYMENT RECEIPT','Receipt: '+p.receipt_number,'Tenant: '+p.tenant_name,'Unit: '+p.unit_label,'Rent account: '+p.rent_account_ref,...(combined?['Water account: '+(p.water_account_ref||'—'),'Hydro meter: '+(p.combined_meter_code||'—')]:[]),'Rent amount received: KSh '+Number(p.amount).toLocaleString('en-KE'),...(combined?['Water amount received: KSh '+Number(p.combined_water_amount).toLocaleString('en-KE'),'Water token status: '+(p.water_status||'pending'),...(p.water_token?['STS token: '+p.water_token]:[]),...(p.water_volume!=null?['Water volume: '+Number(p.water_volume).toFixed(2)+' m³']:[]),...(p.hydro_recharge_no?['Hydro recharge reference: '+p.hydro_recharge_no]:[])]:[]),'Amount received: KSh '+Number(p.amount+(p.combined_water_amount||0)).toLocaleString('en-KE'),'M-Pesa receipt: '+(p.mpesa_receipt||'Recorded'),'Payment date: '+new Date(p.transaction_time||p.created_at).toLocaleString('en-KE',{timeZone:'Africa/Nairobi'}),'Rent allocation: KSh '+allocated.toLocaleString('en-KE'),'Rent balance: KSh '+Number(due).toLocaleString('en-KE'),'Status: '+(p.status==='reversed'||p.receipt_status==='reversed'?'REVERSED':'M-Pesa payment confirmed')]);
  res.setHeader('Content-Type','application/pdf');
  res.setHeader('Content-Disposition','attachment; filename="'+p.receipt_number+'.pdf"');
  res.send(pdf);
 }));
 app.get(admin+'/water-transactions/:id/receipt',wrap(async(req,res)=>{
  const t=(await pool.query(`SELECT t.*,m.tenant_name,m.flat,m.water_account_ref,cp.rent_payment_id,rr.id combined_receipt_id
   FROM transactions t JOIN meters m ON m.meter_code=t.meter_number LEFT JOIN combined_payments cp ON cp.id=t.combined_payment_id
   LEFT JOIN rent_receipts rr ON rr.payment_id=cp.rent_payment_id WHERE t.id=$1`,[req.params.id])).rows[0];
  if(!t||t.status!=='TOKEN_ISSUED')return res.status(404).send('Verified water payment receipt not found');
  if(t.combined_receipt_id)return res.redirect(302,'/api/admin/rent/receipts/'+encodeURIComponent(t.combined_receipt_id)+'/pdf');
  const pdf=makeReceiptPdf(['WATER PAYMENT RECEIPT','Receipt / M-Pesa code: '+(t.mpesa_receipt||'Recorded'),'Tenant: '+(t.tenant_name||'Customer'),'Unit: '+(t.flat||'—'),'Water account: '+(t.water_account_ref||'—'),'Meter: '+t.meter_number,'Amount received: KSh '+Number(t.amount).toLocaleString('en-KE'),'Water issued: '+(t.water_volume==null?'Verified in Hydro':Number(t.water_volume).toFixed(2)+' m3'),'Hydro recharge reference: '+(t.hydro_recharge_no||'—'),'STS token: '+(t.token||'—'),'Payment date: '+new Date(t.paid_at||t.created_at).toLocaleString('en-KE',{timeZone:'Africa/Nairobi'}),'Status: M-Pesa confirmed; Hydro recharge verified']);
  res.setHeader('Content-Type','application/pdf');res.setHeader('Content-Disposition','inline; filename="Mauriskade-Water-Receipt-'+t.id+'.pdf"');res.send(pdf);
 }));
 app.post(admin+'/combined-payments/:id/reconcile',wrap(async(req,res)=>{
  const id=String(req.params.id||''),decision=String(req.body&&req.body.decision||''),note=String(req.body&&req.body.verificationNote||'').trim();
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))return res.status(400).json({ok:false,message:'Invalid combined payment reference.'});
  if(!['confirmed','failed'].includes(decision))return res.status(400).json({ok:false,message:'Choose confirmed or failed after checking the Safaricom statement.'});
  if(note.length<10||note.length>500)return res.status(400).json({ok:false,message:'Enter a verification note of 10–500 characters describing the Safaricom statement check.'});
  const client=await pool.connect();let cp,rentId,waterId,receipt=null,amount=null;
  try{
   await client.query('BEGIN');
   cp=(await client.query('SELECT * FROM combined_payments WHERE id=$1 FOR UPDATE',[id])).rows[0];
   if(!cp||cp.status!=='review'){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'Only a combined payment awaiting review can be reconciled.'});}
   rentId=cp.rent_payment_id;waterId=cp.water_transaction_id;amount=Number(req.body&&req.body.verifiedAmount);
   if(!rentId||!waterId){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'The combined payment is missing one of its linked service ledger records. Escalate it for database review.'});}
   const rentRow=(await client.query('SELECT id,combined_payment_id FROM rent_payments WHERE id=$1 FOR UPDATE',[rentId])).rows[0];
   const waterRow=(await client.query('SELECT id,combined_payment_id FROM transactions WHERE id=$1 FOR UPDATE',[waterId])).rows[0];
   if(!rentRow||!waterRow||rentRow.combined_payment_id!==id||waterRow.combined_payment_id!==id){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'The rent and water ledger links do not match this combined payment. Escalate it for database review.'});}
   if(decision==='confirmed'){
    receipt=String(req.body&&req.body.mpesaReceipt||'').trim().toUpperCase();
    if(!/^[A-Z0-9]{8,20}$/.test(receipt)||!Number.isSafeInteger(amount)||amount!==Number(cp.total_amount)){await client.query('ROLLBACK');return res.status(400).json({ok:false,message:'For confirmation, enter the exact Safaricom receipt and verify that the statement amount equals the full combined total.'});}
    const collision=(await client.query('SELECT 1 FROM combined_payments WHERE mpesa_receipt=$1 AND id<>$2 UNION ALL SELECT 1 FROM rent_payments WHERE mpesa_receipt=$1 AND id<>$3 UNION ALL SELECT 1 FROM transactions WHERE mpesa_receipt=$1 AND id<>$4 LIMIT 1',[receipt,id,rentId,waterId])).rowCount;
    if(collision){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'That M-Pesa receipt is already recorded against another payment.'});}
    const auditPayload=JSON.stringify({source:'admin_verified_safaricom_statement',verificationNote:note,verifiedBy:adminActor(req).id,verifiedAmount:amount});
    await client.query("UPDATE combined_payments SET status='confirmed',mpesa_receipt=$2,paid_at=now(),failure_reason=NULL,raw_payload=$3::jsonb,updated_at=now() WHERE id=$1",[id,receipt,auditPayload]);
    await client.query("UPDATE rent_payments SET status='confirmed',transaction_time=now(),mpesa_receipt=$2,notes='Manually reconciled against Safaricom statement.',raw_payload=$3::jsonb,updated_at=now() WHERE id=$1",[rentId,receipt,auditPayload]);
    await client.query("UPDATE transactions SET status='PAID',paid_at=now(),mpesa_receipt=$2,result_desc=NULL,last_error=NULL,updated_at=now() WHERE id=$1",[waterId,receipt]);
   }else{
    if(!Number.isSafeInteger(amount)||amount!==0){await client.query('ROLLBACK');return res.status(400).json({ok:false,message:'Only close this combined payment as failed when the statement confirms that no money was received. Partial payments require separate finance reconciliation.'});}
    const reason='Manually verified as not paid against Safaricom statement: '+note;
    await client.query("UPDATE combined_payments SET status='failed',failure_reason=$2,updated_at=now() WHERE id=$1",[id,reason]);
    await client.query("UPDATE rent_payments SET status='failed',notes=$2,updated_at=now() WHERE id=$1 AND status IN ('pending','review')",[rentId,reason]);
    await client.query("UPDATE transactions SET status='FAILED',result_desc=$2,last_error=$2,updated_at=now() WHERE id=$1 AND status IN ('PENDING_PAYMENT','NEEDS_REVIEW')",[waterId,reason]);
   }
   await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  if(decision==='confirmed'){
   await generateCharges(pool,cp.lease_id);await allocateRentPayment(pool,rentId);await createReceipt(pool,rentId);
   if(typeof issueWaterToken==='function')await issueWaterToken(waterId,true);
  }
  await recordAdminAction(pool,req,'COMBINED_PAYMENT_MANUALLY_RECONCILED',cp.meter_code,{combinedPaymentId:id,decision,receipt,verifiedAmount:amount,verificationNote:note});
  res.json({ok:true,status:decision,message:decision==='confirmed'?'Combined payment verified. Rent allocation and shared receipt were processed; Hydro verification is underway.':'Combined payment closed as not paid. A new payment can be started.'});
 }));
 app.get(admin+'/combined-payments',wrap(async(_req,res)=>{
  const items=(await pool.query(`SELECT cp.id,cp.rent_payment_id,cp.water_transaction_id,COALESCE(cp.paid_at,cp.created_at) created_at,cp.status,rp.status rent_status,cp.rent_amount,cp.water_amount,cp.total_amount,cp.mpesa_receipt,cp.failure_reason,l.tenant_name,l.unit_label,l.rent_account_ref,cp.meter_code,t.status water_status,t.token,rr.receipt_number FROM combined_payments cp JOIN rent_leases l ON l.id=cp.lease_id LEFT JOIN rent_payments rp ON rp.id=cp.rent_payment_id LEFT JOIN transactions t ON t.id=cp.water_transaction_id LEFT JOIN rent_receipts rr ON rr.payment_id=cp.rent_payment_id ORDER BY cp.created_at DESC LIMIT 300`)).rows;
  res.json({ok:true,items});
 }));
 app.get(admin+'/receipts',wrap(async(_req,res)=>{
  const items=(await pool.query(`SELECT r.id receipt_id,r.receipt_number,r.issued_at,r.status receipt_status,p.id payment_id,p.amount,p.method,p.status payment_status,p.mpesa_receipt,p.external_reference,p.transaction_time,p.created_at,l.tenant_name,l.unit_label,l.rent_account_ref,cp.water_amount combined_water_amount,cp.status combined_status FROM rent_receipts r JOIN rent_payments p ON p.id=r.payment_id LEFT JOIN rent_leases l ON l.id=p.lease_id LEFT JOIN combined_payments cp ON cp.id=p.combined_payment_id ORDER BY r.issued_at DESC LIMIT 500`)).rows;
  res.json({ok:true,items});
 }));
 app.get(admin+'/receipts/:id/pdf',wrap(async(req,res)=>{
  const p=(await pool.query(`SELECT p.*,r.id receipt_id,r.receipt_number,r.status receipt_status,l.tenant_name,l.unit_label,l.rent_account_ref,cp.water_amount combined_water_amount,cp.meter_code combined_meter_code,m.water_account_ref,t.status water_status,t.token water_token,t.water_volume,t.hydro_recharge_no FROM rent_receipts r JOIN rent_payments p ON p.id=r.payment_id LEFT JOIN rent_leases l ON l.id=p.lease_id LEFT JOIN combined_payments cp ON cp.id=p.combined_payment_id LEFT JOIN meters m ON m.meter_code=cp.meter_code LEFT JOIN transactions t ON t.id=cp.water_transaction_id WHERE r.id=$1`,[req.params.id])).rows[0];
  if(!p)return res.status(404).send('Payment receipt not found');
  const allocations=(await pool.query('SELECT c.period_start,c.period_end,a.amount FROM rent_allocations a JOIN rent_charges c ON c.id=a.charge_id WHERE a.payment_id=$1 AND a.reversed_at IS NULL ORDER BY c.period_start',[p.id])).rows;
  const allocated=allocations.reduce((n,a)=>n+Number(a.amount),0);
  const due=(await pool.query("SELECT GREATEST(0,COALESCE(sum(c.amount-COALESCE(a.paid,0)),0))::int balance FROM rent_charges c LEFT JOIN (SELECT charge_id,sum(amount) paid FROM rent_allocations WHERE reversed_at IS NULL GROUP BY charge_id) a ON a.charge_id=c.id WHERE c.lease_id=$1 AND c.voided_at IS NULL",[p.lease_id])).rows[0].balance;
  const combined=Number(p.combined_water_amount||0)>0;const pdf=makeReceiptPdf([combined?'COMBINED RENT & WATER PAYMENT RECEIPT':'RENT PAYMENT RECEIPT','Receipt: '+p.receipt_number,'Tenant: '+p.tenant_name,'Unit: '+p.unit_label,'Rent account: '+p.rent_account_ref,...(combined?['Water account: '+(p.water_account_ref||'—'),'Hydro meter: '+(p.combined_meter_code||'—')]:[]),'Rent amount received: KSh '+Number(p.amount).toLocaleString('en-KE'),...(combined?['Water amount received: KSh '+Number(p.combined_water_amount).toLocaleString('en-KE'),'Water token status: '+(p.water_status||'pending'),...(p.water_token?['STS token: '+p.water_token]:[]),...(p.water_volume!=null?['Water volume: '+Number(p.water_volume).toFixed(2)+' m³']:[]),...(p.hydro_recharge_no?['Hydro recharge reference: '+p.hydro_recharge_no]:[])]:[]),'Amount received: KSh '+Number(p.amount+(p.combined_water_amount||0)).toLocaleString('en-KE'),'M-Pesa receipt: '+(p.mpesa_receipt||'Recorded'),'Payment date: '+new Date(p.transaction_time||p.created_at).toLocaleString('en-KE',{timeZone:'Africa/Nairobi'}),'Rent allocation: KSh '+allocated.toLocaleString('en-KE'),'Rent balance: KSh '+Number(due).toLocaleString('en-KE'),'Status: '+(p.status==='reversed'||p.receipt_status==='reversed'?'REVERSED':'M-Pesa payment confirmed')]);
  if(p.status==='reversed'||p.receipt_status==='reversed')res.setHeader('X-Receipt-Status','REVERSED');
  res.setHeader('Content-Type','application/pdf');res.setHeader('Content-Disposition','inline; filename="'+p.receipt_number+'.pdf"');res.send(pdf);
 }));

 app.get(admin+'/leases/:id/national-id',wrap(async(req,res)=>{
  if(req.adminActor?.role!=='owner')return res.status(403).json({ok:false,message:'Only an owner account may reveal a National ID.'});
  const row=(await pool.query('SELECT id,meter_code,national_id_ciphertext FROM rent_leases WHERE id=$1',[req.params.id])).rows[0];
  if(!row)return res.status(404).json({ok:false,message:'Tenancy not found.'});
  if(!row.national_id_ciphertext)return res.status(404).json({ok:false,message:'No National ID is stored for this tenancy.'});
  const value=decryptNationalId(row.national_id_ciphertext);
  await recordAdminAction(pool,req,'PERSONAL_DATA_NATIONAL_ID_REVEALED',row.meter_code,{leaseId:row.id,field:'national_id',purpose:'Owner identity verification'});
  res.setHeader('Cache-Control','no-store');res.json({ok:true,nationalId:value});
 }));

 app.get(admin+'/leases/:id/records',wrap(async(req,res)=>{
  const role=req.adminActor?.role||'owner';
  const l=(await pool.query("SELECT l.*,COALESCE(l.tenant_phone,m.phone) AS phone FROM rent_leases l LEFT JOIN meters m ON m.meter_code=l.meter_code WHERE l.id=$1",[req.params.id])).rows[0];
  if(!l)return res.status(404).json({ok:false,message:'Tenancy not found.'});
  await recordAdminAction(pool,req,'PERSONAL_DATA_VIEWED',l.meter_code,{leaseId:l.id,fields:['tenant_name','tenant_phone','tenant_email','unit_label','rent_account_ref'],purpose:'Tenancy records view'});
  delete l.national_id_number;delete l.national_id_ciphertext;
  if(role==='caretaker'){
   const allowed=(await pool.query("SELECT 1 FROM property_units WHERE id=$1 AND property_id=ANY($2::uuid[]) UNION ALL SELECT 1 FROM property_units WHERE meter_code=$3 AND property_id=ANY($2::uuid[]) LIMIT 1",[l.property_unit_id,req.adminActor.assignedPropertyIds||[],l.meter_code])).rowCount;
   if(!allowed)return res.status(403).json({ok:false,message:'This tenancy is outside your assigned properties.'});
  }
  const [charges,payments,water,agreements,deposits]=await Promise.all([
   pool.query("SELECT c.id,c.period_start,c.period_end,c.due_date,c.amount,c.voided_at,COALESCE(SUM(a.amount) FILTER (WHERE a.reversed_at IS NULL),0)::int paid,(c.amount-COALESCE(SUM(a.amount) FILTER (WHERE a.reversed_at IS NULL),0))::int balance FROM rent_charges c LEFT JOIN rent_allocations a ON a.charge_id=c.id WHERE c.lease_id=$1 GROUP BY c.id ORDER BY c.due_date DESC,c.created_at DESC",[l.id]),
   pool.query("SELECT p.id,p.amount,p.method,p.status,p.mpesa_receipt,p.external_reference,p.payment_reference,p.paper_receipt_number,p.transaction_time,p.created_at,p.verification_note,p.reversal_note,r.receipt_number FROM rent_payments p LEFT JOIN rent_receipts r ON r.payment_id=p.id WHERE p.lease_id=$1 ORDER BY COALESCE(p.transaction_time,p.created_at) DESC",[l.id]),
   l.meter_code?pool.query("SELECT id,amount,status,mpesa_receipt,hydro_recharge_no,token,water_volume,paid_at,created_at FROM transactions WHERE meter_number=$1 ORDER BY COALESCE(paid_at,created_at) DESC LIMIT 500",[l.meter_code]):Promise.resolve({rows:[]}),
   pool.query("SELECT "+agreementMeta+" FROM tenancy_agreements WHERE lease_id=$1 ORDER BY version DESC",[l.id]),
   pool.query("SELECT COALESCE(SUM(CASE WHEN kind IN ('received','transfer_in') THEN amount WHEN kind IN ('deduction','refund','transfer_out') THEN -amount ELSE 0 END),0)::int balance FROM rent_deposit_transactions WHERE lease_id=$1",[l.id])
  ]);
  const rentCharged=charges.rows.filter(x=>!x.voided_at).reduce((n,x)=>n+Number(x.amount||0),0);
  const rentCollected=payments.rows.filter(x=>['confirmed','allocated'].includes(x.status)).reduce((n,x)=>n+Number(x.amount||0),0);
  res.json({ok:true,lease:l,charges:charges.rows,payments:payments.rows,water:water.rows,agreements:agreements.rows,summary:{rent_charged:rentCharged,rent_collected:rentCollected,rent_outstanding:Math.max(0,rentCharged-rentCollected),deposit_balance:Number(deposits.rows[0]?.balance||0)}});
 }));

 app.get(admin+'/leases',wrap(async(req,res)=>{
  const role=req.adminActor?.role||'owner';let sql,params=[];
  if(role==='caretaker'){sql=`SELECT l.id,l.meter_code,l.tenant_name,l.unit_label,l.start_date,l.end_date,l.status FROM rent_leases l LEFT JOIN property_units u ON u.id=l.property_unit_id OR (l.property_unit_id IS NULL AND u.meter_code=l.meter_code) WHERE u.property_id=ANY($1::uuid[]) ORDER BY l.created_at DESC`;params=[req.adminActor.assignedPropertyIds||[]];}
  else if(role==='finance')sql=`SELECT l.id,l.tenant_name,l.unit_label,l.rent_account_ref,l.rent_amount,l.billing_frequency,l.start_date,l.end_date,l.due_day,l.status FROM rent_leases l ORDER BY l.created_at DESC`;
  else sql='SELECT l.*,COALESCE(l.tenant_phone,m.phone) AS phone FROM rent_leases l LEFT JOIN meters m ON m.meter_code=l.meter_code ORDER BY l.created_at DESC';
  const items=(await pool.query(sql,params)).rows.map(x=>{const row={...x};if(row.national_id_ciphertext){try{row.national_id_masked=maskNationalId(decryptNationalId(row.national_id_ciphertext));}catch{row.national_id_masked='Encrypted';}delete row.national_id_ciphertext;}delete row.national_id_number;return row;});await recordAdminAction(pool,req,'PERSONAL_DATA_TENANCY_LIST_VIEWED',null,{count:items.length,role});res.json({ok:true,items});
 }));
 app.post(admin+'/leases',wrap(async(req,res)=>{
  const b=req.body||{},requestedMeter=String(b.meterCode||'').trim()||null,propertyUnitId=String(b.propertyUnitId||'').trim()||null,tenant=String(b.tenantName||'').trim(),tenantIdNumber=String(b.tenantIdNumber||'').trim(),unit=String(b.unitLabel||'').trim(),ref=String(b.rentAccountRef||'').trim().toUpperCase(),amount=Number(b.rentAmount),freq=String(b.billingFrequency||'monthly'),start=String(b.startDate||'').slice(0,10),end=b.endDate?String(b.endDate).slice(0,10):null,day=Number(b.dueDay||1),deposit=Number(b.securityDeposit||0),email=String(b.tenantEmail||'').trim().toLowerCase(),phoneInput=String(b.tenantPhone||'').trim();let meter=requestedMeter;
  if(!propertyUnitId&&!meter)return res.status(400).json({ok:false,message:'Select a registered property unit or Hydro meter.'});
  if(!tenant)return res.status(400).json({ok:false,message:'Enter the tenant full name.'});
  if(!/^[0-9]{6,12}$/.test(tenantIdNumber))return res.status(400).json({ok:false,message:'Enter a valid national ID number (6 to 12 digits).'});
  if(!unit)return res.status(400).json({ok:false,message:'Enter the unit or flat number.'});
  if(!validRentReference(ref))return res.status(400).json({ok:false,message:'Use a rent reference in the format RENT-ROOM1 (hyphen, no spaces).'});
  if(!Number.isSafeInteger(amount)||amount<1)return res.status(400).json({ok:false,message:'Enter the rent as a whole amount greater than KSh 0.'});
  if(!FREQUENCIES[freq])return res.status(400).json({ok:false,message:'Select a valid billing frequency.'});
  if(!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(start)||!validDate(start))return res.status(400).json({ok:false,message:'Enter a valid tenancy start date.'});
  if(end&&(!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(end)||!validDate(end)||end<start))return res.status(400).json({ok:false,message:'Tenancy end date must be valid and cannot be before the start date.'});
  if(!Number.isInteger(day)||day<1||day>28)return res.status(400).json({ok:false,message:'Rent due day must be between 1 and 28.'});
  if(!Number.isSafeInteger(deposit)||deposit<0||deposit>10000000)return res.status(400).json({ok:false,message:'Enter a valid security deposit (KSh 0 to 10,000,000).'});
  if(!phoneInput)return res.status(400).json({ok:false,message:'Enter the tenant mobile number for SMS reminders.'});
  let phone=null;try{phone=normalizeKenyanMobile(phoneInput);}catch{return res.status(400).json({ok:false,message:'Enter a valid Kenyan tenant mobile number for SMS reminders.'});}
  if(email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return res.status(400).json({ok:false,message:'Enter a valid tenant email address.'});
  const client=await pool.connect();let l,previousLoginDisabled=false,temporaryCredentials=null,unitId=propertyUnitId;
  try{await client.query('BEGIN');
   const policy=(await client.query("SELECT notice_period_months,renewal_term_months,deposit_refund_days,deposit_policy_text,renewal_policy_text,terms_approved_at FROM rent_settings WHERE singleton=true")).rows[0]||{};
   const termsParts=[];if(String(b.terms||'').trim())termsParts.push(String(b.terms).trim());
   if(policy.terms_approved_at){termsParts.push('OWNER-APPROVED TENANCY POLICY SNAPSHOT');termsParts.push('Tenant notice period: '+policy.notice_period_months+' calendar month(s).');termsParts.push('Default renewal term: '+policy.renewal_term_months+' month(s).');termsParts.push('Target deposit refund period: '+policy.deposit_refund_days+' day(s).');if(policy.deposit_policy_text)termsParts.push('Deposit policy: '+policy.deposit_policy_text);if(policy.renewal_policy_text)termsParts.push('Renewal policy: '+policy.renewal_policy_text);}
   const termsSnapshot=termsParts.join('\\n\\n');
   await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',['rent-unit:'+(propertyUnitId||meter)]);await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',['rent-ref:'+ref]);
   if(meter&&!(await client.query('SELECT 1 FROM meters WHERE meter_code=$1',[meter])).rowCount){await client.query('ROLLBACK');return res.status(404).json({ok:false,message:'Select a registered meter.'});}
   if(unitId){const u=(await client.query('SELECT * FROM property_units WHERE id=$1 FOR UPDATE',[unitId])).rows[0];if(!u){await client.query('ROLLBACK');return res.status(404).json({ok:false,message:'Select a registered property unit.'});}if(u.status==='unavailable'){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'This unit is marked unavailable and cannot receive a new tenancy.'});}if(meter&&u.meter_code&&u.meter_code!==meter){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'The selected property unit is linked to a different Hydro meter.'});}if(!meter&&u.meter_code)meter=u.meter_code;if(meter&&!u.meter_code)await client.query('UPDATE property_units SET meter_code=$2,updated_at=now() WHERE id=$1',[unitId,meter]);}
   else if(meter)unitId=(await client.query('SELECT id FROM property_units WHERE meter_code=$1',[meter])).rows[0]?.id||null;
   if(meter&&!unitId&&(await client.query("SELECT 1 FROM property_units WHERE meter_code=$1 AND status='unavailable'",[meter])).rowCount){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'This unit is marked unavailable and cannot receive a new tenancy.'});}
   if(meter){await client.query("UPDATE rent_leases SET status='ended',updated_at=now() WHERE meter_code=$1 AND status='active' AND end_date<$2::date",[meter,todayNairobi()]);if((await client.query("SELECT 1 FROM rent_leases WHERE meter_code=$1 AND status='active' AND (end_date IS NULL OR end_date>=$2::date)",[meter,todayNairobi()])).rowCount){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'This unit already has an active tenancy. End the old tenancy before creating another.'});}}
   if(unitId){await client.query("UPDATE rent_leases SET status='ended',updated_at=now() WHERE property_unit_id=$1 AND status='active' AND end_date<$2::date",[unitId,todayNairobi()]);if((await client.query("SELECT 1 FROM rent_leases WHERE property_unit_id=$1 AND status='active' AND (end_date IS NULL OR end_date>=$2::date)",[unitId,todayNairobi()])).rowCount){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'This property unit already has an active tenancy. End or transfer the current tenancy first.'});}}
   if((await client.query('SELECT 1 FROM rent_leases WHERE rent_account_ref=$1',[ref])).rowCount){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'Rent account reference has already been used by a current or former tenancy. Use a new reference.'});}
   if(meter)await client.query('UPDATE meters SET rent_account_ref=$2,tenant_name=$3,flat=$4,tenant_email=$5 WHERE meter_code=$1',[meter,ref,tenant,unit,email||null]);
   l=(await client.query(`INSERT INTO rent_leases(meter_code,tenant_name,national_id_ciphertext,unit_label,rent_account_ref,rent_amount,billing_frequency,start_date,end_date,due_day,agreement_terms,security_deposit,tenant_email,tenant_phone,property_unit_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,[meter,tenant,encryptNationalId(tenantIdNumber),unit,ref,amount,freq,start,end,day,termsSnapshot,deposit,email||null,phone,unitId])).rows[0];
   if(meter){
    const collision=(await client.query('SELECT id FROM users WHERE username=$1 AND meter_code IS DISTINCT FROM $2',[ref,meter])).rows[0];
    if(collision){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'That rent reference is already assigned to another customer login. Use a unique reference.'});}
    const existing=(await client.query('SELECT id FROM users WHERE meter_code=$1 FOR UPDATE',[meter])).rows[0];
    const password=tenantPassword();
    if(existing){
     await client.query('DELETE FROM sessions WHERE user_id=$1',[existing.id]);
     await client.query('UPDATE users SET rent_lease_id=$2,username=$3,password_hash=$4,must_change=true,disabled=false,failed_attempts=0,locked_until=NULL WHERE id=$1',[existing.id,l.id,ref,tenantPasswordHash(password)]);
     previousLoginDisabled=true;
    }else{
     await client.query('INSERT INTO users(meter_code,rent_lease_id,username,password_hash,must_change,disabled) VALUES($1,$2,$3,$4,true,false)',[meter,l.id,ref,tenantPasswordHash(password)]);
    }
    temporaryCredentials={username:ref,password};
   }else{
    if((await client.query('SELECT 1 FROM users WHERE username=$1',[ref])).rowCount){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'That rent account reference is already used as a customer login username.'});}
    const password=tenantPassword();
    await client.query('INSERT INTO users(meter_code,rent_lease_id,username,password_hash,must_change,disabled) VALUES(NULL,$1,$2,$3,true,false)',[l.id,ref,tenantPasswordHash(password)]);
    temporaryCredentials={username:ref,password};
   }
   await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  await generateCharges(pool,l.id);await recordAdminAction(pool,req,'RENT_LEASE_CREATED',meter,{leaseId:l.id,tenant,unit,amount,frequency:freq,accountRef:ref,propertyUnitId:unitId,meterLinked:!!meter,customerLoginProvisioned:!!temporaryCredentials});const safeLease={...l,national_id_masked:maskNationalId(tenantIdNumber)};delete safeLease.national_id_ciphertext;delete safeLease.national_id_number;res.json({ok:true,lease:safeLease,previousLoginDisabled,temporaryCredentials});
 }));
 app.patch(admin+'/leases/:id',wrap(async(req,res)=>{
  const b=req.body||{},amount=Number(b.rentAmount),freq=String(b.billingFrequency||''),day=Number(b.dueDay||1),status=String(b.status||'active'),end=b.endDate?String(b.endDate).slice(0,10):null;
  const tenant=String(b.tenantName||'').trim(),unit=String(b.unitLabel||'').trim(),ref=String(b.rentAccountRef||'').trim().toUpperCase();
  const deposit=Number(b.securityDeposit??0),email=String(b.tenantEmail||'').trim().toLowerCase(),phoneInput=String(b.tenantPhone||'').trim(),noticeDate=b.noticeDate?String(b.noticeDate):null,requestedNoticeEnd=b.noticeEndDate?String(b.noticeEndDate):null;
  let phone=null;try{if(phoneInput)phone=normalizeKenyanMobile(phoneInput);}catch{return res.status(400).json({ok:false,message:'Enter a valid Kenyan tenant mobile number for SMS reminders.'});}
  if(!tenant||tenant.length>100||!unit||unit.length>60||!validRentReference(ref)||!Number.isSafeInteger(deposit)||deposit<0||deposit>10000000||(email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))||(noticeDate&&!validDate(noticeDate))||(requestedNoticeEnd&&!validDate(requestedNoticeEnd))||!Number.isSafeInteger(amount)||amount<1||!FREQUENCIES[freq]||day<1||day>28||!['active','ended','suspended'].includes(status)||(end&&!validDate(end)))return res.status(400).json({ok:false,message:'Enter valid tenant, room, rent account, rent amount, frequency, due day and tenancy status.'});
  if(status==='ended'&&!end)return res.status(400).json({ok:false,message:'Enter the actual tenancy end date before ending this tenancy.'});
  if(status==='ended'&&end>todayNairobi())return res.status(400).json({ok:false,message:'A tenancy with a future move-out date must remain active until that date.'});
  const client=await pool.connect();let loginDisabled=false;
  try{await client.query('BEGIN');
   const old=(await client.query('SELECT * FROM rent_leases WHERE id=$1 FOR UPDATE',[req.params.id])).rows[0];if(!old){await client.query('ROLLBACK');return res.status(404).json({ok:false,message:'Tenancy not found.'});}
   // A rent-only login is keyed by the tenancy rent reference. Editing the tenant or reference in place would leave the former tenant's login/session active or the username stale. Require a transfer/new tenancy so credentials are rotated and old sessions are revoked.
   if(!old.meter_code&&(tenant!==old.tenant_name||ref!==old.rent_account_ref)){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'For a rent-only tenancy, changing the tenant or rent account reference requires a new tenancy/transfer so the previous login is revoked and fresh credentials are issued.'});}
   const noticePolicy=(await client.query('SELECT notice_period_months FROM rent_settings WHERE singleton=true')).rows[0]||{notice_period_months:1};
   const minimumNoticeEnd=noticeDate?iso(addMonths(noticeDate,Number(noticePolicy.notice_period_months)||1)):null;
   const noticeEndDate=noticeDate?(requestedNoticeEnd||minimumNoticeEnd):null;
   if(noticeDate&&noticeEndDate<minimumNoticeEnd){await client.query('ROLLBACK');return res.status(400).json({ok:false,message:'The tenant must give at least one calendar month of notice. Choose a move-out date on or after '+minimumNoticeEnd+'.'});}
   if(noticeDate&&noticeDate<dateOnly(old.start_date)){await client.query('ROLLBACK');return res.status(400).json({ok:false,message:'Notice date cannot be before the tenancy start date.'});}
   if(end&&end<dateOnly(old.start_date)){await client.query('ROLLBACK');return res.status(400).json({ok:false,message:'Tenancy end date cannot be before its start date.'});}
   if(status==='ended'||(end&&end<todayNairobi())){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'Use the final move-out settlement workflow to end a tenancy, calculate prorated rent and settle deposits/credits.'});}
   if((old.status==='ended'||(old.end_date&&old.end_date<todayNairobi()))&&(tenant!==old.tenant_name||unit!==old.unit_label||ref!==old.rent_account_ref)){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'This tenancy is closed. Its tenant and room history are locked; create a new tenancy for the incoming occupant.'});}
   await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',['rent-ref:'+ref]);
   if(ref!==old.rent_account_ref&&(await client.query("SELECT 1 FROM rent_leases WHERE rent_account_ref=$1 AND id<>$2",[ref,old.id])).rowCount){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'That rent account reference is already assigned to another active tenancy.'});}
   if(status==='active'&&old.meter_code&&(await client.query("SELECT 1 FROM rent_leases WHERE meter_code=$2 AND status='active' AND id<>$1 LIMIT 1",[old.id,old.meter_code])).rowCount){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'This Hydro meter already has another active tenancy. End or transfer it before activating this tenancy.'});}
   if(status==='active'&&old.property_unit_id&&(await client.query("SELECT 1 FROM rent_leases WHERE property_unit_id=$2 AND status='active' AND id<>$1 LIMIT 1",[old.id,old.property_unit_id])).rowCount){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'This property unit already has another active tenancy. End or transfer it before activating this tenancy.'});}
   const changed=old.billing_frequency!==freq;
   await client.query('UPDATE rent_leases SET tenant_name=$2,unit_label=$3,rent_account_ref=$4,rent_amount=$5,billing_frequency=$6,due_day=$7,status=$8,end_date=$9,security_deposit=$10,tenant_email=$11,tenant_phone=$12,notice_date=$13,notice_end_date=$14,updated_at=now() WHERE id=$1',[old.id,tenant,unit,ref,amount,freq,day,status,end,deposit,email||null,phone,noticeDate,noticeEndDate]);
   if(status==='active')await client.query('UPDATE meters SET tenant_name=$2,flat=$3,rent_account_ref=$4,tenant_email=$5 WHERE meter_code=$1',[old.meter_code,tenant,unit,ref,email||null]);
   if(tenant.toLowerCase()!==String(old.tenant_name).toLowerCase()){
    const revoked=(await client.query('UPDATE users SET disabled=true WHERE meter_code=$1 RETURNING id',[old.meter_code])).rows;
    if(revoked.length){loginDisabled=true;await client.query('DELETE FROM sessions WHERE user_id=ANY($1::uuid[])',[revoked.map(x=>x.id)]);await client.query("INSERT INTO admin_actions(action,meter_number,detail,status,actor_id,actor_name,actor_role,actor_username,actor_source,entity_type,entity_id) VALUES('RENT_TENANT_IDENTITY_CHANGED_LOGIN_DISABLED',$1,$2,'DONE',$3,$4,$5,$6,$7,'tenancy',$8)",[old.meter_code,JSON.stringify({leaseId:old.id,previousTenant:old.tenant_name,newTenant:tenant}),adminActor(req).id,adminActor(req).displayName,adminActor(req).role,adminActor(req).username||null,adminActor(req).source||'legacy_key',String(old.id)]);}
   }
   if(changed){if((await client.query('SELECT 1 FROM rent_charges c JOIN rent_allocations a ON a.charge_id=c.id AND a.reversed_at IS NULL WHERE c.lease_id=$1 AND c.period_start >= $2 AND c.voided_at IS NULL LIMIT 1',[old.id,todayNairobi()])).rowCount){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'Future rent charges are already allocated. Schedule a future rent/billing change instead of rewriting prepayments.'});}await client.query("UPDATE rent_charges SET voided_at=now(),void_reason='Billing frequency changed; future schedule regenerated' WHERE lease_id=$1 AND voided_at IS NULL AND period_start >= $2",[old.id,todayNairobi()]);}
   else await client.query("UPDATE rent_charges c SET amount=$2,due_date=(date_trunc('month',c.period_start)::date + (LEAST($3,extract(day from (date_trunc('month',c.period_start)+interval '1 month - 1 day'))::int)-1)) WHERE c.lease_id=$1 AND c.period_start >= $4 AND NOT EXISTS(SELECT 1 FROM rent_allocations a WHERE a.charge_id=c.id AND a.reversed_at IS NULL)",[old.id,amount,day,todayNairobi()]);
   if(end){
    if((await client.query('SELECT 1 FROM rent_charges c JOIN rent_allocations a ON a.charge_id=c.id AND a.reversed_at IS NULL WHERE c.lease_id=$1 AND c.voided_at IS NULL AND c.period_start<=$2::date AND c.period_end>$2::date LIMIT 1',[old.id,end])).rowCount){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'The final billing period has allocated payments. Use the final settlement workflow to prorate rent and release any excess credit safely.'});}
    if((await client.query('SELECT 1 FROM rent_charges c JOIN rent_allocations a ON a.charge_id=c.id AND a.reversed_at IS NULL WHERE c.lease_id=$1 AND c.voided_at IS NULL AND c.period_start>$2::date LIMIT 1',[old.id,end])).rowCount){await client.query('ROLLBACK');return res.status(409).json({ok:false,message:'Prepaid future rent exists. Use the final settlement workflow so the advance can be released and reconciled.'});}
    await client.query("UPDATE rent_charges SET voided_at=now(),void_reason='Tenancy end date changed; future billing stopped' WHERE lease_id=$1 AND voided_at IS NULL AND period_start>$2::date",[old.id,end]);
    await client.query("UPDATE rent_charges c SET period_end=$2::date,amount=GREATEST(1,round(c.amount * (($2::date-c.period_start)+1)::numeric / NULLIF((c.period_end-c.period_start)+1,0))) WHERE c.lease_id=$1 AND c.voided_at IS NULL AND c.period_start<=$2::date AND c.period_end>$2::date",[old.id,end]);
   }
   if(status==='ended')await client.query("UPDATE rent_leases SET status='ended' WHERE id=$1",[old.id]);
   await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  if(status==='active')await generateCharges(pool,req.params.id);
  await recordAdminAction(pool,req,'RENT_LEASE_UPDATED',null,{leaseId:req.params.id,tenant,unit,rentAccountRef:ref,rentAmount:amount,billingFrequency:freq,dueDay:day,status,endDate:end});
  res.json({ok:true,loginDisabled});
 }));
 app.post(admin+'/leases/:id/generate',wrap(async(req,res)=>res.json({ok:true,created:await generateCharges(pool,req.params.id)})));
 app.get(admin+'/payments/unallocated',wrap(async(_req,res)=>res.json({ok:true,items:(await pool.query("SELECT * FROM rent_payments WHERE status IN ('unallocated','review') OR (lease_id IS NULL AND status='confirmed') ORDER BY created_at DESC LIMIT 200")).rows})));
 app.post(admin+'/payments/:id/reconcile',wrap(async(req,res)=>{
  const ref=String(req.body&&req.body.rentAccountRef||'').trim().toUpperCase(),verificationNote=String(req.body&&req.body.verificationNote||'').trim();
  if(verificationNote.length<5||verificationNote.length>500)return res.status(400).json({ok:false,message:'Add a verification note after checking the M-Pesa statement.'});
  const p=(await pool.query('SELECT * FROM rent_payments WHERE id=$1',[req.params.id])).rows[0];
  if(!p)return res.status(404).json({ok:false,message:'Payment not found.'});
  if(p.combined_payment_id)return res.status(409).json({ok:false,message:'This rent entry belongs to a combined rent-and-water payment. Reconcile it from the combined-payment register so both ledgers are updated together.'});
  const eligible=['pending','review','unallocated'].includes(p.status)||(p.status==='confirmed'&&!p.lease_id);
  if(!eligible)return res.status(409).json({ok:false,message:'This payment is not awaiting reconciliation. Confirmed or allocated rent payments cannot be reconciled again.'});
  const l=p.lease_id?(await pool.query('SELECT * FROM rent_leases WHERE id=$1',[p.lease_id])).rows[0]:(await pool.query('SELECT * FROM rent_leases WHERE rent_account_ref=$1 AND start_date<=$2::date ORDER BY start_date DESC LIMIT 1',[ref,todayNairobi()])).rows[0];
  if(!l)return res.status(404).json({ok:false,message:'No tenancy matches that rent account.'});
  if(l.rent_account_ref!==ref)return res.status(409).json({ok:false,message:'The rent account reference does not match this payment tenancy.'});
  if(p.lease_id&&p.lease_id!==l.id)return res.status(409).json({ok:false,message:'Payment belongs to another tenancy.'});
  let verifiedReceipt=null;
  if(p.method==='mpesa_stk'){
   verifiedReceipt=String(req.body&&req.body.mpesaReceipt||'').trim().toUpperCase();const verifiedAmount=Number(req.body&&req.body.verifiedAmount);
   if(!/^[A-Z0-9]{8,20}$/.test(verifiedReceipt)||!Number.isSafeInteger(verifiedAmount)||verifiedAmount!==Number(p.amount))return res.status(400).json({ok:false,message:'For an uncertain STK rent request, enter the exact M-Pesa receipt and verify the full requested amount against the Safaricom statement.'});
   if(p.mpesa_receipt&&p.mpesa_receipt!==verifiedReceipt)return res.status(409).json({ok:false,message:'This payment already has a different M-Pesa receipt. Do not replace a recorded receipt.'});
  }
  const effectiveReceipt=verifiedReceipt||String(p.mpesa_receipt||'').trim().toUpperCase()||null;
  if(effectiveReceipt){
   const collision=(await pool.query('SELECT 1 FROM rent_payments WHERE (mpesa_receipt=$1 OR external_reference=$1) AND id<>$2 UNION ALL SELECT 1 FROM transactions WHERE mpesa_receipt=$1 UNION ALL SELECT 1 FROM combined_payments WHERE mpesa_receipt=$1 LIMIT 1',[effectiveReceipt,p.id])).rowCount;
   if(collision)return res.status(409).json({ok:false,message:'That M-Pesa receipt is already recorded against another rent, water or combined payment.'});
  }
  const updated=await pool.query("UPDATE rent_payments SET lease_id=$2,rent_account_ref=$3,status='confirmed',mpesa_receipt=COALESCE($6,mpesa_receipt),verified_by=$5,verification_note=$4,raw_payload=CASE WHEN $6::text IS NULL THEN raw_payload ELSE COALESCE(raw_payload,'{}'::jsonb)||jsonb_build_object('manual_verification',jsonb_build_object('source','safaricom_statement','receipt',$6,'verified_amount',$7::bigint)) END,updated_at=now() WHERE id=$1 AND status=$8 AND lease_id IS NOT DISTINCT FROM $9 AND mpesa_receipt IS NOT DISTINCT FROM $10 AND combined_payment_id IS NULL",[p.id,l.id,l.rent_account_ref,verificationNote,adminActor(req).id,verifiedReceipt,p.method==='mpesa_stk'?Number(req.body.verifiedAmount):null,p.status,p.lease_id,p.mpesa_receipt]);
  if(!updated.rowCount)return res.status(409).json({ok:false,message:'This payment changed while it was being reconciled. Refresh the register and review its current status.'});
  await generateCharges(pool,l.id);await allocateRentPayment(pool,p.id);await createReceipt(pool,p.id);
  if(effectiveReceipt)await pool.query("UPDATE rent_payment_reports SET status='resolved',staff_note='Matched to reconciled payment '||$2::text,updated_at=now() WHERE lease_id=$1 AND upper(transaction_code)=upper($2) AND status IN ('open','investigating')",[l.id,effectiveReceipt]);
  await recordAdminAction(pool,req,'RENT_PAYMENT_RECONCILED',l.meter_code,{paymentId:p.id,amount:p.amount,accountRef:ref,verificationNote,receipt:effectiveReceipt});res.json({ok:true});
 }));
 
 app.get(admin+'/settings',wrap(async(_req,res)=>{const row=(await pool.query("SELECT allocation_rule,updated_at FROM rent_settings WHERE singleton=true")).rows[0]||{allocation_rule:'oldest_due_first'};res.json({ok:true,settings:row});}));
 app.patch(admin+'/settings',wrap(async(req,res)=>{const rule=String(req.body&&req.body.allocationRule||'');if(!['oldest_due_first','oldest_period_first','newest_due_first'].includes(rule))return res.status(400).json({ok:false,message:'Choose a supported payment allocation rule.'});const row=(await pool.query("INSERT INTO rent_settings(singleton,allocation_rule,updated_by,updated_at) VALUES(true,$1,$2,now()) ON CONFLICT(singleton) DO UPDATE SET allocation_rule=EXCLUDED.allocation_rule,updated_by=EXCLUDED.updated_by,updated_at=now() RETURNING allocation_rule,updated_at",[rule,adminActor(req).id])).rows[0];await recordAdminAction(pool,req,'RENT_ALLOCATION_RULE_CHANGED',null,row);res.json({ok:true,settings:row});}));
 app.post(admin+'/payments/manual',wrap(async(req,res)=>{
  const b=req.body||{},leaseId=String(b.leaseId||''),amount=Number(b.amount),reference=String(b.reference||'').trim(),note=String(b.note||'').trim(),paperReceipt=String(b.paperReceiptNumber||'').trim(),date=b.paymentDate?String(b.paymentDate):todayNairobi();
  if(!leaseId||!Number.isSafeInteger(amount)||amount<1||amount>10000000||reference.length<3||reference.length>100||!note||note.length>500||paperReceipt.length>80||!validDate(date)||date>todayNairobi())return res.status(400).json({ok:false,message:'Enter a valid tenancy, amount, payment reference, payment date and verification note. Payment date cannot be in the future.'});
  const l=(await pool.query('SELECT * FROM rent_leases WHERE id=$1',[leaseId])).rows[0];if(!l)return res.status(404).json({ok:false,message:'Tenancy not found.'});
  let payment;
  const prior=(await pool.query('SELECT id,lease_id,amount,status FROM rent_payments WHERE external_reference=$1 OR mpesa_receipt=$1 LIMIT 1',[reference])).rows[0];
  if(prior){if(prior.lease_id===l.id&&Number(prior.amount)===amount&&['confirmed','allocated','unallocated'].includes(prior.status))payment=prior;else return res.status(409).json({ok:false,message:'That transaction reference has already been used or belongs to a payment that is not eligible for posting.'});}
  else try{payment=(await pool.query("INSERT INTO rent_payments(lease_id,rent_account_ref,amount,method,status,transaction_time,external_reference,verified_by,verification_note,notes,raw_payload,paper_receipt_number) VALUES($1,$2,$3,'manual','confirmed',$4::date,$5,$7,$6,$6,jsonb_build_object('source','admin_manual_entry'),$8) RETURNING id",[l.id,l.rent_account_ref,amount,date,reference,note,adminActor(req).id,paperReceipt||null])).rows[0];}
  catch(e){if(e.code==='23505'){const duplicate=(await pool.query('SELECT id,lease_id,amount,status FROM rent_payments WHERE external_reference=$1 OR mpesa_receipt=$1 LIMIT 1',[reference])).rows[0];if(duplicate&&duplicate.lease_id===l.id&&Number(duplicate.amount)===amount&&['confirmed','allocated','unallocated'].includes(duplicate.status))payment=duplicate;else return res.status(409).json({ok:false,message:'That transaction reference has already been used or belongs to a payment that is not eligible for posting.'});}else throw e;}
  await generateCharges(pool,l.id);await allocateRentPayment(pool,payment.id);await createReceipt(pool,payment.id);
  await pool.query("UPDATE rent_payment_reports SET status='resolved',staff_note='Matched to verified manual payment '||$2::text,updated_at=now() WHERE lease_id=$1 AND upper(transaction_code)=upper($2) AND status IN ('open','investigating')",[l.id,reference]);
  await recordAdminAction(pool,req,'RENT_MANUAL_PAYMENT_RECORDED',l.meter_code,{paymentId:payment.id,leaseId:l.id,amount,reference,note,date,paperReceipt});
  res.json({ok:true,paymentId:payment.id});
 }));
 app.post('/api/me/rent/missing-payment',...customer,wrap(async(req,res)=>{
  const b=req.body||{},code=String(b.transactionCode||'').trim().toUpperCase(),amount=b.amount==null||b.amount===''?null:Number(b.amount),description=String(b.description||'').trim();
  if(!/^[A-Z0-9]{6,24}$/.test(code)||(amount!==null&&(!Number.isSafeInteger(amount)||amount<1||amount>10000000))||description.length>500)return res.status(400).json({ok:false,message:'Enter a valid M-Pesa transaction code and optional amount or description.'});
  const l=await customerLease(pool,req.user);if(!l)return res.status(404).json({ok:false,message:'No active rent account is linked to this login.'});
  const paymentReference=String(b.paymentReference||'').trim().toUpperCase();
  if(paymentReference&&!/^[A-Z0-9]{8,12}$/.test(paymentReference))return res.status(400).json({ok:false,message:'Enter the payment reference shown in your Mauriskade payment history.'});
  if(paymentReference){const linked=(await pool.query("SELECT 1 FROM rent_payments WHERE lease_id=$1 AND payment_reference=$2 UNION ALL SELECT 1 FROM combined_payments WHERE lease_id=$1 AND payment_reference=$2 LIMIT 1",[l.id,paymentReference])).rowCount;if(!linked)return res.status(404).json({ok:false,message:'That payment reference does not belong to your tenancy.'});}
  try{const report=(await pool.query('INSERT INTO rent_payment_reports(lease_id,transaction_code,amount,description,payment_reference) VALUES($1,$2,$3,$4,$5) RETURNING id,created_at,status,payment_reference',[l.id,code,amount,description||null,paymentReference||null])).rows[0];res.status(201).json({ok:true,report,message:'Receipt submitted. Mauriskade will match it against Safaricom confirmation; this submission alone does not confirm payment.'});}
  catch(e){if(e.code==='23505')return res.status(409).json({ok:false,message:'This receipt or payment reference has already been reported for your tenancy.'});throw e;}
 }));
 app.get(admin+'/payments/reports',wrap(async(_req,res)=>{const items=(await pool.query("SELECT r.*,l.tenant_name,l.unit_label,l.rent_account_ref FROM rent_payment_reports r JOIN rent_leases l ON l.id=r.lease_id ORDER BY CASE r.status WHEN 'open' THEN 0 WHEN 'investigating' THEN 1 ELSE 2 END,r.created_at DESC LIMIT 300")).rows;res.json({ok:true,items});}));
 app.patch(admin+'/payments/reports/:id',wrap(async(req,res)=>{const status=String(req.body&&req.body.status||''),note=String(req.body&&req.body.staffNote||'').trim();if(!['investigating','resolved','rejected'].includes(status)||!note||note.length>500)return res.status(400).json({ok:false,message:'Choose a valid case status and add a staff note.'});const row=(await pool.query('UPDATE rent_payment_reports SET status=$2,staff_note=$3,updated_at=now() WHERE id=$1 RETURNING id,lease_id,status,staff_note',[req.params.id,status,note])).rows[0];if(!row)return res.status(404).json({ok:false,message:'Payment report not found.'});await recordAdminAction(pool,req,'RENT_MISSING_PAYMENT_REVIEWED',null,row);res.json({ok:true,report:row});}));

 const csvCell=v=>{const raw=String(v??'');const safe=/^\s*[=+\-@\t\r]/.test(raw)?"'"+raw:raw;return '"'+safe.replace(/"/g,'""')+'"';};
 const sendCsv=(res,name,rows)=>{const body=rows.map(row=>row.map(csvCell).join(',')).join('\r\n');res.setHeader('Content-Type','text/csv; charset=utf-8');res.setHeader('Content-Disposition','attachment; filename="'+name+'"');res.send('\uFEFF'+body);};
 app.get(admin+'/reports',wrap(async(req,res)=>{
  const from=/^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from||''))?String(req.query.from):(todayNairobi().slice(0,8)+'01');
  const to=/^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to||''))?String(req.query.to):todayNairobi();
  if(from>to)return res.status(400).json({ok:false,message:'Start date must be before end date.'});
  const summary=(await pool.query(`
   WITH period_charges AS (
    SELECT c.id,c.lease_id,c.amount,c.due_date, c.amount-COALESCE(sum(a.amount),0)::int balance
    FROM rent_charges c LEFT JOIN rent_allocations a ON a.charge_id=c.id AND a.reversed_at IS NULL
    WHERE c.voided_at IS NULL AND c.period_start BETWEEN $1::date AND $2::date GROUP BY c.id
   ), period_payments AS (
    SELECT p.id,p.lease_id,p.amount,p.status,COALESCE(p.transaction_time,p.created_at) paid_at
    FROM rent_payments p WHERE p.status IN ('confirmed','allocated') AND p.method<>'credit_adjustment' AND COALESCE(p.transaction_time,p.created_at)::date BETWEEN $1::date AND $2::date
   )
   SELECT
    COALESCE((SELECT sum(amount) FROM period_charges),0)::bigint expected,
    COALESCE((SELECT sum(amount) FROM period_payments),0)::bigint collected,
    COALESCE((SELECT sum(balance) FROM period_charges),0)::bigint outstanding,
    COALESCE((SELECT sum(balance) FROM period_charges WHERE due_date<$3::date AND balance>0),0)::bigint overdue,
    (SELECT count(*) FROM period_charges WHERE balance>0)::int accounts_with_balance,
    (SELECT count(*) FROM property_units u WHERE EXISTS(
      SELECT 1 FROM rent_leases l
      WHERE l.status='active' AND l.start_date<=$3::date AND (l.end_date IS NULL OR l.end_date>=$3::date)
        AND (l.property_unit_id=u.id OR (l.property_unit_id IS NULL AND l.meter_code=u.meter_code))
    ))::int occupied,
    (SELECT count(*) FROM property_units)::int units,
    (SELECT count(*) FROM property_units u WHERE u.status='available' AND NOT EXISTS(
      SELECT 1 FROM rent_leases l
      WHERE l.status='active' AND l.start_date<=$3::date AND (l.end_date IS NULL OR l.end_date>=$3::date)
        AND (l.property_unit_id=u.id OR (l.property_unit_id IS NULL AND l.meter_code=u.meter_code))
    ))::int vacant,
    (SELECT count(*) FROM property_units u WHERE u.status='unavailable' AND NOT EXISTS(
      SELECT 1 FROM rent_leases l
      WHERE l.status='active' AND l.start_date<=$3::date AND (l.end_date IS NULL OR l.end_date>=$3::date)
        AND (l.property_unit_id=u.id OR (l.property_unit_id IS NULL AND l.meter_code=u.meter_code))
    ))::int unavailable,
    (SELECT count(*) FROM rent_payments p WHERE (p.status IN ('unallocated','review') OR p.lease_id IS NULL) AND COALESCE(p.transaction_time,p.created_at)::date BETWEEN $1::date AND $2::date)::int unmatched_payments,
    (SELECT count(*) FROM (SELECT p.id FROM rent_payments p JOIN rent_allocations a ON a.payment_id=p.id AND a.reversed_at IS NULL WHERE COALESCE(p.transaction_time,p.created_at)::date BETWEEN $1::date AND $2::date GROUP BY p.id,p.amount HAVING sum(a.amount)>0 AND sum(a.amount)<p.amount) partials)::int partial_payments,
    (COALESCE((SELECT sum(p.amount-COALESCE((SELECT sum(a.amount) FROM rent_allocations a WHERE a.payment_id=p.id AND a.reversed_at IS NULL),0)) FROM rent_payments p WHERE p.status IN ('confirmed','allocated') AND p.lease_id IS NOT NULL),0)-COALESCE((SELECT sum(amount) FROM rent_credit_refunds WHERE status IN ('approved','paid')),0)-COALESCE((SELECT sum(amount) FROM rent_credit_transfers WHERE status='posted'),0)-COALESCE((SELECT sum(amount) FROM rent_service_reallocations WHERE direction='rent_to_internet'),0))::bigint excess_credit
  `,[from,to,todayNairobi()])).rows[0];
  const months=(await pool.query(`
   SELECT to_char(date_trunc('month',d)::date,'YYYY-MM') AS month_label,
    COALESCE((SELECT sum(c.amount) FROM rent_charges c WHERE c.voided_at IS NULL AND c.period_start>=date_trunc('month',d)::date AND c.period_start<(date_trunc('month',d)+interval '1 month')::date),0)::bigint expected,
    COALESCE((SELECT sum(p.amount) FROM rent_payments p WHERE p.status IN ('confirmed','allocated') AND p.method<>'credit_adjustment' AND COALESCE(p.transaction_time,p.created_at)>=date_trunc('month',d) AND COALESCE(p.transaction_time,p.created_at)<date_trunc('month',d)+interval '1 month'),0)::bigint collected
   FROM generate_series(date_trunc('month',$1::date),date_trunc('month',$2::date),interval '1 month') d ORDER BY d
  `,[from,to])).rows;
  const reconciliations=(await pool.query(`SELECT p.id,p.created_at,p.rent_account_ref,p.amount,p.status,p.method,p.mpesa_receipt,l.tenant_name,l.unit_label,COALESCE(sum(a.amount),0)::int allocated,(max(p.amount)-COALESCE(sum(a.amount),0))::int unallocated FROM rent_payments p LEFT JOIN rent_leases l ON l.id=p.lease_id LEFT JOIN rent_allocations a ON a.payment_id=p.id AND a.reversed_at IS NULL WHERE COALESCE(p.transaction_time,p.created_at)::date BETWEEN $1::date AND $2::date AND p.status NOT IN ('failed','pending','reversed') GROUP BY p.id,l.id ORDER BY p.created_at DESC LIMIT 250`,[from,to])).rows;
  const arrears=(await pool.query(`
   SELECT l.id,l.tenant_name,l.unit_label,l.rent_account_ref,l.rent_amount,
    sum(c.amount)::bigint charged,COALESCE(sum(x.paid),0)::bigint paid,
    sum(c.amount-COALESCE(x.paid,0))::bigint balance,min(c.due_date) oldest_due
   FROM rent_leases l JOIN rent_charges c ON c.lease_id=l.id
   LEFT JOIN (SELECT charge_id,sum(amount) paid FROM rent_allocations WHERE reversed_at IS NULL GROUP BY charge_id) x ON x.charge_id=c.id
   WHERE c.voided_at IS NULL AND c.due_date<$1::date AND c.amount>COALESCE(x.paid,0)
   GROUP BY l.id HAVING sum(c.amount-COALESCE(x.paid,0))>0 ORDER BY balance DESC
  `,[todayNairobi()])).rows;
  res.json({ok:true,from,to,summary:{...summary,collectionRate:Number(summary.expected)>0?Math.round(Number(summary.collected)/Number(summary.expected)*10000)/100:0},months,arrears,reconciliations});
 }));
 app.get(admin+'/reports/export',wrap(async(req,res)=>{
  const type=String(req.query.type||'collections'),from=String(req.query.from||'2000-01-01'),to=String(req.query.to||todayNairobi());
  if(!/^\d{4}-\d{2}-\d{2}$/.test(from)||!/^\d{4}-\d{2}-\d{2}$/.test(to)||from>to)return res.status(400).send('Invalid date range');
  if(type==='arrears'){
   const rows=(await pool.query(`SELECT l.tenant_name,l.unit_label,l.rent_account_ref,c.period_start,c.due_date,c.amount,COALESCE(sum(a.amount),0)::int paid,(c.amount-COALESCE(sum(a.amount),0))::int balance FROM rent_charges c JOIN rent_leases l ON l.id=c.lease_id LEFT JOIN rent_allocations a ON a.charge_id=c.id AND a.reversed_at IS NULL WHERE c.voided_at IS NULL AND c.due_date<$3::date AND c.due_date BETWEEN $1::date AND $2::date GROUP BY c.id,l.id HAVING c.amount>COALESCE(sum(a.amount),0) ORDER BY c.due_date,l.unit_label`,[from,to,todayNairobi()])).rows;
   await recordAdminAction(pool,req,'PERSONAL_DATA_REPORT_EXPORTED',null,{report:'arrears',from,to,rowCount:rows.length});
   return sendCsv(res,'mauriskade-arrears-'+from+'-'+to+'.csv',[['Tenant','Unit','Rent account','Period start','Due date','Charged KSh','Paid KSh','Balance KSh'],...rows.map(x=>[x.tenant_name,x.unit_label,x.rent_account_ref,x.period_start,x.due_date,x.amount,x.paid,x.balance])]);
  }
  if(type==='statements'){
   const leaseId=String(req.query.leaseId||'');if(!leaseId)return res.status(400).send('Select a tenancy for its statement');
   const l=(await pool.query('SELECT * FROM rent_leases WHERE id=$1',[leaseId])).rows[0];if(!l)return res.status(404).send('Tenancy not found');await recordAdminAction(pool,req,'PERSONAL_DATA_REPORT_EXPORTED',l.meter_code,{report:'tenant_statement',leaseId,from,to});
   const opening=(await pool.query(`SELECT COALESCE((SELECT sum(amount) FROM rent_charges WHERE lease_id=$1 AND voided_at IS NULL AND period_start<$2::date),0)-COALESCE((SELECT sum(amount) FROM rent_payments WHERE lease_id=$1 AND status IN ('confirmed','allocated','reversed') AND COALESCE(transaction_time,created_at)::date<$2::date),0)+COALESCE((SELECT sum(amount) FROM rent_credit_refunds WHERE lease_id=$1 AND status IN ('approved','paid') AND created_at::date<$2::date),0)+COALESCE((SELECT sum(amount) FROM rent_credit_transfers WHERE from_lease_id=$1 AND status='posted' AND created_at::date<$2::date),0)+COALESCE((SELECT sum(amount) FROM rent_payments WHERE lease_id=$1 AND status='reversed' AND COALESCE(transaction_time,created_at)::date<$2::date),0)+COALESCE((SELECT sum(amount) FROM rent_service_reallocations WHERE lease_id=$1 AND direction='rent_to_internet' AND created_at::date<$2::date),0) balance`,[leaseId,from])).rows[0].balance;
   const charges=(await pool.query(`SELECT c.period_start::text date,'Rent charge' kind,c.amount::bigint amount,COALESCE(sum(a.amount),0)::bigint allocated,'—'::text mpesa_receipt FROM rent_charges c LEFT JOIN rent_allocations a ON a.charge_id=c.id AND a.reversed_at IS NULL WHERE c.lease_id=$1 AND c.voided_at IS NULL AND c.period_start BETWEEN $2::date AND $3::date GROUP BY c.id ORDER BY c.period_start`,[leaseId,from,to])).rows;
   const payments=(await pool.query(`SELECT COALESCE(p.transaction_time,p.created_at)::date::text date,CASE WHEN p.method='credit_adjustment' THEN 'Approved ledger credit' ELSE 'Payment '||p.method END kind,p.amount::bigint amount,COALESCE(sum(a.amount),0)::bigint allocated,max(p.mpesa_receipt) mpesa_receipt FROM rent_payments p LEFT JOIN rent_allocations a ON a.payment_id=p.id AND a.reversed_at IS NULL WHERE p.lease_id=$1 AND p.status IN ('confirmed','allocated','reversed') AND COALESCE(p.transaction_time,p.created_at)::date BETWEEN $2::date AND $3::date GROUP BY p.id ORDER BY date`,[leaseId,from,to])).rows;
   const reversals=(await pool.query(`SELECT COALESCE(p.transaction_time,p.created_at)::date::text date,'Payment reversal' kind,p.amount::bigint amount,0::bigint allocated,COALESCE(p.mpesa_receipt,p.external_reference) mpesa_receipt FROM rent_payments p WHERE p.lease_id=$1 AND p.status='reversed' AND COALESCE(p.transaction_time,p.created_at)::date BETWEEN $2::date AND $3::date ORDER BY date`,[leaseId,from,to])).rows;
   const rentToInternet=(await pool.query(`SELECT created_at::date::text date,'Rent credit transferred to internet' kind,amount::bigint amount,0::bigint allocated,'—'::text mpesa_receipt FROM rent_service_reallocations WHERE lease_id=$1 AND direction='rent_to_internet' AND created_at::date BETWEEN $2::date AND $3::date ORDER BY date`,[leaseId,from,to])).rows;
   const entries=[...charges.map(x=>[x.date,x.kind,Number(x.amount),x.allocated,x.mpesa_receipt]),...payments.map(x=>[x.date,x.kind,-Number(x.amount),x.allocated,x.mpesa_receipt||'—']),...reversals.map(x=>[x.date,x.kind,Number(x.amount),0,x.mpesa_receipt||'—']),...rentToInternet.map(x=>[x.date,x.kind,Number(x.amount),0,x.mpesa_receipt||'—'])].sort((a,b)=>String(a[0]).localeCompare(String(b[0])));
   let balance=Number(opening)||0;const ledger=entries.map(x=>{balance+=Number(x[2]);return [...x,balance];});
   return sendCsv(res,'statement-'+l.rent_account_ref+'-'+from+'-'+to+'.csv',[['Tenant',l.tenant_name],['Unit',l.unit_label],['Rent account',l.rent_account_ref],['Opening balance KSh',opening],[],['Date','Description','Debit/Credit KSh','Allocated KSh','M-Pesa receipt','Running balance KSh'],...ledger,['','','','','Closing balance KSh',balance]]);
  }
  const rows=(await pool.query(`SELECT p.created_at::date date,l.tenant_name,l.unit_label,p.rent_account_ref,p.amount,p.method,p.status,p.mpesa_receipt,r.receipt_number FROM rent_payments p LEFT JOIN rent_leases l ON l.id=p.lease_id LEFT JOIN rent_receipts r ON r.payment_id=p.id WHERE p.status IN ('confirmed','allocated') AND p.method<>'credit_adjustment' AND COALESCE(p.transaction_time,p.created_at)::date BETWEEN $1::date AND $2::date ORDER BY p.created_at`,[from,to])).rows;
  await recordAdminAction(pool,req,'PERSONAL_DATA_REPORT_EXPORTED',null,{report:'collections',from,to,rowCount:rows.length});
  return sendCsv(res,'mauriskade-collections-'+from+'-'+to+'.csv',[['Date','Tenant','Unit','Rent account','Amount KSh','Method','Status','M-Pesa receipt','Receipt number'],...rows.map(x=>[x.date,x.tenant_name,x.unit_label,x.rent_account_ref,x.amount,x.method,x.status,x.mpesa_receipt,x.receipt_number])]);
 }));

 app.post(admin+'/c2b/register',wrap(async(_req,res)=>res.status(409).json({ok:false,message:'This shortcode uses the shared Webazi C2B gateway. Registering Mauriskade-specific URLs here would overwrite the shared callbacks. Manage registration from the Webazi Daraja service only.'})));
 const AGREEMENT_BUCKET='mauriskade-tenancy-documents';
 const storageConfig=()=>{const url=String(process.env.SUPABASE_URL||'').replace(/\/+$/,''),key=String(process.env.SUPABASE_SERVICE_ROLE_KEY||'');return /^https:\/\//i.test(url)&&key.length>=20?{url,key}:null;};
 const storageUrl=(cfg,p)=>cfg.url+'/storage/v1/object/'+AGREEMENT_BUCKET+'/'+p.split('/').map(encodeURIComponent).join('/');
 const uploadAgreementObject=async(p,mime,buffer)=>{const cfg=storageConfig();if(!cfg)throw new Error('Private agreement storage is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY on the backend.');const r=await fetch(storageUrl(cfg,p),{method:'POST',headers:{apikey:cfg.key,authorization:'Bearer '+cfg.key,'content-type':mime,'x-upsert':'false'},body:buffer,signal:AbortSignal.timeout(20000)});if(!r.ok)throw new Error('Private agreement upload failed ('+r.status+').');};
 const downloadAgreementObject=async p=>{const cfg=storageConfig();if(!cfg)throw new Error('Private agreement storage is not configured on the backend.');const r=await fetch(cfg.url+'/storage/v1/object/authenticated/'+AGREEMENT_BUCKET+'/'+p.split('/').map(encodeURIComponent).join('/'),{headers:{apikey:cfg.key,authorization:'Bearer '+cfg.key},signal:AbortSignal.timeout(20000)});if(!r.ok)throw new Error('Private agreement download failed ('+r.status+').');return Buffer.from(await r.arrayBuffer());};
 const agreementMeta = "id,lease_id,version,title,status,issued_at,created_at,COALESCE(file_mime,CASE WHEN body LIKE 'MAURISKADE_AGREEMENT_FILE_V1%' THEN split_part(body,'|',2) END) AS file_mime,COALESCE(file_name,CASE WHEN body LIKE 'MAURISKADE_AGREEMENT_FILE_V1%' THEN split_part(body,'|',3) END) AS file_name,COALESCE(file_size,CASE WHEN body LIKE 'MAURISKADE_AGREEMENT_FILE_V1%' THEN length(split_part(body,'|',4))*3/4 ELSE 0 END) AS file_size";
 const agreementFile=async id=>{const row=(await pool.query('SELECT id,lease_id,title,body,version,status,storage_path,file_mime,file_name,file_size FROM tenancy_agreements WHERE id=$1',[id])).rows[0];if(!row)return null;if(row.storage_path)return {row,mime:row.file_mime,name:row.file_name,buffer:await downloadAgreementObject(row.storage_path)};if(!String(row.body||'').startsWith('MAURISKADE_AGREEMENT_FILE_V1|'))return null;const parts=row.body.split('|');if(parts.length!==4)return null;const buffer=Buffer.from(parts[3],'base64'),mime=parts[1],name=parts[2];if(storageConfig()){const objectPath=row.lease_id+'/'+row.id+'/'+String(name).replace(/[^A-Za-z0-9._-]/g,'_');await uploadAgreementObject(objectPath,mime,buffer);await pool.query('UPDATE tenancy_agreements SET body=NULL,storage_path=$2,file_mime=$3,file_name=$4,file_size=$5 WHERE id=$1 AND storage_path IS NULL',[row.id,objectPath,mime,name,buffer.length]);}return {row,mime,name,buffer};};
 const sendAgreementFile=(res,file)=>{res.setHeader('Content-Type',file.mime);res.setHeader('Content-Length',file.buffer.length);res.setHeader('Content-Disposition','inline; filename="tenancy-agreement"');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Cache-Control','private, no-store');res.send(file.buffer);};
 app.get(admin+'/agreements/:leaseId',wrap(async(req,res)=>{
  const l=(await pool.query('SELECT * FROM rent_leases WHERE id=$1',[req.params.leaseId])).rows[0];if(!l)return res.status(404).json({ok:false,message:'Tenancy not found.'});
  const agreements=(await pool.query('SELECT '+agreementMeta+' FROM tenancy_agreements WHERE lease_id=$1 ORDER BY version DESC',[l.id])).rows;res.json({ok:true,lease:l,agreements});
 }));
 app.post(admin+'/agreements/:leaseId',wrap(async(req,res)=>{
  const l=(await pool.query('SELECT * FROM rent_leases WHERE id=$1',[req.params.leaseId])).rows[0];if(!l)return res.status(404).json({ok:false,message:'Tenancy not found.'});
  const title=String(req.body&&req.body.title||'Tenancy Agreement').trim().slice(0,120),mime=String(req.body&&req.body.mime||'').toLowerCase(),name=String(req.body&&req.body.name||'').replace(/[\\r\\n"|\\\\]/g,'_').slice(0,180),encoded=String(req.body&&req.body.data||'').replace(/^data:[^,]+;base64,/,'');
  if(!['application/pdf','image/jpeg','image/png','image/webp'].includes(mime))return res.status(400).json({ok:false,message:'Upload a PDF, JPG, PNG or WebP file.'});
  if(!name||!encoded||encoded.length>Math.ceil(5*1024*1024*4/3)+8||!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded))return res.status(400).json({ok:false,message:'Choose a valid agreement file up to 5 MB.'});
  const bytes=Buffer.from(encoded,'base64');if(!bytes.length||bytes.length>5*1024*1024)return res.status(400).json({ok:false,message:'Agreement file must be 5 MB or smaller.'});
  const isPdf=bytes.subarray(0,5).toString()==='%PDF-',isJpg=bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff,isPng=bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])),isWebp=bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP';
  if(!((mime==='application/pdf'&&isPdf)||(mime==='image/jpeg'&&isJpg)||(mime==='image/png'&&isPng)||(mime==='image/webp'&&isWebp)))return res.status(400).json({ok:false,message:'The selected file does not match its actual file type.'});
  if(!storageConfig())return res.status(503).json({ok:false,message:'Private agreement storage is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY on the backend.'});
  const client=await pool.connect();let saved;
  try{await client.query('BEGIN');const lease=(await client.query('SELECT id FROM rent_leases WHERE id=$1 FOR UPDATE',[l.id])).rows[0];if(!lease){await client.query('ROLLBACK');return res.status(404).json({ok:false,message:'Tenancy not found.'});}
   const v=Number((await client.query('SELECT COALESCE(max(version),0)+1 n FROM tenancy_agreements WHERE lease_id=$1',[l.id])).rows[0].n),id=crypto.randomUUID(),objectPath=l.id+'/'+id+'/'+name.replace(/[^A-Za-z0-9._-]/g,'_');
   await uploadAgreementObject(objectPath,mime,bytes);
   saved=(await client.query("INSERT INTO tenancy_agreements(id,lease_id,version,title,body,status,storage_path,file_mime,file_name,file_size) VALUES($1,$2,$3,$4,NULL,'draft',$5,$6,$7,$8) RETURNING id,lease_id,version,title,status,created_at",[id,l.id,v,title,objectPath,mime,name,bytes.length])).rows[0];await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  await recordAdminAction(pool,req,'TENANCY_AGREEMENT_UPLOADED',l.meter_code,{agreementId:saved.id,leaseId:l.id,version:saved.version,fileName:name,mime,size:bytes.length,storage:'private_supabase_storage'});
  res.json({ok:true,agreement:{...saved,file_name:name,file_mime:mime,file_size:bytes.length}});
 }));
 app.get(admin+'/agreements/:id/file',wrap(async(req,res)=>{const file=await agreementFile(req.params.id);if(!file)return res.status(404).json({ok:false,message:'Uploaded agreement file not found.'});sendAgreementFile(res,file);}));
 app.post(admin+'/agreements/:id/issue',wrap(async(req,res)=>{
  const file=await agreementFile(req.params.id);if(!file)return res.status(409).json({ok:false,message:'Upload a valid agreement file before issuing it.'});
  const a=(await pool.query("UPDATE tenancy_agreements SET status='issued',issued_at=now() WHERE id=$1 AND status='draft' RETURNING id,lease_id,version,title,status,issued_at",[req.params.id])).rows[0];if(!a)return res.status(404).json({ok:false,message:'Draft agreement not found.'});
  await pool.query("UPDATE tenancy_agreements SET status='superseded' WHERE lease_id=$1 AND id<>$2 AND status='issued'",[a.lease_id,a.id]);
  await recordAdminAction(pool,req,'TENANCY_AGREEMENT_ISSUED',null,{agreementId:a.id,leaseId:a.lease_id,version:a.version});res.json({ok:true,agreement:a});
 }));
 app.get('/api/me/rent/agreement/file',...customer,wrap(async(req,res)=>{
  const lease=await customerLease(pool,req.user);if(!lease)return res.status(404).json({ok:false,message:'No active tenancy found.'});
  const row=(await pool.query("SELECT id FROM tenancy_agreements WHERE lease_id=$1 AND status='issued' ORDER BY version DESC LIMIT 1",[lease.id])).rows[0];if(!row)return res.status(404).json({ok:false,message:'No issued tenancy agreement is available.'});
  const file=await agreementFile(row.id);if(!file)return res.status(404).json({ok:false,message:'No uploaded agreement file is available.'});sendAgreementFile(res,file);
 }));
 app.post('/api/mpesa/rent-c2b/:secret/validation',(req,res)=>{if(String(req.params.secret)!==String(callbackSecret))return res.sendStatus(403);res.json({ResultCode:0,ResultDesc:'Accepted'});});
 app.post('/api/mpesa/rent-c2b/:secret/confirmation',wrap(async(req,res)=>{
  if(String(req.params.secret)!==String(callbackSecret))return res.sendStatus(403);const b=req.body||{},receipt=String(b.TransID||'').trim(),ref=String(b.BillRefNumber||'').trim(),amount=Number(b.TransAmount);if(!receipt||!ref||!Number.isSafeInteger(amount)||amount<1)return res.json({ResultCode:0,ResultDesc:'Accepted'});
  const l=(await pool.query("SELECT * FROM rent_leases WHERE rent_account_ref=$1 AND status='active' AND start_date<=$2::date AND (end_date IS NULL OR end_date>=$2::date) ORDER BY start_date DESC,created_at DESC LIMIT 1",[ref,todayNairobi()])).rows[0],t=String(b.TransTime||''),time=/^\d{14}$/.test(t)?new Date(Date.UTC(+t.slice(0,4),+t.slice(4,6)-1,+t.slice(6,8),+t.slice(8,10)-3,+t.slice(10,12),+t.slice(12,14))).toISOString():null;
  const collision=(await pool.query('SELECT id,mpesa_receipt,external_reference FROM rent_payments WHERE mpesa_receipt=$1 OR external_reference=$1 LIMIT 1',[receipt])).rows[0];
  if(collision&&collision.mpesa_receipt!==receipt){await recordAdminAction(pool,req,'RENT_TRANSACTION_REFERENCE_COLLISION',null,{receipt,amount,accountRef:ref,existingPaymentId:collision.id,existingExternalReference:collision.external_reference},'NEEDS_REVIEW');return res.json({ResultCode:0,ResultDesc:'Accepted for review'});}
  const p=(await pool.query("INSERT INTO rent_payments(lease_id,rent_account_ref,payer_phone,amount,method,status,mpesa_receipt,transaction_time,raw_payload) VALUES($1,$2,$3,$4,'mpesa_paybill',$5,$6,$7,$8) ON CONFLICT(mpesa_receipt) DO NOTHING RETURNING id",[l?l.id:null,ref,b.MSISDN?String(b.MSISDN):null,amount,l?'confirmed':'unallocated',receipt,time,JSON.stringify(b)])).rows[0];
  if(p){if(l){await generateCharges(pool,l.id);await allocateRentPayment(pool,p.id);await createReceipt(pool,p.id);await pool.query("UPDATE rent_payment_reports SET status='resolved',staff_note='Matched automatically to confirmed Paybill transaction '||$2::text,updated_at=now() WHERE lease_id=$1 AND upper(transaction_code)=upper($2) AND status IN ('open','investigating')",[l.id,receipt]);}await recordAdminAction(pool,req,'RENT_C2B_RECEIVED',l?l.meter_code:null,{receipt,amount,accountRef:ref,matched:!!l});}
  res.json({ResultCode:0,ResultDesc:'Accepted'});
 }));
}

async function processRentC2B(pool,b){
 const receipt=String(b.TransID||'').trim(),ref=String(b.BillRefNumber||'').trim(),amount=Number(b.TransAmount);
 if(!receipt||!/^RENT-/i.test(ref)||!Number.isSafeInteger(amount)||amount<1)throw new Error('Invalid Mauriskade rent C2B payload');
 const l=(await pool.query("SELECT * FROM rent_leases WHERE rent_account_ref=$1 AND status='active' AND start_date<=$2::date AND (end_date IS NULL OR end_date>=$2::date) ORDER BY start_date DESC,created_at DESC LIMIT 1",[ref,todayNairobi()])).rows[0];
 const t=String(b.TransTime||''),time=/^\d{14}$/.test(t)?new Date(Date.UTC(+t.slice(0,4),+t.slice(4,6)-1,+t.slice(6,8),+t.slice(8,10)-3,+t.slice(10,12),+t.slice(12,14))).toISOString():null;
 const collision=(await pool.query("SELECT * FROM (SELECT 'water_transaction' AS source,id,mpesa_receipt,NULL::text AS external_reference FROM transactions WHERE mpesa_receipt=$1 UNION ALL SELECT 'combined_payment' AS source,id,mpesa_receipt,NULL::text AS external_reference FROM combined_payments WHERE mpesa_receipt=$1 UNION ALL SELECT 'rent_payment' AS source,id,mpesa_receipt,external_reference FROM rent_payments WHERE mpesa_receipt=$1 OR external_reference=$1) collisions ORDER BY CASE WHEN source='rent_payment' THEN 1 ELSE 0 END LIMIT 1",[receipt])).rows[0];
 if(collision&&(collision.source!=='rent_payment'||collision.mpesa_receipt!==receipt)){await recordAdminAction(pool,null,'RENT_TRANSACTION_REFERENCE_COLLISION',null,{receipt,amount,accountRef:ref,existingPaymentId:collision.id,existingExternalReference:collision.external_reference},'NEEDS_REVIEW');return {duplicate:true,matched:false,referenceCollision:true};}
 const p=(await pool.query("INSERT INTO rent_payments(lease_id,rent_account_ref,payer_phone,amount,method,status,mpesa_receipt,transaction_time,raw_payload) VALUES($1,$2,$3,$4,'mpesa_paybill',$5,$6,$7,$8) ON CONFLICT(mpesa_receipt) DO NOTHING RETURNING id",[l?l.id:null,ref,b.MSISDN?String(b.MSISDN):null,amount,l?'confirmed':'unallocated',receipt,time,JSON.stringify(b)])).rows[0];
 if(p){if(l){await generateCharges(pool,l.id);await allocateRentPayment(pool,p.id);await createReceipt(pool,p.id);await pool.query("UPDATE rent_payment_reports SET status='resolved',staff_note='Matched automatically to confirmed Paybill transaction '||$2::text,updated_at=now() WHERE lease_id=$1 AND upper(transaction_code)=upper($2) AND status IN ('open','investigating')",[l.id,receipt]);}await recordAdminAction(pool,null,'RENT_C2B_RECEIVED',l?l.meter_code:null,{receipt,amount,accountRef:ref,matched:!!l});}
 return {duplicate:!p,matched:!!l};
}

module.exports={registerRentRoutes,processRentStkCallback,processRentC2B,generateCharges,allocateRentPayment,createReceipt,makeReceiptPdf,validDate,validRentReference,addMonths,dueDate};
