# Mauriskade M-Pesa payment recovery

## Production shortcode

The Mauriskade production PayBill is **4028975**. The application must read it from the `MPESA_SHORTCODE` environment variable; do not hardcode a shortcode in individual payment or recovery modules. Confirm the Render production value before deployment.

## Durable STK payment references

Every new water, rent-only, and combined rent/water STK intent now receives a random, uppercase alphanumeric payment reference before the Daraja request is sent. The reference is stored in the relevant ledger row(s) and sent as Daraja `AccountReference` (within the 12-character STK limit). It is returned to the tenant on accepted and ambiguous requests so it can be quoted during reconciliation.

The reference is not proof of payment. It is a correlation key that makes a later Safaricom transaction-status result or merchant statement easier to match to the exact payment intent. Existing historical rows remain nullable; the schema adds the columns and unique partial indexes without rewriting old payments.

## Remaining Safaricom dependency for fully automated receipt recovery

A request that times out before Daraja returns a `CheckoutRequestID` cannot be recovered with STK Push Query alone. To verify a tenant-supplied M-Pesa receipt, Safaricom must enable the merchant's Transaction Status API and provide the required initiator configuration. The integration requires:

- `Initiator` name approved for the production shortcode.
- RSA-encrypted `SecurityCredential` generated using Safaricom's applicable production certificate; never store the clear initiator password in source control.
- Safaricom approval for Transaction Status Query against the production shortcode and the intended transaction classes.
- Public HTTPS result and queue-timeout callback URLs registered/accepted by Safaricom.
- A confirmed callback payload contract and a production test transaction agreed with Safaricom.

Transaction Status Query is asynchronous: an HTTP acknowledgement is not the transaction result. Mauriskade must only reconcile after validating the asynchronous result callback against the saved payment intent, expected shortcode/credit party, amount, payer, timestamp, bill reference/payment reference where supplied, and global receipt uniqueness. A result callback timeout or malformed result must remain unresolved, never be treated as a failed payment.

The Daraja Pull Transactions API is documented for C2B Paybill/Till transaction retrieval and should not be assumed to recover STK Push transactions. Safaricom must confirm whether it is enabled for this shortcode and which transaction types it returns before it is used as an automated source.

## Safety rules

- Never retry an STK request whose outcome is uncertain; a second prompt could charge the tenant twice.
- Never mark a payment failed from an HTTP timeout, a missing callback, or a query acknowledgement.
- A confirmed success must reconcile each linked service ledger exactly once; a combined payment must never issue water twice.
- Receipt uniqueness is global across water, rent, and combined ledgers.
- If the provider supplies no callback, no checkout ID, no receipt, and no independent merchant transaction feed, the application cannot infer whether money moved. Keep the intent blocked from duplicate payment and show a clear pending-verification state.

## References

- Safaricom Daraja API portal: https://developer.safaricom.co.ke/apis
- Safaricom M-PESA integration EOI: https://www.safaricom.co.ke/images/Downloads/Tender_Documents/EOI_Safaricom_M-PESA_Integration_V1_002.pdf
- Safaricom PHP SDK Transaction Status request implementation: https://github.com/safaricom/mpesa-php-sdk/blob/master/src/Mpesa.php
