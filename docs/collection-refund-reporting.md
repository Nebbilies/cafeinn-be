# BL-064 Report Source Events

Write each audit event in the transaction that stores the confirmed business outcome. Supply the effective business instant in `AuditLog.createdAt`. The report uses that instant to place the movement in a Vietnam calendar period. The source owns the event's uniqueness and must preserve the historical order and allocation links.

| Outcome | `action` | `entityType` | `entityKey` |
| --- | --- | --- | --- |
| A collection succeeds | `PAYMENT_CONFIRMED` | `PaymentTransaction` | `{ "id": 120 }` with the collection transaction ID |
| A refund completes | `REFUND_COMPLETED` | `RefundRequest` | `{ "id": 42 }` with the refund request ID |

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
