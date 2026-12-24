# AcuStock operations

## Deployment

1. Use the same commit SHA for APP_RELEASE on the backend, sales worker and web build, and NEXT_PUBLIC_APP_RELEASE at web build time. Set SENTRY_DSN and NEXT_PUBLIC_SENTRY_DSN only when the corresponding projects are ready. Inject SENTRY_AUTH_TOKEN, SENTRY_ORG and SENTRY_PROJECT into the private Next build environment only. Check uploaded maps against the release and verify no browser map is public.
2. Set OPS_ENGINEER_IDS to a comma-separated allowlist of trusted platform staff IDs. This grants platform-wide diagnostics and retry access. Keep it empty to restrict access to verified platform super admins. Impersonation sessions cannot use operations. Review this list on staffing changes.
3. Start the API and sales-worker service against the same MongoDB replica set. Outside Compose run npm run worker:sales in backend with MONGODB_URI set. Confirm the unique tenant/invoice and tenant/shift indexes exist before accepting traffic. The worker only projects new checkout events. ShiftSales measures gross sales before returns and is never the cash ledger.
4. Configure a random METRICS_TOKEN and scrape each API instance at /api/metrics with that bearer token. Load deploy/operations.rules.yml in Prometheus, validate with promtool and test notification routing in staging. No external alert destination is provisioned here.
5. Before rollout, compare every cashier's effective module list with expected access. Explicit section denials, hidden modules, read-only restrictions, financial masking and export locks now win over individual grants. Legacy profiles use defaults when their module array is empty.

## Cashier incident

Search the support reference in /ops/errors. Verify release, source line, request ID and database operations before assigning an engineer. Record only technical notes. Search Winston for the same request ID if the database write failed. Diagnostic writes are best effort and expire after 14 days. Incident notes are stored separately. The trace timeline covers up to 50 completed database commands for a failed request. An active Sentry trace ID is reused when available. A local correlation ID does not indicate that an external trace was exported.

For a lost checkout response, retry with the original idempotency key before creating any new invoice. Use /ops/jobs to inspect failed sales projections. Correct the underlying issue before retrying. A retry only queues a reporting event. It never charges the buyer or changes stock. Compare the shift invoice count and gross paise with ShiftSales after processing. Check the actual cash ledger separately.

## Staging rollback rehearsal

Record the currently running image digests, verify a restorable backup, and exercise a synthetic sale with a dropped HTTP response. Record invoice, lot, drawer and event counts. Drain traffic, stop the new worker, restore the previous API and web images together and check readiness. Compare the original invoice and drawer against the baseline and verify a retry resolves to the same invoice. Retain the additive collections. Older APIs do not emit sale events, so reconcile any sales taken during rollback before using the projection again. Resume the matching worker only after verifying schema compatibility. Record timings and any variance. Block promotion on mismatch.

The automated local suite uses a disposable database on PHARMACY_LIVE_MONGO_URI. Never point it at production. The staging rollback, private map lookup, alert delivery and sustained multi-instance load checks require separate deployment evidence.
