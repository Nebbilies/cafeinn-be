-- Extend cancellation and refund requests with optional requester attribution,
-- binary-collated idempotency keys, and persisted returned item quantities.
ALTER TABLE `item_cancellation_requests`
    ADD COLUMN `employee_id` INTEGER NULL,
    ADD COLUMN `request_key` VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
    ADD COLUMN `request_fingerprint` VARCHAR(64) NULL,
    ADD UNIQUE INDEX `item_cancellation_requests_request_key_key`(`request_key`),
    ADD INDEX `item_cancellation_requests_employee_id_idx`(`employee_id`);

-- AddForeignKey
ALTER TABLE `item_cancellation_requests`
    ADD CONSTRAINT `item_cancellation_requests_employee_id_fkey`
    FOREIGN KEY (`employee_id`) REFERENCES `employees`(`id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AlterTable
ALTER TABLE `refund_requests`
    ADD COLUMN `requested_by_id` INTEGER NULL,
    ADD COLUMN `request_key` VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
    ADD COLUMN `request_fingerprint` VARCHAR(64) NULL,
    ADD COLUMN `returned_items` JSON NULL,
    ADD UNIQUE INDEX `refund_requests_request_key_key`(`request_key`),
    ADD INDEX `refund_requests_requested_by_id_idx`(`requested_by_id`);

-- AddForeignKey
ALTER TABLE `refund_requests`
    ADD CONSTRAINT `refund_requests_requested_by_id_fkey`
    FOREIGN KEY (`requested_by_id`) REFERENCES `employees`(`id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT;

-- CreateTable: approval-gated pre-collection waivers and discounts on event surcharges
-- or finalized room rental charges. Both event_surcharges.amount and room_rentals.amount
-- are UNSIGNED INT with no positive CHECK, so full waivers down to 0 are permitted.
CREATE TABLE `charge_adjustment_requests` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `event_surcharge_id` INTEGER NULL,
    `room_rental_id` INTEGER NULL,
    `reduction_amount` INTEGER UNSIGNED NOT NULL,
    `reason` VARCHAR(255) NOT NULL,
    `status` ENUM('PENDING_APPROVAL', 'APPROVED', 'REJECTED') NOT NULL,
    `requested_by_id` INTEGER NOT NULL,
    `reviewer_id` INTEGER NULL,
    `approval_basis` VARCHAR(255) NULL,
    `reviewed_at` TIMESTAMP(3) NULL,
    `request_key` VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
    `request_fingerprint` VARCHAR(64) NULL,
    `created_at` TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `charge_adjustment_requests_request_key_key`(`request_key`),
    INDEX `charge_adjustment_requests_event_surcharge_id_idx`(`event_surcharge_id`),
    INDEX `charge_adjustment_requests_room_rental_id_idx`(`room_rental_id`),
    INDEX `charge_adjustment_requests_requested_by_id_idx`(`requested_by_id`),
    INDEX `charge_adjustment_requests_reviewer_id_idx`(`reviewer_id`),
    PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `charge_adjustment_requests`
    ADD CONSTRAINT `charge_adjustment_requests_event_surcharge_id_fkey`
    FOREIGN KEY (`event_surcharge_id`) REFERENCES `event_surcharges`(`id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
    ADD CONSTRAINT `charge_adjustment_requests_room_rental_id_fkey`
    FOREIGN KEY (`room_rental_id`) REFERENCES `room_rentals`(`id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
    ADD CONSTRAINT `charge_adjustment_requests_requested_by_id_fkey`
    FOREIGN KEY (`requested_by_id`) REFERENCES `employees`(`id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
    ADD CONSTRAINT `charge_adjustment_requests_reviewer_id_fkey`
    FOREIGN KEY (`reviewer_id`) REFERENCES `employees`(`id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Row-local CHECK constraints (RESTRICT FK actions avoid MySQL CHECK/cascade incompatibilities).
ALTER TABLE `charge_adjustment_requests`
    ADD CONSTRAINT `chk_charge_adjustment_requests_source`
    CHECK ((`event_surcharge_id` IS NOT NULL) + (`room_rental_id` IS NOT NULL) = 1),
    ADD CONSTRAINT `chk_charge_adjustment_requests_reduction`
    CHECK (`reduction_amount` > 0),
    ADD CONSTRAINT `chk_charge_adjustment_requests_reason`
    CHECK (CHAR_LENGTH(TRIM(`reason`)) > 0),
    ADD CONSTRAINT `chk_charge_adjustment_requests_review`
    CHECK (
        `status` = 'PENDING_APPROVAL'
        OR (`reviewer_id` IS NOT NULL AND `approval_basis` IS NOT NULL AND `reviewed_at` IS NOT NULL)
    );
