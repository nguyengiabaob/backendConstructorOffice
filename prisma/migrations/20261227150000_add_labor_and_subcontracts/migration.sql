-- CreateTable
CREATE TABLE `Worker` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `code` VARCHAR(191) NOT NULL,
    `fullName` VARCHAR(191) NOT NULL,
    `phone` VARCHAR(191) NULL,
    `trade` VARCHAR(191) NULL,
    `department` VARCHAR(191) NULL,
    `workerType` ENUM('INTERNAL_STAFF', 'DAILY_WORKER', 'SUBCONTRACTOR_LEAD') NOT NULL DEFAULT 'DAILY_WORKER',
    `defaultDailyRate` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `monthlySalary` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `userId` INTEGER NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `note` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `Worker_code_key`(`code`),
    UNIQUE INDEX `Worker_userId_key`(`userId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ProjectLaborAssignment` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `projectId` INTEGER NOT NULL,
    `workerId` INTEGER NOT NULL,
    `teamName` VARCHAR(191) NULL,
    `roleOnProject` VARCHAR(191) NULL,
    `payModel` ENUM('DAILY_WAGE', 'MONTHLY_ALLOCATED') NOT NULL DEFAULT 'DAILY_WAGE',
    `projectDailyRate` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `dailyAllowance` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `monthlyAllocationPct` DECIMAL(5, 2) NOT NULL DEFAULT 100,
    `startDate` DATETIME(3) NULL,
    `endDate` DATETIME(3) NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `ProjectLaborAssignment_projectId_isActive_idx`(`projectId`, `isActive`),
    INDEX `ProjectLaborAssignment_workerId_idx`(`workerId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `DailyAttendance` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `projectId` INTEGER NOT NULL,
    `assignmentId` INTEGER NOT NULL,
    `milestoneId` INTEGER NULL,
    `workDate` DATE NOT NULL,
    `status` ENUM('PRESENT', 'LATE', 'HALF_DAY', 'ABSENT', 'LEAVE') NOT NULL DEFAULT 'PRESENT',
    `workUnits` DECIMAL(5, 2) NOT NULL DEFAULT 1,
    `otHours` DECIMAL(5, 2) NOT NULL DEFAULT 0,
    `otType` ENUM('NORMAL', 'WEEKEND', 'HOLIDAY') NOT NULL DEFAULT 'NORMAL',
    `allowanceAmount` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `computedCost` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `checkIn` VARCHAR(191) NULL,
    `checkOut` VARCHAR(191) NULL,
    `note` VARCHAR(191) NULL,
    `settlementId` INTEGER NULL,
    `createdBy` INTEGER NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `DailyAttendance_projectId_workDate_idx`(`projectId`, `workDate`),
    INDEX `DailyAttendance_milestoneId_idx`(`milestoneId`),
    INDEX `DailyAttendance_settlementId_idx`(`settlementId`),
    UNIQUE INDEX `DailyAttendance_assignmentId_workDate_key`(`assignmentId`, `workDate`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LaborSettlement` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `code` VARCHAR(191) NOT NULL,
    `projectId` INTEGER NOT NULL,
    `allocationId` INTEGER NOT NULL,
    `settlementType` ENUM('DAILY_WAGE', 'MONTHLY_ALLOCATED') NOT NULL DEFAULT 'DAILY_WAGE',
    `periodStart` DATE NOT NULL,
    `periodEnd` DATE NOT NULL,
    `totalWorkUnits` DECIMAL(10, 2) NOT NULL DEFAULT 0,
    `totalAmount` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `status` ENUM('DRAFT', 'APPROVED', 'PAID', 'CANCELLED') NOT NULL DEFAULT 'DRAFT',
    `note` TEXT NULL,
    `createdBy` INTEGER NOT NULL,
    `approvedBy` INTEGER NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `LaborSettlement_code_key`(`code`),
    INDEX `LaborSettlement_projectId_periodStart_periodEnd_idx`(`projectId`, `periodStart`, `periodEnd`),
    INDEX `LaborSettlement_allocationId_idx`(`allocationId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Subcontract` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `code` VARCHAR(191) NOT NULL,
    `projectId` INTEGER NOT NULL,
    `workerId` INTEGER NULL,
    `subcontractorName` VARCHAR(191) NOT NULL,
    `scopeTitle` VARCHAR(191) NOT NULL,
    `allocationId` INTEGER NOT NULL,
    `milestoneId` INTEGER NULL,
    `pricingType` ENUM('LUMP_SUM', 'UNIT_RATE') NOT NULL DEFAULT 'LUMP_SUM',
    `unit` VARCHAR(191) NULL,
    `contractQty` DECIMAL(14, 4) NULL,
    `unitPrice` DECIMAL(18, 2) NULL,
    `contractValue` DECIMAL(18, 2) NOT NULL,
    `retentionPct` DECIMAL(5, 2) NOT NULL DEFAULT 5,
    `status` ENUM('ACTIVE', 'COMPLETED', 'TERMINATED') NOT NULL DEFAULT 'ACTIVE',
    `contractFileId` INTEGER NULL,
    `note` TEXT NULL,
    `createdBy` INTEGER NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `Subcontract_code_key`(`code`),
    INDEX `Subcontract_projectId_status_idx`(`projectId`, `status`),
    INDEX `Subcontract_workerId_idx`(`workerId`),
    INDEX `Subcontract_allocationId_idx`(`allocationId`),
    INDEX `Subcontract_milestoneId_idx`(`milestoneId`),
    INDEX `Subcontract_contractFileId_idx`(`contractFileId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `SubcontractAcceptance` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `subcontractId` INTEGER NOT NULL,
    `milestoneId` INTEGER NULL,
    `acceptanceDate` DATE NOT NULL,
    `acceptedQty` DECIMAL(14, 4) NULL,
    `acceptedPct` DECIMAL(5, 2) NULL,
    `grossAmount` DECIMAL(18, 2) NOT NULL,
    `retentionAmount` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `netPayable` DECIMAL(18, 2) NOT NULL,
    `status` ENUM('DRAFT', 'APPROVED', 'PAID', 'CANCELLED') NOT NULL DEFAULT 'DRAFT',
    `acceptanceFileId` INTEGER NULL,
    `note` TEXT NULL,
    `createdBy` INTEGER NOT NULL,
    `approvedBy` INTEGER NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `SubcontractAcceptance_subcontractId_acceptanceDate_idx`(`subcontractId`, `acceptanceDate`),
    INDEX `SubcontractAcceptance_milestoneId_idx`(`milestoneId`),
    INDEX `SubcontractAcceptance_acceptanceFileId_idx`(`acceptanceFileId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `Worker` ADD CONSTRAINT `Worker_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ProjectLaborAssignment` ADD CONSTRAINT `ProjectLaborAssignment_projectId_fkey` FOREIGN KEY (`projectId`) REFERENCES `Project`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ProjectLaborAssignment` ADD CONSTRAINT `ProjectLaborAssignment_workerId_fkey` FOREIGN KEY (`workerId`) REFERENCES `Worker`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `DailyAttendance` ADD CONSTRAINT `DailyAttendance_projectId_fkey` FOREIGN KEY (`projectId`) REFERENCES `Project`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `DailyAttendance` ADD CONSTRAINT `DailyAttendance_assignmentId_fkey` FOREIGN KEY (`assignmentId`) REFERENCES `ProjectLaborAssignment`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `DailyAttendance` ADD CONSTRAINT `DailyAttendance_milestoneId_fkey` FOREIGN KEY (`milestoneId`) REFERENCES `ProjectMilestone`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `DailyAttendance` ADD CONSTRAINT `DailyAttendance_settlementId_fkey` FOREIGN KEY (`settlementId`) REFERENCES `LaborSettlement`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LaborSettlement` ADD CONSTRAINT `LaborSettlement_projectId_fkey` FOREIGN KEY (`projectId`) REFERENCES `Project`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LaborSettlement` ADD CONSTRAINT `LaborSettlement_allocationId_fkey` FOREIGN KEY (`allocationId`) REFERENCES `ProjectBudgetAllocation`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Subcontract` ADD CONSTRAINT `Subcontract_projectId_fkey` FOREIGN KEY (`projectId`) REFERENCES `Project`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Subcontract` ADD CONSTRAINT `Subcontract_workerId_fkey` FOREIGN KEY (`workerId`) REFERENCES `Worker`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Subcontract` ADD CONSTRAINT `Subcontract_allocationId_fkey` FOREIGN KEY (`allocationId`) REFERENCES `ProjectBudgetAllocation`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Subcontract` ADD CONSTRAINT `Subcontract_milestoneId_fkey` FOREIGN KEY (`milestoneId`) REFERENCES `ProjectMilestone`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Subcontract` ADD CONSTRAINT `Subcontract_contractFileId_fkey` FOREIGN KEY (`contractFileId`) REFERENCES `File`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SubcontractAcceptance` ADD CONSTRAINT `SubcontractAcceptance_subcontractId_fkey` FOREIGN KEY (`subcontractId`) REFERENCES `Subcontract`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SubcontractAcceptance` ADD CONSTRAINT `SubcontractAcceptance_milestoneId_fkey` FOREIGN KEY (`milestoneId`) REFERENCES `ProjectMilestone`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SubcontractAcceptance` ADD CONSTRAINT `SubcontractAcceptance_acceptanceFileId_fkey` FOREIGN KEY (`acceptanceFileId`) REFERENCES `File`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
