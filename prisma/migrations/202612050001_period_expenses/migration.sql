-- Nullable source codes preserve existing expenses for evidence-based backfill.
ALTER TABLE `expense_entries`
  ADD `source_code` VARCHAR(100) NULL,
  ADD `revision` INTEGER UNSIGNED NOT NULL DEFAULT 1,
  ADD `voided_at` TIMESTAMP(3) NULL,
  ADD UNIQUE INDEX `expense_entries_source_code_key` (`source_code`);
