function staffRouteAllowed(role, method, path) {
 const p=String(path||'').replace(/\/+$/,'')||'/';
 if(['/staff/me','/staff/change-password','/staff/logout'].includes(p))return true;
 if(!p.startsWith('/rent/'))return false;
 if(role==='caretaker')return method==='GET'&&/^\/rent\/(leases|properties|units|occupancy)$/.test(p);
 const ownerOnly=(method==='GET'&&/^\/rent\/(backups\/(export|status)|settings)$/.test(p))||(method==='POST'&&/^\/rent\/(backups\/verify|notifications\/test|notifications\/templates\/[^/]+\/[^/]+\/approve|c2b\/register)$/.test(p))||(method==='PATCH'&&/^\/rent\/(settings|terms)$/.test(p));
 if(ownerOnly)return false;
 // Managers coordinate rent operations but cannot perform or inspect finance-only
 // payment reconciliation, receipt, refund, or full financial reporting actions.
 if(role==='manager'){
  const financeOnlyGet=/^\/rent\/(payments\/(all|unallocated)|receipts(\/[^/]+\/pdf)?|reports(\/export|\/extended)?|deposits\/refunds\/pending|credit-refunds)$/.test(p);
  const financeOnlyPost=/^\/rent\/(payments\/manual|payments\/[^/]+\/reconcile|deposits\/[^/]+\/receive|credit-refunds\/[^/]+\/cancel)$/.test(p);
  const financeOnlyPatch=/^\/rent\/payments\/reports\/[^/]+$/.test(p);
  if((method==='GET'&&financeOnlyGet)||(method==='POST'&&financeOnlyPost)||(method==='PATCH'&&financeOnlyPatch))return false;
  return true;
 }
 if(role!=='finance')return false;
 const getAllowed=[/^\/rent\/(meters|properties|units|occupancy|leases|payments\/(all|unallocated|reports)|receipts|receipts\/[^/]+\/pdf|reports|reports\/export|reports\/ageing(\.csv)?|reports\/extended|deposits\/[^/]+|deposits\/refunds\/pending|approvals|settlements|settlements\/[^/]+\/statement(\.pdf)?|payment-plans|disputes|followups(\/assignees)?|bank-imports|bank-imports\/[^/]+\/lines|credit-refunds|service-ledger\/[^/]+|terms)$/];
 const postAllowed=[/^\/rent\/payments\/manual$/,/^\/rent\/payments\/[^/]+\/reconcile$/,/^\/rent\/deposits\/[^/]+\/receive$/,/^\/rent\/deposits\/refunds\/[^/]+\/mark-paid$/,/^\/rent\/approvals(\/[^/]+\/decide)?$/,/^\/rent\/bank-imports$/,/^\/rent\/bank-lines\/[^/]+\/(match|post)$/,/^\/rent\/payment-plans\/[^/]+\/installments\/[^/]+\/mark-paid$/,/^\/rent\/credit-refunds\/[^/]+\/mark-paid$/,/^\/rent\/settlements\/[^/]+$/,/^\/rent\/payment-plans\/[^/]+$/,/^\/rent\/disputes\/[^/]+$/,/^\/rent\/service-payments\/[^/]+$/];
 const patchAllowed=[/^\/rent\/payments\/reports\/[^/]+$/,/^\/rent\/disputes\/[^/]+$/,/^\/rent\/followups\/[^/]+$/];
 if(method==='GET')return getAllowed.some(re=>re.test(p));
 if(method==='POST')return postAllowed.some(re=>re.test(p));
 if(method==='PATCH')return patchAllowed.some(re=>re.test(p));
 return false;
}
module.exports = { staffRouteAllowed };
