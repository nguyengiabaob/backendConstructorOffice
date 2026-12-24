import { Request } from "express";
import jwt, { JwtPayload } from "jsonwebtoken";
import ms from "ms";
import {
  getAccessTokenSecret,
  getRefreshTokenSecret,
} from "../config/secrets";
export interface TokenPayload extends JwtPayload {
  phone?: number;
  email?: string;
  id?: string;
}

const toSeconds = (value: string | undefined, fallback: number) =>
  value ? Math.floor(ms(value as ms.StringValue) / 1000) : fallback;

export const signAccessToken = (payload: TokenPayload) =>
  jwt.sign({ ...payload, typ: "access" }, getAccessTokenSecret(), {
    expiresIn: toSeconds(process.env.ACCESS_TOKEN_EXPIRES, 900),
  });

export const signRefreshToken = (payload: TokenPayload) =>
  jwt.sign({ ...payload, typ: "refresh" }, getRefreshTokenSecret(), {
    expiresIn: toSeconds(process.env.REFRESH_TOKEN_EXPIRES, 1000),
  });

export const verifyAccessToken = (token: string) => {
  const decoded = jwt.verify(token, getAccessTokenSecret()) as TokenPayload;
  if (decoded.typ !== "access") {
    throw new Error("Invalid access token type");
  }
  return decoded;
};

export const verifyRefreshToken = (token: string) => {
  const decoded = jwt.verify(token, getRefreshTokenSecret()) as TokenPayload;
  if (decoded.typ !== "refresh") {
    throw new Error("Invalid refresh token type");
  }
  return decoded;
};

export const getDecode = (req: Request) => {
  const authHeader = req.headers.authorization;
  if (!authHeader) return undefined;
  const token = authHeader.split(" ")[1];

  const decoded = verifyAccessToken(token);
  return decoded;
};
