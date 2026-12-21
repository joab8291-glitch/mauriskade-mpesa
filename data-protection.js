'use strict';
const crypto = require('crypto');
function keyFromEnv(name) {
  const raw = String(process.env[name] || '').trim();
  if (!raw) throw new Error(name + ' is required for this operation.');
  let key;
  if (/^[a-f0-9]{64}$/i.test(raw)) key = Buffer.from(raw, 'hex');
  else { try { key = Buffer.from(raw, 'base64'); } catch { key = Buffer.alloc(0); } }
  if (!key || key.length !== 32) throw new Error(name + ' must be a 32-byte base64 or 64-character hex key.');
  return key;
}
function encryptWithKey(value, keyName) {
  if (value == null || String(value).trim() === '') return null;
  const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', keyFromEnv(keyName), iv);
  const ciphertext = Buffer.concat([cipher.update(String(value).trim(), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ciphertext.toString('base64url')].join('.');
}
function decryptWithKey(value, keyName) {
  if (!value) return null;
  const [version, ivText, tagText, dataText] = String(value).split('.');
  if (version !== 'v1' || !ivText || !tagText || !dataText) throw new Error('Encrypted personal-data value has an unsupported format.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyFromEnv(keyName), Buffer.from(ivText, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagText, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(dataText, 'base64url')), decipher.final()]).toString('utf8');
}
const encryptNationalId = value => encryptWithKey(value, 'NATIONAL_ID_ENCRYPTION_KEY');
const decryptNationalId = value => decryptWithKey(value, 'NATIONAL_ID_ENCRYPTION_KEY');
const maskNationalId = value => { const s=String(value||''); return s ? '•'.repeat(Math.max(0,s.length-3))+s.slice(-3) : null; };
const B32='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Encode(buf) { let bits=0,value=0,out=''; for(const byte of buf){value=(value<<8)|byte;bits+=8;while(bits>=5){out+=B32[(value>>>(bits-5))&31];bits-=5;}} if(bits)out+=B32[(value<<(5-bits))&31]; return out; }
function base32Decode(text) { let bits=0,value=0,out=[]; for(const c of String(text||'').toUpperCase().replace(/=+$/,'')){const n=B32.indexOf(c);if(n<0)throw new Error('Invalid TOTP secret.');value=(value<<5)|n;bits+=5;if(bits>=8){out.push((value>>>(bits-8))&255);bits-=8;}}return Buffer.from(out); }
function newTotpSecret(){return base32Encode(crypto.randomBytes(20));}
function totpCode(secret,now=Date.now()){const key=base32Decode(secret),msg=Buffer.alloc(8);msg.writeBigUInt64BE(BigInt(Math.floor(now/30000)));const h=crypto.createHmac('sha1',key).update(msg).digest(),o=h[h.length-1]&15;return String((h.readUInt32BE(o)&0x7fffffff)%1000000).padStart(6,'0');}
function findTotpCounter(secret,token,now=Date.now(),window=1,afterCounter=-1){if(!secret||String(secret).length<16||!/^\d{6}$/.test(String(token||'')))return null;const supplied=Buffer.from(String(token));const current=Math.floor(now/30000);for(let drift=-window;drift<=window;drift++){const counter=current+drift;if(counter<=Number(afterCounter))continue;const expected=Buffer.from(totpCode(secret,counter*30000));if(crypto.timingSafeEqual(expected,supplied))return counter;}return null;}
function verifyTotp(secret, token, now=Date.now(), window=1){return findTotpCounter(secret,token,now,window,-1)!==null;}
module.exports={encryptNationalId,decryptNationalId,maskNationalId,newTotpSecret,totpCode,findTotpCounter,verifyTotp,encryptWithKey,decryptWithKey};
