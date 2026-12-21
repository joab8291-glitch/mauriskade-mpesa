'use strict';
require('dotenv').config();
const { Pool } = require('pg');
const { encryptNationalId } = require('../data-protection');
async function main(){
 if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL is required.');
 // Validate key before opening a database connection or touching records.
 encryptNationalId('key-validation');
 const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:process.env.PGSSLMODE==='disable'?false:{rejectUnauthorized:false}});
 try{
  await pool.query('ALTER TABLE public.rent_leases ADD COLUMN IF NOT EXISTS national_id_ciphertext text');
  const legacy=(await pool.query("SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='rent_leases' AND column_name='national_id_number'")).rowCount>0;
  if(!legacy){process.stdout.write(JSON.stringify({status:'complete',migrated:0,plaintextColumnDropped:true})+'\n');return;}
  const client=await pool.connect();
  try{
   await client.query('BEGIN');
   const rows=(await client.query("SELECT id,national_id_number FROM public.rent_leases WHERE national_id_number IS NOT NULL AND btrim(national_id_number)<>'' FOR UPDATE")).rows;
   for(const row of rows){
    const encrypted=encryptNationalId(row.national_id_number);
    await client.query('UPDATE public.rent_leases SET national_id_ciphertext=COALESCE(national_id_ciphertext,$2),national_id_number=NULL WHERE id=$1',[row.id,encrypted]);
   }
   const remaining=Number((await client.query("SELECT count(*)::int n FROM public.rent_leases WHERE national_id_number IS NOT NULL AND btrim(national_id_number)<>''")).rows[0].n);
   if(remaining)throw new Error('Plaintext National IDs remain; refusing to drop the legacy column.');
   await client.query('ALTER TABLE public.rent_leases DROP COLUMN IF EXISTS national_id_number');
   await client.query('COMMIT');
   process.stdout.write(JSON.stringify({status:'complete',migrated:rows.length,plaintextColumnDropped:true})+'\n');
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
 }finally{await pool.end();}
}
if(require.main===module)main().catch(e=>{console.error('National ID migration failed:',e.message);process.exitCode=1;});
module.exports={main};
