-- CreateTable
CREATE TABLE `FileShareLink` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `fileId` INTEGER NOT NULL,
    `createdBy` INTEGER NOT NULL,
    `tokenPrefix` VARCHAR(20) NOT NULL,
    `tokenHash` VARCHAR(64) NOT NULL,
    `allowDownload` BOOLEAN NOT NULL DEFAULT true,
    `expiresAt` DATETIME(3) NULL,
    `revokedAt` DATETIME(3) NULL,
    `viewCount` INTEGER NOT NULL DEFAULT 0,
    `lastViewedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `FileShareLink_tokenHash_key`(`tokenHash`),
    INDEX `FileShareLink_fileId_idx`(`fileId`),
    INDEX `FileShareLink_createdBy_idx`(`createdBy`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `FileShareLink` ADD CONSTRAINT `FileShareLink_fileId_fkey` FOREIGN KEY (`fileId`) REFERENCES `File`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FileShareLink` ADD CONSTRAINT `FileShareLink_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
