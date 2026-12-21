'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
process.env.NATIONAL_ID_ENCRYPTION_KEY=Buffer.alloc(32,7).toString('base64');
process.env.MFA_ENCRYPTION_KEY=Buffer.alloc(32,9).toString('base64');
const {encryptNationalId,decryptNationalId,maskNationalId,newTotpSecret,totpCode,findTotpCounter,verifyTotp,encryptWithKey,decryptWithKey}=require('../data-protection');

test('National ID uses authenticated encryption and never stores the clear value',()=>{
 const id='12345678',cipher=encryptNationalId(id);
 assert.notEqual(cipher,id);assert.match(cipher,/^v1\./);assert.equal(decryptNationalId(cipher),id);assert.equal(maskNationalId(id),'•••••678');
 const tampered=cipher.split('.'); tampered[2]=(tampered[2][0]==='A'?'B':'A')+tampered[2].slice(1); assert.throws(()=>decryptNationalId(tampered.join('.')));
});
test('encryption refuses missing or incorrectly sized keys',()=>{
 const previous=process.env.NATIONAL_ID_ENCRYPTION_KEY;
 delete process.env.NATIONAL_ID_ENCRYPTION_KEY;
 assert.throws(()=>encryptNationalId('12345678'),/required/);
 process.env.NATIONAL_ID_ENCRYPTION_KEY='short';assert.throws(()=>encryptNationalId('12345678'),/32-byte/);
 process.env.NATIONAL_ID_ENCRYPTION_KEY=previous;
});
test('TOTP verifies current and adjacent time steps, rejects malformed codes',()=>{
 const secret=newTotpSecret(),now=Date.UTC(2026,11,21,9,0,0);
 assert.equal(verifyTotp(secret,totpCode(secret,now),now),true);
 assert.equal(verifyTotp(secret,totpCode(secret,now+30000),now),true);
 const current= Math.floor(now/30000);assert.equal(findTotpCounter(secret,totpCode(secret,now),now,1,current-1),current);assert.equal(findTotpCounter(secret,totpCode(secret,now),now,1,current),null);
 assert.equal(verifyTotp(secret,'12345',now),false);
 assert.equal(verifyTotp(secret,'000000',now+120000,1),false);
});
test('MFA secrets are encrypted at rest',()=>{
 const secret=newTotpSecret(),cipher=encryptWithKey(secret,'MFA_ENCRYPTION_KEY');
 assert.notEqual(cipher,secret);assert.equal(decryptWithKey(cipher,'MFA_ENCRYPTION_KEY'),secret);
});
