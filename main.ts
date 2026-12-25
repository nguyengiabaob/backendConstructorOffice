import "dotenv/config";
import express from "express";
import { NestFactory } from "@nestjs/core";
import { NestExpressApplication } from "@nestjs/platform-express";
import { join } from "node:path";
import { AppModule } from "./src/App.module";
import { validateRequiredSecrets } from "./src/config/secrets";
import { SwaggerModule, DocumentBuilder } from "@nestjs/swagger";
const startServer = async () => {
  try {
    console.log("APP STARTING...");
    validateRequiredSecrets();
    const app = await NestFactory.create<NestExpressApplication>(AppModule, {
      bodyParser: false,
    });
    app.use(express.json({ limit: "15mb" }));
    app.use(express.urlencoded({ limit: "15mb", extended: true }));
    app.useStaticAssets(join(process.cwd(), "uploads"), { prefix: "/uploads/" });
    // Start the server
    app.getHttpAdapter().getInstance().set("trust proxy", 1);
    app.setGlobalPrefix("api");

    app.enableCors({
      origin: "*", // hoặc http://localhost:5173
      methods: "GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS",
      allowedHeaders: [
        "Authorization",
        "Content-Type",
        "Accept",
        "Mcp-Session-Id",
        "X-Ephemeral-Api-Key",
        "Origin",
        "X-Requested-With",
      ],
      exposedHeaders: [
        "Mcp-Session-Id",
        "Retry-After",
        "X-RateLimit-Limit",
        "X-RateLimit-Remaining",
        "X-RateLimit-Reset",
      ],
      credentials: true,
    });
    const config = new DocumentBuilder()
      .setTitle("ConstructorOffice API")
      .setDescription("API documentation for project management")
      .setVersion("1.0")
      .build();

    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup("docs", app, document);

    const port = process.env.PORT ?? 3000;
    app.listen(port, () => {
      console.log("sdsadsa789", process.env.PORT);
      // console.log(`Server is listening on port ${port}`);
    });
  } catch (error) {
    console.error("Failed to start server:", error);
    process.exit(1);
  }
};

startServer();
