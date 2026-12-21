# Encounter workflow audit and release guard
Baseline: 83833e6ab8ceef30eabc26972943fd01ea4d8ad1 (20 December 2026).
This is an engineering audit, not an approved protocol amendment.

## Implemented in this change
- Integrated encounter composer: stable clinical order and inline repeatable records; medication and interruption history in their relevant sections. Keep original submission sequence independent of visual grouping so existing request IDs remain retry-compatible.
- History requests are scoped to the active draft and latest date request.
- Corrections preserve original encounter links and internal retry/reassessment provenance; a scheduled follow-up cannot contradict the visit month on initial bundle submission.
- Ambiguous registry searches require an explicit selection instead of accepting the first result on Enter.
- Existing routes, permissions, tables, approvals, clinical records and allocation handling remain unchanged.

## Iteration 2 — patient workflow
- Independent private visit drafts use existing draft rows and stable request keys; old BUNDLE drafts remain resumable. Identical saves can be safely retried. Explicit resume and discard; no schema migration.
- Saved encounters can be corrected in one inline editor, using revision-checked atomic edits of changed linked records and one correction reason. Historical fields not changed by the editor remain intact. Existing single-record actions remain for additions and specialised data.
- The new-visit editor shows previously recorded infections and adverse events without documented resolution by the encounter date. This is context, not an inferred active diagnosis.
- Correction edits are not autosaved; save or cancel before leaving. Follow-up event reassessment, canonical PCR result and renal-dose screens are not yet fully consolidated.

## Remaining scope (not claimed complete)
- Legacy DOM relocation/hidden forms require rendered parity checks before deletion. Keep historical single-form editing for specialised records and late additions.
- Extend active-event reassessment beyond adherence using separately dated assessments linked to original episodes; preserve onset and audit history.
- Integrate canonical PCR and renal dose review without copying independent editable results or prescribing automatically.
- Reconcile task centre, surveillance, data-quality queries, blinded endpoint adjudication, final sign-off, de-identified exports and lock/reopen authority against current approved protocol and role delegation.
- Version protocol configuration with effective dates, approvals, immutable historical evaluations and scope-limited exceptions; no unverified protocol changes.
- Review outdated operational docs against the exact deployed SHA, not just main.

## RSI acceptance gates
1. Reproduce reported workflow on synthetic fixtures first. Capture the exact source SHA and actually running SHA separately.
2. Assert ambiguous patient search never changes context; stale asynchronous responses cannot update the new context.
3. Retry an identical bundle after corrections: return original ID, no duplicate; conflicting payload/revision rejects without partial writes.
4. Validate existing link, correction history, source-derived values, role boundaries and unchanged concealment.
5. Run full Python suite, actual Chromium fixture suite, SQLite/PostgreSQL checks and container/schema bootstrap in CI. No real allocations, no live write tests.
6. Release only the validated ancestor via the existing immutable release tag process; confirm exact running SHA and health, backup and restore evidence. Do not equate merged code with deployed code.

## Iteration 3 — continuous visit and project cupboard
- One continuous clinical entry surface with baseline context, history, inline repeatable records, verified PCR context and a non-prescribing renal preview using confirmed age, current weight/creatinine and the role-visible allocation. No new source data are inferred.
- Project stock receipts are separate from the patient. Same-batch deliveries accumulate stock; each vendor/invoice receipt has its own audited transaction and retry key. Historical issue codes remain valid. New receipts use project-custodian terminology.
- Existing stock authority is unchanged. In the shared authorised workspace a completed tablet issue can be saved in the same transaction as the encounter; it is linked by the canonical issue reference, not a duplicate quantity. Standalone dispensing remains available. Do not grant allocation visibility to all scientists merely to enable stock entry.
- Existing PCR capture and independent verification remain canonical; in-visit linking is not inline laboratory result submission. Clinical event reassessment beyond adherence and approved protocol version configuration remain future work. No new database tables or destructive migrations.
- Regression gates: same-batch receipt, identical receipt/issue retries, conflicting retry, no negative stock, original role restriction, return reconciliation, browser continuous visit. Never use real allocations or modify live participants for validation.
