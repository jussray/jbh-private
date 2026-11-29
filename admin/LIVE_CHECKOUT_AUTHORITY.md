# JBH independent live checkout authority

This change does not enable payments. The legacy direct checkout is sandbox-only.
JussPay uses the existing signed receipt-readiness service to obtain a fresh
checkout-authority answer. Receipt recording is not gated by emergency state.

The additive migration seeds a closed state. A separately administered database
owner must apply it through an authorized process and provision a distinct,
non-owner read-only database role; grant SELECT only on the authority table.
Set the read-only connection as a server-side binding; never put it in Git.
Do not give deployment agents, receipt writers or CI authority-table write access.
A missing or expired row, database error, or writer-capable reader denies checkout.
Do not arm any state as part of a release. Existing Stripe sessions require
separate emergency reconciliation/expiration. Do not roll back either Worker to
a version that predates the required authority gate; simultaneous historical
rollbacks are not controlled by this code. Verify active versions before routing.

The read-only role must also have no column-level write grants, no schema CREATE,
no elevated role attributes, and no membership allowing role switching into a writer.
Validate these on the actual database before commissioning; repository contract tests
are not a database-role integration test. Denial stays the default on any query error.

## Exact release pair
The signed v3 checkout-readiness request carries the exact core release SHA and
an unpredictable request nonce. The database authority record must match both
that core release and the receiver's own release, with a non-expired approval.
A new release or a mismatched rollback cannot inherit approval from another pair.
Any v1/v2/v3 mixed deployment fails closed. The paid-receipt endpoint is unchanged.
Only the independent database owner may approve a reviewed pair; no automatic
release action may set approval, extend expiry, or change the approved pair.
This migration is still unapplied; its initial row has no approved pair.

The readiness response carries `x-jbh-response-signature`, a lowercase hex HMAC-SHA256 over `jbh-readiness-response@v3` followed by a newline and the exact JSON response bytes, using the separate live receipt secret. The core verifies the MAC before parsing and checks the fresh nonce, exact core SHA, and receiver SHA format. Older unsigned readiness responses cannot authorize checkout. Paid receipt v1 remains unchanged.
