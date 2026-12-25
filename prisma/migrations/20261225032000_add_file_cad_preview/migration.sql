-- AlterTable
ALTER TABLE `File`
    ADD COLUMN `previewUrl` TEXT NULL,
    ADD COLUMN `previewMimeType` VARCHAR(191) NULL,
    ADD COLUMN `previewMetaJson` JSON NULL,
    ADD COLUMN `conversionStatus` VARCHAR(20) NOT NULL DEFAULT 'NONE',
    ADD COLUMN `conversionError` TEXT NULL;
