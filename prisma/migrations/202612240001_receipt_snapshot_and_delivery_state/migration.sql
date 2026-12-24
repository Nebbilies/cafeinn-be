-- Persist issuance-time receipt snapshots and track original delivery claims.
ALTER TABLE `receipts`
    ADD COLUMN `snapshot` JSON NULL,
    ADD COLUMN `original_delivery_state` ENUM('NOT_DELIVERED', 'PENDING', 'DELIVERED') NOT NULL DEFAULT 'NOT_DELIVERED';
