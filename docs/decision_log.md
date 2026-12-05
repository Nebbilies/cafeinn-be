# Decision Log

## BL-065 Period Expenses and Profit Reporting

Accepted on 2026-12-05. Expense and profit report APIs and the demo upgrade are implemented. The BL-065 migrations are applied to the local `cafeinn_dev` schema and verified on isolated MySQL schemas. Operational revenue source coverage remains pending.

### Expense recognition date

Recognize each expense allocation on the last day of its allocation period. Include the full allocated amount in any report whose date range includes that recognition date.

When a monthly expense statement arrives after its original period has ended, record the expense on the last day of the month in which the statement arrives. Keep the original period with the supporting evidence. For example, if the November electricity bill arrives in early December, recognize the expense on December 31 and retain November as the billing period. The statement's arrival date determines the recognition month regardless of when the bill is paid.

### Revenue and deductions

| BM28 line | Recognition rule |
| --- | --- |
| A, F&B revenue | Recognize the billable quantity as the items finish preparation. |
| B, event surcharge revenue | Recognize the charge when an eligible check-in with a surcharge is recorded. |
| C, study-room rental revenue | Recognize the finalized charge when checkout is completed. |
| D, revenue deductions | Recognize each eligible reduction on its effective date. Recognize a refund that reduces revenue only upon completion. Count each reduction once and include it in D only if it has yet to be deducted from A, B or C. |

### Permissions and review

| Permission | Granted operations |
| --- | --- |
| `expenses.manage` | Record and maintain expenses. |
| `reports.read` | View and export profit reports. |
| `reports.manage` | Create and reconcile profit reports, then mark them checked. |

Grant all three permissions to the existing `ADMIN` role by default. The same authorized administrator may prepare and check a report after reconciliation.

### Approved expense schema scope

Add a unique source code, revision and cancellation timestamp to `expense_entries`. Store the allocation end date and monthly statement receipt date in the expense's corresponding audit revision. Store the calculated recognition date in the existing `occurred_on` field. Existing expenses retain their dates and can be linked to a source using a correction. Canceled records retain their source code.

### Approved report schema and demo data scope

Use the existing report and report-line tables. Enforce a unique `(from_date, to_date, version)` key. Save reconciliation evidence and the preparer in `REPORT_CREATED` audit records. Use the existing `reports.manage` permission model to grant report preparation and review to `ADMIN`.

Seed new demo databases with BM28 examples. Provide an explicit preview and apply command for existing demo databases. Verify the original demo reports and supporting evidence, then replace the three report fixtures transactionally. Retain the original period, version and ID. Mark A and D missing where the earlier fixture lacks recognition evidence. Detection uses the existing seed marker and snapshot audit evidence. The design requires no per-report calculation-basis column or separate marker.

Applying migrations or updating an existing database requires separate authorization.
