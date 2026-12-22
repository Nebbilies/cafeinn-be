-- AlterTable: allow unmatched or out-of-shift bank webhooks to be stored for reconciliation,
-- and add nullable idempotency, QR intent tracking, and reconciliation evidence columns.
ALTER TABLE `payment_transactions`
    MODIFY COLUMN `received_in_shift_id` INTEGER NULL,
    ADD COLUMN `request_key` VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
    ADD COLUMN `request_fingerprint` VARCHAR(64) NULL,
    ADD COLUMN `target_order_id` INTEGER NULL,
    ADD COLUMN `expires_at` TIMESTAMP(3) NULL,
    ADD COLUMN `qr_payload` VARCHAR(512) NULL,
    ADD COLUMN `webhook_payload_hash` CHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
    ADD COLUMN `reconciliation_note` VARCHAR(255) NULL,
    ADD UNIQUE INDEX `payment_transactions_request_key_key`(`request_key`),
    ADD INDEX `payment_transactions_target_order_id_idx`(`target_order_id`),
    ADD INDEX `payment_transactions_status_idx`(`status`);

-- AddForeignKey
ALTER TABLE `payment_transactions`
    ADD CONSTRAINT `payment_transactions_target_order_id_fkey`
    FOREIGN KEY (`target_order_id`) REFERENCES `orders`(`id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
    ADD CONSTRAINT `chk_payment_transactions_succeeded_shift`
    CHECK (`status` <> 'SUCCEEDED' OR `received_in_shift_id` IS NOT NULL);
