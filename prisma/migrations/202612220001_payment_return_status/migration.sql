-- Keep returned transfers in the ledger without treating them as collections.
ALTER TABLE `payment_transactions`
    MODIFY COLUMN `status` ENUM('PENDING', 'SUCCEEDED', 'RECONCILIATION_REQUIRED', 'RETURNED') NOT NULL;
