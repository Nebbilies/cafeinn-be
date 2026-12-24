# BL-064 Report Source Events

Write each audit event in the transaction that stores the confirmed business outcome. Supply the effective business instant in `AuditLog.createdAt`. The report uses that instant to place the movement in a Vietnam calendar period. The source owns the event's uniqueness and must preserve the historical order and allocation links.

| Outcome | `action` | `entityType` | `entityKey` |
| --- | --- | --- | --- |
| A collection succeeds | `PAYMENT_CONFIRMED` | `PaymentTransaction` | `{ "id": 120 }` with the collection transaction ID |
| A refund completes | `REFUND_COMPLETED` | `RefundRequest` | `{ "id": 42 }` with the refund request ID |
| An item cancellation settles a partially paid order | `ITEM_CANCELLED` | `ItemCancellationRequest` | `{ "id": 18 }` with the cancellation request ID (carries `orderId`, `fullyPaidOrderIds`, and `paidItems`) |
| A charge adjustment settles a partially paid order | `RECORD_UPDATED` | `ChargeAdjustmentRequest` | `{ "id": 9 }` with the adjustment request ID (carries `orderId`, `fullyPaidOrderIds`, and `paidItems`) |

For each collection, record `fullyPaidOrderIds` as an array of numeric order IDs whose final outstanding balance was settled by this transaction. Use an empty array for a successful collection that closes no order. A transaction that settles orders records `paidItems` with the booked quantities remaining after cancellations at settlement. Use an empty `paidItems` array for an order with no eligible item sales. Store each line once. The report uses the frozen unit price on the referenced order item.

```json
{
  "fullyPaidOrderIds": [31],
  "paidItems": [{ "orderItemId": 72, "quantity": 3 }]
}
```

On refund completion, record the resulting `transactionId`. An F&B refund records `returnedItems` with positive quantities for physical returns or qualifying item cancellations after settlement. A monetary adjustment without item movement records an empty array. The refund source must associate each item with the original order. A later return reduces quantity and frozen-price sales value in the refund's business period.

```json
{
  "transactionId": 135,
  "returnedItems": [{ "orderItemId": 72, "quantity": 1 }]
}
```

AD06 reports known movements and exposes `MISSING_DATA` when monetary evidence is missing or conflicting. Unclassified orders have a separate count so they are visible in the total before their settlement history is confirmed. The best-selling item section carries its own evidence status. It shows up to ten items by net quantity, with ties ordered by menu item ID. Negative quantities can appear in a period that has returns for an earlier sale. See the [accepted decisions](decision_log.md#bl-064-collection-and-refund-reporting-and-operational-audit-history).

## HTTP report and export

The protected `/api/v1/collection-refund-reports` API accepts an inclusive `from` and exclusive `to` timestamp. The scope supports up to 366 days and 10,000 matched movements. Dates use the Vietnam business calendar for grouping. Amounts use exact decimal VND strings. The average uses two decimal places with rounding to nearest and ties rounded up. The JSON report groups and paginates matching movements and shows the data evidence status.

`/api/v1/collection-refund-reports/export` uses the same filters and sends all matching reconciliation movements. Its first data row identifies the report status and issue codes even if the scope contains no known movement. It then lists collection and refund rows with separate amounts. AD09 `/api/v1/audit-logs/export` uses the audit list filters and columns and caps CSV downloads at 10,000 rows. A successful generation records `REPORT_EXPORTED` for the authenticated user before the response is sent. `HEAD` requests do not record an export.

## Staff portal integration and acceptance

Use `/api-docs.json` as the integration contract for AD06 `/api/v1/collection-refund-reports` and AD09 `/api/v1/audit-logs`. AD09 detail includes approved before and after fields and the related order, transaction and shift IDs that can be resolved through recorded relationships. Related arrays are empty when the event has no verified reference. Room extension and move details retain their original field names. Sensitive and free-text audit payload fields stay filtered.

For AD06 acceptance, verify the source producers record `fullyPaidOrderIds` on successful collections, `paidItems` on settlements, and `returnedItems` on completed F&B refunds. Verify `transactionId` refers to the completed refund transaction. Keep the legacy demo data as a missing-evidence case. In a complete fixture, verify both the financial `dataStatus` and item-ranking `status` are `COMPLETE` and reconcile amounts and returned quantities. Treat the item-ranking status separately when settlement money is known and item evidence is incomplete.

### Operational metrics

`GET /api/v1/reports/operational-metrics` is the portal metrics endpoint and requires `reports.read`. It accepts inclusive `from` and `to` instants with offsets over a period of up to 366 days. Actual activity is measured through the earlier of the requested end and the current time. Rates are fractions. When the report detects missing or conflicting evidence, it returns `MISSING_DATA` with the applicable issue codes and includes the metrics supported by the available evidence.

| Metric | Calculation and missing evidence |
| --- | --- |
| Preparation | Average elapsed minutes from order item creation to the last `ITEM_PREPARED` event on a completed line. No observed sample returns `null`. Completed lines in the period with missing completion evidence raise `PREPARATION_EVENTS_MISSING`. |
| Event | Count noncanceled reservations and check-in guests for special events by event start. Include published events and cancelled events with a recorded check-in before the report cutoff. The no-show denominator includes reservations with recorded arrival or no-show outcomes. A zero denominator returns zero. An ended event with unresolved bookings raises `BOOKING_OUTCOMES_UNRESOLVED` when its start falls in the report period. Attribute verified collections and refunds by transaction time for event surcharges and food orders tied to one event. An attributable movement makes an eligible special event visible even if it starts outside the period. That row has zero bookings, arrivals and no-show rate. |
| Room utilization | Divide unioned actual occupancy by available time for each Vietnam half-hour interval from 07:00 to 23:00. Include rooms with lifetimes overlapping the report period regardless of current status, and clip availability and occupancy to that overlap. The opening window supplies the denominator until effective hours and maintenance intervals are available. |
| Artist | Attribute each published event's in-period net revenue to its participating artists in the published schedule. Count each published event and its arrivals once per artist when the event starts in the period. A published event starting outside the period contributes only its in-period revenue to each assigned artist. Cancelled events contribute no artist metrics. These figures can overlap across artists. |
| Shift discrepancies | Prefer `SHIFT_CLOSED.expectedCash` from the cashier close. For a fallback, estimate from prior counted cash, the opening adjustment and verified cash movements in that shift and report `SHIFT_OTHER_CASH_MOVEMENTS_UNAVAILABLE`. Omit closed shifts with missing counted cash, conflicting close evidence, or insufficient evidence for the estimate and report `SHIFT_CLOSE_EVIDENCE_MISSING`. |

#### Upstream workflow TODOs

- Kitchen completion records `ITEM_PREPARED` with the order item ID and completion time.
- POS records a direct order-to-event link for event food sales.
- Room operations record effective opening hours and historical maintenance intervals.
- Cashier closing records `SHIFT_CLOSED.expectedCash` including other receipts and drawer withdrawals.
