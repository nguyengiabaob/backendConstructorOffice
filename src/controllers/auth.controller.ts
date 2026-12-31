import { Request, Response } from "express";
import { authServices } from "../services";
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Injectable,
  Optional,
  Post,
  Req,
  Res,
} from "@nestjs/common";
import {
  applyRateLimitHeaders,
  DEFAULT_RATE_LIMIT_WINDOW_MS,
  RateLimitService,
  sendRestRateLimitError,
} from "../services/RateLimit/rate-limit.service";
interface AccessCodeDoc {
  code: number;
  expiresAt: number;
}

export interface LoginData {
  token: string;
}

@Controller("auth")
@Injectable()
export class authController {
  private readonly rateLimiter: RateLimitService;

  constructor(
    private authService: authServices,
    @Optional() rateLimit?: RateLimitService,
  ) {
    this.rateLimiter = rateLimit ?? new RateLimitService();
  }

  // static createAccesscode = async (req: Request, res: Response) => {
  //   const { phoneNumber } = req.body;
  //   try {
  //     if (!phoneNumber) {
  //       return res.status(400).json({ error: "Phone number is required " });
  //     }

  //     let code = authServices.generateVerifycationCode();
  //     await authServices.CreateAccessCode(phoneNumber, code);
  //     return res.status(200).json({
  //       message: "Access code is sent",
  //     });
  //   } catch (error) {
  //     res.status(500).json({ error: "Failed to create access code" });
  //   }
  // };
  // static validateAccessCode = async (req: Request, res: Response) => {
  //   const { phoneNumber, accessCode } = req.body;
  //   if (!phoneNumber || !accessCode) {
  //     return res.status(400).json({
  //       error: "phoneNumber and accessCode are required",
  //     });
  //   }
  //   try {
  //     const phonenumberSaved = db.collection("accessCodes").doc(phoneNumber);
  //     const snapPhoneNumber = await phonenumberSaved.get();
  //     if (!snapPhoneNumber.exists) {
  //       return res.status(401).json({ error: "Invalid or expired code" });
  //     }
  //     const { code, expiresAt } = snapPhoneNumber.data() as AccessCodeDoc;
  //     console.log("snapPhoneNumber", snapPhoneNumber);

  //     if (Date.now() > expiresAt) {
  //       await phonenumberSaved.delete();
  //       return res.status(401).json({ error: "Code expired" });
  //     }

  //     if (Number(code).toString() !== accessCode) {
  //       return res.status(401).json({ error: "Invalid code" });
  //     }
  //     await phonenumberSaved.delete();

  //     const userSnap = await db.collection("users").doc(phoneNumber).get();

  //     const userType: UserType = userSnap.exists
  //       ? ((userSnap.data()?.type as UserType) ?? "student")
  //       : "student";

  //     const token = signAccessToken({
  //       phone: phoneNumber,
  //     });

  //     const refreshoken = signRefreshToken({
  //       phone: phoneNumber,
  //     });

  //     return res.status(200).json({
  //       authenticated: true,
  //       name: userSnap.data()?.name ?? "I",
  //       role: userType,
  //       accessToken: token,
  //       refreshToken: refreshoken,
  //     });
  //   } catch (error) {
  //     console.error(error);
  //     return res.status(500).json({
  //       error: "Failed to validate access code",
  //     });
  //   }
  // };
  @Post("login")
  async loginWithUsernameAndPassword(
    @Body() body: Record<string, unknown> | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const maxAttempts = Math.max(
      1,
      Number(process.env.AUTH_LOGIN_RATE_LIMIT) || 10,
    );
    const rl = this.rateLimiter.checkAndIncrement(
      `auth:login:ip:${req?.ip || "unknown"}`,
      maxAttempts,
      DEFAULT_RATE_LIMIT_WINDOW_MS,
    );
    applyRateLimitHeaders(res, rl);
    if (!rl.allowed) {
      sendRestRateLimitError(
        res,
        rl,
        "RATE_LIMITED",
        "Too many login attempts. Please try again later.",
      );
      return;
    }

    return await this.authService.login(
      body?.email as string,
      body?.password as string,
      req,
      res,
    );
  }

  @Post("google")
  loginWithGoogle(
    @Body() body: LoginData | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    return this.authService.loginWithGoogle(body?.token as string, req, res);
  }

  @Post("logout")
  @HttpCode(200)
  logout(@Body() body: { refreshToken?: string } | undefined) {
    return this.authService.logout(body?.refreshToken as string);
  }

  @Post("check-token")
  @HttpCode(200)
  checkAccessToken(
    @Body() body: { accessToken?: string; refreshToken?: string } | undefined,
  ) {
    return this.authService.checkAccessToken(
      body?.accessToken as string,
      body?.refreshToken as string,
    );
  }

  @Post("resgisterUser")
  registerUser(@Req() req: Request, @Res() res: Response) {
    return this.authService.registerUser(req, res);
  }
  @Post("setupPassword")
  setupPassword(
    @Body() body: Record<string, unknown> | undefined,
    @Res() res: Response,
  ) {
    return this.authService.setupPassword(
      body?.token as string,
      body?.password as string,
      res,
    );
  }

  @Post("forgetPassword")
  resetPassword(
    @Body() body: Record<string, unknown> | undefined,
    @Res() res: Response,
  ) {
    return this.authService.forgetPassword(body?.email as string, res);
  }
  @Get("currentUser")
  getCurrentUser(@Req() req: Request, @Res() res: Response) {
    const accessToken = req.headers.authorization?.split(" ")[1];
    if (!accessToken) {
      return res.status(401).json({ message: "Access token is missing" });
    }
    return this.authService.getCurrentUserLogin(accessToken, res);
  }
  @Post("refresh")
  refreshAccessToken(@Body() body: { refreshToken?: string } | undefined) {
    return this.authService.refresh(body?.refreshToken as string);
  }
}
