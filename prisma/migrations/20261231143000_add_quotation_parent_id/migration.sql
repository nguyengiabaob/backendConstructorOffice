-- AlterTable
ALTER TABLE `ProjectQuotation` ADD COLUMN `parentQuotationId` INTEGER NULL;

-- CreateIndex
CREATE INDEX `ProjectQuotation_parentQuotationId_idx` ON `ProjectQuotation`(`parentQuotationId`);

-- AddForeignKey
ALTER TABLE `ProjectQuotation` ADD CONSTRAINT `ProjectQuotation_parentQuotationId_fkey` FOREIGN KEY (`parentQuotationId`) REFERENCES `ProjectQuotation`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
