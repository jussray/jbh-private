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
