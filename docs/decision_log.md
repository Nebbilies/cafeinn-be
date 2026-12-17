# Decision Log

## BL-049 Versioned Event Schedules

Confirmed on 2026-12-11.

- Keep acoustic overlap checks scoped to the selected area, across both program kinds. Adjacent intervals are valid.
- Apply the cafe-wide music cutoff to performance and soundcheck on the program's Vietnam calendar date. A version may choose an earlier cutoff. A schedule without music marks this condition not applicable.
- Freeze schedule content and reviewed program information at finalization. Publication selects the latest finalized version for the program and updates the public pointer. Artist responses remain authoritative.
- A newer draft does not block publication of the latest finalized version. Publication releases omitted artist commitments from every version it supersedes. Retained commitments stay active.
- If the active published schedule cannot proceed, guests see **Updating** and new reservations are paused until the replacement is published. Retain the former publication for history.
- When a published replacement changes the date, time, area, or booking terms, cancel the unadmitted portion of affected reservations and notify their contacts. Preserve recorded check-ins, attendance, and payment history. Event cancellation also blocks new admission and cancels unadmitted places.
- Prepare additive migration artifacts for slot content, version snapshots, the disruption marker, release of artist commitments, delivery records, and uniqueness of program version numbers. This approval covers repository changes. Applying the migration and entering the cafe music cutoff require separate authorization.

Before applying the migration, check for duplicate `(program_id, version)` pairs and coordinate any resolution with the database owner. Existing versions may have no stored snapshot. Staff detail shows a missing historical snapshot as null. The public projection for a currently published legacy version uses the current program fields until a replacement is published.

The optional version cutoff and the required cafe value for music slots are Vietnam local `HH:mm` values. Configure the cafe value under `system_settings` key `event.musicCutoff`. No default time is inferred. Store the raw cafe and version values checked at finalization and publication in their respective audit entries.

Schedule staff operations require `events.manage` and use `programRevision` to reject concurrent edits. They are documented in Swagger. Publication, disruption and cancellation commit their state and notification records before SMTP. Staff can inspect e-mail delivery and retry the original message. For an uncertain send, confirm the current attempt number. A recipient needs a stored email address for email delivery.

The API server resumes pending schedule notifications from the database at startup and polls while it is running. It suppresses publication and update announcements that the current program state has superseded. Delivery records for completed booking cancellations remain eligible for sending. An attempt that skipped SMTP because its lease was nearly exhausted is retryable without an uncertainty confirmation. An interrupted attempt that might have started SMTP still requires confirmation.

Artist schedule emails summarize each assigned slot with its time, stage, and kind. Full slot notes remain in the schedule details. The email summary fits the existing notification body column at the supported slot limit.

Booking and admission writers must acquire the shared program lock before evaluating eligibility. Booking uses `bookingAllowedFor` to apply the disruption gate. Admission must reject cancelled programs. The cancellation audit records both admitted and cancelled counts when a booking has previous check-ins.

Hold expiry releases every unadmitted place, including the remainder of a partially arrived booking. Only unexpired holds are eligible for cancellation and reservation-impact notifications. Fully arrived bookings can receive event updates as attendees. Existing check-ins remain recorded.

## BL-052 Special-event reservations

- Use the normalized phone number for duplicate detection within one event across online and staff-assisted reservations. Both channels require a phone number. Serialize this check and the seat limit under the existing program lock. Use an `SK-` display reference derived from the booking ID. Guest lookup and management require verified email.
- Guests can self-cancel before their cancellation deadline if no check-in has been recorded. Authorized staff may also cancel an unexpired hold after that deadline for a group that has not checked in. Early release after partial arrival belongs to the event change or cancellation workflow. Expiry releases the unadmitted remainder.
- The admission workflow opens 15 minutes early by default via a code constant. Guests joining after the original booking reached `ARRIVED` use separate direct admission and general capacity.
- BL-052 reuses existing storage. Review any proposed DB changes with the owner before editing schema or migration files. See the [OpenAPI contract](../src/config/event-reservations-openapi.ts) and [environment configuration](../.env.example) for the reservation API and email verification settings.

## BL-053 Special-event check-in and surcharges

- Staff with `events.manage` can check guests into a published special event from 15 minutes before its start until its end. Pause booking and direct check-in during schedule disruption. Cancelled programs cannot accept new arrivals.
- Each reserved group reuses its attendance across batches. A booked check-in requires the booking code and a matching registered phone or email. Record the actual representative in the batch audit when someone claims a booking for its contact. A batch consumes only unexpired places held by that booking. Enter additional guests through direct admission after processing the held places. Direct admission uses general capacity. Append later arrivals to an existing walk-in or already-seated attendance using its ID and last observed arrived count. A phone matching an active hold blocks direct admission. Other matching bookings or direct attendances require staff to confirm the guests are new.
- Record one surcharge per check-in, including free admissions. Store the unit price and amount for that batch. Staff verify actual arrivals and consent. The check-in transaction leaves the order reference empty for POS. Attendance detail reports successful collections allocated to each surcharge and the amount still due. Refunds do not reopen the amount due. Record any table assignment in the check-in audit without changing occupancy.
- Share the program lock with reservations, expiry, and schedule changes. Use the current arrived count to reject stale booking submissions. Record the operation ID, request fingerprint, and original receipt in the check-in audit. A matching retry from the same employee returns that receipt. Group contact details do not identify individual guests.

## BL-064 Collection and Refund Reporting and Operational Audit History

Accepted on 2026-12-06. BL-064 reads collection, refund and item-adjustment facts from their source workflows. Those workflows own cancellation, approval, refund execution and reconciliation. BL-065 remains responsible for BM28 profit reporting.

### AD06 paid orders, averages and filters

Count each order with at least one confirmed successful collection matching the report filters once. The total distinct order count includes fully collected orders, partially collected orders, and orders with insufficient settlement evidence (`unclassifiedOrderCount`). These three counts add up to the total. Divide the sum of all confirmed successful collections matching the filters by that total, including collections for unclassified orders. Return zero for the average when the total is zero.

Apply the method and shift filters to each actual collection or refund transaction. When filtering by event, include only the selected event's surcharges and their corresponding refunds.

### Best-selling items

Recognize sold quantities in the period when the order becomes fully paid. Use evidence at the item level for valid returns and cancellations. A return in a later period reduces the return period's item quantities and sales values. Show the ranking only when method, source, shift and event filters are unset.

### Exports and audit history

Support exports from both AD06 and AD09 and record an audit entry for each export. Report and audit views are read-only. Exports append their audit entries while leaving the source transactions and existing audit history intact.

### Database scope

Prefer the existing database schema. Ask the user before changing tables, columns, indexes, views, constraints or migrations.

### AD06 source events

Use audit events as the source contract for collection and refund occurrence times, full settlement and item movements. A source must record the event and its successful business transition together. Reports surface incomplete evidence so absent or conflicting records do not silently appear as zero activity or confirmed partial settlement.

##

## BL-065 Period Expenses and Profit Reporting

Accepted on 2026-12-05. Expense and profit report APIs and the demo upgrade are implemented. The BL-065 migrations are applied to the local `cafeinn_dev` schema and verified on isolated MySQL schemas. Revenue and deductions are calculated from recorded business events. Incomplete or unconfirmed sources keep the report provisional.

### Expense recognition date

Recognize each expense allocation on the last day of its allocation period. Include the full allocated amount in any report whose date range includes that recognition date.

When a monthly expense statement arrives after its original period has ended, record the expense on the last day of the month in which the statement arrives. Keep the original period with the supporting evidence. For example, if the November electricity bill arrives in early December, recognize the expense on December 31 and retain November as the billing period. The statement's arrival date determines the recognition month regardless of when the bill is paid.

### Revenue and deductions

| BM28 line                    | Recognition rule                                                                                                                                                                                                       |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A, F&B revenue               | Recognize the billable quantity as the items finish preparation.                                                                                                                                                       |
| B, event surcharge revenue   | Recognize the charge when an eligible check-in with a surcharge is recorded.                                                                                                                                           |
| C, study-room rental revenue | Recognize the finalized charge when checkout is completed.                                                                                                                                                             |
| D, revenue deductions        | Recognize each eligible reduction on its effective date. Recognize a refund that reduces revenue only upon completion. Count each reduction once and include it in D only if it has yet to be deducted from A, B or C. |

The revenue summary returns recorded subtotals, evidence issues and confirmation digests. An administrator confirms coverage for each line and the exact date range against that digest. Confirmed empty inputs use `NO_ACTIVITY` and zero. A completed review compares the saved A–D and F/H evidence with one current read snapshot. Source changes require a new report version. Existing checked reports retain their saved evidence.

### Source records for UC-052

- A uses `ITEM_PREPARED` on `OrderItem`, with the immutable newly prepared billable `quantity`, frozen `unitPrice` and audit time. Reconcile dated preparation evidence with the item's total prepared quantity. B reads assessed surcharges by their check-in timestamp. C reads finalized room charges by checkout timestamp.
- D reads independently effective reductions from `RECORD_CREATED` audit rows for `RevenueDeduction`. Use an immutable `entityKey.id` reduction key and `details` containing `effectiveOn` in Vietnam business dates, whole-VND `amount` and `sourceReference`. Record only amounts that have yet to be deducted from A–C.
- Completed refunds use `REFUND_COMPLETED` on `RefundRequest`, with `details.transactionId`, `details.amount` and `details.revenueImpact`. Use `{ "kind": "DEDUCTION", "key": "<stable reduction key>" }` for a newly effective revenue reduction. Use `{ "kind": "EXCLUDED" }` when the amount was already deducted or did not reduce earned revenue, such as a deposit return before service. A completed refund must match its successful transaction and original collection allocation. Duplicate deduction keys and historical events with incomplete evidence keep the line unconfirmed.

### Permissions and review

| Permission        | Granted operations                                           |
| ----------------- | ------------------------------------------------------------ |
| `expenses.manage` | Record and maintain expenses.                                |
| `reports.read`    | View and export profit reports.                              |
| `reports.manage`  | Create and reconcile profit reports, then mark them checked. |

Grant all three permissions to the existing `ADMIN` role by default. The same authorized administrator may prepare and check a report after reconciliation.

### Approved expense schema scope

Add a unique source code, revision and cancellation timestamp to `expense_entries`. Store the allocation end date and monthly statement receipt date in the expense's corresponding audit revision. Store the calculated recognition date in the existing `occurred_on` field. Existing expenses retain their dates and can be linked to a source using a correction. Canceled records retain their source code.

### Approved report schema and demo data scope

Use the existing report and report-line tables. Enforce a unique `(from_date, to_date, version)` key. Save reconciliation evidence and the preparer in `REPORT_CREATED` audit records. Use the existing `reports.manage` permission model to grant report preparation and review to `ADMIN`.

Seed new demo databases with BM28 examples. Provide an explicit preview and apply command for existing demo databases. Verify the original demo reports and supporting evidence, then replace the three report fixtures transactionally. Retain the original period, version and ID. Mark A and D missing where the earlier fixture lacks recognition evidence. Detection uses the existing seed marker and snapshot audit evidence. The design requires no per-report calculation-basis column or separate marker.

Applying migrations or updating an existing database requires separate authorization.

## BL-056 Study-room booking policy

Booking policy is stored in `system_settings` and read on every availability, interval-conflict, and maintenance read, so a change applies without a deployment. Both values are non-negative whole minutes.

| Key                                      | Default | Meaning                                                                 |
| ---------------------------------------- | ------- | ----------------------------------------------------------------------- |
| `bookings.hold_grace_minutes`            | `45`    | Minutes after the booked start when a hold stops blocking its room.      |
| `bookings.cancellation_deadline_minutes` | `360`   | Minutes before the booked start when customer self-cancellation closes.  |

A hold whose booked start plus the grace has passed no longer blocks its room, its interval conflict check, or the maintenance unexpired-hold read, before the expiry sweep writes `NO_SHOW`; the stored status stays `HELD` until a sweep or cancellation changes it. The grace elapses exactly at start plus grace, so an equal boundary no longer blocks, and adjacent intervals never conflict. A stored value that cannot be read as minutes fails with `500 BOOKING_POLICY_INVALID` instead of falling back to the default, because a corrupted policy must not silently change whether a room is blocked.
