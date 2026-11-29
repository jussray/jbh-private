# JBH Actions repair triage

This is an advisory carrier for five existing checks: security build, secret history,
merge membrane, paid order reconciliation, and the test ledger. After a trusted same-repository
main run fails, it reads only GitHub Actions metadata and emits a fixed reason code
plus exact run, attempt, and commit. No job output, artifacts, customer data, private
diagnostics, credentials, or payment receipts are copied into the receipt.

The known hosted runner-setup failure recommends inspection and at most one
**manual** retry; any other failure routes to the responsible check, with no bypass
or automatic retry. Paid-order reconciliation always goes to manual verification
of the existing JussPay handoff. Neither a triage result nor a green check proves
a live charge, a verified receipt, settlement, supplier dispatch, or checkout authority.

The workflow performs no provider calls and has no permission to write or rerun
GitHub Actions. It neither fixes arbitrary failures nor merges, deploys, changes
checkout flags, or replaces the original proof. PR workflows exercise synthetic
metadata without credentials and do not activate the trusted-main path.

Rollback: revert the four files or have a maintainer disable this workflow. The
underlying checks and payment handoff will remain intact.
