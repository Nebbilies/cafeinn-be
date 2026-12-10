-- Check for duplicate periods and versions before applying this migration.
ALTER TABLE `profit_reports`
  DROP INDEX `profit_reports_from_date_to_date_version_idx`,
  ADD UNIQUE INDEX `profit_reports_from_date_to_date_version_key` (`from_date`, `to_date`, `version`);

START TRANSACTION;

SET @profit_reports_manage_code = _utf8mb4'reports.manage' COLLATE utf8mb4_unicode_ci;

INSERT INTO `permissions` (`code`, `description`, `updated_at`)
SELECT @profit_reports_manage_code, 'Create and reconcile profit reports', CURRENT_TIMESTAMP(3)
WHERE EXISTS (SELECT 1 FROM `roles` WHERE `name` = 'ADMIN')
  AND NOT EXISTS (SELECT 1 FROM `permissions` WHERE `code` = @profit_reports_manage_code);

INSERT INTO `role_permissions` (`role_id`, `permission_id`)
SELECT r.`id`, p.`id` FROM `roles` r JOIN `permissions` p ON p.`code` = @profit_reports_manage_code
WHERE r.`name` = 'ADMIN'
  AND NOT EXISTS (
    SELECT 1 FROM `role_permissions` rp WHERE rp.`role_id` = r.`id` AND rp.`permission_id` = p.`id`
  );

COMMIT;
SET @profit_reports_manage_code = NULL;
