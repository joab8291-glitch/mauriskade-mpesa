# Mauriskade data protection impact assessment (DPIA)

**Status:** Initial screening draft; controller approval and legal review required. Complete before treating this as a final DPIA.

## Processing description

The Mauriskade property-management platform processes tenant identity and contact details, tenancy and agreement records, rent/deposit/service ledgers, M-Pesa payment references and receipts, water-meter identifiers and recharge tokens, staff account data, audit events and resident communications. Processing supports tenancy administration, rent collection, service delivery, payment reconciliation, security, dispute handling and statutory record keeping.

## Data subjects and systems

- Current and former tenants and authorised tenant representatives.
- Property management, finance, caretaker and technical support staff.
- Backend API hosted on Render; PostgreSQL and private agreement storage on Supabase; customer/admin pages on Vercel; source and automation on GitHub Actions.
- External payment and service providers include Safaricom/Daraja, the shared Webazi payment gateway, Hydro, OpenSMS and Backblaze backup storage.

## Necessity and proportionality questions for controller sign-off

1. Is a national ID number necessary for every tenancy, or can it be collected only where identity verification or the tenancy agreement requires it?
2. Can a partial identifier or verification outcome be retained instead of the complete ID number?
3. Which management roles genuinely need to see the full ID, and can all other screens show only a masked value?
4. Which tenancy, agreement, payment and communication fields are mandatory, and which should be optional?
5. Are the purposes, lawful bases, notices and processor instructions documented for each data category?
6. Have the actual provider regions, subprocessors and cross-border transfer safeguards been verified and recorded?

## Main risks and mitigations

| Risk | Current assessment | Required mitigation |
|---|---|---|
| Exposure of plaintext national IDs | High: database field is currently plaintext. | Encrypt at application level with a separately managed key; mask by default; audit reveal/export; rotate key with tested migration. |
| Duplicate or incorrect water issuance | High: retry and mismatch paths could issue again. | Persist Hydro token immediately; block retry when a token exists or amount mismatches; require exact meter/amount record match. |
| Hydro bearer-token interception | High if the configured API endpoint is HTTP. | HTTPS or private encrypted tunnel; rotate token after transport change; never send bearer credentials over plain HTTP. |
| Overbroad staff/admin access | Medium to high depending on role assignments. | Named accounts, least privilege, MFA/TOTP for privileged accounts, independent approvals and access reviews. |
| Excess retention of audit, message and ex-tenant data | Medium. | Controller-approved retention schedule, request register, purge/anonymisation job and backup expiry process. |
| Processor or cross-border processing uncertainty | Medium. | Written processor agreements, provider/subprocessor list, region evidence and transfer safeguards. |
| Incomplete breach response | High governance impact. | Adopt the breach plan, appoint named contacts, test notification and escalation timings. |

## Required evidence before sign-off

- ODPC registration certificates for Mauriskade as controller and Webazi as processor. Property management is a non-exempt mandatory-registration category regardless of turnover or employee count; confirm each entity's current certificate and registered processing purpose.
- Approved lawful-purpose and lawful-basis register.
- Signed controller–processor agreement between Mauriskade and Webazi.
- Provider/subprocessor agreements and current region/transfer evidence.
- Completed retention schedule and evidence of purge/backup-expiry tests.
- Implemented ID encryption/masking and access-view audit trail.
- Privileged-account MFA and independent approval evidence.
- Completed breach-response tabletop exercise.
- Security test results and payment reconciliation test evidence.

## ODPC registration note

The ODPC's published FAQ and the Third Schedule to the Data Protection (Registration of Data Controllers and Data Processors) Regulations, 2021 list property management (including selling land) as a non-exempt mandatory-registration category regardless of annual turnover/revenue and employee count. Mauriskade should verify its controller registration and Webazi should verify its processor registration for the processing it performs. Official references: [ODPC FAQ](https://www.odpc.go.ke/faqs/) and [Registration Regulations, 2021](https://odpc.go.ke/wp-content/uploads/2024/03/THE-DATA-PROTECTION-REGISTRATION-OF-DATA-CONTROLLERS-AND-DATA-PROCESSORS-REGULATIONS-2021.pdf).

## Decision

This screening identifies high-risk processing due to national ID documents, signed tenancy agreements, payment records and external processors. Mauriskade management should determine, with its data-protection adviser, whether a full DPIA is legally required and approve the mitigations before sign-off.

## Security controls added in the December 2026 review branch

The following application controls are now implemented in the `security-review-2026-12` branch, pending the deployment prerequisites in `DATA_PROTECTION_IMPLEMENTATION_RUNBOOK.md`:

- AES-256-GCM field-level encryption for National ID values, a one-time transactional migration from the legacy plaintext column, masked default display, and an owner-only audited reveal.
- Individual owner accounts with TOTP, encrypted MFA secrets and an option to disable the legacy shared owner key after enrolment.
- Authenticated tenant data exports and a privacy-request register for access, export, correction, restriction and erasure.
- Owner review, export completion and controlled erasure. Erasure is blocked by active tenancies, unapproved retention policies, disputes, pending approvals or unresolved payment/recharge records; financial ledgers are preserved.
- Configurable scheduled retention policies and a weekly GitHub Actions job. Personal-data purge policies remain disabled until Mauriskade approves the retention periods and legal basis.
- Maker/checker enforcement for financial approvals and audit events for personal-data reads, National ID reveals and exports.

These controls do not remove the need for Mauriskade to approve retention periods, configure and safeguard both encryption keys, run the legacy-ID migration, create and enrol named owner accounts, configure the scheduled job secret, verify processor agreements/provider regions and confirm ODPC registration. Correction and restriction requests still require a human management decision and appropriate follow-through; the system does not automatically change tenancy data solely from a free-text request.
