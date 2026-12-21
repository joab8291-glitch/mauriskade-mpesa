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

## Implementation status (security-review branch)

- Tenant and staff sessions are eligible for scheduled cleanup after the configured expiry window. The weekly job reads the database policy table.
- National ID is now stored as AES-256-GCM authenticated ciphertext in `rent_leases.national_id_ciphertext`. The API returns only a mask; the full value is available only through an owner-only reveal endpoint, with a recorded audit event.
- Existing plaintext National IDs require the one-time `scripts/migrate-national-ids.js` migration. It refuses to run without a valid encryption key, migrates within a transaction, verifies no plaintext values remain, and only then drops the legacy column.
- Tenant self-service supports authenticated data export and submission/status tracking for access, export, correction, restriction and erasure requests. Owners can review requests and prepare an export. Export and reveal operations are audited.
- Erasure completion is owner-only, requires an approved request, an ended tenancy, elapsed controller-approved retention periods, and no open dispute or pending financial approval. It removes eligible direct identifiers and portal access while preserving financial ledgers.
- The weekly GitHub Actions retention workflow executes enabled policies from `privacy_retention_policies`. Expired sessions are enabled by default. National ID and former-tenant contact-data deletion/anonymisation policies are deliberately **disabled by default** until Mauriskade approves the actual retention periods and legal basis. Owner accounts can configure the policy after that approval.
- Named owner staff accounts and TOTP are implemented. MFA secrets are encrypted with a separate key. The legacy shared owner key can be disabled using `REQUIRE_NAMED_OWNER_MFA=true` after at least one owner account has enrolled and tested TOTP.
- Financial approvals reject self-approval in application logic and have a database-level maker/checker constraint. A requester cannot approve their own financial action.
- Personal-data access, National ID reveals, privacy queue views, and data/report exports are written to the admin audit log.

## Deployment and controller decisions still required

1. Generate and configure independent `NATIONAL_ID_ENCRYPTION_KEY` and `MFA_ENCRYPTION_KEY` values in the backend secret store. Never commit them or put them in a database table.
2. Apply `migrations/20261222_data_protection_controls.sql` and the existing staff-login-lockout migration before deploying the new application code.
3. Run `node scripts/migrate-national-ids.js` once with production `DATABASE_URL` and `NATIONAL_ID_ENCRYPTION_KEY`. Confirm the script reports completion and that the legacy plaintext column has been dropped.
4. Create and test at least one named owner account, complete TOTP enrolment, then set `REQUIRE_NAMED_OWNER_MFA=true` in the backend environment. Keep a documented, controlled recovery procedure for loss of the authenticator device.
5. Add the protected GitHub Actions secret `DATABASE_URL` so the scheduled retention workflow can connect. The workflow is not active until this secret exists.
6. Mauriskade, as controller, must approve retention periods and legal bases before enabling the national-ID and former-tenant contact-data policies. The seeded 2,555-day value is a draft configuration, not a legal conclusion.
7. Confirm the ODPC registration position, provider regions/international-transfer safeguards and signed processor agreements separately.

This implementation does not automatically erase signed tenancy agreements or accounting/payment ledgers. Those categories require a separately approved schedule and legal-hold process. It also does not replace identity verification, statutory response deadlines or controller review of each request.
