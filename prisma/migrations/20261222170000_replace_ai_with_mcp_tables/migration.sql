-- DropForeignKey
ALTER TABLE `AiActionProposal` DROP FOREIGN KEY `AiActionProposal_conversationId_fkey`;

-- DropForeignKey
ALTER TABLE `AiActionProposal` DROP FOREIGN KEY `AiActionProposal_userId_fkey`;

-- DropForeignKey
ALTER TABLE `AiMessage` DROP FOREIGN KEY `AiMessage_conversationId_fkey`;

-- DropForeignKey
ALTER TABLE `AiConversation` DROP FOREIGN KEY `AiConversation_userId_fkey`;

-- DropTable
DROP TABLE `AiActionProposal`;

-- DropTable
DROP TABLE `AiMessage`;

-- DropTable
DROP TABLE `AiConversation`;

-- CreateTable
CREATE TABLE `McpApiKey` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `userId` INTEGER NOT NULL,
    `name` VARCHAR(120) NOT NULL,
    `keyPrefix` VARCHAR(32) NOT NULL,
    `keyHash` VARCHAR(64) NOT NULL,
    `scopes` JSON NOT NULL,
    `lastUsedAt` DATETIME(3) NULL,
    `expiresAt` DATETIME(3) NULL,
    `revokedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `McpApiKey_keyHash_key`(`keyHash`),
    INDEX `McpApiKey_userId_idx`(`userId`),
    INDEX `McpApiKey_revokedAt_idx`(`revokedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `McpAuditLog` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `userId` INTEGER NOT NULL,
    `apiKeyId` INTEGER NULL,
    `toolName` VARCHAR(100) NOT NULL,
    `riskLevel` VARCHAR(20) NOT NULL,
    `argsJson` JSON NULL,
    `status` VARCHAR(20) NOT NULL,
    `errorMessage` TEXT NULL,
    `durationMs` INTEGER NOT NULL DEFAULT 0,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `McpAuditLog_userId_createdAt_idx`(`userId`, `createdAt`),
    INDEX `McpAuditLog_apiKeyId_idx`(`apiKeyId`),
    INDEX `McpAuditLog_toolName_idx`(`toolName`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `McpApiKey` ADD CONSTRAINT `McpApiKey_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `McpAuditLog` ADD CONSTRAINT `McpAuditLog_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `McpAuditLog` ADD CONSTRAINT `McpAuditLog_apiKeyId_fkey` FOREIGN KEY (`apiKeyId`) REFERENCES `McpApiKey`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
