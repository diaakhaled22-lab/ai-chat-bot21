import { Router } from "express";
import type { Request } from "express";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { db, usersTable, passwordResetTokensTable, companiesTable, notificationsTable, emailVerificationCodesTable, adminConfigTable } from "@workspace/db";
import { eq, and, gt, sql, or } from "drizzle-orm";
import { AdminLoginBody, ClientLoginBody } from "@workspace/api-zod";
import { logger } from "../lib/logger";
import { getResendConfig } from "../lib/companyNotification";
import { sendAttackSpikeNotification, sendPasswordResetEmail, sendNewClientNotification, getEmailConfig, isEmailConfigured, isSmtpConfigured, buildTransporter } from "../lib/email";
import {
  extractCaptchaToken,
  verifyCaptchaToken,
  getCaptchaSecrets,
  createBuiltinCaptchaChallenge,
  verifyBuiltinCaptchaChallenge,
} from "../lib/captchaSecurity";
import {
  maskApiKey,
  authLimiter,
  sensitiveLimiter,
  isAccountLocked,
  isIpBlocked,
  isCaptchaRequired,
  getAccountRetryAfter,
  recordBlockedLoginAttempt,
  recordFailedLogin,
  resetLoginAttempts,
  validatePassword,
  regenerateSession,
  getTotpSecret,
  isTotpSecretUnavailable,
  isTotpCodeUsed,
  markTotpCodeUsed,
  revokeAllUserSessions,
} from "../lib/security";
import { authenticator } from "otplib";

declare module "express-session" {
  interface SessionData {
    userId: number;
    role: "admin" | "client";
    name: string;
  }
}

export interface Temp2FaSession {
  userId: number;
  username: string;
  name: string;
  expiresAt: number;
  attempts: number;
}

export const temp2faTokens = new Map<string, Temp2FaSession>();

// Periodic cleanup of expired 2FA temporary sessions to prevent memory leaks
setInterval(() => {
  const now = Date.now();
  for (const [token, data] of temp2faTokens.entries()) {
    if (now > data.expiresAt) {
      temp2faTokens.delete(token);
    }
  }
}, 60 * 1000).unref();

// ── R5: Per-domain OTP rate limiting ───────────────────────────────────
interface OtpDomainRecord {
  timestamps: number[];
}
const otpDomainRates = new Map<string, OtpDomainRecord>();
const OTP_MAX_PER_DOMAIN_PER_HOUR = 10; // Max 10 OTPs per email domain per hour

// Clean up stale domain rate records every 30 minutes
setInterval(() => {
  const now = Date.now();
  for (const [key, record] of otpDomainRates) {
    record.timestamps = record.timestamps.filter((ts) => now - ts < 60 * 60 * 1000);
    if (record.timestamps.length === 0) otpDomainRates.delete(key);
  }
}, 30 * 60 * 1000).unref();

// Major public email domains exempt from restrictive per-domain OTP caps (X3)
const COMMON_PUBLIC_EMAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "yahoo.co.uk",
  "yahoo.fr",
  "hotmail.com",
  "hotmail.co.uk",
  "hotmail.fr",
  "outlook.com",
  "outlook.sa",
  "live.com",
  "msn.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "zoho.com",
  "mail.com",
  "yandex.com",
  "yandex.ru",
  "gmx.com",
  "gmx.net",
]);

/**
 * Handles failed login attempts with non-blocking progressive delay (429 + Retry-After) & CAPTCHA requirements.
 * Rejects immediately with Retry-After instead of sleeping inside the handler, preventing socket starvation
 * and enforcing delays across parallel/concurrent requests.
 */
async function handleFailedLoginResponse(
  username: string,
  clientIp: string,
  res: any,
  lang?: string,
): Promise<void> {
  const result = recordFailedLogin(username, clientIp);
  if (result.spikeDetected) {
    void sendAttackSpikeNotification({
      recentFailedAttempts: result.recentFailedAttempts,
      windowMinutes: 5,
    });
  }

  const isAr = lang !== "en";
  if (result.accountLocked) {
    res.status(429).json({
      error: isAr
        ? "تم قفل الحساب مؤقتاً لهذا الـ IP بسبب تكرار المحاولات الفاشلة. يرجى الانتظار 15 دقيقة."
        : "Account locked for this IP due to repeated failed login attempts. Please try again in 15 minutes.",
      accountLocked: true,
    });
    return;
  }

  // Non-blocking progressive delay against distributed/parallel brute-force attacks
  if (result.progressiveDelayMs > 0) {
    const retryAfterSec = result.retryAfterSeconds ?? Math.ceil(result.progressiveDelayMs / 1000);
    res.setHeader("Retry-After", String(retryAfterSec));
    res.status(429).json({
      error: isAr
        ? `محاولات الدخول متتالية وسريعة. يرجى الانتظار ${retryAfterSec} ثانية قبل المحاولة مجدداً.`
        : `Too many rapid login attempts. Please wait ${retryAfterSec}s before trying again.`,
      retryAfter: retryAfterSec,
      captchaRequired: true,
      delayMs: result.progressiveDelayMs,
    });
    return;
  }

  if (result.captchaRequired) {
    res.status(429).json({
      error: isAr
        ? "تم رصد محاولات دخول فاشلة متعددة على هذا الحساب. يرجى إتمام التحقق الأمني (CAPTCHA)."
        : "Multiple failed login attempts detected on this account. CAPTCHA verification required.",
      captchaRequired: true,
      delayMs: result.progressiveDelayMs,
    });
    return;
  }

  res.status(401).json({
    error: isAr ? "بيانات الدخول غير صحيحة" : "Invalid login credentials",
  });
}

export function hashOtpCode(email: string, code: string): string {
  const pepper = process.env.SESSION_SECRET || "bot-manager-otp-pepper";
  return crypto
    .createHash("sha256")
    .update(`${email.toLowerCase().trim()}:${code.trim()}:${pepper}`)
    .digest("hex");
}

export async function ensureEmailVerificationSchema(): Promise<void> {
  try {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS email_verification_codes (
        id SERIAL PRIMARY KEY,
        email TEXT NOT NULL,
        code TEXT NOT NULL,
        attempts INT NOT NULL DEFAULT 0,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_email_verification_codes_email ON email_verification_codes(email);
    `);
  } catch (err) {
    logger.warn({ err }, "Could not ensure email_verification_codes table schema");
  }
}

function extractClientIp(req: Request): string {
  const raw = req.ip || req.socket.remoteAddress || "unknown";
  return raw.replace(/^::ffff:/i, "").trim() || "unknown";
}

// Precomputed bcrypt hash (cost 12) used for dummy password comparison when a user does not exist.
// Guarantees constant-time login response (~100-200ms), eliminating username enumeration via timing attacks.
const DUMMY_BCRYPT_HASH = "$2a$12$e8uq5/WwB0e49zN2N771q.kGqZ7zXvPzXq7f7eK6Z9C9K5G7D5O6i";

const router = Router();

router.post("/auth/admin/login", authLimiter, async (req, res) => {
  try {
    const parsed = AdminLoginBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid input" });
      return;
    }
    const { username, password } = parsed.data;
    const clientIp = extractClientIp(req);

    if (isIpBlocked(clientIp)) {
      res.status(429).json({ error: "Suspicious activity detected. This IP address is temporarily blocked." });
      return;
    }

    // Check account lockout
    const lockSeconds = isAccountLocked(username, clientIp);
    if (lockSeconds > 0) {
      recordBlockedLoginAttempt(username, clientIp);
      res.status(429).json({ error: `Account locked due to too many failed attempts. Try again in ${Math.ceil(lockSeconds / 60)} minutes.` });
      return;
    }

    // Check non-blocking progressive delay (blocks parallel/burst attempts from this IP immediately)
    const retryAfter = getAccountRetryAfter(username, clientIp);
    if (retryAfter > 0) {
      res.setHeader("Retry-After", String(retryAfter));
      res.status(429).json({
        error: `Too many rapid login attempts. Please wait ${retryAfter}s before trying again.`,
        retryAfter,
        captchaRequired: true,
      });
      return;
    }

    // ── Check CAPTCHA Requirement (Enforced when repeated failures occur) ──
    if (isCaptchaRequired(username)) {
      const captchaToken = extractCaptchaToken(req);
      if (!captchaToken) {
        res.status(429).json({
          error: "تم رصد محاولات دخول فاشلة متعددة على هذا الحساب. يرجى إتمام التحقق الأمني (CAPTCHA).",
          captchaRequired: true,
        });
        return;
      }

      const verification = await verifyCaptchaToken(captchaToken, clientIp);
      if (!verification.valid) {
        logger.warn({ username, clientIp, reason: verification.reason }, "Admin login blocked: invalid CAPTCHA token");
        res.status(429).json({
          error: "فشل التحقق الأمني (CAPTCHA). يرجى حل الاختبار وإعادة المحاولة.",
          captchaRequired: true,
        });
        return;
      }
    }

    const [user] = await db
      .select()
      .from(usersTable)
      .where(eq(usersTable.username, username))
      .limit(1);

    if (!user || user.role !== "admin") {
      // Execute dummy bcrypt check to prevent timing-based username enumeration
      await bcrypt.compare(password, DUMMY_BCRYPT_HASH);
      if (username) {
        await handleFailedLoginResponse(username, clientIp, res);
      } else {
        res.status(401).json({ error: "Invalid login credentials" });
      }
      return;
    }

    const isMatch = await bcrypt.compare(password, user.passwordHash);
    const valid = password !== "admin123" && isMatch;
    if (!valid) {
      await handleFailedLoginResponse(username, clientIp, res);
      return;
    }

    if (isTotpSecretUnavailable(user.id)) {
      res.status(503).json({ error: "Admin two-factor credentials require secure re-enrollment. Contact the system operator." });
      return;
    }

    const totpSecret = getTotpSecret(user.id);
    if (totpSecret) {
      // Invalidate any existing pending 2FA token for this user
      for (const [key, data] of temp2faTokens.entries()) {
        if (data.userId === user.id) {
          temp2faTokens.delete(key);
        }
      }

      // Create a temporary token scoped to user with attempt limits
      const tempToken = crypto.randomBytes(32).toString("hex");
      temp2faTokens.set(tempToken, {
        userId: user.id,
        username: user.username,
        name: user.name,
        expiresAt: Date.now() + 5 * 60 * 1000,
        attempts: 0,
      });
      res.json({ requires2FA: true, tempToken });
      return;
    }

    // Only reset login attempts when 2FA is not enabled (full login completed)
    resetLoginAttempts(username, clientIp);

    // Regenerate session ID to prevent session fixation attacks
    await regenerateSession(req);

    const adminIp = extractClientIp(req);
    await db
      .update(usersTable)
      .set({ lastLoginIp: adminIp })
      .where(eq(usersTable.id, user.id))
      .catch((err) => logger.warn({ err }, "Failed to update last login IP"));

    req.session.userId = user.id;
    req.session.role = "admin";
    req.session.name = user.name;

    res.json({ role: "admin", name: user.name, id: user.id });
  } catch (err) {
    logger.error({ err }, "Admin login error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/auth/admin/login/verify-2fa", authLimiter, async (req, res) => {
  try {
    const { tempToken, code } = req.body;
    if (!tempToken || typeof tempToken !== "string" || !code || typeof code !== "string") {
      res.status(400).json({ error: "Missing token or code" });
      return;
    }

    const tokenData = temp2faTokens.get(tempToken);
    if (!tokenData) {
      res.status(401).json({ error: "Session expired or invalid" });
      return;
    }

    if (Date.now() > tokenData.expiresAt) {
      temp2faTokens.delete(tempToken);
      res.status(401).json({ error: "Session expired" });
      return;
    }

    const clientIp = extractClientIp(req);

    // 1. Check account lockout before verifying code
    const lockSeconds = isAccountLocked(tokenData.username, clientIp);
    if (lockSeconds > 0) {
      temp2faTokens.delete(tempToken);
      recordBlockedLoginAttempt(tokenData.username, clientIp);
      res.status(429).json({ error: `Account locked due to too many failed attempts. Try again in ${Math.ceil(lockSeconds / 60)} minutes.` });
      return;
    }

    // Check non-blocking progressive delay (blocks parallel/burst attempts from this IP immediately)
    const retryAfter = getAccountRetryAfter(tokenData.username, clientIp);
    if (retryAfter > 0) {
      res.setHeader("Retry-After", String(retryAfter));
      res.status(429).json({
        error: `Too many rapid 2FA attempts. Please wait ${retryAfter}s before trying again.`,
        retryAfter,
      });
      return;
    }

    const secret = getTotpSecret(tokenData.userId);
    if (!secret) {
      temp2faTokens.delete(tempToken);
      res.status(400).json({ error: "2FA is not enabled for this user" });
      return;
    }

    const cleanCode = code.trim();

    // 2. Prevent replay attacks: check if this code was already used
    if (isTotpCodeUsed(tokenData.userId, cleanCode)) {
      res.status(401).json({ error: "This verification code has already been used. Please wait for the next code." });
      return;
    }

    const isValid = authenticator.verify({ token: cleanCode, secret });
    if (!isValid) {
      tokenData.attempts = (tokenData.attempts || 0) + 1;
      const failedResult = recordFailedLogin(tokenData.username, clientIp);
      const retryAfterSec = failedResult.retryAfterSeconds ?? (failedResult.progressiveDelayMs > 0 ? Math.ceil(failedResult.progressiveDelayMs / 1000) : 0);
      if (retryAfterSec > 0) {
        res.setHeader("Retry-After", String(retryAfterSec));
      }

      // Invalidate tempToken after 3 failed attempts or if account gets locked
      if (tokenData.attempts >= 3 || failedResult.accountLocked) {
        temp2faTokens.delete(tempToken);
        res.status(429).json({ error: "Too many failed 2FA verification attempts. Session invalidated. Please log in again." });
        return;
      }

      if (retryAfterSec > 0) {
        res.status(429).json({
          error: `Too many rapid 2FA attempts. Please wait ${retryAfterSec}s before trying again.`,
          retryAfter: retryAfterSec,
        });
        return;
      }

      const remainingAttempts = 3 - tokenData.attempts;
      res.status(401).json({
        error: `Invalid verification code. ${remainingAttempts} attempt${remainingAttempts > 1 ? "s" : ""} remaining.`,
      });
      return;
    }

    // Mark code as used to prevent replay
    markTotpCodeUsed(tokenData.userId, cleanCode);
    temp2faTokens.delete(tempToken);
    resetLoginAttempts(tokenData.username, clientIp);

    await regenerateSession(req);

    const adminIp = extractClientIp(req);
    await db
      .update(usersTable)
      .set({ lastLoginIp: adminIp })
      .where(eq(usersTable.id, tokenData.userId))
      .catch((err) => logger.warn({ err }, "Failed to update last login IP"));

    req.session.userId = tokenData.userId;
    req.session.role = "admin";
    req.session.name = tokenData.name;

    res.json({ role: "admin", name: tokenData.name, id: tokenData.userId });
  } catch (err) {
    logger.error({ err }, "Admin 2FA verify error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/auth/client/login", authLimiter, async (req, res) => {
  try {
    const parsed = ClientLoginBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid input" });
      return;
    }
    const { username, password } = parsed.data;
    const clientIp = extractClientIp(req);

    if (isIpBlocked(clientIp)) {
      res.status(429).json({ error: "Suspicious activity detected. This IP address is temporarily blocked." });
      return;
    }

    const lockSeconds = isAccountLocked(username, clientIp);
    if (lockSeconds > 0) {
      recordBlockedLoginAttempt(username, clientIp);
      res.status(429).json({ error: `Account locked due to too many failed attempts. Try again in ${Math.ceil(lockSeconds / 60)} minutes.` });
      return;
    }

    const reqLang = (req.body as { lang?: string } | undefined)?.lang;
    const isAr = reqLang !== "en";

    // Check non-blocking progressive delay (blocks parallel/burst attempts from this IP immediately)
    const retryAfter = getAccountRetryAfter(username, clientIp);
    if (retryAfter > 0) {
      res.setHeader("Retry-After", String(retryAfter));
      res.status(429).json({
        error: isAr
          ? `محاولات الدخول متتالية وسريعة. يرجى الانتظار ${retryAfter} ثانية قبل المحاولة مجدداً.`
          : `Too many rapid login attempts. Please wait ${retryAfter}s before trying again.`,
        retryAfter,
        captchaRequired: true,
      });
      return;
    }

    // ── Check CAPTCHA Requirement (Enforced when repeated failures occur) ──
    if (isCaptchaRequired(username)) {
      const captchaToken = extractCaptchaToken(req);
      if (!captchaToken) {
        res.status(429).json({
          error: isAr
            ? "تم رصد محاولات دخول فاشلة متعددة على هذا الحساب. يرجى إتمام التحقق الأمني (CAPTCHA)."
            : "Multiple failed login attempts detected on this account. CAPTCHA verification required.",
          captchaRequired: true,
        });
        return;
      }

      const verification = await verifyCaptchaToken(captchaToken, clientIp);
      if (!verification.valid) {
        logger.warn({ username, clientIp, reason: verification.reason }, "Client login blocked: invalid CAPTCHA token");
        res.status(429).json({
          error: isAr
            ? "فشل التحقق الأمني (CAPTCHA). يرجى حل الاختبار وإعادة المحاولة."
            : "CAPTCHA verification failed. Please complete the security challenge and try again.",
          captchaRequired: true,
        });
        return;
      }
    }

    const [user] = await db
      .select()
      .from(usersTable)
      .where(eq(usersTable.username, username))
      .limit(1);

    if (!user || user.role !== "client") {
      // Execute dummy bcrypt check to prevent timing-based username enumeration
      await bcrypt.compare(password, DUMMY_BCRYPT_HASH);
      if (username) {
        await handleFailedLoginResponse(username, clientIp, res, reqLang);
      } else {
        res.status(401).json({ error: "Invalid login credentials" });
      }
      return;
    }

    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) {
      await handleFailedLoginResponse(username, clientIp, res, reqLang);
      return;
    }

    resetLoginAttempts(username, clientIp);

    // Regenerate session ID to prevent session fixation attacks
    await regenerateSession(req);

    const loginUpdates: Record<string, any> = { lastLoginIp: clientIp };

    await db
      .update(usersTable)
      .set(loginUpdates)
      .where(eq(usersTable.id, user.id))
      .catch((err) => logger.warn({ err }, "Failed to update last login IP"));

    req.session.userId = user.id;
    req.session.role = "client";
    req.session.name = user.name;

    res.json({ role: "client", name: user.name, id: user.id });
  } catch (err) {
    logger.error({ err }, "Client login error");
    res.status(500).json({ error: "Internal server error" });
  }
});

export function normalizeEmail(email: string): string {
  const trimmed = email.trim().toLowerCase();
  const [localPart, domain] = trimmed.split("@");
  if (!localPart || !domain) return trimmed;
  if (domain === "gmail.com" || domain === "googlemail.com") {
    const cleanLocal = localPart.split("+")[0].replace(/\./g, "");
    return `${cleanLocal}@gmail.com`;
  }
  return `${localPart}@${domain}`;
}

async function isRegistrationOtpEnabled(): Promise<boolean> {
  const [row] = await db
    .select({ value: adminConfigTable.value })
    .from(adminConfigTable)
    .where(eq(adminConfigTable.key, "registration_otp_enabled"))
    .limit(1);
  return row?.value !== "false";
}

router.get("/auth/registration-config", async (_req, res) => {
  try {
    const [otpEnabled, secrets] = await Promise.all([
      isRegistrationOtpEnabled(),
      getCaptchaSecrets(),
    ]);
    const hasExternalCaptcha = Boolean(secrets.turnstileSecret || secrets.hcaptchaSecret || secrets.recaptchaSecret);
    res.json({
      otpEnabled,
      captchaMode: hasExternalCaptcha ? "external" : "builtin",
    });
  } catch (err) {
    logger.error({ err }, "Error reading registration config");
    res.json({ otpEnabled: true, captchaMode: "builtin" });
  }
});

router.get("/auth/captcha-challenge", sensitiveLimiter, (_req, res) => {
  const challenge = createBuiltinCaptchaChallenge();
  res.json(challenge);
});

router.post("/auth/send-registration-otp", sensitiveLimiter, async (req, res) => {
  const isAr = (req.body as { lang?: string } | undefined)?.lang !== "en";
  try {
    if (!(await isRegistrationOtpEnabled())) {
      res.status(400).json({
        error: isAr
          ? "التحقق عبر البريد الإلكتروني (OTP) معطّل حالياً من قبل الإدارة."
          : "Email OTP verification is currently disabled by administrator.",
      });
      return;
    }
    const { email, username } = req.body as {
      email?: string;
      username?: string;
      name?: string;
    };
    const clientIp = extractClientIp(req);

    if (isIpBlocked(clientIp)) {
      res.status(429).json({ error: isAr ? "تم حظر هذا الـ IP مؤقتاً بسبب نشاط مشبوه." : "Suspicious activity detected. IP blocked." });
      return;
    }

    if (!email || typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      res.status(400).json({ error: isAr ? "يرجى إدخال بريد إلكتروني صحيح" : "Please provide a valid email address" });
      return;
    }

    const cleanEmail = normalizeEmail(email);

    // D6 Fix: CAPTCHA verification before sending registration OTP.
    // Major public email domains (gmail, yahoo, etc.) were exempted from domain limits to prevent registration DoS,
    // which meant an attacker using multiple IPs could flood OTPs to public domains.
    // Requiring CAPTCHA verification when configured (or when client provides a captcha token)
    // completely stops automated OTP bombing against public email providers.
    const captchaToken = extractCaptchaToken(req);
    const { turnstileSecret, hcaptchaSecret, recaptchaSecret } = await getCaptchaSecrets();
    const hasCaptcha = Boolean(turnstileSecret || hcaptchaSecret || recaptchaSecret);
    let isCaptchaVerified = false;

    if (hasCaptcha) {
      if (!captchaToken) {
        res.status(429).json({
          error: isAr
            ? "يرجى إكمال التحقق الأمني (CAPTCHA) قبل طلب رمز التحقق."
            : "CAPTCHA verification is required before requesting a verification code.",
          captchaRequired: true,
        });
        return;
      }
      const captchaResult = await verifyCaptchaToken(captchaToken, clientIp);
      if (!captchaResult.valid) {
        logger.warn({ clientIp, reason: captchaResult.reason }, "Registration OTP blocked: invalid CAPTCHA token");
        res.status(429).json({
          error: isAr
            ? "فشل التحقق الأمني (CAPTCHA). يرجى المحاولة مرة أخرى."
            : "CAPTCHA verification failed. Please try again.",
          captchaRequired: true,
        });
        return;
      }
      isCaptchaVerified = true;
    } else if (captchaToken && process.env.NODE_ENV !== "production") {
      const captchaResult = await verifyCaptchaToken(captchaToken, clientIp);
      if (!captchaResult.valid) {
        res.status(429).json({
          error: isAr
            ? "فشل التحقق الأمني (CAPTCHA)."
            : "CAPTCHA verification failed.",
          captchaRequired: true,
        });
        return;
      }
      isCaptchaVerified = true;
    } else {
      // Built-in HMAC-signed CAPTCHA challenge fallback: enforced even when no external provider key is set
      const { captchaChallengeToken, captchaAnswer } = req.body as {
        captchaChallengeToken?: unknown;
        captchaAnswer?: unknown;
      };
      const builtinResult = verifyBuiltinCaptchaChallenge(captchaChallengeToken, captchaAnswer);
      if (!builtinResult.valid) {
        logger.warn({ clientIp, reason: builtinResult.reason }, "Registration OTP blocked: failed built-in CAPTCHA challenge");
        res.status(429).json({
          error: isAr
            ? "يرجى حل التحقق الأمني (ناتج الجمع) بشكل صحيح قبل طلب رمز التحقق."
            : "Please solve the security verification challenge correctly before requesting an OTP.",
          captchaRequired: true,
        });
        return;
      }
      isCaptchaVerified = true;
    }

    // 1. Cooldown check (60 seconds) & Hourly limit (5 max) applies equally to ALL requests
    // to prevent side-channel timing and enumeration attacks (R3)
    const recentCodes = await db
      .select()
      .from(emailVerificationCodesTable)
      .where(eq(emailVerificationCodesTable.email, cleanEmail))
      .orderBy(sql`${emailVerificationCodesTable.id} DESC`)
      .limit(5);

    if (recentCodes.length > 0) {
      const latest = recentCodes[0];
      const timeSinceLatest = Date.now() - new Date(latest.createdAt).getTime();
      if (timeSinceLatest < 60000) {
        const remainingSec = Math.ceil((60000 - timeSinceLatest) / 1000);
        res.status(429).json({
          error: isAr
            ? `يرجى الانتظار ${remainingSec} ثانية قبل طلب كود جديد.`
            : `Please wait ${remainingSec}s before requesting a new code.`,
        });
        return;
      }

      // Check count in last 1 hour
      const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
      const codesInLastHour = recentCodes.filter((c) => new Date(c.createdAt) > oneHourAgo);
      if (codesInLastHour.length >= 5) {
        res.status(429).json({
          error: isAr
            ? "تم تجاوز الحد الأقصى لمحاولات إرسال الكود لهذا الإيميل (5 محاولات في الساعة). يرجى المحاولة لاحقاً."
            : "Too many verification requests for this email. Please try again later.",
        });
        return;
      }
    }

    // 2. Per-email-domain rate limiting for private/corporate domains (X3)
    // Major public providers (Gmail, Outlook, Yahoo) have a dedicated higher aggregate safety threshold (D6)
    const emailDomain = cleanEmail.split("@")[1]?.toLowerCase();
    if (emailDomain) {
      if (!COMMON_PUBLIC_EMAIL_DOMAINS.has(emailDomain)) {
        const domainOtpKey = `otp_domain:${emailDomain}`;
        let domainRecord = otpDomainRates.get(domainOtpKey);
        const domainNow = Date.now();
        if (!domainRecord) {
          domainRecord = { timestamps: [] };
          otpDomainRates.set(domainOtpKey, domainRecord);
        }
        domainRecord.timestamps = domainRecord.timestamps.filter((ts) => domainNow - ts < 60 * 60 * 1000);
        if (domainRecord.timestamps.length >= OTP_MAX_PER_DOMAIN_PER_HOUR) {
          logger.warn({ emailDomain, count: domainRecord.timestamps.length }, "OTP domain rate limit exceeded");
          res.status(429).json({
            error: isAr
              ? "تم تجاوز الحد الأقصى لطلبات التحقق لهذا النطاق المؤسسي. يرجى المحاولة لاحقاً."
              : "Too many verification requests for this organization domain. Please try again later.",
          });
          return;
        }
        domainRecord.timestamps.push(domainNow);
      } else {
        // E1 Fix: Protect public email domains (Gmail, Yahoo, Outlook, etc.) from registration DoS.
        // A low hard cap (e.g. 60/hr) across all IPs allowed an attacker with just 12 IPs to block all legitimate users.
        // Solution:
        // 1. Raise the threshold significantly (default 1000/hour, configurable via OTP_MAX_PER_PUBLIC_DOMAIN_PER_HOUR).
        // 2. Instead of hard-rejecting when the threshold is reached, require CAPTCHA verification.
        //    Any user who solves CAPTCHA is allowed through, ensuring legitimate users are never blocked.
        const publicDomainKey = `otp_public_domain:${emailDomain}`;
        let publicDomainRecord = otpDomainRates.get(publicDomainKey);
        const domainNow = Date.now();
        if (!publicDomainRecord) {
          publicDomainRecord = { timestamps: [] };
          otpDomainRates.set(publicDomainKey, publicDomainRecord);
        }
        publicDomainRecord.timestamps = publicDomainRecord.timestamps.filter((ts) => domainNow - ts < 60 * 60 * 1000);

        const envPublicLimit = process.env.OTP_MAX_PER_PUBLIC_DOMAIN_PER_HOUR;
        const parsedLimit = envPublicLimit ? parseInt(envPublicLimit, 10) : NaN;
        const OTP_MAX_PER_PUBLIC_DOMAIN_PER_HOUR = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 1000;

        if (publicDomainRecord.timestamps.length >= OTP_MAX_PER_PUBLIC_DOMAIN_PER_HOUR) {
          // If the caller hasn't verified CAPTCHA yet, check if a valid captcha token was provided
          if (!isCaptchaVerified) {
            if (captchaToken) {
              const extraVerify = await verifyCaptchaToken(captchaToken, clientIp);
              if (extraVerify.valid) {
                isCaptchaVerified = true;
              }
            }

            if (!isCaptchaVerified) {
              logger.warn({ emailDomain, count: publicDomainRecord.timestamps.length }, "Public email domain OTP threshold reached; CAPTCHA verification required (E1 fix)");
              res.status(429).json({
                error: isAr
                  ? "نظراً لكثرة طلبات التسجيل على هذا النطاق، يرجى إكمال التحقق الأمني (CAPTCHA) للمتابعة."
                  : "High registration volume detected on this email domain. Please complete CAPTCHA verification to proceed.",
                captchaRequired: true,
              });
              return;
            }
          }
        }
        publicDomainRecord.timestamps.push(domainNow);
      }
    }

    // Check Email Delivery Providers: Prefer Resend, fallback to Admin SMTP (Gmail)
    // Checked early so unconfigured state fails uniformly with 503 before any side effects.
    const { apiKey, fromEmail } = await getResendConfig();
    const smtpCfg = await getEmailConfig();
    const smtpReady = isSmtpConfigured(smtpCfg);

    if (!apiKey && !smtpReady) {
      res.status(503).json({
        error: isAr
          ? "خدمة تأكيد البريد الإلكتروني غير مهيأة حالياً. يرجى التواصل مع إدارة النظام."
          : "Email verification service is not configured. Please contact support.",
      });
      return;
    }

    // 3. Unify username & email collision check to prevent account enumeration (N6, R3)
    let isTaken = false;
    if (username && typeof username === "string") {
      const cleanUsername = username.trim().toLowerCase();
      const [existingUser] = await db
        .select({ id: usersTable.id })
        .from(usersTable)
        .where(eq(usersTable.username, cleanUsername))
        .limit(1);
      if (existingUser) isTaken = true;
    }

    if (!isTaken) {
      const [existingEmail] = await db
        .select({ id: usersTable.id })
        .from(usersTable)
        .where(
          and(
            eq(usersTable.role, "client"),
            or(
              eq(usersTable.email, cleanEmail),
              eq(usersTable.notificationEmail, cleanEmail)
            )
          )
        )
        .limit(1);
      if (existingEmail) isTaken = true;
    }

    // Email content setup: Use generic greetings to prevent attacker-supplied `name` from being used
    // for social engineering, nuisance, phishing, or HTML injection in security notices.
    const resendSender = fromEmail || "Bot Manager <onboarding@resend.dev>";
    let subject: string;
    let html: string;

    if (!isTaken) {
      // Unregistered email: Generate cryptographically secure 6-digit code and store in DB
      const otpCode = crypto.randomInt(100000, 999999).toString();
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes TTL

      await db.insert(emailVerificationCodesTable).values({
        email: cleanEmail,
        code: hashOtpCode(cleanEmail, otpCode),
        attempts: 0,
        expiresAt,
      });

      subject = isAr
        ? `رمز التحقق الخاص بك: ${otpCode} | منصة المساعد الذكي`
        : `Your Verification Code: ${otpCode} | AI Chatbot`;

      html = `
        <div dir="${isAr ? "rtl" : "ltr"}" style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; padding: 28px; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px;">
          <div style="text-align: center; margin-bottom: 24px;">
            <h2 style="color: #1e293b; margin: 0; font-size: 22px;">${isAr ? "تأكيد البريد الإلكتروني" : "Verify Your Email"}</h2>
            <p style="color: #64748b; font-size: 14px; margin-top: 6px;">
              ${isAr ? "مرحباً، استخدم الرمز التالي لتفعيل حسابك الجديد:" : "Hello, use the code below to complete your registration:"}
            </p>
          </div>

          <div style="background: #f8fafc; border: 2px dashed #cbd5e1; border-radius: 12px; padding: 20px; text-align: center; margin: 24px 0;">
            <span style="font-size: 34px; font-weight: 800; letter-spacing: 8px; color: #2563eb; display: inline-block;">
              ${otpCode}
            </span>
          </div>

          <div style="background-color: #fef2f2; border-right: 4px solid #ef4444; border-radius: 6px; padding: 12px; margin-bottom: 20px;">
            <p style="margin: 0; color: #991b1b; font-size: 13px; font-weight: 600;">
              ${isAr ? "صلاحية هذا الرمز 10 دقائق فقط. لا تشارك هذا الرمز مع أي شخص لحماية حسابك." : "This code expires in 10 minutes. Never share this code with anyone."}
            </p>
          </div>

          <p style="color: #94a3b8; font-size: 12px; text-align: center; margin-top: 24px; border-top: 1px solid #f1f5f9; padding-top: 16px;">
            ${isAr ? "إذا لم تقم بطلب هذا الحساب، يمكنك تجاهل هذه الرسالة بأمان." : "If you did not request this registration, you can safely ignore this email."}
          </p>
        </div>
      `;
    } else {
      // Registered email: Record dummy entry for cooldown (R3)
      // Handled identically to the unregistered case without swallowing DB insertion errors
      // to ensure strictly uniform error handling and prevent enumeration side-channels.
      await db.insert(emailVerificationCodesTable).values({
        email: cleanEmail,
        code: hashOtpCode(cleanEmail, "000000"),
        attempts: 99,
        expiresAt: new Date(Date.now() + 60 * 1000),
      });

      logger.info({ email: cleanEmail }, "Registration OTP requested for existing account; sending existing account notice email");

      // Send existing-account security notice email to the real owner.
      // Generic greeting is strictly enforced to prevent attacker-supplied text/HTML from reaching existing users.
      subject = isAr
        ? "تنبيه أمني: محاولة تسجيل حساب جديد | منصة المساعد الذكي"
        : "Security Notice: Account Registration Attempt | AI Chatbot";

      html = `
        <div dir="${isAr ? "rtl" : "ltr"}" style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; padding: 28px; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px;">
          <div style="text-align: center; margin-bottom: 24px;">
            <h2 style="color: #1e293b; margin: 0; font-size: 22px;">${isAr ? "تنبيه أمني بخصوص حسابك" : "Account Security Notice"}</h2>
            <p style="color: #64748b; font-size: 14px; margin-top: 6px;">
              ${isAr ? "مرحباً، تم استلام طلب لتسجيل حساب جديد باستخدام هذا البريد الإلكتروني." : "Hello, an account registration attempt was made using this email address."}
            </p>
          </div>

          <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; text-align: center; margin: 24px 0;">
            <p style="color: #334155; font-size: 14px; margin: 0; line-height: 1.6;">
              ${isAr
                ? "لديك بالفعل حساب مسجل على منصتنا. يمكنك تسجيل الدخول إلى حسابك مباشرة، أو استخدام خيار استعادة كلمة المرور إذا كنت قد نسيتها."
                : "An account is already registered with this email. You can sign in directly or use the password recovery option if you forgot your credentials."}
            </p>
          </div>

          <div style="background-color: #f0fdf4; border-right: 4px solid #22c55e; border-radius: 6px; padding: 12px; margin-bottom: 20px;">
            <p style="margin: 0; color: #166534; font-size: 13px; font-weight: 600;">
              ${isAr ? "إذا لم تكن أنت من قام بهذا الطلب، فلا داعي للقلق؛ حسابك آمن تماماً ويمكنك تجاهل هذه الرسالة." : "If you did not request this, no action is needed; your account remains secure."}
            </p>
          </div>

          <p style="color: #94a3b8; font-size: 12px; text-align: center; margin-top: 24px; border-top: 1px solid #f1f5f9; padding-top: 16px;">
            ${isAr ? "منصة المساعد الذكي — لحماية وأمان حسابك" : "AI Chatbot Platform — Security Notification"}
          </p>
        </div>
      `;
    }

    // Dispatch email delivery through the exact same mail pipeline for both registered and unregistered addresses.
    // Result:
    // 1. Response latency reflects actual SMTP network roundtrip time in BOTH cases (no artificial randomized delay).
    // 2. During mail provider outages, BOTH cases fail and return 500 error (no 500 vs 200 disparity).
    // 3. During normal operations, BOTH cases return 200 with identical message structure.
    let emailSent = false;
    let lastError = "";

    // 1. Try Resend if configured
    if (apiKey) {
      try {
        const resendPayload = {
          from: resendSender,
          to: [email.trim()],
          subject,
          html,
        };
        let resendRes = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(resendPayload),
        });

        // If custom fromEmail failed (e.g. unverified domain), retry once with onboarding@resend.dev
        if (!resendRes.ok && resendSender !== "Bot Manager <onboarding@resend.dev>") {
          resendRes = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ ...resendPayload, from: "Bot Manager <onboarding@resend.dev>" }),
          });
        }

        if (resendRes.ok) {
          emailSent = true;
          logger.info({ email: cleanEmail, isTaken }, "Registration email sent successfully via Resend");
        } else {
          const errText = await resendRes.text();
          lastError = errText;
          logger.warn({ status: resendRes.status, err: errText }, "Resend email send failed, attempting SMTP fallback");
        }
      } catch (rErr: any) {
        lastError = rErr?.message || "Resend network error";
        logger.warn({ err: rErr }, "Resend exception while sending email, attempting SMTP fallback");
      }
    }

    // 2. Fallback to Admin SMTP (Gmail) if Resend failed or not configured
    if (!emailSent && smtpReady) {
      try {
        const transporter = buildTransporter(smtpCfg);
        await transporter.sendMail({
          from: `"Bot Manager" <${smtpCfg.smtpUser}>`,
          to: email.trim(),
          subject,
          html,
        });
        emailSent = true;
        logger.info({ email: cleanEmail, isTaken, via: "SMTP" }, "Registration email sent successfully via SMTP");
      } catch (smtpErr: any) {
        lastError = smtpErr?.message || "SMTP error";
        logger.error({ err: smtpErr, email: cleanEmail }, "SMTP failed to send registration email");
        const isGmail =
          (smtpCfg.smtpHost || "").toLowerCase().includes("gmail") ||
          (smtpCfg.smtpUser || "").toLowerCase().endsWith("@gmail.com");
        if (isGmail && (smtpErr?.code === "ETIMEDOUT" || smtpErr?.code === "ECONNREFUSED" || smtpErr?.message?.includes("timeout"))) {
          try {
            const altPort = Number(smtpCfg.smtpPort) === 465 ? 587 : 465;
            const altCfg = {
              ...smtpCfg,
              smtpPort: altPort,
              smtpEncryption: (altPort === 465 ? "ssl" : "tls") as import("../lib/email").SmtpEncryption,
            };
            const altTransporter = buildTransporter(altCfg);
            await altTransporter.sendMail({
              from: `"Bot Manager" <${smtpCfg.smtpUser}>`,
              to: email.trim(),
              subject,
              html,
            });
            emailSent = true;
            logger.info({ email: cleanEmail, isTaken, via: `SMTP (port ${altPort})` }, "Registration email sent successfully via SMTP fallback port");
          } catch (altErr: any) {
            lastError = altErr?.message || lastError;
            logger.error({ err: altErr, email: cleanEmail }, "SMTP alternate port failed too");
          }
        }
      }
    }

    if (!emailSent) {
      // H1: Log the raw error internally only, no details leaked to the client
      logger.error({ email: cleanEmail, rawError: lastError }, "Failed to deliver registration email to recipient");

      // H1: Return a generic message with the original status code (500) and no details
      const genericError = isAr
        ? "تعذر إرسال رسالة التحقق إلى بريدك الإلكتروني حالياً. يرجى التأكد من صحة البريد أو المحاولة لاحقاً."
        : "Failed to send verification email. Please verify your email or try again later.";

      res.status(500).json({ error: genericError });
      return;
    }

    res.json({
      ok: true,
      message: isAr
        ? "إن كان البريد صالحاً ستصلك رسالة تحقق خلال دقائق."
        : "If the email is valid, you will receive a verification code shortly.",
      email: cleanEmail,
    });
  } catch (err: any) {
    logger.error({ err }, "Error in send-registration-otp");
    res.status(500).json({
      error: isAr
        ? "حدث خطأ أثناء معالجة طلب التحقق. يرجى المحاولة لاحقاً."
        : "Failed to process verification request. Please try again later.",
    });
  }
});

router.post("/auth/client/register", authLimiter, async (req, res) => {
  try {
    const { name, username, email, password, otpCode, lang } = req.body as {
      name?: string;
      username?: string;
      email?: string;
      password?: string;
      otpCode?: string;
      lang?: string;
    };
    const isAr = lang !== "en";
    const clientIp = extractClientIp(req);

    if (isIpBlocked(clientIp)) {
      res.status(429).json({ error: isAr ? "تم حظر هذا الـ IP مؤقتاً بسبب نشاط مشبوه." : "Suspicious activity detected. This IP address is temporarily blocked." });
      return;
    }

    if (!name || typeof name !== "string" || name.trim().length < 2) {
      res.status(400).json({ error: isAr ? "الاسم يجب أن يكون حرفين على الأقل" : "Name must be at least 2 characters" });
      return;
    }

    if (!username || typeof username !== "string" || username.trim().length < 3) {
      res.status(400).json({ error: isAr ? "اسم المستخدم يجب أن يكون 3 أحرف على الأقل" : "Username must be at least 3 characters" });
      return;
    }

    const cleanUsername = username.trim().toLowerCase();

    if (!password || typeof password !== "string") {
      res.status(400).json({ error: isAr ? "كلمة المرور مطلوبة" : "Password is required" });
      return;
    }
    const pwError = validatePassword(password);
    if (pwError) {
      res.status(400).json({ error: pwError });
      return;
    }

    if (!email || typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      res.status(400).json({ error: isAr ? "يرجى إدخال بريد إلكتروني صحيح" : "A valid email is required" });
      return;
    }
    const cleanEmail = normalizeEmail(email);

    const otpRequired = await isRegistrationOtpEnabled();
    if (otpRequired) {
      // Verify OTP code
      if (!otpCode || typeof otpCode !== "string" || otpCode.trim().length !== 6) {
      res.status(400).json({
        error: isAr
          ? "يرجى إدخال رمز التحقق المكون من 6 أرقام المرسل إلى بريدك الإلكتروني."
          : "Please enter the 6-digit verification code sent to your email.",
      });
      return;
    }

    const [verificationRecord] = await db
      .select()
      .from(emailVerificationCodesTable)
      .where(eq(emailVerificationCodesTable.email, cleanEmail))
      .orderBy(sql`${emailVerificationCodesTable.id} DESC`)
      .limit(1);

    if (!verificationRecord) {
      res.status(400).json({
        error: isAr
          ? "لم يتم العثور على رمز تحقق لهذا البريد. يرجى طلب رمز جديد أولاً."
          : "No verification code found for this email. Please request a new code.",
      });
      return;
    }

    if (new Date(verificationRecord.expiresAt) < new Date()) {
      await db.delete(emailVerificationCodesTable).where(eq(emailVerificationCodesTable.id, verificationRecord.id));
      res.status(400).json({
        error: isAr
          ? "انتهت صلاحية رمز التحقق (10 دقائق). يرجى طلب رمز جديد."
          : "Verification code has expired. Please request a new code.",
      });
      return;
    }

    if (verificationRecord.attempts >= 5) {
      await db.delete(emailVerificationCodesTable).where(eq(emailVerificationCodesTable.id, verificationRecord.id));
      res.status(429).json({
        error: isAr
          ? "تم تجاوز الحد الأقصى للمحاولات الخاطئة. تم إلغاء الرمز لأسباب أمنية، يرجى طلب رمز جديد."
          : "Too many failed attempts. Code invalidated, please request a new one.",
      });
      return;
    }

    const expectedHash = verificationRecord.code;
    const providedHash = hashOtpCode(cleanEmail, otpCode.trim());
    let isCodeValid = false;
    try {
      const expBuf = Buffer.from(expectedHash, "utf-8");
      const provBuf = Buffer.from(providedHash, "utf-8");
      isCodeValid = expBuf.length === provBuf.length && crypto.timingSafeEqual(expBuf, provBuf);
    } catch {
      isCodeValid = false;
    }

    if (!isCodeValid) {
      await db
        .update(emailVerificationCodesTable)
        .set({ attempts: verificationRecord.attempts + 1 })
        .where(eq(emailVerificationCodesTable.id, verificationRecord.id));
      const remaining = 5 - (verificationRecord.attempts + 1);
      res.status(400).json({
        error: isAr
          ? `رمز التحقق غير صحيح. متبقي ${remaining} محاولات.`
          : `Invalid verification code. ${remaining} attempts remaining.`,
      });
      return;
    }

    // Code is valid! Perform atomic deletion to eliminate race conditions / replay attacks
    const deleted = await db
      .delete(emailVerificationCodesTable)
      .where(
        and(
          eq(emailVerificationCodesTable.id, verificationRecord.id),
          eq(emailVerificationCodesTable.code, verificationRecord.code)
        )
      )
      .returning({ id: emailVerificationCodesTable.id });

    if (!deleted || deleted.length === 0) {
      res.status(400).json({
        error: isAr
          ? "تم استخدام رمز التحقق بالفعل أو انتهت صلاحيته."
          : "Verification code has already been used or expired.",
      });
      return;
    }

    // Clean up any remaining verification records for this email
    await db.delete(emailVerificationCodesTable).where(eq(emailVerificationCodesTable.email, cleanEmail));
    }

    const [existing] = await db
      .select({ id: usersTable.id })
      .from(usersTable)
      .where(eq(usersTable.username, cleanUsername))
      .limit(1);

    if (existing) {
      res.status(409).json({ error: isAr ? "اسم المستخدم مستخدم بالفعل. يرجى اختيار اسم آخر." : "Username already taken." });
      return;
    }

    const [existingEmail] = await db
      .select({ id: usersTable.id })
      .from(usersTable)
      .where(
        and(
          eq(usersTable.role, "client"),
          or(
            eq(usersTable.email, cleanEmail),
            eq(usersTable.notificationEmail, cleanEmail)
          )
        )
      )
      .limit(1);

    if (existingEmail) {
      res.status(409).json({
        error: isAr ? "هذا البريد الإلكتروني مسجل بالفعل. يمكنك تسجيل الدخول مباشرة." : "This email is already registered.",
      });
      return;
    }

    // Block addition if an IP address is already stored in the Clients Directory
    if (clientIp && clientIp !== "unknown") {
      const [existingIpClient] = await db
        .select({ id: usersTable.id, username: usersTable.username, name: usersTable.name })
        .from(usersTable)
        .where(
          and(
            eq(usersTable.role, "client"),
            eq(usersTable.lastLoginIp, clientIp)
          )
        )
        .limit(1);

      if (existingIpClient) {
        res.status(409).json({
          error: isAr ? "تم تسجيل حساب مسبقاً من هذا الجهاز/الشبكة. يرجى تسجيل الدخول أو التواصل مع الدعم." : "Unable to create account. Please contact support if you need assistance.",
        });
        return;
      }
    }

    const passwordHash = await bcrypt.hash(password, 12);

    const [newUser] = await db
      .insert(usersTable)
      .values({
        name: name.trim(),
        username: cleanUsername,
        passwordHash,
        role: "client",
        email: cleanEmail,
        notificationEmail: cleanEmail,
        lastLoginIp: clientIp,
      })
      .returning();

    await regenerateSession(req);
    req.session.userId = newUser.id;
    req.session.role = "client";
    req.session.name = newUser.name;

    // Send in-app notification to all admins + email via "Email Notifications" settings
    void sendNewClientNotification({
      id: newUser.id,
      name: newUser.name,
      username: newUser.username,
      email: newUser.email || newUser.notificationEmail || null,
      ip: clientIp || null,
      mac: null,
      source: "self_registration",
    });

    res.status(201).json({
      role: "client",
      name: newUser.name,
      id: newUser.id,
      message: "Account created successfully",
    });
  } catch (err: any) {
    logger.error({ err }, "Client registration error");
    const isAr = (req.body as any)?.lang !== "en";
    res.status(500).json({
      error: isAr
        ? "حدث خطأ غير متوقع أثناء إنشاء الحساب. يرجى المحاولة لاحقاً."
        : "An unexpected error occurred while creating your account. Please try again later.",
    });
  }
});

router.post("/auth/forgot-password", sensitiveLimiter, async (req, res) => {
  try {
    const { username } = req.body;
    if (!username) {
      res.status(400).json({ error: "Username is required" });
      return;
    }

    // Always return same response to prevent user enumeration
    const genericResponse = { ok: true };

    const [user] = await db
      .select()
      .from(usersTable)
      .where(and(eq(usersTable.username, username), eq(usersTable.role, "admin")))
      .limit(1);

    if (!user) {
      res.json(genericResponse);
      return;
    }

    const cfg = await getEmailConfig();
    if (!isEmailConfigured(cfg)) {
      // Return same response — don't reveal that email isn't configured
      logger.warn("Forgot password requested but email not configured");
      res.json(genericResponse);
      return;
    }

    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);

    await db.insert(passwordResetTokensTable).values({ token, username: user.username, expiresAt });

    const appUrl = process.env.APP_URL || `https://${process.env.REPL_SLUG}.${process.env.REPL_OWNER}.repl.co`;
    const resetLink = `${appUrl}/reset-password?token=${token}`;

    await sendPasswordResetEmail(cfg.recipientEmail, resetLink);

    res.json(genericResponse);
  } catch (err) {
    logger.error({ err }, "Forgot password error");
    // Return same response even on error to prevent info leakage
    res.json({ ok: true });
  }
});

router.post("/auth/reset-password", sensitiveLimiter, async (req, res) => {
  try {
    const { token, password } = req.body;
    if (!token || !password) {
      res.status(400).json({ error: "Invalid request" });
      return;
    }

    const pwError = validatePassword(password);
    if (pwError) {
      res.status(400).json({ error: pwError });
      return;
    }

    const [record] = await db
      .select()
      .from(passwordResetTokensTable)
      .where(
        and(
          eq(passwordResetTokensTable.token, token),
          eq(passwordResetTokensTable.used, false),
          gt(passwordResetTokensTable.expiresAt, new Date())
        )
      )
      .limit(1);

    if (!record) {
      res.status(400).json({ error: "Invalid or expired reset link" });
      return;
    }

    const passwordHash = await bcrypt.hash(password, 12);

    const [updatedUser] = await db
      .update(usersTable)
      .set({ passwordHash })
      .where(eq(usersTable.username, record.username))
      .returning({ id: usersTable.id });

    if (updatedUser?.id) {
      await revokeAllUserSessions(updatedUser.id);
    }

    await db
      .update(passwordResetTokensTable)
      .set({ used: true })
      .where(eq(passwordResetTokensTable.token, token));

    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, "Reset password error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// POST /auth/logout — securely invalidates server-side session and wipes client cookies
router.post("/auth/logout", (req, res) => {
  const clearSessionCookies = () => {
    res.clearCookie("connect.sid", { path: "/" });
    res.clearCookie("sid", { path: "/" });
  };

  if (req.session) {
    req.session.destroy((err) => {
      if (err) {
        logger.error({ err }, "Logout session destruction error");
      }
      clearSessionCookies();
      res.json({ ok: true, message: "Logged out successfully" });
    });
  } else {
    clearSessionCookies();
    res.json({ ok: true, message: "Logged out successfully" });
  }
});

router.get("/auth/me", async (req, res) => {
  if (!req.session?.userId) {
    res.status(401).json({ error: "Not authenticated" });
    return;
  }
  try {
    const [user] = await db
      .select({
        id: usersTable.id,
        name: usersTable.name,
        username: usersTable.username,
        role: usersTable.role,
        notificationEmail: usersTable.notificationEmail,
        resendApiKey: usersTable.resendApiKey,
      })
      .from(usersTable)
      .where(eq(usersTable.id, req.session.userId))
      .limit(1);

    if (!user) {
      // Invalidate orphan session if user was deleted
      req.session.destroy(() => {});
      res.clearCookie("connect.sid", { path: "/" });
      res.clearCookie("sid", { path: "/" });
      res.status(401).json({ error: "Not authenticated: account not found" });
      return;
    }

    let notificationEmail = user.notificationEmail ?? "";
    let resendApiKey = user.resendApiKey ?? "";

    if (user.role === "client") {
      const [comp] = await db
        .select({
          notificationEmail: companiesTable.notificationEmail,
          resendApiKey: companiesTable.resendApiKey,
        })
        .from(companiesTable)
        .where(eq(companiesTable.clientId, user.id))
        .limit(1);

      if (comp) {
        if (!notificationEmail && comp.notificationEmail) {
          notificationEmail = comp.notificationEmail;
        }
        if (!resendApiKey && comp.resendApiKey) {
          resendApiKey = comp.resendApiKey;
        }
      }
    }

    res.json({
      role: user.role,
      name: user.name,
      username: user.username,
      id: user.id,
      notificationEmail,
      resendApiKey: maskApiKey(resendApiKey),
    });
  } catch (err) {
    logger.error({ err }, "Get me error");
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
