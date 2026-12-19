ALTER TABLE `shift_cash_movements`
    ADD COLUMN `request_id` VARCHAR(36) NULL,
    ADD UNIQUE INDEX `shift_cash_movements_request_id_key` (`request_id`);
