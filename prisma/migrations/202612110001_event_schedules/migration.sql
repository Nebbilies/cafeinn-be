ALTER TABLE `schedule_versions`
    ADD COLUMN `snapshot` JSON NULL,
    ADD UNIQUE INDEX `schedule_versions_program_id_version_key` (`program_id`, `version`);

ALTER TABLE `schedule_versions` DROP INDEX `schedule_versions_program_id_version_idx`;

ALTER TABLE `schedule_slots` ADD COLUMN `content` TEXT NULL;
ALTER TABLE `programs` ADD COLUMN `schedule_disrupted_at` TIMESTAMP(3) NULL;
ALTER TABLE `artist_invitations` ADD COLUMN `commitment_released_at` TIMESTAMP(3) NULL;

CREATE TABLE `event_schedule_notifications` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `program_id` INTEGER NOT NULL,
    `delivery_key` CHAR(64) NOT NULL,
    `event` VARCHAR(24) NOT NULL,
    `version_id` INTEGER NULL,
    `recipient` VARCHAR(100) NOT NULL,
    `subject` VARCHAR(255) NOT NULL,
    `body` TEXT NOT NULL,
    `status` ENUM('PENDING', 'SENDING', 'SENT', 'FAILED', 'UNCERTAIN') NOT NULL DEFAULT 'PENDING',
    `attempts` INTEGER UNSIGNED NOT NULL DEFAULT 0,
    `last_attempt_at` TIMESTAMP(3) NULL,
    `created_at` TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    UNIQUE INDEX `event_schedule_notifications_delivery_key_key` (`delivery_key`),
    INDEX `event_schedule_notifications_program_id_id_idx` (`program_id`, `id`),
    PRIMARY KEY (`id`),
    CONSTRAINT `event_schedule_notifications_program_id_fkey`
      FOREIGN KEY (`program_id`) REFERENCES `programs` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
