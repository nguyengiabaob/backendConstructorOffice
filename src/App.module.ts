import { Global, Module } from "@nestjs/common";
import { PrismaModule } from "./modules/prisma.module";
import { AuthModule } from "./modules/authModule";
import { ProjectModule } from "./modules/projectModule";
import { TaskModule } from "./modules/taskModule";
import { FileModule } from "./modules/fileModule";
import { LanguageModule } from "./modules/languageModule";
import { McpModule } from "./modules/mcpModule";
import { ChatWorkspaceModule } from "./modules/chatWorkspaceModule";
import { OnlyOfficeModule } from "./modules/onlyofficeModule";
import { NotificationModule } from "./modules/notificationModule";
import { MaterialModule } from "./modules/materialModule";
@Global()
@Module({
  imports: [
    PrismaModule,
    AuthModule,
    ProjectModule,
    TaskModule,
    FileModule,
    LanguageModule,
    McpModule,
    ChatWorkspaceModule,
    OnlyOfficeModule,
    NotificationModule,
    MaterialModule,
  ],
})
export class AppModule {}
