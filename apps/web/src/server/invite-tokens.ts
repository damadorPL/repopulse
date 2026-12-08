import { createHash, randomBytes } from "node:crypto";

/** 256-bit URL-safe token (43 base64url chars). Only its hash is stored. */
export const generateInviteToken = (): string => randomBytes(32).toString("base64url");

export const hashInviteToken = (token: string): string =>
  createHash("sha256").update(token).digest("hex");
