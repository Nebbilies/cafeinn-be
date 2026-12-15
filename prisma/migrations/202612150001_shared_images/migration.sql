CREATE TABLE `image_assets` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `public_id` VARCHAR(255) NOT NULL,
    `url` VARCHAR(2048) NOT NULL,
    `retired_at` TIMESTAMP(3) NULL,
    UNIQUE INDEX `image_assets_public_id_key` (`public_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `menu_items` ADD COLUMN `image_id` INTEGER NULL,
    ADD INDEX `menu_items_image_id_idx` (`image_id`),
    ADD CONSTRAINT `menu_items_image_id_fkey` FOREIGN KEY (`image_id`) REFERENCES `image_assets`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE `programs` ADD COLUMN `cover_image_id` INTEGER NULL,
    ADD INDEX `programs_cover_image_id_idx` (`cover_image_id`),
    ADD CONSTRAINT `programs_cover_image_id_fkey` FOREIGN KEY (`cover_image_id`) REFERENCES `image_assets`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE `schedule_versions` ADD COLUMN `cover_image_id` INTEGER NULL,
    ADD INDEX `schedule_versions_cover_image_id_idx` (`cover_image_id`),
    ADD CONSTRAINT `schedule_versions_cover_image_id_fkey` FOREIGN KEY (`cover_image_id`) REFERENCES `image_assets`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;
