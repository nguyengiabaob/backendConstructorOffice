-- AlterTable
ALTER TABLE `QuotationItem`
    ADD COLUMN `materialCatalogId` INTEGER NULL;

-- CreateTable
CREATE TABLE `Supplier` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `code` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `taxCode` VARCHAR(191) NULL,
    `contactName` VARCHAR(191) NULL,
    `phone` VARCHAR(191) NULL,
    `email` VARCHAR(191) NULL,
    `address` VARCHAR(191) NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `Supplier_code_key`(`code`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `MaterialCatalog` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `code` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `category` VARCHAR(191) NOT NULL,
    `unit` VARCHAR(191) NOT NULL,
    `referencePrice` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `defaultBudgetCategoryCode` VARCHAR(191) NULL,
    `specs` TEXT NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `MaterialCatalog_code_key`(`code`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `StockLocation` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `code` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `type` ENUM('CENTRAL_WAREHOUSE', 'PROJECT_SITE') NOT NULL,
    `projectId` INTEGER NULL,
    `address` VARCHAR(191) NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `StockLocation_code_key`(`code`),
    UNIQUE INDEX `StockLocation_projectId_key`(`projectId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ProjectMaterialPlan` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `projectId` INTEGER NOT NULL,
    `materialId` INTEGER NOT NULL,
    `milestoneId` INTEGER NULL,
    `allocationId` INTEGER NULL,
    `plannedQty` DECIMAL(14, 4) NOT NULL DEFAULT 0,
    `plannedUnitPrice` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `purchasedQty` DECIMAL(14, 4) NOT NULL DEFAULT 0,
    `issuedQty` DECIMAL(14, 4) NOT NULL DEFAULT 0,
    `returnedQty` DECIMAL(14, 4) NOT NULL DEFAULT 0,
    `minStockThreshold` DECIMAL(14, 4) NOT NULL DEFAULT 0,
    `zone` VARCHAR(191) NULL,
    `cocqVerified` BOOLEAN NOT NULL DEFAULT false,
    `etaDate` DATETIME(3) NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `ProjectMaterialPlan_projectId_milestoneId_idx`(`projectId`, `milestoneId`),
    INDEX `ProjectMaterialPlan_materialId_idx`(`materialId`),
    INDEX `ProjectMaterialPlan_milestoneId_idx`(`milestoneId`),
    INDEX `ProjectMaterialPlan_allocationId_idx`(`allocationId`),
    UNIQUE INDEX `ProjectMaterialPlan_projectId_materialId_key`(`projectId`, `materialId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `StockBalance` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `locationId` INTEGER NOT NULL,
    `materialId` INTEGER NOT NULL,
    `qtyOnHand` DECIMAL(14, 4) NOT NULL DEFAULT 0,
    `avgUnitCost` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `StockBalance_materialId_idx`(`materialId`),
    UNIQUE INDEX `StockBalance_locationId_materialId_key`(`locationId`, `materialId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `MaterialTransaction` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `code` VARCHAR(191) NOT NULL,
    `type` ENUM('PURCHASE_IMPORT', 'SITE_ISSUE', 'SITE_RETURN', 'ADJUSTMENT') NOT NULL,
    `status` ENUM('DRAFT', 'APPROVED', 'POSTED', 'CANCELLED') NOT NULL DEFAULT 'DRAFT',
    `projectId` INTEGER NOT NULL,
    `locationId` INTEGER NOT NULL,
    `supplierId` INTEGER NULL,
    `milestoneId` INTEGER NULL,
    `allocationId` INTEGER NULL,
    `transactionDate` DATETIME(3) NOT NULL,
    `vatPct` DECIMAL(5, 2) NOT NULL DEFAULT 0,
    `freightCost` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `subtotalAmount` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `totalAmount` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `invoiceFileId` INTEGER NULL,
    `note` TEXT NULL,
    `createdBy` INTEGER NOT NULL,
    `approvedBy` INTEGER NULL,
    `postedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `MaterialTransaction_code_key`(`code`),
    INDEX `MaterialTransaction_projectId_transactionDate_idx`(`projectId`, `transactionDate`),
    INDEX `MaterialTransaction_type_status_idx`(`type`, `status`),
    INDEX `MaterialTransaction_locationId_idx`(`locationId`),
    INDEX `MaterialTransaction_supplierId_idx`(`supplierId`),
    INDEX `MaterialTransaction_milestoneId_idx`(`milestoneId`),
    INDEX `MaterialTransaction_allocationId_idx`(`allocationId`),
    INDEX `MaterialTransaction_invoiceFileId_idx`(`invoiceFileId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `MaterialTransactionItem` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `transactionId` INTEGER NOT NULL,
    `materialId` INTEGER NOT NULL,
    `quantity` DECIMAL(14, 4) NOT NULL,
    `unitCost` DECIMAL(18, 2) NOT NULL,
    `lineTotal` DECIMAL(18, 2) NOT NULL,
    `note` VARCHAR(191) NULL,

    INDEX `MaterialTransactionItem_transactionId_idx`(`transactionId`),
    INDEX `MaterialTransactionItem_materialId_idx`(`materialId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `QuotationItem_materialCatalogId_idx` ON `QuotationItem`(`materialCatalogId`);

-- AddForeignKey
ALTER TABLE `QuotationItem` ADD CONSTRAINT `QuotationItem_materialCatalogId_fkey` FOREIGN KEY (`materialCatalogId`) REFERENCES `MaterialCatalog`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StockLocation` ADD CONSTRAINT `StockLocation_projectId_fkey` FOREIGN KEY (`projectId`) REFERENCES `Project`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ProjectMaterialPlan` ADD CONSTRAINT `ProjectMaterialPlan_projectId_fkey` FOREIGN KEY (`projectId`) REFERENCES `Project`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ProjectMaterialPlan` ADD CONSTRAINT `ProjectMaterialPlan_materialId_fkey` FOREIGN KEY (`materialId`) REFERENCES `MaterialCatalog`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ProjectMaterialPlan` ADD CONSTRAINT `ProjectMaterialPlan_milestoneId_fkey` FOREIGN KEY (`milestoneId`) REFERENCES `ProjectMilestone`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ProjectMaterialPlan` ADD CONSTRAINT `ProjectMaterialPlan_allocationId_fkey` FOREIGN KEY (`allocationId`) REFERENCES `ProjectBudgetAllocation`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StockBalance` ADD CONSTRAINT `StockBalance_locationId_fkey` FOREIGN KEY (`locationId`) REFERENCES `StockLocation`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StockBalance` ADD CONSTRAINT `StockBalance_materialId_fkey` FOREIGN KEY (`materialId`) REFERENCES `MaterialCatalog`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `MaterialTransaction` ADD CONSTRAINT `MaterialTransaction_projectId_fkey` FOREIGN KEY (`projectId`) REFERENCES `Project`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `MaterialTransaction` ADD CONSTRAINT `MaterialTransaction_locationId_fkey` FOREIGN KEY (`locationId`) REFERENCES `StockLocation`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `MaterialTransaction` ADD CONSTRAINT `MaterialTransaction_supplierId_fkey` FOREIGN KEY (`supplierId`) REFERENCES `Supplier`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `MaterialTransaction` ADD CONSTRAINT `MaterialTransaction_milestoneId_fkey` FOREIGN KEY (`milestoneId`) REFERENCES `ProjectMilestone`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `MaterialTransaction` ADD CONSTRAINT `MaterialTransaction_allocationId_fkey` FOREIGN KEY (`allocationId`) REFERENCES `ProjectBudgetAllocation`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `MaterialTransaction` ADD CONSTRAINT `MaterialTransaction_invoiceFileId_fkey` FOREIGN KEY (`invoiceFileId`) REFERENCES `File`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `MaterialTransactionItem` ADD CONSTRAINT `MaterialTransactionItem_transactionId_fkey` FOREIGN KEY (`transactionId`) REFERENCES `MaterialTransaction`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `MaterialTransactionItem` ADD CONSTRAINT `MaterialTransactionItem_materialId_fkey` FOREIGN KEY (`materialId`) REFERENCES `MaterialCatalog`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
