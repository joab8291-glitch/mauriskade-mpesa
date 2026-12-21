# Mauriskade data retention and erasure plan

**Status:** Operational draft for approval by Mauriskade Apartments as data controller. This document does not itself delete records or replace legal review.

## Principles

- Keep personal data only for a defined property-management, accounting, payment-reconciliation, dispute, security or legal purpose.
- Do not delete or rewrite financial ledger entries merely to fulfil an erasure request. Where a ledger must be retained, restrict access and remove or anonymise unrelated identity fields where lawful.
- A legal hold, unresolved M-Pesa/Hydro reconciliation, tenancy dispute, audit or statutory requirement pauses deletion of the affected records only.
- Record every access, export, correction, restriction and erasure request, the decision, the actor and completion date.

## Record classes and review actions

| Record class | Operational rule | Review / disposal action |
|---|---|---|
| Customer and staff sessions | Expire according to configured session lifetime; expired sessions should be purged routinely. | Delete expired sessions and revoke sessions immediately on account disablement or password reset. |
| Tenant identity (including national ID) | Keep only while needed to identify and administer a tenancy and for any justified post-tenancy legal or dispute period. | At tenancy closure, review necessity; after the approved period, securely erase or irreversibly anonymise the ID field where no hold applies. |
| Tenancy agreements and supporting documents | Keep for the tenancy and the approved post-tenancy contractual, dispute and statutory period. | Review closed tenancies periodically; securely delete files and derived copies when the period expires and no hold applies. |
| Rent, deposit, water, service and M-Pesa ledgers | Preserve accurate financial history for applicable accounting, tax and dispute requirements. | Do not hard-delete ledger history. Restrict access; apply approved redaction/anonymisation to direct identifiers when lawful. |
| Audit and security events | Retain only as long as needed for accountability, fraud/security investigation and legal obligations. | Approve a fixed period with the controller, then purge or anonymise. |
| Communication and SMS delivery logs | Retain only for proof of delivery, tenancy administration and dispute handling. | Minimise message content and recipient details; expire after the controller-approved period. |
| Encrypted database backups | Current backup workflow documents a 90-day retention window. | Expire backups at the end of the configured window; apply the same access controls to restore copies. |
| Build and operational logs | Avoid personal data and secrets; retain only for security and troubleshooting. | Review provider retention settings and remove accidental personal data promptly. |

**Important:** The exact retention period for tenancy agreements, national IDs, audit records and communications must be approved by Mauriskade's controller after checking applicable statutory limitation, tax and tenancy requirements. Do not invent or automate a deletion period until that approval is recorded.

## Data subject request workflow

1. Receive and timestamp the request through the management contact channel.
2. Verify the requester without collecting an unnecessary additional identity document.
3. Identify the relevant tenant, tenancy, payment, agreement and communication records.
4. Record the request in a restricted request register; do not put full ID numbers in the register.
5. Assess access, correction, objection, restriction, portability or erasure separately.
6. Check legal/accounting retention and active dispute/payment holds.
7. Complete approved changes, or document why some records must be retained.
8. Notify the requester within the applicable statutory period and record completion.
9. If a backup still contains the data, record its expiry date and ensure it is not restored into production without the same deletion being re-applied.

## Minimum request register fields

Request ID, date received, request type, verified requester reference (not full ID), affected tenancy/account IDs, assigned officer, legal-hold check, decision, reasons, date completed, response date and evidence reference.

## Implementation status

- Session expiry and tenant portal ID-field exclusion are implemented.
- Backup retention is configured in the backup workflow and documented as 90 days.
- A full automated purge/anonymisation job for historic audit, communication, payment payload and ex-tenant records is **not yet implemented**.
- An export/erasure request workflow and restricted request register are **not yet implemented**.
- National ID is currently stored as plaintext in the tenancy database; encryption-at-rest at the application-field level is **not yet implemented**. Restrict access and do not export this field until the encryption and masking change is completed.
