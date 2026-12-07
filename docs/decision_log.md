# Decision Log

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
