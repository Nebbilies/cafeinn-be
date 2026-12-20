-- CreateTable
CREATE TABLE `order_idempotency_keys` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `scope` VARCHAR(64) NOT NULL,
    `request_key` VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    `request_fingerprint` VARCHAR(64) NOT NULL,
    `order_id` INTEGER NULL,
    `created_at` TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `order_idempotency_keys_scope_request_key_key`(`scope`, `request_key`),
    INDEX `order_idempotency_keys_order_id_idx`(`order_id`),
    PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `order_idempotency_keys` ADD CONSTRAINT `order_idempotency_keys_order_id_fkey` FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;
