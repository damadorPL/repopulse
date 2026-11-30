import { randomBytes } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { decryptToken, encryptToken } from "./crypto.js";

const TEST_KEY = randomBytes(32).toString("hex");

/** Flip one hex nibble at `index` so the value stays valid hex but changes. */
const flipHexChar = (hex: string, index: number): string => {
  const c = hex.charAt(index);
  const flipped = c === "0" ? "1" : "0";
  return hex.slice(0, index) + flipped + hex.slice(index + 1);
};

describe("encryptToken / decryptToken", () => {
  const originalKey = process.env.TOKEN_ENCRYPTION_KEY;

  beforeEach(() => {
    process.env.TOKEN_ENCRYPTION_KEY = TEST_KEY;
  });

  afterEach(() => {
    if (originalKey === undefined) {
      delete process.env.TOKEN_ENCRYPTION_KEY;
    } else {
      process.env.TOKEN_ENCRYPTION_KEY = originalKey;
    }
  });

  it("round-trips a GitHub token", () => {
    const token = "gho_16C7e42F292c6912E7710c838347Ae178B4a";
    expect(decryptToken(encryptToken(token))).toBe(token);
  });

  it("round-trips empty and unicode strings", () => {
    expect(decryptToken(encryptToken(""))).toBe("");
    expect(decryptToken(encryptToken("tökên-🔐"))).toBe("tökên-🔐");
  });

  it("emits ivHex:authTagHex:encryptedHex with a random IV", () => {
    const a = encryptToken("same");
    const b = encryptToken("same");
    expect(a).toMatch(/^[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/u);
    expect(a).not.toBe(b);
  });

  it("throws on tampered ciphertext", () => {
    const [iv, tag, enc] = encryptToken("secret-token").split(":") as [string, string, string];
    expect(() => decryptToken(`${iv}:${tag}:${flipHexChar(enc, 0)}`)).toThrow(/authenticate/u);
  });

  it("throws on tampered auth tag or IV", () => {
    const [iv, tag, enc] = encryptToken("secret-token").split(":") as [string, string, string];
    expect(() => decryptToken(`${iv}:${flipHexChar(tag, 5)}:${enc}`)).toThrow(/authenticate/u);
    expect(() => decryptToken(`${flipHexChar(iv, 3)}:${tag}:${enc}`)).toThrow(/authenticate/u);
  });

  it("throws when decrypting with a different key", () => {
    const cipherText = encryptToken("secret-token");
    process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    expect(() => decryptToken(cipherText)).toThrow(/authenticate/u);
  });

  it("throws on payloads with wrong segment counts", () => {
    expect(() => decryptToken("")).toThrow(/format/u);
    expect(() => decryptToken("not-a-token")).toThrow(/format/u);
    expect(() => decryptToken("a:b:c:d")).toThrow(/format/u);
    expect(() => decryptToken("aa:bb:cc")).toThrow(/format/u);
  });

  it("throws on payloads with invalid IV or auth tag lengths", () => {
    expect(() => decryptToken(`${"0".repeat(22)}:${"0".repeat(32)}:00`)).toThrow(/format/u);
    expect(() => decryptToken(`${"0".repeat(26)}:${"0".repeat(32)}:00`)).toThrow(/format/u);
    expect(() => decryptToken(`${"0".repeat(24)}:${"0".repeat(30)}:00`)).toThrow(/format/u);
    expect(() => decryptToken(`${"0".repeat(24)}:${"0".repeat(34)}:00`)).toThrow(/format/u);
  });

  it("throws on payloads with invalid ciphertext length or non-hex characters", () => {
    expect(() => decryptToken(`${"0".repeat(24)}:${"0".repeat(32)}:000`)).toThrow(/format/u);
    expect(() => decryptToken(`${"0".repeat(24)}:${"0".repeat(32)}:zz`)).toThrow(/format/u);
    expect(() => decryptToken(`${"zz".repeat(12)}:${"00".repeat(16)}:00`)).toThrow(/format/u);
    expect(() => decryptToken(`${"00".repeat(12)}:${"zz".repeat(16)}:00`)).toThrow(/format/u);
  });

  it("throws on truncated ciphertext failing GCM authentication", () => {
    const [iv, tag, enc] = encryptToken("secret-token").split(":") as [string, string, string];
    expect(() => decryptToken(`${iv}:${tag}:${enc.slice(0, -2)}`)).toThrow(/authenticate/u);
  });

  it("accepts uppercase hex in key and ciphertext", () => {
    const upperKey = TEST_KEY.toUpperCase();
    process.env.TOKEN_ENCRYPTION_KEY = upperKey;
    const cipherText = encryptToken("upper-test");
    expect(decryptToken(cipherText.toUpperCase())).toBe("upper-test");
  });

  it("rejects missing or invalid keys on both encryptToken and decryptToken", () => {
    const validCipher = encryptToken("x");
    delete process.env.TOKEN_ENCRYPTION_KEY;
    expect(() => encryptToken("x")).toThrow(/not set/u);
    expect(() => decryptToken(validCipher)).toThrow(/not set/u);

    for (const badKey of ["abc123", "g".repeat(64), "a".repeat(62), "a".repeat(66)]) {
      process.env.TOKEN_ENCRYPTION_KEY = badKey;
      expect(() => encryptToken("x")).toThrow(/64-character/u);
      expect(() => decryptToken(validCipher)).toThrow(/64-character/u);
    }
  });

  it("zeroes out key buffers after encryptToken and decryptToken (including failures)", () => {
    const originalFill = Buffer.prototype.fill;
    const zeroedBuffers: Buffer[] = [];
    const fillSpy = vi.spyOn(Buffer.prototype, "fill").mockImplementation(function fillSpy(
      this: Buffer,
      ...args: Parameters<typeof originalFill>
    ) {
      originalFill.apply(this, args);
      if (args[0] === 0 && this.length === 32) {
        zeroedBuffers.push(this);
      }
    });

    try {
      const cipherText = encryptToken("zeroize-me");
      const afterEncryptCount = zeroedBuffers.length;

      const decrypted = decryptToken(cipherText);
      const afterDecryptCount = zeroedBuffers.length;

      const [iv, tag, enc] = cipherText.split(":") as [string, string, string];
      expect(() => decryptToken(`${iv}:${tag}:${flipHexChar(enc, 0)}`)).toThrow(/authenticate/u);
      expect(decrypted).toBe("zeroize-me");
      expect([afterEncryptCount, afterDecryptCount, zeroedBuffers.length]).toStrictEqual([1, 2, 3]);
      expect(zeroedBuffers.every((buf) => buf.every((byte) => byte === 0))).toBeTruthy();
    } finally {
      fillSpy.mockRestore();
    }
  });
});
