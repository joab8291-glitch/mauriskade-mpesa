'use strict';
require('dotenv').config();
const { Pool } = require('pg');
async function run(pool){
 const policies=(await pool.query('SELECT data_category,retention_days,action FROM privacy_retention_policies WHERE enabled=true')).rows;
 const results={};
 for(const p of policies){
  if(p.data_category==='expired_staff_sessions'&&p.action==='delete'){
   const staff=(await pool.query('DELETE FROM admin_staff_sessions WHERE expires_at < now() - ($1::int * interval \'1 day\')',[p.retention_days])).rowCount;const tenant=(await pool.query('DELETE FROM sessions WHERE expires_at < now() - ($1::int * interval \'1 day\')',[p.retention_days])).rowCount;results[p.data_category]=staff+tenant;
  }else if(p.data_category==='failed_auth_audit'&&p.action==='delete'){
   results[p.data_category]=(await pool.query("DELETE FROM admin_actions WHERE action IN ('STAFF_LOGIN_FAILED','TENANT_LOGIN_FAILED') AND created_at < now() - ($1::int * interval '1 day')",[p.retention_days])).rowCount;
  }else if(p.data_category==='ended_tenancy_national_id'&&p.action==='delete'){
   results[p.data_category]=(await pool.query(`UPDATE rent_leases l SET national_id_ciphertext=NULL,updated_at=now()
    WHERE l.national_id_ciphertext IS NOT NULL AND l.status='ended' AND l.end_date < current_date - ($1::int * interval '1 day')
      AND NOT EXISTS(SELECT 1 FROM rent_disputes d WHERE d.lease_id=l.id AND d.status IN ('open','investigating'))
      AND NOT EXISTS(SELECT 1 FROM rent_approvals a WHERE a.lease_id=l.id AND a.status='pending')
      AND NOT EXISTS(SELECT 1 FROM rent_payments rp WHERE rp.lease_id=l.id AND rp.status IN ('pending','review'))
      AND NOT EXISTS(SELECT 1 FROM combined_payments cp WHERE cp.lease_id=l.id AND cp.status IN ('pending','review'))
      AND NOT EXISTS(SELECT 1 FROM transactions t WHERE t.meter_number=l.meter_code AND t.status IN ('PENDING_PAYMENT','NEEDS_REVIEW','RETRY','PAID','ISSUING'))`,[p.retention_days])).rowCount;
  }else if(p.data_category==='ended_tenancy_contact_details'&&p.action==='anonymise'){
   const leases=(await pool.query(`WITH eligible AS (SELECT l.id,l.meter_code FROM rent_leases l WHERE l.status='ended' AND l.end_date < current_date - ($1::int * interval '1 day')
     AND (l.tenant_phone IS NOT NULL OR l.tenant_email IS NOT NULL OR l.tenant_name<>'Former tenant')
     AND NOT EXISTS(SELECT 1 FROM rent_disputes d WHERE d.lease_id=l.id AND d.status IN ('open','investigating'))
     AND NOT EXISTS(SELECT 1 FROM rent_approvals a WHERE a.lease_id=l.id AND a.status='pending')
     AND NOT EXISTS(SELECT 1 FROM rent_payments rp WHERE rp.lease_id=l.id AND rp.status IN ('pending','review'))
     AND NOT EXISTS(SELECT 1 FROM combined_payments cp WHERE cp.lease_id=l.id AND cp.status IN ('pending','review'))
     AND NOT EXISTS(SELECT 1 FROM transactions t WHERE t.meter_number=l.meter_code AND t.status IN ('PENDING_PAYMENT','NEEDS_REVIEW','RETRY','PAID','ISSUING')))
     UPDATE rent_leases l SET tenant_name='Former tenant',tenant_phone=NULL,tenant_email=NULL,updated_at=now() FROM eligible e WHERE l.id=e.id RETURNING l.id,l.meter_code`,[p.retention_days])).rows;
   for(const l of leases){if(l.meter_code)await pool.query("UPDATE meters SET tenant_name='Former tenant',phone=NULL,tenant_email=NULL WHERE meter_code=$1",[l.meter_code]);const users=(await pool.query("UPDATE users SET disabled=true,username='retired-'||id::text,password_hash='disabled' WHERE rent_lease_id=$1 RETURNING id",[l.id])).rows;if(users.length)await pool.query('DELETE FROM sessions WHERE user_id=ANY($1::uuid[])',[users.map(x=>x.id)]);await pool.query("UPDATE rent_communication_log SET recipient=NULL,message='Personal communication content removed by retention policy.',provider_response='{}'::jsonb WHERE lease_id=$1",[l.id]);}
   results[p.data_category]=leases.length;
  }
 }
 await pool.query("INSERT INTO admin_actions(action,detail,status,actor_id,actor_name,actor_role,actor_source,entity_type) VALUES('AUTOMATED_DATA_RETENTION_RUN',$1,'DONE','system','Data retention job','system','scheduled','privacy')",[JSON.stringify({results,ranAt:new Date().toISOString()})]);
 return {status:'complete',results};
}
async function main(){if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL is required.');const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:process.env.PGSSLMODE==='disable'?false:{rejectUnauthorized:false}});try{const result=await run(pool);process.stdout.write(JSON.stringify(result)+'\n');}finally{await pool.end();}}
if(require.main===module)main().catch(e=>{console.error('Data retention job failed:',e.message);process.exitCode=1;});
module.exports={run,main};
