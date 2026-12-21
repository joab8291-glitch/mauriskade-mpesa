# Mauriskade data-protection implementation runbook

This runbook covers the controls added on the `security-review-2026-12` branch. Apply the steps in order. Do not deploy the branch to production until the encryption keys and database migration are ready.

## 1. Create independent encryption keys

Generate two different 32-byte keys on a trusted workstation:

```bash
openssl rand -base64 32
openssl rand -base64 32
```

Store the first as `NATIONAL_ID_ENCRYPTION_KEY` and the second as `MFA_ENCRYPTION_KEY` in the backend host's secret/environment settings. Do not reuse keys, commit them, send them in chat, or store them in PostgreSQL. Back them up in the organisation's approved secrets vault. Loss of the National ID key makes encrypted IDs unrecoverable; loss of the MFA key prevents TOTP verification until a controlled owner recovery is completed.

## 2. Apply database changes and migrate existing IDs

1. Take and verify an encrypted database backup.
2. Apply `migrations/20261222_data_protection_controls.sql` and confirm the earlier `migrations/20261221_staff_login_lockout.sql` is applied.
3. Deploy the application code with both encryption keys present. New tenancy creation fails closed if the National ID key is missing.
4. Run once from a trusted environment with production `DATABASE_URL` and `NATIONAL_ID_ENCRYPTION_KEY`:

   ```bash
   node scripts/migrate-national-ids.js
   ```

5. Confirm the output reports `status: complete` and `plaintextColumnDropped: true`. The script encrypts all remaining legacy IDs inside a transaction, verifies no non-empty plaintext values remain, and only then drops the legacy plaintext column.
6. Confirm the tenancy list shows masked IDs and that a named owner can reveal an ID. Confirm the reveal is present in `admin_actions`.

Do not rotate `NATIONAL_ID_ENCRYPTION_KEY` without a planned decrypt/re-encrypt migration. Keep a secure key backup.

## 3. Create named owner accounts and enforce TOTP

1. Keep `REQUIRE_NAMED_OWNER_MFA=false` during bootstrap. Sign in using the existing owner access method.
2. In Management → Operations → Individual staff access, create an account with role `Owner`. Use an individual username and share its one-time temporary password securely.
3. Confirm `MFA_ENCRYPTION_KEY` is configured. Sign in through Individual Account. The first sign-in starts TOTP enrolment; add the displayed secret to an authenticator app and enter its current six-digit code.
4. Complete the temporary-password change and sign in again using a fresh authenticator code. Confirm owner-only pages and actions work.
5. Create and enrol a second named owner account if operationally possible, so there is a controlled recovery path.
6. Set `REQUIRE_NAMED_OWNER_MFA=true` in the backend environment. This disables the legacy shared owner key. Confirm a named owner with a valid TOTP can sign in and the legacy key is rejected.

TOTP secrets are encrypted at rest with the separate MFA key. The login code is time-based, accepts a narrow clock-drift window and stores the last accepted counter so the same code cannot be replayed. Keep backend clocks synchronised.

## 4. Tenant privacy requests and exports

- Tenants sign in and use the privacy-request area under their rent account to request access, export, correction, restriction or erasure. They can download their own JSON data export directly.
- Owners review the request queue, record the decision and a reason, and prepare an export for access/export requests. Completing an export request updates its status and writes an audit event.
- Correction and restriction requests are recorded for owner review; they are not blindly applied from free-text tenant input.
- Erasure is a controlled owner action. It requires an approved request, an ended tenancy, both relevant retention policies enabled and elapsed, and no open dispute or pending financial approval. The process disables portal access, removes eligible direct identifiers and communication content, and preserves rent/payment/deposit/water ledgers.
- If records must be retained, explain the reason in the request response and keep the retained information restricted to that purpose.

## 5. Configure automated retention

The weekly `.github/workflows/data-retention.yml` job requires the protected GitHub Actions secret `DATABASE_URL`. Add it under repository Actions secrets; use the production database connection string and do not place it in workflow YAML.

The policy table is the source of truth. The seeded policies are:

| Category | Initial setting | Notes |
|---|---|---|
| Expired tenant/staff sessions | Enabled, 90 days after expiry | Routine cleanup. |
| Failed authentication audit | Disabled, 365 days | Enable only after approving security-log retention. |
| Ended-tenancy National ID | Disabled, 2,555 days | Draft only; requires controller approval. |
| Ended-tenancy contact details | Disabled, 2,555 days | Draft only; anonymises lease/meter contacts and disables portal access. |

An owner can update a policy in Management → Individual staff access → Automated retention policies. Enabling a personal-data purge requires a recorded approval/legal-basis note. The 2,555-day seed is not a legal determination; Mauriskade must approve the period first.

Run the job manually only after confirming the backup, approved policies and database target:

```bash
node scripts/run-data-retention.js
```

The job writes an audit event with the categories and row counts processed. It does not delete financial ledgers or signed agreements. Those need their own controller-approved retention and legal-hold rules.

## 6. Independent financial approvals and audit trail

Financial approval requests store the requester identity. The API rejects a decision by the same actor, and PostgreSQL enforces `decided_by <> requested_by` for new/updated decisions. Keep separate owner, manager and finance logins; do not share accounts.

Successful reads of tenant/payment-linked admin routes, full tenancy records, National ID reveals, privacy-request queue views and exports are recorded in `admin_actions`. The audit stores route/record context, not National ID values or TOTP secrets. Restrict direct database access to the audit table.

## 7. Verification

Run in CI or a clean checkout:

```bash
npm ci
npm test
node --check server.js
node --check rent.js
node --check rent-workflows.js
node --check scripts/migrate-national-ids.js
node --check scripts/run-data-retention.js
```

Do not run destructive retention or National ID migration scripts against production until the production backup has been verified and the exact target database has been confirmed.


## 8. Temporary Hydro HTTP compatibility

The backend continues to prefer HTTPS and blocks plain HTTP by default. If the Hydro provider currently exposes only an HTTP endpoint, the backend can be explicitly configured with `ALLOW_INSECURE_HYDRO_HTTP=true` and the exact `HYDRO_BASE_URL=http://...` supplied by the provider. This is a documented security exception, not an encrypted connection: the Hydro bearer token, meter data and recharge requests can be observed or modified in transit. Enable it only for a controlled temporary test or a trusted private network/VPN, restrict outbound access to the provider host, monitor requests, and disable the flag as soon as Hydro HTTPS or a private encrypted tunnel is available. Never use HTTP over public/untrusted Wi-Fi or networks.
