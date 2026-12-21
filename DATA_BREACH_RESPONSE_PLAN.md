# Mauriskade data breach response plan

**Status:** Draft operating procedure. Mauriskade Apartments must appoint named incident leads and confirm current ODPC notification requirements before relying on this plan.

## Roles to assign before production sign-off

- **Data controller / incident decision-maker:** Mauriskade Apartments management — name and 24-hour contact to be recorded.
- **Technical processor lead:** Webazi Digital Solutions — named engineer and 24-hour contact to be recorded.
- **Provider escalation contacts:** Supabase, Render, Vercel, Safaricom, Hydro, OpenSMS, Backblaze and GitHub — current support/security channels to be recorded in the private incident register.
- **Legal / DPO adviser:** name and contact to be recorded by the controller.

Do not publish personal contact numbers or emergency credentials in this repository.

## What counts as an incident

Suspected or confirmed loss, unauthorised access, disclosure, alteration or destruction of tenant identity details, national IDs, tenancy agreements, rent/deposit/payment records, credentials, session tokens, M-Pesa callback data, Hydro tokens or backups.

## First response

1. **Contain:** disable compromised accounts/tokens, revoke sessions, restrict affected endpoints or storage, and isolate affected systems where necessary. Do not destroy evidence.
2. **Preserve:** record discovery time, affected systems, relevant request IDs, audit entries, provider alerts and a cryptographic hash of collected evidence. Keep secrets and full ID values out of incident tickets.
3. **Assess:** identify data subjects, data categories, approximate volume, access path, likely consequences, encryption status, whether data was exfiltrated, and whether the issue is ongoing.
4. **Escalate:** the processor informs the controller without undue delay and, where practicable, within the 48-hour processor-to-controller period referenced in the applicable Kenyan framework. The controller assesses and makes any regulator/data-subject notification.
5. **Notify:** where the statutory threshold is met, the controller notifies the Office of the Data Protection Commissioner within the applicable statutory period (the 72-hour period referenced for reportable breaches) and informs affected individuals where required. Confirm the current legal trigger and method with the controller's adviser/ODPC.
6. **Remediate:** patch the cause, rotate affected credentials, validate logs and access controls, restore safely if needed, and monitor for recurrence.
7. **Close:** document root cause, impact, notifications, remedial actions, lessons learned and approval to close.

## Incident record

Incident ID; discovery time and time zone; reporter; systems/providers; affected data categories; estimated affected people; containment time; evidence references; risk assessment; controller decision; regulator/data-subject notification decision and timestamps; provider notifications; credential rotations; remediation; closure approval.

## Specific Mauriskade response checks

- If the Hydro token or HTTP API channel is exposed, suspend Hydro calls, request token revocation/reissue from Hydro, and verify that the production backend uses HTTPS or a private encrypted tunnel before resuming.
- If a Supabase service credential is exposed, rotate it and inspect database/storage access logs and RLS/service-role usage.
- If a GitHub Actions secret or backup key is exposed, revoke it, rotate the backup encryption key, assess all backup copies and run a clean recovery test.
- If an OpenSMS token is exposed, revoke it with the provider and assess message history and recipient exposure.
- If tenant login/session data is exposed, revoke affected sessions and force password resets where warranted.
- If M-Pesa callback credentials are exposed, rotate the callback secret and reconcile affected payments against Safaricom records before issuing any water credit.

## Tabletop exercise

Run and record a tabletop exercise at least annually and after a material architecture/provider change. Test one tenant-ID exposure and one payment-token compromise scenario.
