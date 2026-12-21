# Mauriskade–Webazi data processor agreement template

**Status:** Draft template for review and signature. This is not a signed agreement and is not legal advice. Complete every bracketed field before personal data processing is authorised.

## 1. Parties and roles

- **Controller:** Mauriskade Apartments / [registered legal name], [registration number and address] ("Controller").
- **Processor:** Webazi Digital Solutions / [registered legal name], [registration number and address] ("Processor").
- **Effective date:** [date].
- The Controller determines the purposes and means of processing tenant and property-management data. The Processor processes personal data only on documented Controller instructions, except where applicable law requires otherwise.

## 2. Subject matter, duration and purpose

The Processor provides development, hosting administration, maintenance, support, backup, security and incident-response services for the Mauriskade property-management platform. Processing continues for the service term and for any strictly necessary return/deletion or legal-hold period.

## 3. Processing details

- **Data subjects:** current/former tenants, applicants, authorised representatives, Controller staff and Processor support personnel.
- **Data categories:** names, national ID or equivalent identity details, phone/email, unit and tenancy details, signed agreements, rent/deposit/service/payment records, M-Pesa references/receipts, water-meter/recharge records, account/session data, audit and communication logs.
- **Operations:** collection, recording, hosting, retrieval, use for support, reconciliation, secure transmission, backup, restoration, return and deletion.
- **Purposes:** tenancy administration, rent/service collection, water-credit service, payment reconciliation, support, security, audit and legal compliance.

## 4. Documented instructions and confidentiality

The Processor shall:
1. process personal data only on documented Controller instructions;
2. ensure authorised personnel are bound by confidentiality and receive appropriate training;
3. not sell, advertise against, profile or independently reuse Controller data;
4. promptly tell the Controller if an instruction appears to breach applicable data-protection law.

## 5. Security measures

The Processor shall maintain appropriate technical and organisational safeguards, including:
- least-privilege named access and prompt removal of access when no longer needed;
- strong authentication, password hashing, session expiry and privileged-account MFA;
- encryption in transit and at rest, including field-level encryption for national ID details;
- secret management and rotation; no secrets in source control or client-side code;
- access, export and administrative audit trails;
- secure private agreement storage and encrypted backups;
- vulnerability management, tested recovery and change review.

The parties shall attach a current security schedule and record any agreed exceptions.

## 6. Subprocessors

The Processor shall not appoint or change a subprocessor without the Controller's prior written authorisation and shall ensure each approved subprocessor is bound by equivalent data-protection obligations.

Initial provider register to verify and complete:
- Supabase — database and private file storage; region: [confirm].
- Render — backend hosting; region: [confirm].
- Vercel — web delivery/hosting; region: [confirm].
- GitHub / GitHub Actions — source hosting and automated workflows/backups; region and data access: [confirm].
- Backblaze — encrypted backup storage; region: [confirm].
- OpenSMS — SMS delivery; processing location and retention: [confirm].
- Safaricom / Daraja — payment processing and callback information; terms: [confirm].
- Hydro IoT platform — meter and recharge processing; endpoint, hosting location and terms: [confirm].
- Webazi shared Daraja gateway — callback routing; role, access and retention: [document].

## 7. International transfers

The Processor shall not transfer or permit access to personal data outside Kenya unless the Controller has documented the applicable lawful transfer ground and safeguards, assessed onward transfers, and authorised the relevant provider/region. The parties shall maintain an up-to-date transfer register.

## 8. Data subject requests and assistance

The Processor shall promptly forward any access, correction, objection, restriction, portability or erasure request to the Controller and shall provide reasonable technical assistance. The Processor shall not independently decide a request unless instructed or legally required.

## 9. Personal data breaches

The Processor shall notify the Controller without undue delay and, where practicable, within the applicable 48-hour processor-to-controller period, provide known facts and updates, preserve evidence, contain the incident and cooperate with the Controller's statutory notification and remediation duties.

## 10. DPIA, compliance and audits

The Processor shall assist with DPIAs, regulator enquiries, security assessments and reasonable audits. The parties shall maintain evidence of security controls, subprocessor authorisations, training, access reviews, incidents and transfer safeguards.

## 11. Return and deletion

At the end of the services, the Processor shall, at the Controller's choice, return or securely delete personal data and copies, except where applicable law requires retention. Backup copies shall expire under the approved retention schedule and shall not be restored to production without reapplying deletions and restrictions.

## 12. Controller responsibilities

The Controller remains responsible for lawful basis, transparent notices, data minimisation, retention decisions, ODPC registration, responding to data subjects and regulator notifications. The Controller shall issue documented instructions and ensure that data collection (including national ID collection) is necessary and proportionate.

## 13. Signatures

**For Mauriskade Apartments (Controller)**

Name: [authorised signatory]  
Title: [title]  
Signature: ____________________  
Date: ____________________

**For Webazi Digital Solutions (Processor)**

Name: [authorised signatory]  
Title: [title]  
Signature: ____________________  
Date: ____________________
