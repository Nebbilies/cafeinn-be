-- Check for duplicate periods and versions before applying this migration.
ALTER TABLE `profit_reports`
  DROP INDEX `profit_reports_from_date_to_date_version_idx`,
  ADD UNIQUE INDEX `profit_reports_from_date_to_date_version_key` (`from_date`, `to_date`, `version`);

START TRANSACTION;

INSERT INTO `permissions` (`code`, `description`, `updated_at`)
SELECT 'reports.manage', 'Create and reconcile profit reports', CURRENT_TIMESTAMP(3)
WHERE EXISTS (SELECT 1 FROM `roles` WHERE `name` = 'ADMIN')
  AND NOT EXISTS (SELECT 1 FROM `permissions` WHERE `code` = 'reports.manage');

INSERT INTO `role_permissions` (`role_id`, `permission_id`)
SELECT r.`id`, p.`id` FROM `roles` r JOIN `permissions` p ON p.`code` = 'reports.manage'
WHERE r.`name` = 'ADMIN'
  AND NOT EXISTS (
    SELECT 1 FROM `role_permissions` rp WHERE rp.`role_id` = r.`id` AND rp.`permission_id` = p.`id`
  );

COMMIT;
