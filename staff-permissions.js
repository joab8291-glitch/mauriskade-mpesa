function staffRouteAllowed(role, method, path) {
 const p=String(path||'').replace(/\/+$/,'')||'/';
 const verb=String(method||'').toUpperCase();
 if(['/staff/me','/staff/change-password','/staff/logout','/staff/mfa/setup','/staff/mfa/verify'].includes(p))return true;
 if(role==='owner'&&(p==='/staff'||p.startsWith('/staff/')||p.startsWith('/rent/')||/^\\/tenant-accounts(?:\\/|$)/.test(p)||p==='/meters/sync'||p==='/logins/create'))return true;
 if(!p.startsWith('/rent/'))return false;
 if(role==='caretaker')return verb==='GET'&&/^\/rent\/(leases|properties|units|occupancy)$/.test(p);

 // Owner-only controls are never available to staff sessions.
 const ownerOnly=(verb==='GET'&&/^\/rent\/(backups\/(export|status)|settings)$/.test(p))||
  (verb==='POST'&&/^\/rent\/(backups\/verify|notifications\/test|notifications\/templates\/[^/]+\/[^/]+\/approve|c2b\/register)$/.test(p))||
  (verb==='PATCH'&&/^\/rent\/(settings|terms)$/.test(p));
 if(ownerOnly)return false;

 if(role==='manager'){
  // Explicit allowlist: newly added routes and unlisted HTTP methods are denied
  // until their permission requirements have been reviewed.
  const getAllowed=[
   /^\/rent\/(meters|properties|units|occupancy|leases)$/,
   /^\/rent\/payments\/reports$/,
   /^\/rent\/reports\/ageing(\.csv)?$/,
   /^\/rent\/(reminders|communications|disputes|approvals|followups|followups\/assignees|notices|terms|notifications\/config|notifications\/templates)$/,
   /^\/rent\/service-ledger\/[^/]+$/,
   /^\/rent\/leases\/[^/]+\/scheduled-changes$/,
   /^\/rent\/agreements\/[^/]+$/,
   /^\/rent\/agreements\/[^/]+\/file$/
  ];
  const postAllowed=[
   /^\/rent\/properties$/,
   /^\/rent\/units(\/sync)?$/,
   /^\/rent\/leases$/,
   /^\/rent\/leases\/[^/]+\/generate$/,
   /^\/rent\/leases\/[^/]+\/(transfer|scheduled-changes|notice-date)$/,
   /^\/rent\/approvals$/,
   /^\/rent\/reminders\/[^/]+\/retry$/,
   /^\/rent\/settlements\/[^/]+$/,
   /^\/rent\/disputes\/[^/]+$/,
   /^\/rent\/payment-plans\/[^/]+$/,
   /^\/rent\/notices\/[^/]+(\/send)?$/,
   /^\/rent\/service-charges\/[^/]+$/,
   /^\/rent\/service-reallocations\/[^/]+$/,
   /^\/rent\/agreements\/[^/]+$/,
   /^\/rent\/agreements\/[^/]+\/issue$/
  ];
  const patchAllowed=[
   /^\/rent\/leases\/[^/]+$/,
   /^\/rent\/units\/[^/]+$/,
   /^\/rent\/disputes\/[^/]+$/,
   /^\/rent\/followups\/[^/]+$/,
   /^\/rent\/notifications\/templates\/[^/]+\/[^/]+$/
  ];
  if(verb==='GET')return getAllowed.some(re=>re.test(p));
  if(verb==='POST')return postAllowed.some(re=>re.test(p));
  if(verb==='PATCH')return patchAllowed.some(re=>re.test(p));
  return false;
 }

 if(role!=='finance')return false;
 const getAllowed=[
  /^\/rent\/(meters|properties|units|occupancy|leases|payments\/(all|unallocated|reports)|combined-payments|water-transactions\/[^/]+\/receipt|receipts|receipts\/[^/]+\/pdf|reports|reports\/export|reports\/ageing(\.csv)?|reports\/extended|deposits\/[^/]+|deposits\/refunds\/pending|approvals|settlements|settlements\/[^/]+\/statement(\.pdf)?|payment-plans|disputes|followups(\/assignees)?|bank-imports|bank-imports\/[^/]+\/lines|credit-refunds|service-ledger\/[^/]+|terms)$/
 ];
 const postAllowed=[
  /^\/rent\/payments\/manual$/,
  /^\/rent\/payments\/[^/]+\/reconcile$/,
  /^\/rent\/deposits\/[^/]+\/receive$/,
  /^\/rent\/deposits\/refunds\/[^/]+\/mark-paid$/,
  /^\/rent\/approvals(\/[^/]+\/decide)?$/,
  /^\/rent\/bank-imports$/,
  /^\/rent\/bank-lines\/[^/]+\/(match|post)$/,
  /^\/rent\/payment-plans\/[^/]+\/installments\/[^/]+\/mark-paid$/,
  /^\/rent\/credit-refunds\/[^/]+\/mark-paid$/,
  /^\/rent\/settlements\/[^/]+$/,
  /^\/rent\/payment-plans\/[^/]+$/,
  /^\/rent\/disputes\/[^/]+$/,
  /^\/rent\/service-payments\/[^/]+$/,
  /^\/rent\/combined-payments\/[^/]+\/reconcile$/
 ];
 const patchAllowed=[
  /^\/rent\/payments\/reports\/[^/]+$/,
  /^\/rent\/disputes\/[^/]+$/,
  /^\/rent\/followups\/[^/]+$/
 ];
 if(verb==='GET')return getAllowed.some(re=>re.test(p));
 if(verb==='POST')return postAllowed.some(re=>re.test(p));
 if(verb==='PATCH')return patchAllowed.some(re=>re.test(p));
 return false;
}
module.exports = { staffRouteAllowed };
