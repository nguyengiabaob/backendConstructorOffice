-- AlterTable
ALTER TABLE `Project`
    ADD COLUMN `contractValueVat` DECIMAL(18, 2) NULL,
    ADD COLUMN `contractValueGross` DECIMAL(18, 2) NULL,
    ADD COLUMN `memberRoles` JSON NULL;

-- DropIndex
DROP INDEX `ProjectExpense_sourceType_sourceRefId_key` ON `ProjectExpense`;

-- AlterTable
ALTER TABLE `ProjectExpense`
    ADD COLUMN `subtotalNet` DECIMAL(18, 2) NULL,
    ADD COLUMN `vatAmount` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    ADD COLUMN `entryType` ENUM('NORMAL', 'REVERSAL') NOT NULL DEFAULT 'NORMAL',
    ADD COLUMN `reversedExpenseId` INTEGER NULL,
    ADD COLUMN `voidedAt` DATETIME(3) NULL,
    ADD COLUMN `voidedById` INTEGER NULL,
    ADD COLUMN `voidReason` TEXT NULL,
    MODIFY COLUMN `status` ENUM('DRAFT', 'APPROVED', 'PAID', 'VOIDED') NOT NULL DEFAULT 'DRAFT',
    MODIFY COLUMN `sourceType` ENUM('MANUAL', 'MATERIAL_PURCHASE', 'MATERIAL_ISSUE', 'MATERIAL_ADJUSTMENT', 'LABOR_TIMESHEET', 'SUBCONTRACT_PAYMENT', 'SALARY_ALLOCATION') NOT NULL DEFAULT 'MANUAL';

-- AlterTable
ALTER TABLE `MaterialTransaction`
    ADD COLUMN `vatAmount` DECIMAL(18, 2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE `File`
    ADD COLUMN `isReadOnly` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `isSuperseded` BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE `FinancialAuditLog` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `projectId` INTEGER NOT NULL,
    `entityType` VARCHAR(64) NOT NULL,
    `entityId` INTEGER NOT NULL,
    `action` VARCHAR(64) NOT NULL,
    `actorId` INTEGER NOT NULL,
    `beforeJson` JSON NULL,
    `afterJson` JSON NULL,
    `reason` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `FinancialAuditLog_projectId_createdAt_idx`(`projectId`, `createdAt`),
    INDEX `FinancialAuditLog_entityType_entityId_idx`(`entityType`, `entityId`),
    INDEX `FinancialAuditLog_actorId_idx`(`actorId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE UNIQUE INDEX `ProjectExpense_sourceType_sourceRefId_entryType_key` ON `ProjectExpense`(`sourceType`, `sourceRefId`, `entryType`);

-- CreateIndex
CREATE INDEX `ProjectExpense_projectId_status_entryType_idx` ON `ProjectExpense`(`projectId`, `status`, `entryType`);

-- CreateIndex
CREATE INDEX `ProjectExpense_reversedExpenseId_idx` ON `ProjectExpense`(`reversedExpenseId`);

-- AddForeignKey
ALTER TABLE `ProjectExpense` ADD CONSTRAINT `ProjectExpense_reversedExpenseId_fkey` FOREIGN KEY (`reversedExpenseId`) REFERENCES `ProjectExpense`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FinancialAuditLog` ADD CONSTRAINT `FinancialAuditLog_projectId_fkey` FOREIGN KEY (`projectId`) REFERENCES `Project`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FinancialAuditLog` ADD CONSTRAINT `FinancialAuditLog_actorId_fkey` FOREIGN KEY (`actorId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
