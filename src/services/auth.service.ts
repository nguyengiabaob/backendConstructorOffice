import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { PrismaService } from "../../shared/Database/prisma.service";
import { JwtService } from "@nestjs/jwt";
import * as bcrypt from "bcrypt";
import { Request, Response } from "express";

import * as Crypto from "crypto";
import { sendSetupPasswordEmail } from "./email.service";
import { OAuth2Client, TokenPayload } from "google-auth-library";
import { TokenExpiredError } from "jsonwebtoken";
import {
  getAccessTokenSecret,
  getRefreshTokenSecret,
} from "../config/secrets";

const googleOAuthClient = new OAuth2Client();
const SESSION_TTL_MS = 7 * 86400000;

export function hashRefreshToken(token: string): string {
  return Crypto.createHash("sha256").update(token).digest("hex");
}

@Injectable()
export class authServices {
  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
  ) {}
  static generateVerifycationCode = () => {
    return Math.floor(100000 + Math.random() * 900000);
  };

  async login(email: string, password: string, req: Request, res: Response) {
    const normalizedEmail = typeof email === "string" ? email.trim() : "";
    if (!normalizedEmail || typeof password !== "string" || password.length === 0) {
      throw new BadRequestException("Email and password are required");
    }

    const user = await this.prisma.user.findFirst({
      where: { email: normalizedEmail },
    });
    const match =
      user && user.isActive === true && user.password
        ? await bcrypt.compare(password, user.password)
        : false;
    if (!user || !match) {
      throw new UnauthorizedException("Invalid email or password");
    }

    return this.createLoginSession(user, req, res);
  }

  async loginWithGoogle(idToken: string, req: Request, res: Response) {
    if (!idToken) {
      return res.status(400).json({ message: "Google ID token is required" });
    }

    const googleClientId = process.env.GOOGLE_CLIENT_ID;
    if (!googleClientId) {
      return res
        .status(500)
        .json({ message: "Google OAuth is not configured" });
    }

    let googleAccount: TokenPayload | undefined;

    try {
      const ticket = await googleOAuthClient.verifyIdToken({
        idToken,
        audience: googleClientId,
      });
      googleAccount = ticket.getPayload();
    } catch {
      return res.status(401).json({ message: "Invalid Google ID token" });
    }

    if (
      !googleAccount?.sub ||
      !googleAccount.email ||
      !googleAccount.email_verified
    ) {
      return res
        .status(401)
        .json({ message: "Google account email is not verified" });
    }

    const email = googleAccount.email.trim().toLowerCase();
    let user = await this.prisma.user.findUnique({
      where: { ssoId: googleAccount.sub },
    });

    if (!user) {
      user = await this.prisma.user.findFirst({ where: { email } });

      if (!user) {
        throw new UnauthorizedException(
          "Account is not registered or has been deleted",
        );
      }

      if (user.ssoId && user.ssoId !== googleAccount.sub) {
        return res.status(409).json({
          message: "This email is already linked to another Google account",
        });
      }

      if (user.isActive !== true) {
        throw new UnauthorizedException("Account is not active");
      }

      if (!user.ssoId) {
        user = await this.prisma.user.update({
          where: { id: user.id },
          data: { ssoId: googleAccount.sub },
        });
      }
    } else if (user.isActive !== true) {
      throw new UnauthorizedException("Account is not active");
    }

    return this.createLoginSession(user, req, res);
  }

  private async createLoginSession(
    user: { id: number; email: string },
    req: Request,
    res: Response,
  ) {
    const sessionId = Crypto.randomUUID();
    const tokens = this.generateTokens(user, sessionId);

    await this.prisma.session.create({
      data: {
        id: sessionId,
        userId: user.id,
        refreshToken: hashRefreshToken(tokens.refreshToken),
        userAgent: req.headers["user-agent"],
        ip: req.ip,
        expiredAt: new Date(Date.now() + SESSION_TTL_MS),
      },
    });

    return res.status(200).json({
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
    });
  }

  generateTokens(user: { id: number; email: string }, sessionId?: string) {
    const basePayload = {
      sub: user.id,
      email: user.email,
      ...(sessionId ? { sid: sessionId } : {}),
    };

    const accessToken = this.jwt.sign(
      { ...basePayload, typ: "access" },
      {
        secret: getAccessTokenSecret(),
        expiresIn: "15m",
      },
    );

    const refreshToken = this.jwt.sign(
      { ...basePayload, typ: "refresh", jti: Crypto.randomUUID() },
      {
        secret: getRefreshTokenSecret(),
        expiresIn: "7d",
      },
    );

    return { accessToken, refreshToken };
  }

  async refresh(refreshToken: string) {
    if (!refreshToken || typeof refreshToken !== "string") {
      throw new UnauthorizedException("Invalid or expired refresh token");
    }

    const session = await this.getValidRefreshSession(refreshToken);

    const user = await this.prisma.user.findUnique({
      where: { id: session.userId },
    });

    if (!user || user.isActive !== true) {
      throw new UnauthorizedException("Account is not active");
    }

    const tokens = this.generateTokens(user, session.id);

    await this.prisma.session.update({
      where: { id: session.id },
      data: {
        refreshToken: hashRefreshToken(tokens.refreshToken),
        expiredAt: new Date(Date.now() + SESSION_TTL_MS),
      },
    });

    return tokens;
  }

  async checkAccessToken(accessToken: string, refreshToken: string) {
    if (!accessToken || !refreshToken) {
      throw new BadRequestException(
        "Access token and refresh token are required",
      );
    }

    const accessSecret = getAccessTokenSecret();
    let accessTokenPayload: {
      sub: number;
      email: string;
      typ?: string;
      sid?: string;
    };

    try {
      accessTokenPayload = this.jwt.verify(accessToken, {
        secret: accessSecret,
      });
      if (accessTokenPayload.typ !== "access") {
        throw new UnauthorizedException("Invalid access token");
      }
    } catch (error) {
      if (!(error instanceof TokenExpiredError)) {
        throw new UnauthorizedException("Invalid access token");
      }

      const session = await this.getValidRefreshSession(refreshToken);
      let expiredAccessTokenPayload: {
        sub: number;
        email: string;
        typ?: string;
        sid?: string;
      };
      try {
        expiredAccessTokenPayload = this.jwt.verify(accessToken, {
          secret: accessSecret,
          ignoreExpiration: true,
        });
      } catch {
        throw new UnauthorizedException("Invalid access token");
      }

      if (expiredAccessTokenPayload.typ !== "access") {
        throw new UnauthorizedException("Invalid access token");
      }

      if (session.userId !== Number(expiredAccessTokenPayload.sub)) {
        throw new UnauthorizedException(
          "Access token and refresh token do not belong to the same account",
        );
      }

      if (
        expiredAccessTokenPayload.sid &&
        expiredAccessTokenPayload.sid !== session.id
      ) {
        throw new UnauthorizedException("Access token session mismatch");
      }

      const user = await this.prisma.user.findUnique({
        where: { id: session.userId },
      });

      if (!user || user.isActive !== true) {
        throw new UnauthorizedException("Account is not active");
      }

      const tokens = this.generateTokens(user, session.id);

      await this.prisma.session.update({
        where: { id: session.id },
        data: {
          refreshToken: hashRefreshToken(tokens.refreshToken),
          expiredAt: new Date(Date.now() + SESSION_TTL_MS),
        },
      });

      return tokens;
    }

    const session = await this.getValidRefreshSession(refreshToken);

    if (session.userId !== Number(accessTokenPayload.sub)) {
      throw new UnauthorizedException(
        "Access token and refresh token do not belong to the same account",
      );
    }

    if (accessTokenPayload.sid && accessTokenPayload.sid !== session.id) {
      throw new UnauthorizedException("Access token session mismatch");
    }

    const user = await this.prisma.user.findUnique({
      where: { id: session.userId },
    });

    if (!user || user.isActive !== true) {
      throw new UnauthorizedException("Account is not active");
    }

    return { accessToken, refreshToken };
  }

  private async getValidRefreshSession(refreshToken: string) {
    const refreshTokenHash = hashRefreshToken(refreshToken);
    const session = await this.prisma.session.findFirst({
      where: { refreshToken: refreshTokenHash },
    });

    if (!session || session.expiredAt <= new Date()) {
      throw new UnauthorizedException("Invalid or expired refresh token");
    }

    let refreshTokenPayload: { sub: number; typ?: string; sid?: string };

    try {
      refreshTokenPayload = this.jwt.verify(refreshToken, {
        secret: getRefreshTokenSecret(),
      });
    } catch {
      throw new UnauthorizedException("Invalid or expired refresh token");
    }

    if (
      refreshTokenPayload.typ !== "refresh" ||
      Number(refreshTokenPayload.sub) !== session.userId ||
      (refreshTokenPayload.sid && refreshTokenPayload.sid !== session.id)
    ) {
      throw new UnauthorizedException("Invalid refresh token");
    }

    return session;
  }

  async logout(refreshToken: string) {
    if (!refreshToken) {
      throw new BadRequestException("Refresh token is required");
    }

    await this.prisma.session.deleteMany({
      where: { refreshToken: hashRefreshToken(refreshToken) },
    });

    return { message: "Logged out successfully" };
  }

  async registerUser(req: Request, res: Response) {
    const { fullName, email, phone } = req.body;

    if (!fullName || !email || !phone) {
      return res.status(400).json({ message: "All fields are required" });
    }
    let userExist = await this.prisma.user.findFirst({
      where: { email },
    });

    if (userExist) {
      throw new NotFoundException("User already exists"); // 404
    }

    const token = Crypto.randomBytes(16).toString("hex");
    const expiresAt = Date.now() + 24 * 60 * 60 * 1000;

    await this.prisma.user.create({
      data: {
        name: fullName,
        email,
        verificationToken: token,
        setupTokenExpires: expiresAt,
        isActive: false,
      },
    });
    sendSetupPasswordEmail(email, token);

    return res.status(200).json({
      message:
        "User registered successfully. Please check your email to set up your password.",
    });
  }

  async setupPassword(token: string, password: string, Res: Response) {
    const normalizedToken = typeof token === "string" ? token.trim() : "";
    if (
      !normalizedToken ||
      typeof password !== "string" ||
      password.length === 0
    ) {
      throw new BadRequestException("Token and password are required");
    }

    const user = await this.prisma.user.findFirst({
      where: { verificationToken: normalizedToken },
    });
    if (!user) {
      throw new Error("Invalid token");
    }

    if (user.setupTokenExpires && user.setupTokenExpires < Date.now()) {
      console.log(" Date.now()", Date.now());

      throw new Error("Token expired");
    }

    // Only allow initial setup (no password yet) or active users completing password reset.
    if (user.isActive !== true && user.password !== null) {
      throw new UnauthorizedException("Account is not active");
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        password: hashedPassword,
        isActive: true,
        verificationToken: null,
        setupTokenExpires: null,
      },
    });
    return Res.status(200).json({
      message: "Password set up successfully. You can now log in.",
    });
  }

  async forgetPassword(email: string, res: Response) {
    const normalizedEmail = typeof email === "string" ? email.trim() : "";
    if (!normalizedEmail) {
      throw new BadRequestException("Email is required");
    }

    const user = await this.prisma.user.findFirst({
      where: { email: normalizedEmail },
    });
    if (!user || user.isActive !== true) {
      throw new UnauthorizedException("Account is not active");
    }

    let resetPassword = process.env.PASSWORDRESET;
    let passWordHash = await bcrypt.hash(resetPassword?.toString()!, 10);

    const token = Crypto.randomBytes(16).toString("hex");
    const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
    try {
      await this.prisma.user.update({
        where: { id: user.id },
        data: {
          password: passWordHash,
          verificationToken: token,
          setupTokenExpires: expiresAt,
        },
      });

      sendSetupPasswordEmail(normalizedEmail, token);
      return res.status(200).json({
        message: "Please check your email to set up your password.",
      });
    } catch (error) {
      return error;
    }
  }
  async getCurrentUserLogin(accesstoken: string, Res: Response) {
    let userData: { sub: number; typ?: string; sid?: string };
    try {
      userData = this.jwt.verify(accesstoken, {
        secret: getAccessTokenSecret(),
      });
    } catch {
      throw new UnauthorizedException("Invalid or expired access token");
    }

    const userId = Number(userData?.sub);
    if (
      userData?.typ !== "access" ||
      !Number.isSafeInteger(userId) ||
      userId < 1
    ) {
      throw new UnauthorizedException("Invalid or expired access token");
    }

    if (typeof userData.sid === "string" && userData.sid.length > 0) {
      const session = await this.prisma.session.findUnique({
        where: { id: userData.sid },
        select: { userId: true, expiredAt: true },
      });
      if (
        !session ||
        session.userId !== userId ||
        session.expiredAt <= new Date()
      ) {
        throw new UnauthorizedException("Invalid or expired access token");
      }
    }

    const user = await this.prisma.user.findFirst({
      where: { id: userId },
    });
    if (!user) {
      throw new UnauthorizedException("Invalid or expired access token");
    }
    if (user.isActive !== true) {
      throw new UnauthorizedException("Account is not active");
    }

    const {
      password: _password,
      verificationToken: _verificationToken,
      setupTokenExpires: _setupTokenExpires,
      ...safeUser
    } = user;
    return Res.status(200).json(safeUser);
  }
}
