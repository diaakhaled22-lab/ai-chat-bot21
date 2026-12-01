import { resolveGoogleCalendarCredentials, testGoogleCalendarConnection, listUpcomingCalendarEvents, createCalendarEvent, parseServiceAccountKey } from "../lib/googleCalendar";
import { Router } from "express";

import { sendWhatsAppMessage } from "./whatsapp";
import { sendTelegramMessage } from "./telegram";
import { sendMessengerMessage } from "./messenger";


import bcrypt from "bcryptjs";
import { google } from "googleapis";
import { db, pool, usersTable, companiesTable, chatLogsTable, ticketsTable, notificationsTable, adminConfigTable, malfunctionsTable, leadsTable, cannedResponsesTable } from "@workspace/db";
import { eq, and, or, sql, gte, lte, desc, inArray, ne } from "drizzle-orm";
import {
  CreateClientCompanyBody,
  UpdateClientCompanyBody,
  TestClientGoogleSheetConnectionBody,
  ListClientChatLogsQueryParams,
  DeleteClientChatLogParams,
  UpdateClientSettingsBody,
} from "@workspace/api-zod";
import { requireClient } from "../middlewares/requireAuth";
import { logger } from "../lib/logger";
import { enforceResponseLanguage, getLanguageInstruction } from "../lib/language";
import { syncCompanyWebsite } from "../lib/websiteSync";
import { sendNewTicketNotification, sendPlanRequestAdminNotification, sendMalfunctionNotification, getEmailConfig, isSmtpConfigured, buildTransporter } from "../lib/email";
import { getAiModelCatalog, sanitizeOpenRouterModel, sanitizeGoogleModel, sanitizeOpenAiModel, sanitizeAnthropicModel, isAnthropicFreeModel, formatAnthropicMessages, buildOpenAiChatParams, buildOpenRouterChatParams, formatGeminiHistory, AI_MODEL_PRICING, getModelPricing, getOpenRouterHeaders, isOpenRouterFreeModel } from "../lib/aiModels";
import { maskApiKey, preserveMaskedSecret, sensitiveLimiter, revokeAllUserSessions } from "../lib/security";
import { resolveCompanyAi, assertCompanyQuotaNotExceeded, getQuotaAiSettings, getQuotaAiModelInfo, checkAndTriggerQuotaNotifications } from "../lib/supportAi";
import { DEFAULT_SECURITY_PROMPT, ANTI_HALLUCINATION_INSTRUCTION, CONVERSATIONAL_MEMORY_INSTRUCTION } from "../lib/promptInstructions";
import { DEFAULT_PACKAGES_CATALOG } from "../lib/packagesCatalog";
import { getActivePackagesCatalog } from "../lib/planApproval";
import { getResendConfig, verifyResendApiKeyLive, buildNotificationHtml, sendCompanyNotification } from "../lib/companyNotification";
import { createTelegramWebhookSecret, hashTelegramWebhookSecret } from "../lib/telegramWebhookSecurity";
import { getAdminConfigEntry, getAdminConfigMap } from "../lib/adminConfig";

const router = Router();
function parseEnabledPages(val: any): string[] | null {
  if (!val) return null;
  if (Array.isArray(val)) return val;
  if (typeof val === "string") {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

async function resolveEffectiveClientPages(company: typeof companiesTable.$inferSelect, explicitConfigPages: string[] | null): Promise<string[] | null> {
  // 1. PRIMARY CONTROL POINT: The company's active subscription plan definition
  try {
    const catalog = await getActivePackagesCatalog();
    const pkgs = catalog.packages;
    const quota = company.monthlyTokenQuota;

    let matchedPlan = pkgs.find((p) => p.tokensMonthly === quota);
    if (!matchedPlan && quota && quota > 0) {
      let minDiff = Infinity;
      for (const p of pkgs) {
        if (p.tokensMonthly) {
          const diff = Math.abs(p.tokensMonthly - quota);
          if (diff < minDiff) {
            minDiff = diff;
            matchedPlan = p;
          }
        }
      }
    }

    if (matchedPlan?.allowedPages && Array.isArray(matchedPlan.allowedPages)) {
      return matchedPlan.allowedPages;
    }
  } catch (err) {
    logger.warn({ err }, "Error resolving plan allowed pages in resolveEffectiveClientPages");
  }

  // 2. Fallback only if no subscription plan or plan has no allowedPages
  const custom = explicitConfigPages ?? parseEnabledPages((company as any).enabledClientPages);
  if (custom && custom.length > 0) return custom;

  return company.isActive === false
    ? ["company", "packages", "support", "settings", "notifications"]
    : null;
}

async function resolveCompanyActivePlanId(
  company: typeof companiesTable.$inferSelect
): Promise<string | null> {
  if (!company.isActive) {
    return null;
  }

  const catalog = await getActivePackagesCatalog();
  const pkgs = catalog.packages;

  // 1. PRIMARY SOURCE OF TRUTH: Match company's active monthlyTokenQuota directly against packages catalog
  const quota = company.monthlyTokenQuota;
  if (quota && quota > 0) {
    const exact = pkgs.find((p) => p.tokensMonthly === quota);
    if (exact) return exact.id;

    // Closest match by token quota
    let best = pkgs[0];
    let minDiff = Infinity;
    for (const p of pkgs) {
      if (p.tokensMonthly) {
        const diff = Math.abs(p.tokensMonthly - quota);
        if (diff < minDiff) {
          minDiff = diff;
          best = p;
        }
      }
    }
    if (best) return best.id;
  }

  // 2. FALLBACK ONLY: Check APPROVED (status === "resolved") plan tickets
  // NEVER treat an open/pending ticket as the active plan!
  try {
    const tickets = await db
      .select()
      .from(ticketsTable)
      .where(and(eq(ticketsTable.clientId, company.clientId), eq(ticketsTable.status, "resolved")))
      .orderBy(desc(ticketsTable.createdAt));

    for (const t of tickets) {
      const titleLower = (t.title || "").toLowerCase();
      const descText = t.description || "";
      const matchId = descText.match(/\[معرف الباقة:\s*([a-zA-Z0-9_-]+)\]/);
      if (matchId && pkgs.some((p) => p.id === matchId[1])) {
        return matchId[1];
      }
      if (titleLower.includes("starter") || t.title?.includes("الأساسية")) return "starter";
      if (titleLower.includes("pro") || t.title?.includes("الاحترافية")) return "pro";
      if (titleLower.includes("enterprise") || t.title?.includes("المؤسسات")) return "enterprise";
      if (titleLower.includes("trial") || t.title?.includes("تجريبية")) return "free_trial";
    }
  } catch (err) {
    logger.warn({ err }, "Error resolving resolved ticket for company active plan");
  }

  return company.isActive ? "starter" : null;
}

// Only enforce client auth on /client/* paths ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â other paths pass through unguarded
router.use("/client", requireClient);

// GET /client/ai-models ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â the same hourly-refreshed catalog used by the admin UI
router.get("/client/ai-models", async (req, res) => {
  try {
    res.json(await getAiModelCatalog());
  } catch (err) {
    logger.error({ err }, "Get client AI model catalog error");
    res.status(500).json({ error: "Unable to load AI model catalog" });
  }
});

function hasEverClaimedTrialOrPlan(
  company:
    | {
        freeTrialClaimed?: boolean | null;
        activationEnd?: Date | string | null;
        quotaEndDate?: Date | string | null;
        monthlyTokenQuota?: number | null;
      }
    | null
    | undefined
): boolean {
  if (!company) return false;
  return Boolean(
    company.freeTrialClaimed ||
    company.activationEnd ||
    company.quotaEndDate ||
    (company.monthlyTokenQuota && company.monthlyTokenQuota > 0)
  );
}

async function resolveAllowVoiceReplies(
  company: typeof companiesTable.$inferSelect,
  activePlanId: string | null,
): Promise<boolean> {
  if (activePlanId) {
    try {
      const catalog = await getActivePackagesCatalog();
      const plan = catalog.packages.find((p) => p.id === activePlanId);
      if (plan && Array.isArray(plan.tools)) {
        return plan.tools.includes("voice");
      }
    } catch {
      // Fallback to company flag if catalog lookup fails
    }
  }
  return Boolean(company.voiceReplyEnabled);
}

// GET /client/company
router.get("/client/company", async (req, res) => {
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  try {
    const [company] = await db
      .select()
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    if (!company) {
      res.status(404).json({ error: "No company found" });
      return;
    }

    logger.info(
      {
        userId: req.session.userId,
        companyId: company.id,
        name: company.name,
        permissions: {
          website: company.allowSourceWebsite,
          files: company.allowSourceFiles,
          wordpress: company.allowSourceWordpress,
          restApi: company.allowSourceRestApi,
          shopify: company.allowSourceShopify,
        },
      },
      "Fetched client company"
    );

    const quotaModelInfo = await getQuotaAiModelInfo();

    let configPages: string[] | null = null;
    try {
      const [cr] = await db
        .select({ value: adminConfigTable.value })
        .from(adminConfigTable)
        .where(eq(adminConfigTable.key, `enabled_client_pages_${company.id}`))
        .limit(1);
      if (cr?.value) {
        const p = JSON.parse(cr.value);
        if (Array.isArray(p)) configPages = p;
      }
    } catch {}

    // Resolve any pending (unapproved) plan ticket request
    let pendingPlanId: string | null = null;
    let pendingPlanTicket: { id: number; planId: string; title: string; createdAt: string } | null = null;
    try {
      const pendingTickets = await db
        .select()
        .from(ticketsTable)
        .where(
          and(
            eq(ticketsTable.clientId, company.clientId),
            sql`${ticketsTable.status} IN ('open', 'pending', 'in_progress')`
          )
        )
        .orderBy(desc(ticketsTable.createdAt));

      const catalog = await getActivePackagesCatalog();
      for (const t of pendingTickets) {
        const titleLower = (t.title || "").toLowerCase();
        const descText = t.description || "";
        const isPlanTicket =
          titleLower.includes("باقة") ||
          titleLower.includes("plan") ||
          titleLower.includes("اشتراك") ||
          titleLower.includes("تغيير") ||
          titleLower.includes("ترقية") ||
          descText.includes("معرف الباقة");

        if (isPlanTicket) {
          const matchId = descText.match(/\[معرف الباقة:\s*([a-zA-Z0-9_-]+)\]/);
          let pId: string | null = null;
          if (matchId && catalog.packages.some((p) => p.id === matchId[1])) {
            pId = matchId[1];
          } else if (titleLower.includes("pro") || t.title?.includes("الاحترافية")) {
            pId = "pro";
          } else if (titleLower.includes("starter") || t.title?.includes("الأساسية")) {
            pId = "starter";
          } else if (titleLower.includes("enterprise") || t.title?.includes("المؤسسات")) {
            pId = "enterprise";
          } else if (titleLower.includes("trial") || t.title?.includes("تجريبية")) {
            pId = "free_trial";
          }
          if (pId) {
            pendingPlanId = pId;
            pendingPlanTicket = {
              id: t.id,
              planId: pId,
              title: t.title,
              createdAt: t.createdAt.toISOString(),
            };
            break;
          }
        }
      }
    } catch (e) {
      logger.warn({ err: e }, "Failed to resolve pending plan ticket");
    }

    res.json({
      id: company.id,
      clientId: company.clientId,
      clientName: null,
      myId: company.myId ?? null,
      name: company.name,
      notificationEmail: company.notificationEmail ?? null,
      resendApiKey: maskApiKey(company.resendApiKey),
      generalInfo: company.generalInfo,
      isActive: company.isActive,
      systemPrompt: company.systemPrompt,
        securityPrompt: company.securityPrompt,
      googleSheetsEnabled: company.googleSheetsEnabled ?? false,
      googleCalendarEnabled: (company as any).googleCalendarEnabled ?? false,
      googleSheetsLink: company.googleSheetsLink,
      googleSheetsName: company.googleSheetsName,
      googleSheetsPage: company.googleSheetsPage,
      serviceAccountKey: maskApiKey(company.serviceAccountKey),
      aiAgentApiKey: maskApiKey(company.aiAgentApiKey),
      aiAgentUrl: company.aiAgentUrl,
      aiProvider: company.aiProvider,
      aiModel: company.aiProvider === "openrouter"
        ? sanitizeOpenRouterModel(company.aiModel)
        : company.aiProvider === "google"
        ? sanitizeGoogleModel(company.aiModel)
        : company.aiProvider === "openai"
        ? sanitizeOpenAiModel(company.aiModel)
        : company.aiModel,
      aiExecutionMode: (company as any).aiExecutionMode === "tokens" ? "tokens" : "quota",
      quotaAiProvider: quotaModelInfo.provider,
      quotaAiModel: quotaModelInfo.model,
      monthlyTokenQuota: company.monthlyTokenQuota ?? null,
      telegramBotApiKey: maskApiKey(company.telegramBotApiKey),
      telegramBotUsername: company.telegramBotUsername,
      telegramEnabled: company.telegramEnabled ?? false,
      whatsappApiToken: maskApiKey(company.whatsappApiToken),
      whatsappPhoneNumberId: company.whatsappPhoneNumberId,
      whatsappBusinessAccountId: company.whatsappBusinessAccountId,
      whatsappNumber: company.whatsappNumber,
      whatsappEnabled: company.whatsappEnabled ?? false,
      messengerApiKey: maskApiKey(company.messengerApiKey),
      messengerPageId: company.messengerPageId,
      messengerEnabled: company.messengerEnabled ?? false,
      voiceReplyEnabled: company.voiceReplyEnabled ?? false,
      voiceReplyVoice: company.voiceReplyVoice ?? "alloy",
      websiteChatbotKey: company.websiteChatbotKey,
      widgetEnabled: company.widgetEnabled ?? false,
      widgetAllowedDomains: company.widgetAllowedDomains ?? null,
      widgetDailyLimit: company.widgetDailyLimit ?? null,
      websiteDataUrl: company.websiteDataUrl,
      websiteAutoSync: company.websiteAutoSync,
      fabEnabled: company.fabEnabled,
      fabPositionX: company.fabPositionX,
      fabPositionY: company.fabPositionY,
      websiteLastSynced: company.websiteLastSynced?.toISOString() ?? null,
      allowSourceWebsite: company.allowSourceWebsite === false ? false : true,
      allowSourceFiles: company.allowSourceFiles === false ? false : true,
      allowSourceWordpress: company.allowSourceWordpress === false ? false : true,
      allowSourceRestApi: company.allowSourceRestApi === false ? false : true,
      allowSourceShopify: company.allowSourceShopify === false ? false : true,
      businessType: company.businessType || "general",
      activationStart: company.activationStart?.toISOString() ?? null,
      activationEnd: company.activationEnd?.toISOString() ?? null,
      freeTrialClaimed: hasEverClaimedTrialOrPlan(company),
      activePlanId: await resolveCompanyActivePlanId(company),
      allowVoiceReplies: await resolveAllowVoiceReplies(company, await resolveCompanyActivePlanId(company)),
      pendingPlanId,
      pendingPlanTicket,
      enabledClientPages: await resolveEffectiveClientPages(company, configPages),
      createdAt: company.createdAt.toISOString(),
      updatedAt: company.updatedAt.toISOString(),
    });
  } catch (err) {
    logger.error({ err }, "Get client company error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// GET /client/company/quota  ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â current month token usage vs quota
router.get("/client/company/quota", async (req, res) => {
  try {
    const [company] = await db
      .select({ id: companiesTable.id, monthlyTokenQuota: companiesTable.monthlyTokenQuota })
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    if (!company) {
      res.status(404).json({ error: "No company found" });
      return;
    }

    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);

    const resetConfig = await db
      .select({ key: adminConfigTable.key, value: adminConfigTable.value })
      .from(adminConfigTable)
      .where(or(
        eq(adminConfigTable.key, `quota_reset_company_${company.id}`),
        eq(adminConfigTable.key, "quota_reset_all")
      ));

    let effectiveStart = monthStart;
    for (const r of resetConfig) {
      if (r.value) {
        const d = new Date(r.value);
        if (!isNaN(d.getTime()) && d > effectiveStart) {
          effectiveStart = d;
        }
      }
    }

    const logs = await db
      .select({ customerMessage: chatLogsTable.customerMessage, botResponse: chatLogsTable.botResponse })
      .from(chatLogsTable)
      .where(and(
        eq(chatLogsTable.companyId, company.id),
        gte(chatLogsTable.createdAt, effectiveStart),
      ));

    const CHARS_PER_TOKEN = 4;
    let usedTokens = 0;
    for (const log of logs) {
      usedTokens += Math.ceil((log.customerMessage?.length ?? 0) / CHARS_PER_TOKEN);
      usedTokens += Math.ceil((log.botResponse?.length ?? 0) / CHARS_PER_TOKEN);
    }

    const quota = company.monthlyTokenQuota && company.monthlyTokenQuota > 0
      ? company.monthlyTokenQuota
      : null;
    const percentUsed = quota ? Math.round((usedTokens / quota) * 100) : null;
    const warning = quota ? (usedTokens >= quota ? "exceeded" : usedTokens >= quota * 0.8 ? "near" : "ok") : "none";
    const quotaModelInfo = await getQuotaAiModelInfo();

    res.json({
      quota,
      usedTokens,
      percentUsed,
      warning,
      model: quotaModelInfo.model,
      provider: quotaModelInfo.provider,
    });
  } catch (err) {
    logger.error({ err }, "Get company quota error");
    res.status(500).json({ error: "Internal server error" });
  }
});

function getAppBaseUrl(req: import("express").Request): string {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/$/, "");
  const canonicalHost =
    process.env.PUBLIC_HOST?.trim() ||
    process.env.RAILWAY_PUBLIC_DOMAIN?.trim() ||
    process.env.RENDER_EXTERNAL_HOSTNAME?.trim() ||
    process.env.REPLIT_DEV_DOMAIN?.trim();
  if (canonicalHost) return `https://${canonicalHost.replace(/^https?:\/\//i, "").replace(/\/$/, "")}`;
  const proto = req.protocol || "https";
  const host = req.get("host") || "localhost";
  return `${proto}://${host}`;
}

async function autoRegisterWhatsAppWebhook(
  businessAccountId: string,
  accessToken: string,
): Promise<void> {
  const url = `https://graph.facebook.com/v18.0/${businessAccountId}/subscribed_apps`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });
    const data = await res.json() as { success?: boolean; error?: { message: string } };
    if (data.success) {
      logger.info({ businessAccountId }, "WhatsApp WABA webhook subscription registered");
    } else {
      logger.warn({ businessAccountId, error: data.error }, "WhatsApp WABA subscription failed");
    }
  } catch (err) {
    logger.warn({ err }, "WhatsApp webhook auto-registration error");
  }
}

async function autoRegisterTelegramWebhook(token: string, baseUrl: string, secret: string): Promise<void> {
  const webhookUrl = `${baseUrl}/api/telegram/webhook`;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: webhookUrl,
        allowed_updates: ["message", "edited_message", "message_reaction"],
        secret_token: secret,
      }),
    });
    const data = await res.json() as { ok: boolean; description?: string };
    if (data.ok) {
      logger.info("Telegram webhook auto-registered");
    } else {
      logger.warn({ description: data.description }, "Telegram webhook auto-registration failed");
    }
  } catch (err) {
    logger.warn("Telegram webhook auto-registration error");
  }
}

// Fetches the bot's public @username via Telegram's getMe so we can build a
// shareable t.me/<username> link without asking the client to type it in.
async function fetchAndStoreTelegramUsername(companyId: number, token: string): Promise<void> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getMe`);
    const data = await res.json() as { ok: boolean; result?: { username?: string } };
    if (data.ok && data.result?.username) {
      await db.update(companiesTable).set({ telegramBotUsername: data.result.username }).where(eq(companiesTable.id, companyId));
    } else {
      logger.warn({ companyId }, "Telegram getMe did not return a username");
    }
  } catch (err) {
    logger.warn({ err, companyId }, "Failed to fetch Telegram bot username");
  }
}

type MetaGraphError = {
  message?: string;
  type?: string;
  code?: number;
  error_subcode?: number;
};

function getMessengerMetaError(error: MetaGraphError | undefined): {
  code?: number;
  message: string;
  requiresPageAccess: boolean;
} {
  const rawMessage = error?.message ?? "Meta rejected the Messenger credentials.";
  const requiresPageAccess =
    error?.code === 100 ||
    rawMessage.includes("pages_read_engagement") ||
    rawMessage.includes("Page Public Content Access") ||
    rawMessage.includes("Page Public Metadata Access");

  if (requiresPageAccess) {
    return {
      code: error?.code,
      requiresPageAccess: true,
      message:
        "Meta rejected this credential. Use a Page Access Token (not an App Token or User Access Token), make sure the token belongs to the selected Facebook Page, and enable pages_messaging plus pages_read_engagement or Page Public Metadata Access in Meta.",
    };
  }

  return { code: error?.code, requiresPageAccess: false, message: rawMessage };
}

// Fetches the Facebook Page ID via the Graph API so we can build a shareable
// m.me/<pageId> link when the client has not entered it manually.
async function fetchAndStoreMessengerPageId(companyId: number, pageAccessToken: string): Promise<void> {
  try {
    const res = await fetch(`https://graph.facebook.com/v19.0/me?fields=id&access_token=${encodeURIComponent(pageAccessToken)}`);
    const data = await res.json() as { id?: string; error?: MetaGraphError };
    if (data.id) {
      await db.update(companiesTable).set({ messengerPageId: data.id }).where(eq(companiesTable.id, companyId));
    } else {
      const metaError = getMessengerMetaError(data.error);
      logger.warn({ companyId, error: data.error, requiresPageAccess: metaError.requiresPageAccess }, "Graph API /me did not return a page id");
    }
  } catch (err) {
    logger.warn({ err, companyId }, "Failed to fetch Messenger page id");
  }
}

// POST /client/company
router.post("/client/company", async (req, res) => {
  try {
    const existing = await db
      .select({ id: companiesTable.id })
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    if (existing.length > 0) {
      res.status(400).json({ error: "You already have a company. Use PUT to update it." });
      return;
    }

    const parsed = CreateClientCompanyBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid input" });
      return;
    }

    const data = parsed.data;
    const telegramSecret = data.telegramBotApiKey ? createTelegramWebhookSecret() : null;
    const [company] = await db
      .insert(companiesTable)
      .values({
        clientId: req.session.userId!,
        name: data.name,
        notificationEmail: (data as any).notificationEmail ? (data as any).notificationEmail.trim() : null,
        resendApiKey: (data as any).resendApiKey ? (data as any).resendApiKey.trim() : null,
        generalInfo: data.generalInfo ?? null,
        isActive: false,
        monthlyTokenQuota: 0,
        systemPrompt: data.systemPrompt ?? null,
        securityPrompt: DEFAULT_SECURITY_PROMPT,
        googleSheetsEnabled: data.googleSheetsEnabled ?? false,
        googleSheetsLink: data.googleSheetsLink ?? null,
        googleSheetsName: data.googleSheetsName ?? null,
        googleSheetsPage: data.googleSheetsPage ?? null,
        serviceAccountKey: data.serviceAccountKey ?? null,
        aiAgentApiKey: data.aiAgentApiKey ?? null,
        aiAgentUrl: data.aiAgentUrl ?? null,
        aiProvider: (data.aiProvider as "openai" | "anthropic" | "google" | "openrouter" | null) ?? null,
        aiModel: data.aiModel ?? null,
        telegramBotApiKey: data.telegramBotApiKey ?? null,
        telegramWebhookSecretHash: telegramSecret ? hashTelegramWebhookSecret(telegramSecret) : null,
        whatsappApiToken: data.whatsappApiToken ?? null,
        whatsappPhoneNumberId: data.whatsappPhoneNumberId ?? null,
        whatsappBusinessAccountId: data.whatsappBusinessAccountId ?? null,
        whatsappNumber: data.whatsappNumber ?? null,
        messengerApiKey: data.messengerApiKey ?? null,
        messengerPageId: data.messengerPageId ?? null,
        websiteChatbotKey: data.websiteChatbotKey ?? null,
        websiteDataUrl: data.websiteDataUrl ?? null,
        websiteAutoSync: data.websiteAutoSync ?? false,
      })
      .returning();

    if (company.telegramBotApiKey) {
      autoRegisterTelegramWebhook(company.telegramBotApiKey, getAppBaseUrl(req), telegramSecret!);
      fetchAndStoreTelegramUsername(company.id, company.telegramBotApiKey);
    }
    if (company.messengerApiKey && !company.messengerPageId) {
      fetchAndStoreMessengerPageId(company.id, company.messengerApiKey);
    }
    if (company.websiteAutoSync && company.websiteDataUrl) {
      void syncCompanyWebsite(company);
    }

    res.status(201).json({
      id: company.id,
      clientId: company.clientId,
      clientName: null,
      myId: company.myId ?? null,
      name: company.name,
      notificationEmail: company.notificationEmail ?? null,
      resendApiKey: maskApiKey(company.resendApiKey),
      generalInfo: company.generalInfo,
      isActive: company.isActive,
      systemPrompt: company.systemPrompt,
        securityPrompt: company.securityPrompt,
      googleSheetsEnabled: company.googleSheetsEnabled,
      googleSheetsLink: company.googleSheetsLink,
      googleSheetsName: company.googleSheetsName,
      googleSheetsPage: company.googleSheetsPage,
      serviceAccountKey: maskApiKey(company.serviceAccountKey),
      aiAgentApiKey: maskApiKey(company.aiAgentApiKey),
      aiAgentUrl: company.aiAgentUrl,
      aiProvider: company.aiProvider,
      aiModel: company.aiModel,
      telegramBotApiKey: maskApiKey(company.telegramBotApiKey),
      telegramBotUsername: company.telegramBotUsername,
      whatsappApiToken: maskApiKey(company.whatsappApiToken),
      whatsappPhoneNumberId: company.whatsappPhoneNumberId,
      whatsappBusinessAccountId: company.whatsappBusinessAccountId,
      whatsappNumber: company.whatsappNumber,
      messengerApiKey: maskApiKey(company.messengerApiKey),
      messengerPageId: company.messengerPageId,
      websiteChatbotKey: company.websiteChatbotKey,
      websiteDataUrl: company.websiteDataUrl,
      websiteAutoSync: company.websiteAutoSync,
      websiteLastSynced: company.websiteLastSynced?.toISOString() ?? null,
      createdAt: company.createdAt.toISOString(),
      updatedAt: company.updatedAt.toISOString(),
    });
  } catch (err) {
    logger.error({ err }, "Create client company error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// PUT /client/company
router.put("/client/company", async (req, res) => {
  try {
    const parsed = UpdateClientCompanyBody.partial().safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid input" });
      return;
    }

    const data = parsed.data;
    const [existingCompany] = await db
      .select()
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    if (!existingCompany) {
      res.status(404).json({ error: "No company found" });
      return;
    }

    const updates: Record<string, unknown> = {};
    if (data.name !== undefined) updates.name = data.name;
    if ((data as any).notificationEmail !== undefined) {
      updates.notificationEmail = (data as any).notificationEmail ? (data as any).notificationEmail.trim() : null;
    }
    if ((data as any).resendApiKey !== undefined) {
      updates.resendApiKey = preserveMaskedSecret((data as any).resendApiKey, existingCompany.resendApiKey);
    }
    if (data.generalInfo !== undefined) updates.generalInfo = data.generalInfo;
    if (data.systemPrompt !== undefined) updates.systemPrompt = data.systemPrompt;
    if (data.googleSheetsEnabled !== undefined) {
      updates.googleSheetsEnabled = Boolean(data.googleSheetsEnabled);
    }
    if ((data as any).googleCalendarEnabled !== undefined) {
      updates.googleCalendarEnabled = Boolean((data as any).googleCalendarEnabled);
    }
    if (data.googleSheetsLink !== undefined) updates.googleSheetsLink = data.googleSheetsLink;
    if (data.googleSheetsName !== undefined) updates.googleSheetsName = data.googleSheetsName;
    if (data.googleSheetsPage !== undefined) updates.googleSheetsPage = data.googleSheetsPage;
    if (data.serviceAccountKey !== undefined) {
      updates.serviceAccountKey = preserveMaskedSecret(data.serviceAccountKey, existingCompany.serviceAccountKey);
    }
    if (data.aiAgentApiKey !== undefined) {
      updates.aiAgentApiKey = preserveMaskedSecret(data.aiAgentApiKey, existingCompany.aiAgentApiKey);
    }
    if (data.aiAgentUrl !== undefined) updates.aiAgentUrl = data.aiAgentUrl;
    if (data.aiProvider !== undefined) updates.aiProvider = data.aiProvider;
    if (data.aiModel !== undefined) updates.aiModel = data.aiModel;
    const rawAiExecutionMode = (req.body as any)?.aiExecutionMode ?? (data as any)?.aiExecutionMode;
    if (rawAiExecutionMode !== undefined) {
      const mode = rawAiExecutionMode === "tokens" ? "tokens" : "quota";
      updates.aiExecutionMode = mode;
      await pool.query(
        `ALTER TABLE companies ADD COLUMN IF NOT EXISTS ai_execution_mode TEXT NOT NULL DEFAULT 'quota';`
      ).catch(() => {});
      await pool.query(
        `UPDATE companies SET ai_execution_mode = $1 WHERE id = $2;`,
        [mode, existingCompany.id]
      ).catch(() => {});
    }
    let telegramSecretToRegister: string | null = null;
    if (data.telegramBotApiKey !== undefined) {
      updates.telegramBotApiKey = preserveMaskedSecret(data.telegramBotApiKey, existingCompany.telegramBotApiKey);
    }
    // Also update the webhook secret hash for direct DB lookup
    const resolvedTgKey = updates.telegramBotApiKey as string | null | undefined;
    if (resolvedTgKey !== undefined) {
      telegramSecretToRegister = resolvedTgKey ? createTelegramWebhookSecret() : null;
      updates.telegramWebhookSecretHash = telegramSecretToRegister
        ? hashTelegramWebhookSecret(telegramSecretToRegister)
        : null;
    }
    if (data.telegramEnabled !== undefined) updates.telegramEnabled = data.telegramEnabled;
    if (data.whatsappApiToken !== undefined) {
      updates.whatsappApiToken = preserveMaskedSecret(data.whatsappApiToken, existingCompany.whatsappApiToken);
    }
    if (data.whatsappPhoneNumberId !== undefined) updates.whatsappPhoneNumberId = data.whatsappPhoneNumberId;
    if (data.whatsappBusinessAccountId !== undefined) updates.whatsappBusinessAccountId = data.whatsappBusinessAccountId;
    if (data.whatsappNumber !== undefined) updates.whatsappNumber = data.whatsappNumber;
    if (data.whatsappEnabled !== undefined) updates.whatsappEnabled = data.whatsappEnabled;
    if (data.messengerApiKey !== undefined) {
      updates.messengerApiKey = preserveMaskedSecret(data.messengerApiKey, existingCompany.messengerApiKey);
    }
    if (data.messengerPageId !== undefined) updates.messengerPageId = data.messengerPageId;
    if (data.messengerEnabled !== undefined) updates.messengerEnabled = data.messengerEnabled;
    if (data.websiteChatbotKey !== undefined) updates.websiteChatbotKey = data.websiteChatbotKey;
    if (data.widgetEnabled !== undefined) updates.widgetEnabled = data.widgetEnabled;
    if ((data as any).widgetAllowedDomains !== undefined) {
      updates.widgetAllowedDomains = (data as any).widgetAllowedDomains ? String((data as any).widgetAllowedDomains).trim() : null;
    }
    if ((data as any).widgetDailyLimit !== undefined) {
      const rawLimit = (data as any).widgetDailyLimit;
      if (rawLimit === null || rawLimit === "") {
        updates.widgetDailyLimit = null;
      } else {
        const parsed = parseInt(String(rawLimit), 10);
        updates.widgetDailyLimit = Number.isFinite(parsed) ? Math.min(50000, Math.max(1, parsed)) : null;
      }
    }
    if (data.websiteDataUrl !== undefined) updates.websiteDataUrl = data.websiteDataUrl;
    if (data.websiteAutoSync !== undefined) updates.websiteAutoSync = data.websiteAutoSync;
    if (data.fabEnabled !== undefined) updates.fabEnabled = data.fabEnabled;
    if (data.fabPositionX !== undefined) updates.fabPositionX = data.fabPositionX;
    if (data.fabPositionY !== undefined) updates.fabPositionY = data.fabPositionY;
    if ((data as any).voiceReplyEnabled !== undefined) updates.voiceReplyEnabled = (data as any).voiceReplyEnabled;
    if ((data as any).voiceReplyVoice !== undefined) updates.voiceReplyVoice = (data as any).voiceReplyVoice;
    if ((req.body as any)?.businessType !== undefined) updates.businessType = (req.body as any).businessType;
    if ((data as any).allowSourceWebsite !== undefined) updates.allowSourceWebsite = Boolean((data as any).allowSourceWebsite);
    if ((data as any).allowSourceFiles !== undefined) updates.allowSourceFiles = Boolean((data as any).allowSourceFiles);
    if ((data as any).allowSourceWordpress !== undefined) updates.allowSourceWordpress = Boolean((data as any).allowSourceWordpress);
    if ((data as any).allowSourceRestApi !== undefined) updates.allowSourceRestApi = Boolean((data as any).allowSourceRestApi);
    if ((data as any).allowSourceShopify !== undefined) updates.allowSourceShopify = Boolean((data as any).allowSourceShopify);

    let company: typeof companiesTable.$inferSelect | undefined;
    try {
      const rows = await db
        .update(companiesTable)
        .set(updates)
        .where(eq(companiesTable.clientId, req.session.userId!))
        .returning();
      company = rows[0];
    } catch (dbErr: any) {
      if (dbErr?.message?.includes("ai_execution_mode") || dbErr?.code === "42703") {
        try {
          const { pool } = await import("@workspace/db");
          if (pool) {
            await pool.query(`ALTER TABLE companies ADD COLUMN IF NOT EXISTS ai_execution_mode TEXT NOT NULL DEFAULT 'quota';`);
            const rows = await db
              .update(companiesTable)
              .set(updates)
              .where(eq(companiesTable.clientId, req.session.userId!))
              .returning();
            company = rows[0];
          }
        } catch {}
      }
      if (!company) throw dbErr;
    }

    if (!company) {
      res.status(404).json({ error: "No company found" });
      return;
    }

    // Two-way sync: also update usersTable notificationEmail and resendApiKey
    if (updates.notificationEmail !== undefined || updates.resendApiKey !== undefined) {
      const userUpdates: Record<string, unknown> = {};
      if (updates.notificationEmail !== undefined) userUpdates.notificationEmail = updates.notificationEmail;
      if (updates.resendApiKey !== undefined) userUpdates.resendApiKey = updates.resendApiKey;
      if (Object.keys(userUpdates).length > 0 && req.session.userId) {
        await db.update(usersTable).set(userUpdates).where(eq(usersTable.id, req.session.userId)).catch(() => {});
      }
    }

    if (company.telegramBotApiKey && data.telegramBotApiKey !== undefined) {
      if (telegramSecretToRegister) {
        autoRegisterTelegramWebhook(company.telegramBotApiKey, getAppBaseUrl(req), telegramSecretToRegister);
      }
      fetchAndStoreTelegramUsername(company.id, company.telegramBotApiKey);
    }
    const savedMessengerToken = preserveMaskedSecret(data.messengerApiKey, existingCompany.messengerApiKey);
    const messengerTokenChanged =
      data.messengerApiKey !== undefined && savedMessengerToken !== existingCompany.messengerApiKey;
    if (company.messengerApiKey && messengerTokenChanged && !company.messengerPageId) {
      fetchAndStoreMessengerPageId(company.id, company.messengerApiKey);
    }
    if (
      company.whatsappApiToken &&
      company.whatsappBusinessAccountId &&
      (data.whatsappApiToken !== undefined || data.whatsappBusinessAccountId !== undefined)
    ) {
      autoRegisterWhatsAppWebhook(company.whatsappBusinessAccountId, company.whatsappApiToken);
    }
    // Trigger an immediate sync when autoSync is turned on or URL changes
    if (
      company.websiteAutoSync &&
      company.websiteDataUrl &&
      (data.websiteAutoSync !== undefined || data.websiteDataUrl !== undefined)
    ) {
      void syncCompanyWebsite(company);
    }

    let configPages: string[] | null = null;
    try {
      const [cr] = await db
        .select({ value: adminConfigTable.value })
        .from(adminConfigTable)
        .where(eq(adminConfigTable.key, `enabled_client_pages_${company.id}`))
        .limit(1);
      if (cr?.value) {
        const p = JSON.parse(cr.value);
        if (Array.isArray(p)) configPages = p;
      }
    } catch {}

    // Resolve any pending (unapproved) plan ticket request
    let pendingPlanId: string | null = null;
    let pendingPlanTicket: { id: number; planId: string; title: string; createdAt: string } | null = null;
    try {
      const pendingTickets = await db
        .select()
        .from(ticketsTable)
        .where(
          and(
            eq(ticketsTable.clientId, company.clientId),
            sql`${ticketsTable.status} IN ('open', 'pending', 'in_progress')`
          )
        )
        .orderBy(desc(ticketsTable.createdAt));

      const catalog = await getActivePackagesCatalog();
      for (const t of pendingTickets) {
        const titleLower = (t.title || "").toLowerCase();
        const descText = t.description || "";
        const isPlanTicket =
          titleLower.includes("باقة") ||
          titleLower.includes("plan") ||
          titleLower.includes("اشتراك") ||
          titleLower.includes("تغيير") ||
          titleLower.includes("ترقية") ||
          descText.includes("معرف الباقة");

        if (isPlanTicket) {
          const matchId = descText.match(/\[معرف الباقة:\s*([a-zA-Z0-9_-]+)\]/);
          let pId: string | null = null;
          if (matchId && catalog.packages.some((p) => p.id === matchId[1])) {
            pId = matchId[1];
          } else if (titleLower.includes("pro") || t.title?.includes("الاحترافية")) {
            pId = "pro";
          } else if (titleLower.includes("starter") || t.title?.includes("الأساسية")) {
            pId = "starter";
          } else if (titleLower.includes("enterprise") || t.title?.includes("المؤسسات")) {
            pId = "enterprise";
          } else if (titleLower.includes("trial") || t.title?.includes("تجريبية")) {
            pId = "free_trial";
          }
          if (pId) {
            pendingPlanId = pId;
            pendingPlanTicket = {
              id: t.id,
              planId: pId,
              title: t.title,
              createdAt: t.createdAt.toISOString(),
            };
            break;
          }
        }
      }
    } catch (e) {
      logger.warn({ err: e }, "Failed to resolve pending plan ticket");
    }

    res.json({
      id: company.id,
      clientId: company.clientId,
      clientName: null,
      myId: company.myId ?? null,
      name: company.name,
      generalInfo: company.generalInfo,
      isActive: company.isActive,
      systemPrompt: company.systemPrompt,
        securityPrompt: company.securityPrompt,
      googleSheetsEnabled: company.googleSheetsEnabled,
      googleSheetsLink: company.googleSheetsLink,
      googleSheetsName: company.googleSheetsName,
      googleSheetsPage: company.googleSheetsPage,
      serviceAccountKey: maskApiKey(company.serviceAccountKey),
      aiAgentApiKey: maskApiKey(company.aiAgentApiKey),
      aiAgentUrl: company.aiAgentUrl,
      aiProvider: company.aiProvider,
      aiModel: company.aiModel,
      aiExecutionMode: (company as any).aiExecutionMode || "quota",
      monthlyTokenQuota: company.monthlyTokenQuota ?? null,
      telegramBotApiKey: maskApiKey(company.telegramBotApiKey),
      telegramBotUsername: company.telegramBotUsername,
      telegramEnabled: company.telegramEnabled ?? false,
      whatsappApiToken: maskApiKey(company.whatsappApiToken),
      whatsappPhoneNumberId: company.whatsappPhoneNumberId,
      whatsappBusinessAccountId: company.whatsappBusinessAccountId,
      whatsappNumber: company.whatsappNumber,
      whatsappEnabled: company.whatsappEnabled ?? false,
      messengerApiKey: maskApiKey(company.messengerApiKey),
      messengerPageId: company.messengerPageId,
      messengerEnabled: company.messengerEnabled ?? false,
      voiceReplyEnabled: company.voiceReplyEnabled ?? false,
      voiceReplyVoice: company.voiceReplyVoice ?? "alloy",
      websiteChatbotKey: company.websiteChatbotKey,
      widgetEnabled: company.widgetEnabled ?? false,
      widgetAllowedDomains: company.widgetAllowedDomains ?? null,
      widgetDailyLimit: company.widgetDailyLimit ?? null,
      websiteDataUrl: company.websiteDataUrl,
      websiteAutoSync: company.websiteAutoSync,
      fabEnabled: company.fabEnabled,
      fabPositionX: company.fabPositionX,
      fabPositionY: company.fabPositionY,
      websiteLastSynced: company.websiteLastSynced?.toISOString() ?? null,
      allowSourceWebsite: company.allowSourceWebsite === false ? false : true,
      allowSourceFiles: company.allowSourceFiles === false ? false : true,
      allowSourceWordpress: company.allowSourceWordpress === false ? false : true,
      allowSourceRestApi: company.allowSourceRestApi === false ? false : true,
      allowSourceShopify: company.allowSourceShopify === false ? false : true,
      businessType: company.businessType || "general",
      activationStart: company.activationStart?.toISOString() ?? null,
      activationEnd: company.activationEnd?.toISOString() ?? null,
      freeTrialClaimed: hasEverClaimedTrialOrPlan(company),
      activePlanId: await resolveCompanyActivePlanId(company),
      allowVoiceReplies: await resolveAllowVoiceReplies(company, await resolveCompanyActivePlanId(company)),
      pendingPlanId,
      pendingPlanTicket,
      enabledClientPages: await resolveEffectiveClientPages(company, configPages),
      createdAt: company.createdAt.toISOString(),
      updatedAt: company.updatedAt.toISOString(),
    });
  } catch (err) {
    logger.error({ err }, "Update client company error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// PUT/PATCH/POST /client/company/execution-mode — quick toggle between quota and API tokens
router.all("/client/company/execution-mode", async (req, res, next) => {
  if (req.method !== "PUT" && req.method !== "PATCH" && req.method !== "POST") {
    return next();
  }
  try {
    const rawMode = (req.body?.mode ?? req.query?.mode);
    const mode = rawMode === "tokens" ? "tokens" : rawMode === "quota" ? "quota" : null;
    if (!mode) {
      res.status(400).json({ error: "Invalid mode. Must be 'quota' or 'tokens'" });
      return;
    }

    const [existingCompany] = await db
      .select({
        id: companiesTable.id,
        aiExecutionMode: companiesTable.aiExecutionMode,
        monthlyTokenQuota: companiesTable.monthlyTokenQuota,
      })
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    if (!existingCompany) {
      res.status(404).json({ error: "No company found" });
      return;
    }

    // Enterprise Guard: Switching to private tokens requires Enterprise authorization by Admin
    if (mode === "tokens" && existingCompany.aiExecutionMode !== "tokens") {
      res.status(403).json({
        error: "خاصية مفتاح API الخاص (BYOK) مخصصة فقط لباقات الشركات الكبرى (Enterprise). يرجى التواصل مع الإدارة لتفعيلها لشركتك.",
        requiresEnterprise: true,
      });
      return;
    }

    // 1. Ensure column exists directly via raw SQL
    await pool.query(
      `ALTER TABLE companies ADD COLUMN IF NOT EXISTS ai_execution_mode TEXT NOT NULL DEFAULT 'quota';`
    ).catch(() => {});

    // 2. Perform direct SQL update to ensure immediate persistence in Postgres
    await pool.query(
      `UPDATE companies SET ai_execution_mode = $1 WHERE id = $2;`,
      [mode, existingCompany.id]
    );

    // 3. Keep Drizzle ORM in sync (strictly adhere to the plan chosen/approved, never auto-grant quota)
    try {
      await db
        .update(companiesTable)
        .set({ aiExecutionMode: mode })
        .where(eq(companiesTable.id, existingCompany.id));
    } catch {}

    res.json({ success: true, aiExecutionMode: mode });
  } catch (err: any) {
    logger.error({ err }, "Update AI execution mode error");
    res.status(500).json({ error: err?.message || "Internal server error" });
  }
});

// POST /client/company/sync-website — manual trigger for website content sync
router.post("/client/company/sync-website", async (req, res) => {
  try {
    const [company] = await db
      .select({
        id: companiesTable.id,
        websiteDataUrl: companiesTable.websiteDataUrl,
        websiteAutoSync: companiesTable.websiteAutoSync,
        allowSourceWebsite: companiesTable.allowSourceWebsite,
      })
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    if (!company) {
      res.status(404).json({ error: "No company found" });
      return;
    }

    if (company.allowSourceWebsite === false) {
      res.status(403).json({ error: "Website data source is disabled by administrator." });
      return;
    }

    if (!company.websiteDataUrl) {
      res.status(400).json({ error: "No Website Data URL configured" });
      return;
    }

    const ok = await syncCompanyWebsite(company);
    if (!ok) {
      res.status(502).json({ error: "Failed to fetch the website. Check that the URL is reachable." });
      return;
    }

    const [updated] = await db
      .select({ websiteLastSynced: companiesTable.websiteLastSynced })
      .from(companiesTable)
      .where(eq(companiesTable.id, company.id))
      .limit(1);

    res.json({ success: true, websiteLastSynced: updated?.websiteLastSynced?.toISOString() ?? null });
  } catch (err) {
    logger.error({ err }, "Sync website error");
    res.status(500).json({ error: "Internal server error" });
  }
});

function extractSpreadsheetId(link: string): string | null {
  const match = link.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (match) return match[1];
  // Allow pasting a bare spreadsheet ID
  if (/^[a-zA-Z0-9-_]{20,}$/.test(link.trim())) return link.trim();
  return null;
}

// POST /client/company/test-google-sheet
router.post("/client/company/test-google-sheet", async (req, res) => {
  try {
    const parsed = TestClientGoogleSheetConnectionBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid input" });
      return;
    }

    const { googleSheetsLink, googleSheetsPage } = parsed.data;

    const [company] = await db
      .select({ serviceAccountKey: companiesTable.serviceAccountKey })
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    if (!company) {
      res.status(404).json({ error: "No company found" });
      return;
    }

    if (!company.serviceAccountKey) {
      res.json({ success: false, message: "No service account JSON is saved yet. Add one below, save, then test the connection." });
      return;
    }

    const spreadsheetId = googleSheetsLink ? extractSpreadsheetId(googleSheetsLink) : null;
    if (!spreadsheetId) {
      res.json({ success: false, message: "That doesn't look like a valid Google Sheet URL. Copy the full link from your browser's address bar." });
      return;
    }

    let credentials: { client_email?: string; private_key?: string };
    try {
      credentials = JSON.parse(company.serviceAccountKey);
    } catch {
      res.json({ success: false, message: "The saved service account JSON is not valid JSON. Please re-paste it and save before testing." });
      return;
    }

    if (!credentials.client_email || !credentials.private_key) {
      res.json({ success: false, message: "The saved service account JSON is missing client_email or private_key." });
      return;
    }

    try {
      const auth = new google.auth.JWT({
        email: credentials.client_email,
        key: credentials.private_key,
        scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
      });
      const sheets = google.sheets({ version: "v4", auth });
      const { data } = await sheets.spreadsheets.get({ spreadsheetId, fields: "properties.title,sheets.properties.title" });

      const tabTitles = (data.sheets ?? []).map((s) => s.properties?.title).filter((t): t is string => !!t);
      const trimmedName = googleSheetsPage?.trim();

      if (trimmedName) {
        const found = tabTitles.some((t) => t.toLowerCase() === trimmedName.toLowerCase());
        if (!found) {
          res.json({
            success: false,
            message: `Connected to "${data.properties?.title ?? "the spreadsheet"}", but no page/tab named "${trimmedName}" was found. Available pages: ${tabTitles.join(", ") || "none"}.`,
          });
          return;
        }
      }

      res.json({
        success: true,
        message: trimmedName
          ? `Connected successfully. Found the "${trimmedName}" page in "${data.properties?.title ?? "the spreadsheet"}".`
          : `Connected successfully to "${data.properties?.title ?? "the spreadsheet"}".`,
      });
    } catch (apiErr) {
      const status = (apiErr as { code?: number; response?: { status?: number } })?.code
        ?? (apiErr as { response?: { status?: number } })?.response?.status;
      if (status === 404) {
        res.json({ success: false, message: "Sheet not found. Double-check the URL ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â the spreadsheet may have been deleted or moved." });
      } else if (status === 403) {
        res.json({
          success: false,
          message: `Access denied. Share the sheet with this service account's email (${credentials.client_email}) as at least a Viewer.`,
        });
      } else {
        logger.error({ err: apiErr }, "Google Sheets test connection error");
        res.json({ success: false, message: "Could not connect to the sheet. Please verify the URL and service account credentials." });
      }
    }
  } catch (err) {
    logger.error({ err }, "Test Google Sheet connection error");
    res.status(500).json({ error: "Internal server error" });
  }
});

async function getEffectiveCompanyForTools(req: any) {
  if (req.session.role === "admin") {
    const targetCompanyId = req.query?.companyId ? Number(req.query.companyId) : undefined;
    if (targetCompanyId && !isNaN(targetCompanyId)) {
      const [comp] = await db.select().from(companiesTable).where(eq(companiesTable.id, targetCompanyId)).limit(1);
      if (comp) return comp;
    }
    const [first] = await db.select().from(companiesTable).limit(1);
    return first || null;
  }
  const [comp] = await db
    .select()
    .from(companiesTable)
    .where(eq(companiesTable.clientId, req.session.userId!))
    .limit(1);
  return comp || null;
}

// GET /client/tools/calendar/config
router.get("/client/tools/calendar/config", async (req, res) => {
  try {
    const company = await getEffectiveCompanyForTools(req);

    if (!company) {
      res.status(404).json({ error: "Company not found" });
      return;
    }

    const { credentials, source } = resolveGoogleCalendarCredentials(company);

    res.json({
      googleCalendarEnabled: (company as any).googleCalendarEnabled ?? false,
      googleCalendarId: (company as any).googleCalendarId || "primary",
      googleCalendarTimezone: (company as any).googleCalendarTimezone || "UTC",
      googleCalendarDuration: (company as any).googleCalendarDuration || 30,
      googleCalendarBookingRules: (company as any).googleCalendarBookingRules || "",
      hasCustomKey: Boolean((company as any).googleCalendarServiceAccountKey),
      hasCompanyKey: Boolean(company.serviceAccountKey),
      serviceAccountEmail: credentials?.client_email || null,
      credentialsSource: source,
    });
  } catch (err: any) {
    logger.error({ err }, "Get calendar config error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// PUT /client/tools/calendar/config
router.put("/client/tools/calendar/config", async (req, res) => {
  try {
    const company = await getEffectiveCompanyForTools(req);

    if (!company) {
      res.status(404).json({ error: "Company not found" });
      return;
    }

    if (!(company as any).googleCalendarEnabled) {
      res.status(403).json({ error: "Google Calendar is disabled by administrator" });
      return;
    }

    const {
      googleCalendarEnabled,
      googleCalendarId,
      googleCalendarTimezone,
      googleCalendarDuration,
      googleCalendarBookingRules,
      googleCalendarServiceAccountKey,
    } = req.body || {};

    const updates: Record<string, any> = {};

    if (googleCalendarEnabled !== undefined) {
      updates.googleCalendarEnabled = Boolean(googleCalendarEnabled);
    }
    if (googleCalendarId !== undefined) {
      updates.googleCalendarId = String(googleCalendarId).trim() || "primary";
    }
    if (googleCalendarTimezone !== undefined) {
      updates.googleCalendarTimezone = String(googleCalendarTimezone).trim() || "UTC";
    }
    if (googleCalendarDuration !== undefined) {
      const dur = parseInt(googleCalendarDuration, 10);
      updates.googleCalendarDuration = isNaN(dur) || dur <= 0 ? 30 : dur;
    }
    if (googleCalendarBookingRules !== undefined) {
      updates.googleCalendarBookingRules = String(googleCalendarBookingRules);
    }
    if (googleCalendarServiceAccountKey !== undefined) {
      const raw = typeof googleCalendarServiceAccountKey === "string" ? googleCalendarServiceAccountKey.trim() : "";
      if (!raw) {
        updates.googleCalendarServiceAccountKey = null;
      } else {
        try {
          JSON.parse(raw);
          updates.googleCalendarServiceAccountKey = raw;
        } catch {
          res.status(400).json({ error: "Service account key must be valid JSON" });
          return;
        }
      }
    }

    await db
      .update(companiesTable)
      .set(updates)
      .where(eq(companiesTable.id, company.id));

    res.json({ ok: true, message: "Calendar settings saved successfully" });
  } catch (err: any) {
    logger.error({ err }, "Update calendar config error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// POST /client/tools/calendar/test
router.post("/client/tools/calendar/test", async (req, res) => {
  try {
    const company = await getEffectiveCompanyForTools(req);

    if (!company) {
      res.status(404).json({ error: "Company not found" });
      return;
    }

    if (!(company as any).googleCalendarEnabled) {
      res.status(403).json({ ok: false, error: "Google Calendar is disabled by administrator" });
      return;
    }

    const { calendarId: testCalId, serviceAccountKey: customKey } = req.body || {};
    let creds = customKey ? parseServiceAccountKey(customKey) : null;
    if (!creds) {
      const resolved = resolveGoogleCalendarCredentials(company);
      creds = resolved.credentials;
    }

    if (!creds || !creds.client_email || !creds.private_key) {
      res.status(400).json({
        ok: false,
        error: "No valid Google Service Account credentials found. Please paste your Service Account JSON or use the company service account.",
      });
      return;
    }

    const targetCalendarId = testCalId || (company as any).googleCalendarId || "primary";
    const result = await testGoogleCalendarConnection(creds, targetCalendarId);
    res.json(result);
  } catch (err: any) {
    logger.error({ err }, "Test calendar error");
    res.status(400).json({ ok: false, error: err.message || "Failed to connect to Google Calendar" });
  }
});

// GET /client/tools/calendar/events
router.get("/client/tools/calendar/events", async (req, res) => {
  try {
    const company = await getEffectiveCompanyForTools(req);

    if (!company) {
      res.status(404).json({ error: "Company not found" });
      return;
    }

    if (!(company as any).googleCalendarEnabled) {
      res.json({ ok: true, events: [] });
      return;
    }

    const { credentials } = resolveGoogleCalendarCredentials(company);
    if (!credentials) {
      res.json({ ok: false, events: [], error: "No service account credentials configured" });
      return;
    }

    const targetCalendarId = (company as any).googleCalendarId || "primary";
    const events = await listUpcomingCalendarEvents(credentials, targetCalendarId, 30);
    res.json({ ok: true, events });
  } catch (err: any) {
    logger.error({ err }, "Get calendar events error");
    res.status(400).json({ ok: false, events: [], error: err.message || "Failed to fetch calendar events" });
  }
});

// POST /client/tools/calendar/events
router.post("/client/tools/calendar/events", async (req, res) => {
  try {
    const company = await getEffectiveCompanyForTools(req);

    if (!company) {
      res.status(404).json({ error: "Company not found" });
      return;
    }

    if (!(company as any).googleCalendarEnabled) {
      res.status(403).json({ ok: false, error: "Google Calendar is disabled by administrator" });
      return;
    }

    const { credentials } = resolveGoogleCalendarCredentials(company);
    if (!credentials) {
      res.status(400).json({ ok: false, error: "No service account credentials configured" });
      return;
    }

    const { summary, description, startTime, endTime, durationMinutes, attendeeEmail, attendeeName } = req.body || {};
    if (!summary || !summary.trim() || !startTime) {
      res.status(400).json({ ok: false, error: "Title and start time are required" });
      return;
    }

    const targetCalendarId = (company as any).googleCalendarId || "primary";
    const timeZone = (company as any).googleCalendarTimezone || "UTC";

    const event = await createCalendarEvent(credentials, targetCalendarId, {
      summary,
      description,
      startTime,
      endTime,
      durationMinutes: durationMinutes || (company as any).googleCalendarDuration || 30,
      timeZone,
      attendeeEmail,
      attendeeName,
    });

    res.json({ ok: true, event });
  } catch (err: any) {
    logger.error({ err }, "Create calendar event error");
    res.status(400).json({ ok: false, error: err.message || "Failed to create event" });
  }
});


// ─────────────────────────────────────────────────────────────────────────────
// Google Sheets Tool Endpoints
// ─────────────────────────────────────────────────────────────────────────────

// GET /client/tools/sheets/config
router.get("/client/tools/sheets/config", async (req, res) => {
  try {
    const company = await getEffectiveCompanyForTools(req);

    if (!company) {
      res.status(404).json({ error: "Company not found" });
      return;
    }

    let serviceAccountEmail: string | null = null;
    if (company.serviceAccountKey) {
      try {
        const parsed = JSON.parse(company.serviceAccountKey);
        serviceAccountEmail = parsed.client_email || null;
      } catch {}
    }

    res.json({
      googleSheetsEnabled: company.googleSheetsEnabled ?? false,
      googleSheetsLink: company.googleSheetsLink || "",
      googleSheetsName: company.googleSheetsName || "",
      googleSheetsPage: company.googleSheetsPage || "",
      hasServiceAccountKey: Boolean(company.serviceAccountKey),
      serviceAccountEmail,
    });
  } catch (err: any) {
    logger.error({ err }, "Get sheets config error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// PUT /client/tools/sheets/config
router.put("/client/tools/sheets/config", async (req, res) => {
  try {
    const company = await getEffectiveCompanyForTools(req);

    if (!company) {
      res.status(404).json({ error: "Company not found" });
      return;
    }

    if (!company.googleSheetsEnabled) {
      res.status(403).json({ error: "Google Sheets is disabled by administrator" });
      return;
    }

    const {
      googleSheetsEnabled,
      googleSheetsLink,
      googleSheetsName,
      googleSheetsPage,
      serviceAccountKey,
    } = req.body || {};

    const updates: Record<string, any> = {};

    if (googleSheetsEnabled !== undefined) {
      updates.googleSheetsEnabled = Boolean(googleSheetsEnabled);
    }
    if (googleSheetsLink !== undefined) {
      updates.googleSheetsLink = String(googleSheetsLink).trim() || null;
    }
    if (googleSheetsName !== undefined) {
      updates.googleSheetsName = String(googleSheetsName).trim() || null;
    }
    if (googleSheetsPage !== undefined) {
      updates.googleSheetsPage = String(googleSheetsPage).trim() || null;
    }
    if (serviceAccountKey !== undefined) {
      const raw = typeof serviceAccountKey === "string" ? serviceAccountKey.trim() : "";
      if (!raw) {
        updates.serviceAccountKey = null;
      } else {
        try {
          const parsed = JSON.parse(raw);
          if (!parsed.client_email || !parsed.private_key) {
            res.status(400).json({ error: "Service account JSON is missing client_email or private_key" });
            return;
          }
          updates.serviceAccountKey = raw;
        } catch {
          res.status(400).json({ error: "Service account key must be valid JSON" });
          return;
        }
      }
    }

    await db
      .update(companiesTable)
      .set(updates)
      .where(eq(companiesTable.id, company.id));

    res.json({ ok: true, message: "Google Sheets settings saved successfully" });
  } catch (err: any) {
    logger.error({ err }, "Update sheets config error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// POST /client/tools/sheets/test
router.post("/client/tools/sheets/test", async (req, res) => {
  try {
    const company = await getEffectiveCompanyForTools(req);

    if (!company) {
      res.status(404).json({ error: "Company not found" });
      return;
    }

    if (!company.googleSheetsEnabled) {
      res.status(403).json({ success: false, message: "Google Sheets is disabled by administrator" });
      return;
    }

    const { googleSheetsLink, googleSheetsPage, serviceAccountKey } = req.body || {};
    const targetLink = googleSheetsLink || company.googleSheetsLink;
    const targetPage = googleSheetsPage || company.googleSheetsPage;
    const rawKey = serviceAccountKey || company.serviceAccountKey;

    if (!targetLink) {
      res.status(400).json({ success: false, message: "Google Sheet URL is required" });
      return;
    }

    if (!rawKey) {
      res.status(400).json({ success: false, message: "No service account JSON configured. Please add one first." });
      return;
    }

    const spreadsheetId = extractSpreadsheetId(targetLink);
    if (!spreadsheetId) {
      res.status(400).json({ success: false, message: "Invalid Google Sheet URL format." });
      return;
    }

    let credentials: { client_email?: string; private_key?: string };
    try {
      credentials = JSON.parse(rawKey);
    } catch {
      res.status(400).json({ success: false, message: "Service account key is not valid JSON." });
      return;
    }

    if (!credentials.client_email || !credentials.private_key) {
      res.status(400).json({ success: false, message: "Service account JSON missing client_email or private_key." });
      return;
    }

    try {
      const auth = new google.auth.JWT({
        email: credentials.client_email,
        key: credentials.private_key,
        scopes: ["https://www.googleapis.com/auth/spreadsheets"],
      });
      const sheets = google.sheets({ version: "v4", auth });
      const { data } = await sheets.spreadsheets.get({
        spreadsheetId,
        fields: "properties.title,sheets.properties.title",
      });

      const tabTitles = (data.sheets ?? []).map((s) => s.properties?.title).filter((t): t is string => !!t);
      const trimmedPage = targetPage?.trim();

      if (trimmedPage) {
        const found = tabTitles.some((t) => t.toLowerCase() === trimmedPage.toLowerCase());
        if (!found) {
          res.json({
            success: false,
            sheetTitle: data.properties?.title ?? "Spreadsheet",
            availableTabs: tabTitles,
            message: `Connected to "${data.properties?.title ?? "the spreadsheet"}", but no page named "${trimmedPage}" was found. Available pages: ${tabTitles.join(", ") || "none"}.`,
          });
          return;
        }
      }

      res.json({
        success: true,
        sheetTitle: data.properties?.title ?? "Spreadsheet",
        availableTabs: tabTitles,
        message: trimmedPage
          ? `Connected successfully! Found page "${trimmedPage}" in "${data.properties?.title ?? "the spreadsheet"}".`
          : `Connected successfully to "${data.properties?.title ?? "the spreadsheet"}". Available pages: ${tabTitles.join(", ")}.`,
      });
    } catch (apiErr: any) {
      const status = apiErr?.code ?? apiErr?.response?.status;
      if (status === 404) {
        res.status(400).json({ success: false, message: "Spreadsheet not found. Check the URL and try again." });
      } else if (status === 403) {
        res.status(400).json({
          success: false,
          message: `Access denied. Share the sheet with ${credentials.client_email} as an Editor.`,
        });
      } else {
        res.status(400).json({ success: false, message: apiErr.message || "Failed to connect to Google Sheets." });
      }
    }
  } catch (err) {
    logger.error({ err }, "Test sheets error");
    res.status(500).json({ success: false, message: "Internal server error" });
  }
});

// GET /client/chat-logs
router.get("/client/chat-logs", async (req, res) => {
  try {
    const queryParams = ListClientChatLogsQueryParams.safeParse(req.query);
    const channelFilter = queryParams.success && queryParams.data.channel ? String(queryParams.data.channel) : null;
    const fromDateParam = queryParams.success && queryParams.data.fromDate ? String(queryParams.data.fromDate) : null;
    const toDateParam = queryParams.success && queryParams.data.toDate ? String(queryParams.data.toDate) : null;
    const fromDate = fromDateParam ? new Date(`${fromDateParam}T00:00:00.000Z`) : null;
    const toDate = toDateParam ? new Date(`${toDateParam}T23:59:59.999Z`) : null;

    const [myCompany] = await db
      .select({ id: companiesTable.id, name: companiesTable.name })
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    if (!myCompany) {
      res.json([]);
      return;
    }

    const conditions = [eq(chatLogsTable.companyId, myCompany.id)];
    if (channelFilter) conditions.push(eq(chatLogsTable.channel, channelFilter as "telegram" | "whatsapp" | "messenger" | "website"));
    if (fromDate) conditions.push(gte(chatLogsTable.createdAt, fromDate));
    if (toDate) conditions.push(lte(chatLogsTable.createdAt, toDate));

    let query = db
      .select()
      .from(chatLogsTable)
      .where(and(...conditions))
      .$dynamic();

    const rows = await query.orderBy(sql`${chatLogsTable.createdAt} DESC`).limit(200);

    // Filter out any mirrored ticket logs so chat logs and AI chat remain pure customer conversations
    const filteredRows = rows.filter((log) => !log.sessionId?.startsWith("ticket_"));

    res.json(
      filteredRows.map((log) => ({
        id: log.id,
        companyId: log.companyId,
        companyName: myCompany.name,
        channel: log.channel,
        sessionId: log.sessionId,
        customerMessage: log.customerMessage,
        botResponse: log.botResponse,
        isRead: log.isRead,
        isHandoff: log.isHandoff,
        createdAt: log.createdAt.toISOString(),
      }))
    );
  } catch (err) {
    logger.error({ err }, "List client chat logs error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// PATCH /client/chat-logs/session/:sessionId/read
router.patch("/client/chat-logs/session/:sessionId/read", async (req, res) => {
  try {
    const { sessionId } = req.params;
    
    const [myCompany] = await db
      .select({ id: companiesTable.id })
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    if (!myCompany) {
      res.status(404).json({ error: "Company not found" });
      return;
    }

    if (sessionId.startsWith("msg_")) {
      const logId = parseInt(sessionId.replace("msg_", ""), 10);
      const res = await db
        .update(chatLogsTable)
        .set({ isRead: true })
        .where(
          and(
            eq(chatLogsTable.companyId, myCompany.id),
            eq(chatLogsTable.id, logId)
          )
        );
      logger.info({ sessionId, logId, myCompanyId: myCompany.id }, "Marked single msg as read");
    } else {
      const res = await db
        .update(chatLogsTable)
        .set({ isRead: true })
        .where(
          and(
            eq(chatLogsTable.companyId, myCompany.id),
            eq(chatLogsTable.sessionId, sessionId)
          )
        );
      logger.info({ sessionId, myCompanyId: myCompany.id }, "Marked session as read");
    }

    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, "Mark session as read error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// PATCH /client/chat-logs/:id/read
// DELETE /client/chat-logs/session/:sessionId
router.delete("/client/chat-logs/session/:sessionId", async (req, res) => {
  try {
    const { sessionId } = req.params;
    const [myCompany] = await db
      .select({ id: companiesTable.id })
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    if (!myCompany) {
      res.status(404).json({ error: "Company not found" });
      return;
    }

    if (sessionId.startsWith("ticket_")) {
      const ticketId = parseInt(sessionId.replace("ticket_", ""), 10);
      if (!isNaN(ticketId)) {
        await db
          .delete(ticketsTable)
          .where(and(eq(ticketsTable.id, ticketId), eq(ticketsTable.clientId, req.session.userId!)));
      }
      await db
        .delete(chatLogsTable)
        .where(
          and(
            eq(chatLogsTable.companyId, myCompany.id),
            eq(chatLogsTable.sessionId, sessionId)
          )
        );
    } else if (sessionId.startsWith("msg_")) {
      const logId = parseInt(sessionId.replace("msg_", ""), 10);
      await db
        .delete(chatLogsTable)
        .where(
          and(
            eq(chatLogsTable.companyId, myCompany.id),
            eq(chatLogsTable.id, logId)
          )
        );
    } else {
      await db
        .delete(chatLogsTable)
        .where(
          and(
            eq(chatLogsTable.companyId, myCompany.id),
            eq(chatLogsTable.sessionId, sessionId)
          )
        );
    }

    res.json({ ok: true, success: true });
  } catch (err) {
    logger.error({ err }, "Delete session error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.patch("/client/chat-logs/:id/read", async (req, res) => {
  try {
    const logId = parseInt(req.params.id, 10);
    if (isNaN(logId)) {
      res.status(400).json({ error: "Invalid id" });
      return;
    }

    const [myCompany] = await db
      .select({ id: companiesTable.id })
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    if (!myCompany) {
      res.status(404).json({ error: "Company not found" });
      return;
    }

    await db
      .update(chatLogsTable)
      .set({ isRead: true })
      .where(
        and(
          eq(chatLogsTable.companyId, myCompany.id),
          eq(chatLogsTable.id, logId)
        )
      );

    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, "Mark log as read error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// DELETE /client/chat-logs/:id
router.delete("/client/chat-logs/:id", async (req, res) => {
  try {
    const params = DeleteClientChatLogParams.safeParse({ id: Number(req.params.id) });
    if (!params.success) {
      res.status(400).json({ error: "Invalid id" });
      return;
    }

    const [myCompany] = await db
      .select({ id: companiesTable.id })
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    if (!myCompany) {
      res.status(404).json({ error: "Chat log not found" });
      return;
    }

    const deleted = await db
      .delete(chatLogsTable)
      .where(and(eq(chatLogsTable.id, params.data.id), eq(chatLogsTable.companyId, myCompany.id)))
      .returning({ id: chatLogsTable.id });

    if (deleted.length === 0) {
      res.status(404).json({ error: "Chat log not found" });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, "Delete client chat log error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// GET /client/dashboard — returns current-month usage stats + assigned quota
router.get("/client/dashboard", async (req, res) => {
  try {
    const [company] = await db
      .select()
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    if (!company) {
      // Return empty stats so the dashboard page always renders
      const now = new Date();
      res.json({
        companyName: null,
        aiProvider: null,
        aiModel: null,
        isActive: false,
        monthlyTokenQuota: null,
        hasOwnApiKey: false,
        hasQuota: false,
        activeExecutionMode: "none",
        quotaAiProvider: null,
        quotaAiModel: null,
        totalMessages: 0,
        estimatedInputTokens: 0,
        estimatedOutputTokens: 0,
        estimatedCostUsd: 0,
        pricingPer1MTokens: { input: 0, output: 0 },
        byChannel: [],
        sentiments: { positive: 0, neutral: 0, negative: 0, angry: 0 },
        intents: [],
        periodLabel: `${now.toLocaleString("en", { month: "long" })} ${now.getFullYear()}`,
        hasCompany: false,
        isProfileComplete: false,
        hasResendKey: false,
      });
      return;
    }

    const quotaModelInfo = await getQuotaAiModelInfo();

    // Always compute for the current month so quota progress is accurate
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const monthEnd   = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);

    // Query all logs for the company so dashboard always displays the customer's full activity and stats
    const logs = await db
      .select({
        customerMessage: chatLogsTable.customerMessage,
        botResponse: chatLogsTable.botResponse,
        channel: chatLogsTable.channel,
        createdAt: chatLogsTable.createdAt,
        sentiment: chatLogsTable.sentiment,
        intent: chatLogsTable.intent,
      })
      .from(chatLogsTable)
      .where(eq(chatLogsTable.companyId, company.id));

    const CHARS_PER_TOKEN = 4;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    const byChannelMap: Record<string, { messages: number; inputTokens: number; outputTokens: number }> = {};
    const sentiments = { positive: 0, neutral: 0, negative: 0, angry: 0 };
    const intents: Record<string, number> = {};

    for (const log of logs) {
      const it = Math.ceil((log.customerMessage?.length ?? 0) / CHARS_PER_TOKEN);
      const ot = Math.ceil((log.botResponse?.length ?? 0) / CHARS_PER_TOKEN);
      totalInputTokens += it;
      totalOutputTokens += ot;
      const ch = log.channel;
      if (!byChannelMap[ch]) byChannelMap[ch] = { messages: 0, inputTokens: 0, outputTokens: 0 };
      byChannelMap[ch].messages += 1;
      byChannelMap[ch].inputTokens += it;
      byChannelMap[ch].outputTokens += ot;

      if (log.sentiment && (sentiments as any)[log.sentiment] !== undefined) {
        (sentiments as any)[log.sentiment] += 1;
      }
      if (log.intent) {
        intents[log.intent] = (intents[log.intent] || 0) + 1;
      }
    }

    const modelPricing = getModelPricing(company.aiModel);
    const estimatedCostUsd =
      (totalInputTokens / 1_000_000) * modelPricing.input +
      (totalOutputTokens / 1_000_000) * modelPricing.output;

    // Check & link automated threshold warnings to Client Notification Panel:
    if (company.monthlyTokenQuota && company.monthlyTokenQuota > 0 && company.clientId) {
      checkAndTriggerQuotaNotifications({
        company: { id: company.id, name: company.name, clientId: company.clientId },
        monthlyQuota: company.monthlyTokenQuota,
        usedTokens: totalInputTokens + totalOutputTokens,
        effectiveStart: monthStart,
      }).catch((e) => logger.warn({ err: e }, "Failed to check quota notifications in /client/dashboard"));
    }

    res.json({
      companyName: company.name,
      aiProvider: company.aiProvider,
      aiModel: company.aiModel,
      isActive: company.isActive,
      monthlyTokenQuota: company.monthlyTokenQuota ?? null,
      hasOwnApiKey: !!company.aiAgentApiKey,
      hasQuota: (company.monthlyTokenQuota ?? 0) > 0,
      aiExecutionMode: (company as any).aiExecutionMode || "quota",
      activeExecutionMode: ((company as any).aiExecutionMode === "tokens")
        ? "own_key"
        : ((company.monthlyTokenQuota && company.monthlyTokenQuota > 0) ? "quota" : (company.aiAgentApiKey ? "own_key" : "none")),
      quotaAiProvider: quotaModelInfo.provider,
      quotaAiModel: quotaModelInfo.model,
      totalMessages: logs.length,
      estimatedInputTokens: totalInputTokens,
      estimatedOutputTokens: totalOutputTokens,
      estimatedCostUsd: Math.round(estimatedCostUsd * 1000000) / 1000000,
      pricingPer1MTokens: modelPricing,
      byChannel: Object.entries(byChannelMap).map(([channel, d]) => ({ channel, ...d })),
      sentiments,
      intents: Object.entries(intents).map(([name, count]) => ({ name, count })).sort((a,b)=>b.count-a.count),
      periodLabel: `${now.toLocaleString("en", { month: "long" })} ${now.getFullYear()}`,
      businessType: (company as any).businessType || "general",
      hasCompany: true,
      isProfileComplete: Boolean(
        typeof company.name === "string" && company.name.trim().length >= 2 &&
        typeof company.generalInfo === "string" && company.generalInfo.trim().length >= 3
      ),
      hasResendKey: Boolean(
        typeof company.resendApiKey === "string" && company.resendApiKey.trim().length > 3
      ),
    });
  } catch (err) {
    logger.error({ err }, "Get client dashboard error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// GET /client/usage — displays quota usage only if admin has assigned a quota
router.get("/client/usage", async (req, res) => {
  try {
    const [company] = await db
      .select()
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    if (!company) {
      res.status(404).json({ error: "No company found" });
      return;
    }

    const quota = company.monthlyTokenQuota && company.monthlyTokenQuota > 0
      ? company.monthlyTokenQuota
      : null;

    const quotaModelInfo = await getQuotaAiModelInfo();
    const quotaAiProvider = quotaModelInfo.provider;
    const quotaAiModel = quotaModelInfo.model;

    const fromParam = req.query.from as string | undefined;
    const toParam   = req.query.to   as string | undefined;

    const fromDate = fromParam ? new Date(`${fromParam}T00:00:00.000Z`) : null;
    const toDate   = toParam   ? new Date(`${toParam}T23:59:59.999Z`)   : null;

    const whereClause = and(
      eq(chatLogsTable.companyId, company.id),
      fromDate ? gte(chatLogsTable.createdAt, fromDate) : undefined,
      toDate   ? lte(chatLogsTable.createdAt, toDate)   : undefined,
    );

    const logs = await db
      .select({
        customerMessage: chatLogsTable.customerMessage,
        botResponse: chatLogsTable.botResponse,
        channel: chatLogsTable.channel,
      })
      .from(chatLogsTable)
      .where(whereClause);

    const CHARS_PER_TOKEN = 4;

    type ChannelKey = "telegram" | "whatsapp" | "messenger" | "website";
    const byChannelMap: Record<string, { messages: number; inputTokens: number; outputTokens: number }> = {};

    let totalInputTokens = 0;
    let totalOutputTokens = 0;

    for (const log of logs) {
      const inputTokens = Math.ceil((log.customerMessage?.length ?? 0) / CHARS_PER_TOKEN);
      const outputTokens = Math.ceil((log.botResponse?.length ?? 0) / CHARS_PER_TOKEN);
      totalInputTokens += inputTokens;
      totalOutputTokens += outputTokens;

      const ch = log.channel as ChannelKey;
      if (!byChannelMap[ch]) byChannelMap[ch] = { messages: 0, inputTokens: 0, outputTokens: 0 };
      byChannelMap[ch].messages += 1;
      byChannelMap[ch].inputTokens += inputTokens;
      byChannelMap[ch].outputTokens += outputTokens;
    }

    // Calculate current monthly quota consumption (respecting resets)
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);

    const resetConfig = await db
      .select({ key: adminConfigTable.key, value: adminConfigTable.value })
      .from(adminConfigTable)
      .where(or(
        eq(adminConfigTable.key, `quota_reset_company_${company.id}`),
        eq(adminConfigTable.key, "quota_reset_all")
      ));

    let effectiveStart = monthStart;
    for (const r of resetConfig) {
      if (r.value) {
        const d = new Date(r.value);
        if (!isNaN(d.getTime()) && d > effectiveStart) {
          effectiveStart = d;
        }
      }
    }

    const currentPeriodLogs = await db
      .select({ customerMessage: chatLogsTable.customerMessage, botResponse: chatLogsTable.botResponse })
      .from(chatLogsTable)
      .where(and(
        eq(chatLogsTable.companyId, company.id),
        gte(chatLogsTable.createdAt, effectiveStart),
      ));

    let periodUsedTokens = 0;
    for (const log of currentPeriodLogs) {
      periodUsedTokens += Math.ceil((log.customerMessage?.length ?? 0) / CHARS_PER_TOKEN);
      periodUsedTokens += Math.ceil((log.botResponse?.length ?? 0) / CHARS_PER_TOKEN);
    }

    const percentUsed = quota ? Math.min(Math.round((periodUsedTokens / quota) * 100), 100) : 0;
    const warning = quota ? (periodUsedTokens >= quota ? "exceeded" : periodUsedTokens >= quota * 0.8 ? "near" : "ok") : "none";

    // Link automated threshold warnings directly into Client Notification Bell:
    if (quota && quota > 0 && company.clientId) {
      checkAndTriggerQuotaNotifications({
        company: { id: company.id, name: company.name, clientId: company.clientId },
        monthlyQuota: quota,
        usedTokens: periodUsedTokens,
        effectiveStart,
      }).catch((e) => logger.warn({ err: e }, "Failed to check quota notifications in /client/usage"));
    }

    res.json({
      hasQuota: Boolean(quota),
      monthlyTokenQuota: quota,
      quotaAiProvider,
      quotaAiModel,
      aiProvider: quotaAiProvider,
      aiModel: quotaAiModel,
      totalMessages: logs.length,
      estimatedInputTokens: totalInputTokens,
      estimatedOutputTokens: totalOutputTokens,
      estimatedCostUsd: 0,
      pricingPer1MTokens: { input: 0, output: 0 },
      byChannel: Object.entries(byChannelMap).map(([channel, data]) => ({
        channel,
        ...data,
      })),
      quota,
      usedTokens: periodUsedTokens,
      percentUsed,
      warning,
    });
  } catch (err) {
    logger.error({ err }, "Get client usage error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// GET /client/api-tokens — displays only Company's Own API Key Usage data without Quota data
router.get("/client/api-tokens", async (req, res) => {
  try {
    const [company] = await db
      .select()
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    if (!company) {
      res.status(404).json({ error: "No company found" });
      return;
    }

    const hasOwnApiKey = !!company.aiAgentApiKey;
    const fromParam = req.query.from as string | undefined;
    const toParam   = req.query.to   as string | undefined;

    const fromDate = fromParam ? new Date(`${fromParam}T00:00:00.000Z`) : null;
    const toDate   = toParam   ? new Date(`${toParam}T23:59:59.999Z`)   : null;

    const whereClause = and(
      eq(chatLogsTable.companyId, company.id),
      fromDate ? gte(chatLogsTable.createdAt, fromDate) : undefined,
      toDate   ? lte(chatLogsTable.createdAt, toDate)   : undefined,
    );

    const logs = await db
      .select({
        customerMessage: chatLogsTable.customerMessage,
        botResponse: chatLogsTable.botResponse,
        channel: chatLogsTable.channel,
      })
      .from(chatLogsTable)
      .where(whereClause);

    const CHARS_PER_TOKEN = 4;

    type ChannelKey = "telegram" | "whatsapp" | "messenger" | "website";
    const byChannelMap: Record<string, { messages: number; inputTokens: number; outputTokens: number }> = {};

    let totalInputTokens = 0;
    let totalOutputTokens = 0;

    for (const log of logs) {
      const inputTokens = Math.ceil((log.customerMessage?.length ?? 0) / CHARS_PER_TOKEN);
      const outputTokens = Math.ceil((log.botResponse?.length ?? 0) / CHARS_PER_TOKEN);
      totalInputTokens += inputTokens;
      totalOutputTokens += outputTokens;

      const ch = log.channel as ChannelKey;
      if (!byChannelMap[ch]) byChannelMap[ch] = { messages: 0, inputTokens: 0, outputTokens: 0 };
      byChannelMap[ch].messages += 1;
      byChannelMap[ch].inputTokens += inputTokens;
      byChannelMap[ch].outputTokens += outputTokens;
    }

    const modelKey = company.aiModel ?? "";
    const modelPricing = getModelPricing(modelKey);

    const estimatedCostUsd =
      (totalInputTokens / 1_000_000) * modelPricing.input +
      (totalOutputTokens / 1_000_000) * modelPricing.output;

    res.json({
      hasOwnApiKey,
      aiProvider: company.aiProvider,
      aiModel: company.aiModel,
      totalMessages: logs.length,
      estimatedInputTokens: totalInputTokens,
      estimatedOutputTokens: totalOutputTokens,
      totalTokens: totalInputTokens + totalOutputTokens,
      estimatedCostUsd: Math.round(estimatedCostUsd * 1000000) / 1000000,
      pricingPer1MTokens: modelPricing,
      byChannel: Object.entries(byChannelMap).map(([channel, data]) => {
        const cost =
          (data.inputTokens / 1_000_000) * modelPricing.input +
          (data.outputTokens / 1_000_000) * modelPricing.output;
        return {
          channel,
          ...data,
          costUsd: Math.round(cost * 1000000) / 1000000,
        };
      }),
    });
  } catch (err) {
    logger.error({ err }, "Get client api tokens usage error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// POST /client/tickets
router.post("/client/tickets", async (req, res) => {
  try {
    const { title, description } = req.body as { title?: string; description?: string };
    if (!title?.trim() || !description?.trim()) {
      res.status(400).json({ error: "Title and description are required" });
      return;
    }

    const [user] = await db
      .select({
        id: usersTable.id,
        name: usersTable.name,
        email: usersTable.email,
        notificationEmail: usersTable.notificationEmail,
      })
      .from(usersTable)
      .where(eq(usersTable.id, req.session.userId!));

    let [company] = await db
      .select({
        id: companiesTable.id,
        name: companiesTable.name,
        notificationEmail: companiesTable.notificationEmail,
        whatsappNumber: companiesTable.whatsappNumber,
        freeTrialClaimed: companiesTable.freeTrialClaimed,
        activationEnd: companiesTable.activationEnd,
        quotaEndDate: companiesTable.quotaEndDate,
        monthlyTokenQuota: companiesTable.monthlyTokenQuota,
      })
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    if (!company) {
      const [firstCompany] = await db
        .select({
          id: companiesTable.id,
          name: companiesTable.name,
          notificationEmail: companiesTable.notificationEmail,
          whatsappNumber: companiesTable.whatsappNumber,
          freeTrialClaimed: companiesTable.freeTrialClaimed,
          activationEnd: companiesTable.activationEnd,
          quotaEndDate: companiesTable.quotaEndDate,
          monthlyTokenQuota: companiesTable.monthlyTokenQuota,
        })
        .from(companiesTable)
        .limit(1);
      if (firstCompany) company = firstCompany;
    }

    const titleLower = (title || "").toLowerCase();
    const descLower = (description || "").toLowerCase();

    // Check if the TARGET requested plan is specifically the Free Trial (not upgrading/switching away from free trial)
    const targetPlanMatch = (description || "").match(/\[معرف الباقة:\s*([a-zA-Z0-9_-]+)\]/i);
    const targetPlanId = targetPlanMatch ? targetPlanMatch[1].trim().toLowerCase() : null;

    const isRequestingFreeTrial =
      targetPlanId === "free_trial" ||
      (!targetPlanId && (
        ((title || "").includes("الباقة التجريبية المجانية") || (title || "").includes("Free 7-Day Trial")) &&
        !(title || "").includes("تغيير") &&
        !(title || "").includes("ترقية") &&
        !(title || "").includes("إلى")
      ));

    if (isRequestingFreeTrial && hasEverClaimedTrialOrPlan(company)) {
      res.status(400).json({
        error: "لقد استفدت مسبقاً من الباقة التجريبية المجانية (7 أيام). هذه الباقة متاحة للعملاء الجدد فقط ولمرة واحدة. يمكنك اختيار إحدى باقاتنا المتاحة.",
      });
      return;
    }

    const [ticket] = await db
      .insert(ticketsTable)
      .values({ clientId: req.session.userId!, title: title.trim(), description: description.trim() })
      .returning();

    const isPlanSwitch =
      title.includes("طلب تغيير باقة") ||
      title.includes("طلب اشتراك") ||
      title.includes("طلب باقة") ||
      title.includes("باقة") ||
      titleLower.includes("plan") ||
      titleLower.includes("upgrade") ||
      titleLower.includes("switch") ||
      descLower.includes("باقة") ||
      descLower.includes("plan") ||
      descLower.includes("upgrade") ||
      descLower.includes("معرف الباقة");

    // If this is a plan switch / subscription request, automatically cancel and purge any preceding plan requests
    // and notifications from this client so that ONLY the latest request remains active and sent to the admin.
    if (isPlanSwitch) {
      // 1. Purge all prior plan notifications for this client so only the latest will exist
      const existingClientPlanNotifs = await db
        .select({ id: notificationsTable.id, title: notificationsTable.title, message: notificationsTable.message, type: notificationsTable.type })
        .from(notificationsTable)
        .where(eq(notificationsTable.userId, req.session.userId!));

      const oldPlanNotifIds = existingClientPlanNotifs
        .filter((n) => {
          const tL = (n.title || "").toLowerCase();
          const mL = (n.message || "").toLowerCase();
          return (
            n.type === "plan_request" ||
            n.type.includes("plan") ||
            tL.includes("باقة") ||
            tL.includes("plan") ||
            tL.includes("اشتراك") ||
            tL.includes("تغيير") ||
            tL.includes("ترقية") ||
            mL.includes("باقة") ||
            mL.includes("plan")
          );
        })
        .map((n) => n.id);

      if (oldPlanNotifIds.length > 0) {
        await db.delete(notificationsTable).where(inArray(notificationsTable.id, oldPlanNotifIds)).catch(() => {});
      }
    }

    // Instant notification for the client confirming receipt
    await db.insert(notificationsTable).values({
      userId: req.session.userId!,
      type: isPlanSwitch ? "plan_request" : "ticket",
      title: isPlanSwitch
        ? `📦 [تم استلام طلب باقتك #${ticket.id}] ${ticket.title}`
        : `📨 [تم استلام مشكلتك #${ticket.id}] ${ticket.title}`,
      message: isPlanSwitch
        ? `تم استلام طلب باقتك بنجاح. سيتم التواصل معك لتأكيد التفعيل وتحديث الكوتا.`
        : `تم إرسال تذكرة المشكلة بنجاح إلى فريق الدعم الفني وصندوق الوارد (Inbox).`,
      companyId: company?.id ?? null,
      isRead: false,
    }).catch(() => {});

    // Purge preceding plan switch tickets and their notifications upon new switch
    if (isPlanSwitch) {
      const allClientTickets = await db
        .select({ id: ticketsTable.id, title: ticketsTable.title, status: ticketsTable.status })
        .from(ticketsTable)
        .where(
          and(
            eq(ticketsTable.clientId, req.session.userId!),
            ne(ticketsTable.id, ticket.id)
          )
        );

      const priorPlanTickets = allClientTickets.filter((t) => {
        const titleStr = (t.title || "").toLowerCase();
        return (
          titleStr.includes("طلب تغيير باقة") ||
          titleStr.includes("طلب اشتراك") ||
          titleStr.includes("باقة") ||
          titleStr.includes("plan") ||
          titleStr.includes("upgrade")
        );
      });

      if (priorPlanTickets.length > 0) {
        const priorIds = priorPlanTickets.map((t) => t.id);

        // Delete superseded previous plan tickets completely from database
        await db
          .delete(ticketsTable)
          .where(inArray(ticketsTable.id, priorIds));

        // Delete previous mirrored chat logs
        for (const pId of priorIds) {
          await db
            .delete(chatLogsTable)
            .where(eq(chatLogsTable.sessionId, `ticket_${pId}`))
            .catch(() => {});
        }

        // Delete all notifications (for both client and admins) for previous superseded tickets
        for (const pId of priorIds) {
          await db
            .delete(notificationsTable)
            .where(
              sql`(${notificationsTable.title} LIKE '%#' || ${pId} || '%' OR ${notificationsTable.title} LIKE '%#' || ${pId} || ' %')`
            )
            .catch(() => {});
        }

        logger.info(
          { clientId: req.session.userId, deletedTicketIds: priorIds, newTicketId: ticket.id },
          "Purged preceding plan switch tickets and notifications upon new switch"
        );
      }
    }

    // Create notifications for all admins
    const admins = await db
      .select({ id: usersTable.id })
      .from(usersTable)
      .where(eq(usersTable.role, "admin"));
      
    if (admins.length > 0) {
      await db.insert(notificationsTable).values(
        admins.map(admin => ({
          userId: admin.id,
          type: isPlanSwitch ? "plan_request" : "ticket",
          title: isPlanSwitch
            ? `⚡ [طلب تغيير / ترقية باقة #${ticket.id}] ${company?.name || user?.name || "العميل"}`
            : `🔔 [مشكلة جديدة #${ticket.id}] ${ticket.title}`,
          message: isPlanSwitch
            ? `طلب العميل "${company?.name || user?.name || "العميل"}" الترقية/الاشتراك: ${ticket.title}.\n${ticket.description.slice(0, 160)}`
            : `أرسل العميل ${user?.name ?? "عميل"} بلاغاً عن مشكلة: "${ticket.description.slice(0, 100)}...". انقر للمراجعة في صندوق الوارد.`,
          companyId: company?.id ?? null,
          isRead: false,
        }))
      );
    }

    if (isPlanSwitch || titleLower.includes("شحن") || descLower.includes("شحن") || titleLower.includes("topup")) {
      sendPlanRequestAdminNotification({
        id: ticket.id,
        title: ticket.title,
        description: ticket.description,
        clientName: user?.name ?? "Unknown",
        clientEmail: user?.notificationEmail || user?.email || company?.notificationEmail || undefined,
        companyName: company?.name ?? undefined,
      }).catch(err => {
        logger.error({ err }, "Failed to send plan request notification email");
      });
    } else {
      sendNewTicketNotification({
        id: ticket.id,
        title: ticket.title,
        description: ticket.description,
        clientName: user?.name ?? "Unknown",
      }).catch(err => {
        logger.error({ err }, "Failed to send new ticket notification email");
      });
    }

    res.status(201).json({
      id: ticket.id,
      title: ticket.title,
      description: ticket.description,
      status: ticket.status,
      aiResponse: ticket.aiResponse,
      createdAt: ticket.createdAt.toISOString(),
    });
  } catch (err) {
    logger.error({ err }, "Create ticket error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// GET /client/tickets
router.get("/client/tickets", async (req, res) => {
  try {
    const isClient = req.session.role === "client";
    const userId = req.session.userId!;

    const tickets = isClient
      ? await db
          .select()
          .from(ticketsTable)
          .where(eq(ticketsTable.clientId, userId))
          .orderBy(sql`${ticketsTable.createdAt} DESC`)
      : await db
          .select()
          .from(ticketsTable)
          .orderBy(sql`${ticketsTable.createdAt} DESC`);

    // Ensure only the latest plan switch ticket is kept per client, auto-purge older superseded requests
    const clientPlanTickets = new Map<number, typeof tickets>();
    for (const t of tickets) {
      const titleStr = (t.title || "").toLowerCase();
      const isPlan =
        titleStr.includes("طلب تغيير باقة") ||
        titleStr.includes("طلب اشتراك") ||
        titleStr.includes("باقة") ||
        titleStr.includes("plan") ||
        titleStr.includes("upgrade") ||
        titleStr.includes("starter") ||
        titleStr.includes("professional") ||
        titleStr.includes("enterprise");

      if (isPlan) {
        const cId = t.clientId;
        if (!clientPlanTickets.has(cId)) {
          clientPlanTickets.set(cId, []);
        }
        clientPlanTickets.get(cId)!.push(t);
      }
    }

    const supersededIds: number[] = [];
    for (const [, pTickets] of clientPlanTickets.entries()) {
      if (pTickets.length > 1) {
        // Tickets are ordered by createdAt DESC; index 0 is newest active switch request
        for (let i = 1; i < pTickets.length; i++) {
          supersededIds.push(pTickets[i].id);
        }
      }
    }

    if (supersededIds.length > 0) {
      await db
        .delete(ticketsTable)
        .where(inArray(ticketsTable.id, supersededIds))
        .catch(() => {});

      for (const sId of supersededIds) {
        await db.delete(chatLogsTable).where(eq(chatLogsTable.sessionId, `ticket_${sId}`)).catch(() => {});
        await db.delete(notificationsTable).where(sql`(${notificationsTable.title} LIKE '%#' || ${sId} || '%')`).catch(() => {});
      }
    }

    const supersededSet = new Set(supersededIds);
    const validTickets = tickets.filter((t) => !supersededSet.has(t.id));

    res.json(
      validTickets.map((t) => ({
        id: t.id,
        title: t.title,
        description: t.description,
        status: t.status,
        aiResponse: t.aiResponse,
        adminNote: t.adminNote,
        createdAt: t.createdAt.toISOString(),
      }))
    );
  } catch (err) {
    logger.error({ err }, "List client tickets error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// PATCH /client/tickets/:id/cancel
router.patch(["/client/tickets/:id/cancel", "/tickets/:id/cancel"], async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (isNaN(id)) {
      res.status(400).json({ error: "Invalid ticket id" });
      return;
    }

    const userId = req.session.userId;
    if (!userId) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const [existingTicket] = await db
      .select()
      .from(ticketsTable)
      .where(eq(ticketsTable.id, id))
      .limit(1);

    if (!existingTicket) {
      res.status(404).json({ error: "Ticket not found" });
      return;
    }

    if (req.session.role !== "admin" && existingTicket.clientId !== userId) {
      res.status(403).json({ error: "Unauthorized to cancel this ticket" });
      return;
    }

    await db
      .update(ticketsTable)
      .set({
        status: "resolved",
        adminNote: "تم إلغاء هذا الطلب من قِبل العميل عبر صفحة الدعم والتذاكر (Cancelled by client)",
      })
      .where(req.session.role === "admin" ? eq(ticketsTable.id, id) : and(eq(ticketsTable.id, id), eq(ticketsTable.clientId, userId)));

    await db
      .update(chatLogsTable)
      .set({
        isHandoff: false,
        isRead: true,
        botResponse: "[تم إلغاء هذا الطلب من قِبل العميل عبر صفحة الدعم والتذاكر]",
      })
      .where(eq(chatLogsTable.sessionId, `ticket_${id}`))
      .catch(() => {});

    await db
      .update(notificationsTable)
      .set({ isRead: true })
      .where(sql`(${notificationsTable.title} LIKE '%#' || ${id} || '%' AND ${notificationsTable.isRead} = false)`)
      .catch(() => {});

    res.json({ ok: true, id, message: "Ticket cancelled successfully" });
  } catch (err: any) {
    logger.error({ err }, "Cancel client ticket error");
    res.status(500).json({ error: err?.message || "Internal server error" });
  }
});

// DELETE /client/tickets/:id
router.delete(["/client/tickets/:id", "/tickets/:id"], async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (isNaN(id)) {
      res.status(400).json({ error: "Invalid ticket id" });
      return;
    }

    const userId = req.session.userId;
    if (!userId) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const [existingTicket] = await db
      .select()
      .from(ticketsTable)
      .where(eq(ticketsTable.id, id))
      .limit(1);

    if (!existingTicket) {
      res.status(404).json({ error: "Ticket not found" });
      return;
    }

    // If not admin, strictly verify that the ticket belongs to this user
    if (req.session.role !== "admin" && existingTicket.clientId !== userId) {
      res.status(403).json({ error: "Unauthorized to delete this ticket" });
      return;
    }

    await db
      .delete(ticketsTable)
      .where(req.session.role === "admin" ? eq(ticketsTable.id, id) : and(eq(ticketsTable.id, id), eq(ticketsTable.clientId, userId)));

    // Also delete any mirrored chat log for this ticket
    await db
      .delete(chatLogsTable)
      .where(eq(chatLogsTable.sessionId, `ticket_${id}`))
      .catch(() => {});

    res.json({ ok: true, id, success: true });
  } catch (err: any) {
    logger.error({ err }, "Delete client ticket error");
    res.status(500).json({ error: err?.message || "Internal server error" });
  }
});

// GET /client/chat-log-retention
router.get("/client/chat-log-retention", async (req, res) => {
  try {
    const [company] = await db
      .select({ chatLogRetentionDays: companiesTable.chatLogRetentionDays })
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    const isCompanyOverride = company?.chatLogRetentionDays !== null && company?.chatLogRetentionDays !== undefined;
    let retentionDays = company?.chatLogRetentionDays ?? null;
    if (retentionDays === null) {
      const [adminRow] = await db
        .select()
        .from(adminConfigTable)
        .where(eq(adminConfigTable.key, "chat_log_retention_days"))
        .limit(1);
      retentionDays = adminRow?.value ? parseInt(adminRow.value, 10) : 7;
    }
    res.json({ retentionDays, isCompanyOverride });
  } catch (err) {
    logger.error({ err }, "Get client chat log retention error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// PUT /client/chat-log-retention ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â restricted to admin only
// PUT /client/chat-log-retention — allow client to configure their auto-delete retention policy
router.put("/client/chat-log-retention", async (req, res) => {
  try {
    if (req.session?.role !== "admin") {
      res.status(403).json({ error: "Access denied. Chat log retention policy is configured by administrators only." });
      return;
    }
    const { retentionDays } = req.body as { retentionDays?: number | null };
    const [company] = await db
      .select({ id: companiesTable.id })
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    if (!company) {
      res.status(404).json({ error: "Company not found" });
      return;
    }

    const days = retentionDays === null || retentionDays === undefined || retentionDays === 0 || Number(retentionDays) <= 0
      ? null
      : Math.min(Math.max(Number(retentionDays), 1), 365);

    await db
      .update(companiesTable)
      .set({ chatLogRetentionDays: days })
      .where(eq(companiesTable.id, company.id));

    res.json({ ok: true, retentionDays: days });
  } catch (err) {
    logger.error({ err }, "Update client retention policy error");
    res.status(500).json({ error: "Failed to update retention policy" });
  }
});

// PUT /client/settings
router.put("/client/settings", requireClient, async (req, res) => {
  try {
    const userId = req.session.userId;
    if (!userId) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    const parsed = UpdateClientSettingsBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid input" });
      return;
    }
    const { currentPassword, newPassword, newUsername, notificationEmail, resendApiKey } = parsed.data as any;

    const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId));
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    if (newPassword || (newUsername && newUsername !== user.username)) {
      if (!currentPassword) {
        res.status(400).json({ error: "Current password is required to change username or password" });
        return;
      }
      const valid = await bcrypt.compare(currentPassword, user.passwordHash);
      if (!valid) {
        res.status(400).json({ error: "Current password is incorrect" });
        return;
      }
    } else if (currentPassword) {
      const valid = await bcrypt.compare(currentPassword, user.passwordHash);
      if (!valid) {
        res.status(400).json({ error: "Current password is incorrect" });
        return;
      }
    }

    const updates: Record<string, unknown> = {};
    const changes: string[] = [];

    if (newUsername && newUsername !== user.username) {
      const [existing] = await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.username, newUsername)).limit(1);
      if (existing) {
        res.status(400).json({ error: "Username already taken" });
        return;
      }
      updates.username = newUsername;
      changes.push(`username changed from "${user.username}" to "${newUsername}"`);
    }

    if (newPassword) {
      updates.passwordHash = await bcrypt.hash(newPassword, 12);
      changes.push("password changed");
    }

    // Save notification email if provided
    if (notificationEmail !== undefined) {
      const trimmedEmail = notificationEmail === "" ? null : notificationEmail.trim();
      updates.notificationEmail = trimmedEmail;
      await db
        .update(companiesTable)
        .set({ notificationEmail: trimmedEmail })
        .where(eq(companiesTable.clientId, userId));

      if (trimmedEmail && trimmedEmail !== user.notificationEmail) {
        changes.push(`notification email set to "${trimmedEmail}"`);
        const [comp] = await db
          .select({ id: companiesTable.id, name: companiesTable.name })
          .from(companiesTable)
          .where(eq(companiesTable.clientId, userId))
          .limit(1);

        if (comp) {
          try {
            sendCompanyNotification(
              comp.id,
              "Email Notifications Enabled",
              buildNotificationHtml({
                companyName: comp.name,
                eventType: "Notifications Enabled",
                title: "Email Notifications Enabled",
                dateTime: new Date(),
                customerDetails: { "Notification Email": trimmedEmail },
                eventDetails: "Your email has been successfully linked to your Bot Manager account. You will now receive automatic notifications for conversations, leads, orders, and malfunctions here.",
              }),
              { eventType: "Email Notifications Enabled" }
            ).catch((e: any) => logger.error({ err: e }, "Failed to send confirmation email via Resend"));
          } catch (notifErr) {
            logger.error({ notifErr }, "Failed to dispatch confirmation email via Resend");
          }
        }
      }
    }

    // Save RESEND_API_KEY secret if provided
    if (resendApiKey !== undefined) {
      const trimmedKey = resendApiKey === "" ? null : resendApiKey.trim();
      const [comp] = await db
        .select({ id: companiesTable.id, resendApiKey: companiesTable.resendApiKey })
        .from(companiesTable)
        .where(eq(companiesTable.clientId, userId))
        .limit(1);

      const existingKey = user.resendApiKey || comp?.resendApiKey || null;
      const resolvedKey = preserveMaskedSecret(trimmedKey, existingKey);
      updates.resendApiKey = resolvedKey;
      changes.push(`Resend API key ${resolvedKey ? "updated" : "removed"}`);
      if (comp) {
        await db
          .update(companiesTable)
          .set({ resendApiKey: resolvedKey })
          .where(eq(companiesTable.id, comp.id));
      } else {
        await db
          .update(companiesTable)
          .set({ resendApiKey: resolvedKey })
          .where(eq(companiesTable.clientId, userId));
      }
    }

    if (Object.keys(updates).length > 0) {
      await db.update(usersTable).set(updates).where(eq(usersTable.id, userId));

      if (updates.passwordHash) {
        await revokeAllUserSessions(userId, req.sessionID);
      }

      // Notify all admin users about the change
      if (changes.length > 0) {
        try {
          const adminUsers = await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.role, "admin"));
          const changesSummary = changes.join(" and ");
          await Promise.all(
            adminUsers.map((admin) =>
              db.insert(notificationsTable).values({
                userId: admin.id,
                type: "client_credentials_changed",
                title: "Client Settings Updated",
                message: `Client "${user.name}" (${user.username}) has ${changesSummary}.`,
                isRead: false,
              })
            )
          );
        } catch (notifErr) {
          logger.warn({ notifErr }, "Failed to record admin notifications for client settings change");
        }
      }
    }

    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, "Update client settings error");
    const errorMessage = err instanceof Error ? err.message : "Internal server error";
    res.status(500).json({ error: errorMessage });
  }
});

// POST /client/verify-resend-key (Strictly verify against Resend API; reject on error/unverified)
router.post("/client/verify-resend-key", requireClient, sensitiveLimiter, async (req, res) => {
  try {
    const rawKey = typeof req.body?.resendApiKey === "string" ? req.body.resendApiKey.trim() : "";
    const notificationEmail = typeof req.body?.notificationEmail === "string" ? req.body.notificationEmail.trim() : null;

    if (!rawKey) {
      res.status(400).json({ ok: false, verified: false, error: "مفتاح Resend API مطلوب" });
      return;
    }

    // Resolve masked secret if client passed back masked dots
    const [user] = await db
      .select({ id: usersTable.id, resendApiKey: usersTable.resendApiKey })
      .from(usersTable)
      .where(eq(usersTable.id, req.session.userId!))
      .limit(1);

    const [comp] = await db
      .select({ id: companiesTable.id, resendApiKey: companiesTable.resendApiKey })
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    const existingKey = user?.resendApiKey || comp?.resendApiKey || null;
    const actualKey = preserveMaskedSecret(rawKey, existingKey);

    if (!actualKey || actualKey.includes("••••") || actualKey.includes("****")) {
      res.status(400).json({ ok: false, verified: false, error: "يرجى إدخال مفتاح Resend API الخاص بك" });
      return;
    }

    // J3 fix: Live-verify with Resend and fail closed if invalid or unreachable (never accept by format alone)
    const verification = await verifyResendApiKeyLive(actualKey);
    if (!verification.valid) {
      res.status(verification.statusCode || 400).json({
        ok: false,
        verified: false,
        error: verification.error || "تعذر التحقق من مفتاح Resend. لم يتم اعتماد المفتاح.",
      });
      return;
    }

    // Key is live-verified! Save directly in usersTable and companiesTable
    const userUpdates: Record<string, any> = { resendApiKey: actualKey };
    if (notificationEmail) userUpdates.notificationEmail = notificationEmail;
    await db.update(usersTable).set(userUpdates).where(eq(usersTable.id, req.session.userId!));

    const compUpdates: Record<string, any> = { resendApiKey: actualKey };
    if (notificationEmail) compUpdates.notificationEmail = notificationEmail;
    if (comp) {
      await db.update(companiesTable).set(compUpdates).where(eq(companiesTable.id, comp.id));
    } else {
      await db.update(companiesTable).set(compUpdates).where(eq(companiesTable.clientId, req.session.userId!));
    }

    logger.info({ userId: req.session.userId }, "Client Secret Resend API Key live-verified and saved successfully");

    res.json({
      ok: true,
      verified: true,
      message: "تم التحقق من مفتاح Resend وحفظه بنجاح!",
    });
  } catch (err: any) {
    logger.error({ err }, "Error verifying Resend API key");
    res.status(400).json({ ok: false, verified: false, error: "فشل التحقق من مفتاح Resend. يرجى المحاولة مجدداً." });
  }
});

// POST /client/send-test-notification
router.post("/client/send-test-notification", requireClient, sensitiveLimiter, async (req, res) => {
  try {
    const [user] = await db
      .select()
      .from(usersTable)
      .where(eq(usersTable.id, req.session.userId!))
      .limit(1);

    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    const [company] = await db
      .select()
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    // Validate that recipient belongs strictly to the client's own registered or configured emails to prevent open relay
    const allowedEmails = new Set(
      [user.email, user.notificationEmail, company?.notificationEmail]
        .filter((e): e is string => typeof e === "string" && e.trim().length > 0)
        .map((e) => e.trim().toLowerCase())
    );

    const requestedRecipient = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    let recipient: string | null = null;

    if (requestedRecipient) {
      if (!allowedEmails.has(requestedRecipient)) {
        res.status(400).json({
          error: "Test notification can only be sent to your account's registered or notification email address.",
        });
        return;
      }
      recipient = requestedRecipient;
    } else {
      recipient = user.notificationEmail?.trim() || company?.notificationEmail?.trim() || user.email?.trim() || null;
    }

    if (!recipient) {
      res.status(400).json({
        error: "No notification email provided. Please enter a Gmail address to test.",
      });
      return;
    }

    const customKey =
      typeof req.body?.resendApiKey === "string" && req.body.resendApiKey.trim() !== ""
        ? req.body.resendApiKey.trim()
        : user.resendApiKey?.trim() || company?.resendApiKey?.trim();

    const { apiKey, fromEmail } = await getResendConfig(customKey);
    const smtpCfg = await getEmailConfig();
    const smtpReady = isSmtpConfigured(smtpCfg);

    if (!apiKey && !smtpReady) {
      res.status(400).json({
        error: "No email provider configured. Please enter your Resend API Key (re_...) or configure Admin SMTP in Settings.",
      });
      return;
    }

    const companyName = company?.name || user.name || "My Company";
    const testHtml = buildNotificationHtml({
      companyName,
      eventType: "Test Email Notification",
      title: "Test Email Notification",
      dateTime: new Date(),
      customerDetails: {
        "Recipient Email": recipient,
        "Sender Address": fromEmail || smtpCfg.smtpUser,
        "Delivery Status": "Verified",
      },
      eventDetails:
        "Congratulations! Your notification settings are properly configured. Live alerts (such as new conversations, captured leads, customer handoffs, orders, and malfunctions) will now be delivered to this email address.",
    });

    let sentVia = "";
    let resendId: string | null = null;
    let deliveryError = "";

    // 1. Try Resend if key exists
    if (apiKey) {
      try {
        const resendRes = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            from: fromEmail,
            to: [recipient],
            subject: `[Test] Email Notification Verified - ${companyName}`,
            html: testHtml,
          }),
        });

        if (resendRes.ok) {
          const data = (await resendRes.json()) as { id?: string };
          resendId = data.id || null;
          sentVia = "resend";
          logger.info({ recipient, fromEmail, resendId: data.id }, "Test notification email sent successfully via Resend");
        } else {
          const errorText = await resendRes.text();
          deliveryError = errorText;
          logger.warn({ status: resendRes.status, errorText }, "Resend test email failed, attempting SMTP fallback");
        }
      } catch (rErr: any) {
        deliveryError = rErr?.message || "Resend error";
        logger.warn({ err: rErr }, "Resend exception during test, attempting SMTP fallback");
      }
    }

    // 2. Try SMTP Fallback
    if (!sentVia && smtpReady) {
      try {
        const transporter = buildTransporter(smtpCfg);
        await transporter.sendMail({
          from: `"Bot Manager" <${smtpCfg.smtpUser}>`,
          to: recipient,
          subject: `[Test] Email Notification Verified - ${companyName}`,
          html: testHtml,
        });
        sentVia = "smtp";
        logger.info({ recipient, via: "SMTP" }, "Test notification email sent successfully via SMTP");
      } catch (smtpErr: any) {
        deliveryError = smtpErr?.message || "SMTP error";
        logger.error({ err: smtpErr, recipient }, "SMTP test email failed");
      }
    }

    if (sentVia) {
      // Auto-save verified email and Resend API key so automatic notifications work immediately
      try {
        const userUpdates: Record<string, any> = { notificationEmail: recipient };
        if (customKey) userUpdates.resendApiKey = customKey;
        await db.update(usersTable).set(userUpdates).where(eq(usersTable.id, user.id));

        const compUpdates: Record<string, any> = { notificationEmail: recipient };
        if (customKey) compUpdates.resendApiKey = customKey;
        if (company) {
          await db.update(companiesTable).set(compUpdates).where(eq(companiesTable.id, company.id));
        } else {
          await db.update(companiesTable).set(compUpdates).where(eq(companiesTable.clientId, user.id));
        }
      } catch (saveErr) {
        logger.warn({ err: saveErr }, "Could not auto-save verified notification settings during test");
      }

      res.json({
        ok: true,
        verified: true,
        id: resendId || "smtp",
        recipient,
        from: fromEmail || smtpCfg.smtpUser,
        message: `Test email sent successfully to ${recipient}!`,
      });
    } else {
      let parsedMsg = deliveryError;
      try {
        const parsed = JSON.parse(deliveryError);
        if (parsed.message) parsedMsg = parsed.message;
      } catch {}

      res.status(400).json({
        error: parsedMsg || "Failed to deliver test email via Resend or SMTP.",
      });
    }
  } catch (err: any) {
    logger.error({ err }, "Error sending test notification email");
    res.status(500).json({ error: err?.message || "Internal server error" });
  }
});

// GET /client/notifications
router.get("/client/notifications", async (req, res) => {
  try {
    // Clean up any legacy per-message notifications so they don't linger in count or clutter the user's popover
    await db
      .delete(notificationsTable)
      .where(
        and(
          eq(notificationsTable.userId, req.session.userId!),
          eq(notificationsTable.type, "new_message")
        )
      )
      .catch((e) => logger.warn({ err: e }, "Failed to clean up legacy new_message notifications"));

    const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 100, 1), 500);
    const items = await db
      .select()
      .from(notificationsTable)
      .where(
        and(
          eq(notificationsTable.userId, req.session.userId!),
          ne(notificationsTable.type, "new_message")
        )
      )
      .orderBy(desc(notificationsTable.createdAt))
      .limit(limit);

    // If client performed multiple plan switches/updates, cancel and purge any older superseded switch
    // notifications so that ONLY the final (most recent) request notification remains visible to the client.
    // Also deduplicate identical notifications (same type and title within a 10-minute window) so
    // duplicate notifications are cleanly purged from the database and client view.
    let seenPlan = false;
    const supersededNotifIds: number[] = [];
    const duplicateNotifIds: number[] = [];
    const seenNotifMap = new Map<string, number>();
    const validItems: typeof items = [];

    for (const n of items) {
      const titleLower = (n.title || "").toLowerCase();
      const msgLower = (n.message || "").toLowerCase();
      const isPlan =
        n.type === "plan_request" ||
        n.type.includes("plan") ||
        titleLower.includes("طلب تغيير باقة") ||
        titleLower.includes("طلب اشتراك") ||
        titleLower.includes("طلب باقة") ||
        titleLower.includes("باقة") ||
        titleLower.includes("plan") ||
        titleLower.includes("upgrade") ||
        titleLower.includes("starter") ||
        titleLower.includes("enterprise") ||
        titleLower.includes("professional") ||
        msgLower.includes("باقة") ||
        msgLower.includes("plan");

      if (isPlan) {
        if (seenPlan) {
          supersededNotifIds.push(n.id);
          continue;
        }
        seenPlan = true;
      }

      // Check for identical duplicate notification (same type and title within 10 minutes)
      const notifKey = `${n.type}:::${n.title}`;
      const notifTime = new Date(n.createdAt).getTime();
      const lastSeenTime = seenNotifMap.get(notifKey);
      if (lastSeenTime !== undefined && Math.abs(lastSeenTime - notifTime) < 10 * 60 * 1000) {
        duplicateNotifIds.push(n.id);
        continue;
      }
      seenNotifMap.set(notifKey, notifTime);

      validItems.push(n);
    }

    const idsToPurge = [...supersededNotifIds, ...duplicateNotifIds];
    if (idsToPurge.length > 0) {
      await db.delete(notificationsTable).where(inArray(notificationsTable.id, idsToPurge)).catch(() => {});
      logger.info({ supersededNotifIds, duplicateNotifIds }, "Purged superseded and duplicate notifications for client view");
    }

    res.json(validItems.map((n) => ({
      id: n.id,
      type: n.type,
      title: n.title,
      message: n.message,
      companyId: n.companyId ?? null,
      isRead: n.isRead,
      createdAt: n.createdAt.toISOString(),
    })));
  } catch (err) {
    logger.error({ err }, "Get client notifications error");
    res.status(500).json({ error: "Internal server error" });
  }
});

async function testAiConnection(provider: string, model: string, apiKey: string): Promise<void> {
  const timeoutMs = 8000;
  if (provider === "google") {
    const { GoogleGenerativeAI } = await import("@google/generative-ai");
    const genAI = new GoogleGenerativeAI(apiKey);
    const effectiveModel = sanitizeGoogleModel(model);
    const genModel = genAI.getGenerativeModel({ model: effectiveModel });
    await genModel.generateContent({ contents: [{ role: "user", parts: [{ text: "hi" }] }] });
  } else if (provider === "anthropic") {
    const Anthropic = (await import("@anthropic-ai/sdk")).default;
    const client = new Anthropic({ apiKey, timeout: timeoutMs });
    const effectiveModel = sanitizeAnthropicModel(model);
    try {
      await client.messages.create({ model: effectiveModel, max_tokens: 10, messages: [{ role: "user", content: "hi" }] });
    } catch (err: any) {
      if (isAnthropicFreeModel(effectiveModel) && effectiveModel !== "claude-3-5-haiku-20241022") {
        await client.messages.create({ model: "claude-3-5-haiku-20241022", max_tokens: 10, messages: [{ role: "user", content: "hi" }] });
      } else {
        throw err;
      }
    }
  } else if (provider === "openrouter") {
    const OpenAI = (await import("openai")).default;
    const openai = new OpenAI({
      apiKey,
      baseURL: "https://openrouter.ai/api/v1",
      defaultHeaders: getOpenRouterHeaders(),
      timeout: timeoutMs,
    });
    const effectiveModel = sanitizeOpenRouterModel(model);
    try {
      await openai.chat.completions.create(
        buildOpenRouterChatParams(effectiveModel, [{ role: "user", content: "hi" }], { maxTokens: 16 })
      );
    } catch (err: any) {
      const errMsg = err?.message || "";
      const isUnavailable = err?.status === 404 || errMsg.includes("no longer available") || errMsg.includes("no provider serves this model");
      if (isOpenRouterFreeModel(effectiveModel) && effectiveModel !== "openrouter/free") {
        await openai.chat.completions.create(
          buildOpenRouterChatParams("openrouter/free", [{ role: "user", content: "hi" }], { maxTokens: 16 })
        );
      } else if (isUnavailable) {
        const fallbackModel = effectiveModel.includes("anthropic")
          ? "anthropic/claude-sonnet-4.5"
          : effectiveModel.includes("gemini")
          ? "google/gemini-2.5-pro"
          : effectiveModel.includes("deepseek")
          ? "deepseek/deepseek-chat"
          : effectiveModel.includes("openai")
          ? "openai/gpt-4o-mini"
          : "openrouter/free";
        try {
          await openai.chat.completions.create(
            buildOpenRouterChatParams(fallbackModel, [{ role: "user", content: "hi" }], { maxTokens: 16 })
          );
        } catch {
          throw err;
        }
      } else {
        throw err;
      }
    }
  } else {
    const OpenAI = (await import("openai")).default;
    const openai = new OpenAI({ apiKey, timeout: timeoutMs });
    await openai.chat.completions.create(
      buildOpenAiChatParams(model, [{ role: "user", content: "hi" }], { maxTokens: 1 })
    );
  }
}

// GET /client/company/ai-status
router.get("/client/company/ai-status", async (req, res) => {
  try {
    const [company] = await db
      .select()
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    if (!company) {
      res.status(404).json({ status: "no_company" });
      return;
    }

    // Determine target mode (from query param or DB)
    const rawMode = req.query.mode as string | undefined;
    const mode = (rawMode === "tokens" || rawMode === "quota")
      ? rawMode
      : ((company as any).aiExecutionMode === "tokens" ? "tokens" : "quota");

    if (mode === "tokens") {
      // ── API Tokens Mode (BYOK) ───────────────────────────────────
      const provider = company.aiProvider || "openai";
      const defaultModel =
        provider === "anthropic" ? "claude-3-5-haiku-20241022" :
        provider === "google" ? "gemini-2.0-flash" :
        provider === "openrouter" ? "openrouter/free" : "gpt-4o-mini";
      const rawModel = company.aiModel || defaultModel;
      const model = provider === "google"
        ? sanitizeGoogleModel(rawModel)
        : provider === "openrouter"
        ? sanitizeOpenRouterModel(rawModel)
        : provider === "openai"
        ? sanitizeOpenAiModel(rawModel)
        : provider === "anthropic"
        ? sanitizeAnthropicModel(rawModel)
        : rawModel;

      const apiKey = company.aiAgentApiKey?.trim();
      if (!apiKey) {
        res.json({
          status: "no_key",
          mode: "tokens",
          provider,
          model,
          isSupportAgent: false,
          detail: "لم يتم إدخال مفتاح API خاص بشركتك بعد. يرجى إدخال مفتاح الـ API في قسم إعدادات الذكاء الاصطناعي أدناه لتفعيل الردود.",
        });
        return;
      }

      try {
        await testAiConnection(provider, model, apiKey);
        res.json({
          status: "ok",
          mode: "tokens",
          provider,
          model,
          isSupportAgent: false,
        });
      } catch (aiErr: any) {
        const msg = aiErr instanceof Error ? aiErr.message : String(aiErr);
        const isQuota = msg.includes("429") || msg.toLowerCase().includes("quota") || msg.toLowerCase().includes("rate");
        const isAuth = msg.includes("401") || msg.includes("403") || msg.toLowerCase().includes("api key") || msg.toLowerCase().includes("auth") || msg.toLowerCase().includes("invalid");
        const isCredit = msg.includes("402") || msg.toLowerCase().includes("credit") || msg.toLowerCase().includes("balance") || msg.toLowerCase().includes("payment");
        res.json({
          status: isCredit ? "insufficient_credits" : isQuota ? "quota_exceeded" : isAuth ? "invalid_key" : "error",
          mode: "tokens",
          provider,
          model,
          isSupportAgent: false,
          detail: isCredit
            ? "رصيد حسابك في OpenRouter غير كافٍ لتشغيل هذا النموذج المدفوع. يرجى شحن رصيدك عبر openrouter.ai/credits أو اختيار نموذج مجاني."
            : msg.slice(0, 300),
        });
      }
      return;
    }

    // ── Platform Quota Mode ──────────────────────────────────────────
    const quotaModelInfo = await getQuotaAiModelInfo();
    const hasQuota = company.monthlyTokenQuota !== null && company.monthlyTokenQuota !== undefined && company.monthlyTokenQuota > 0;

    if (!hasQuota) {
      res.json({
        status: "no_quota",
        mode: "quota",
        provider: quotaModelInfo.provider,
        model: quotaModelInfo.model,
        isSupportAgent: true,
        detail: "لم يتم تخصيص حصة رموز (Token Quota) لهذه الشركة من قِبل المسؤول بعد. يرجى من المسؤول تحديد حصة في صفحة AI / Quota أو يمكنك التبديل إلى نمط رموز API الخاصة.",
      });
      return;
    }

    // Check if monthly quota exceeded
    try {
      await assertCompanyQuotaNotExceeded(company);
    } catch (quotaErr: any) {
      res.json({
        status: "quota_exceeded",
        mode: "quota",
        provider: quotaModelInfo.provider,
        model: quotaModelInfo.model,
        isSupportAgent: true,
        detail: quotaErr?.message || "تم استهلاك كامل حصة الرموز الشهرية المخصصة لشركتك.",
      });
      return;
    }

    // Get Platform Quota AI credentials
    const quotaAi = await getQuotaAiSettings();
    if (!quotaAi || !quotaAi.apiKey) {
      res.json({
        status: "no_platform_key",
        mode: "quota",
        provider: quotaModelInfo.provider,
        model: quotaModelInfo.model,
        isSupportAgent: true,
        detail: "لم يتم إعداد مفتاح وكيل حصص الشركات (Company Quota AI Agent) في صفحة AI / Quota في لوحة الإدارة.",
      });
      return;
    }

    // Ping the Quota AI model
    try {
      await testAiConnection(quotaAi.provider, quotaAi.model, quotaAi.apiKey);
      res.json({
        status: "ok",
        mode: "quota",
        provider: quotaAi.provider,
        model: quotaAi.model,
        isSupportAgent: true,
      });
    } catch (aiErr: any) {
      const msg = aiErr instanceof Error ? aiErr.message : String(aiErr);
      const isQuota = msg.includes("429") || msg.toLowerCase().includes("quota") || msg.toLowerCase().includes("rate");
      const isAuth = msg.includes("401") || msg.includes("403") || msg.toLowerCase().includes("api key") || msg.toLowerCase().includes("auth") || msg.toLowerCase().includes("invalid");
      const isCredit = msg.includes("402") || msg.toLowerCase().includes("credit") || msg.toLowerCase().includes("balance") || msg.toLowerCase().includes("payment");
      res.json({
        status: isCredit ? "insufficient_credits" : isQuota ? "quota_exceeded" : isAuth ? "invalid_key" : "error",
        mode: "quota",
        provider: quotaAi.provider,
        model: quotaAi.model,
        isSupportAgent: true,
        detail: isCredit
          ? "رصيد حساب OpenRouter للوكيل في المنصة غير كافٍ لتشغيل هذا النموذج. يرجى مراجعة إدارة المنصة لشحن الرصيد."
          : msg.slice(0, 300),
      });
    }
  } catch (err) {
    logger.error({ err }, "AI status check error");
    res.status(500).json({ status: "error", detail: "Internal server error" });
  }
});

// POST /client/company/test-ai
router.post("/client/company/test-ai", async (req, res) => {
  try {
    const [company] = await db
      .select()
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    if (!company) {
      res.status(404).json({ ok: false, error: "No company found" });
      return;
    }

    const { provider: bodyProvider, model: bodyModel, apiKey: bodyApiKey, mode: bodyMode } = req.body || {};
    const mode = (bodyMode === "quota" || bodyMode === "tokens")
      ? bodyMode
      : ((company as any).aiExecutionMode === "tokens" ? "tokens" : "quota");

    if (mode === "quota") {
      const quotaModelInfo = await getQuotaAiModelInfo();
      const quotaAi = await getQuotaAiSettings();
      if (!quotaAi || !quotaAi.apiKey) {
        res.status(400).json({ ok: false, error: "لم يقم مسؤول المنصة بتهيئة مفتاح وكيل حصص المنصة بعد." });
        return;
      }
      const t0 = Date.now();
      await testAiConnection(quotaModelInfo.provider, quotaModelInfo.model, quotaAi.apiKey);
      const latencyMs = Date.now() - t0;
      res.json({
        ok: true,
        mode: "quota",
        provider: quotaModelInfo.provider,
        model: quotaModelInfo.model,
        latencyMs,
        message: "تم فحص اتصال حصة المنصة بنجاح!"
      });
      return;
    }

    // Own API Key mode
    const provider = bodyProvider || company.aiProvider || "openai";
    const defaultModel =
      provider === "anthropic" ? "claude-3-5-haiku-20241022" :
      provider === "google" ? "gemini-2.0-flash" :
      provider === "openrouter" ? "openrouter/free" : "gpt-4o-mini";
    const rawModel = bodyModel || company.aiModel || defaultModel;
    const model = provider === "google"
      ? sanitizeGoogleModel(rawModel)
      : provider === "openrouter"
      ? sanitizeOpenRouterModel(rawModel)
      : provider === "openai"
      ? sanitizeOpenAiModel(rawModel)
      : provider === "anthropic"
      ? sanitizeAnthropicModel(rawModel)
      : rawModel;

    let apiKey = bodyApiKey?.trim();
    if (!apiKey || apiKey === maskApiKey(company.aiAgentApiKey || "")) {
      apiKey = company.aiAgentApiKey?.trim();
    }

    if (!apiKey) {
      res.status(400).json({ ok: false, error: "يرجى إدخال مفتاح API الخاص بالمزود أولاً." });
      return;
    }

    const t0 = Date.now();
    await testAiConnection(provider, model, apiKey);
    const latencyMs = Date.now() - t0;

    res.json({
      ok: true,
      mode: "tokens",
      provider,
      model,
      latencyMs,
      message: "تم التحقق من مفتاح الـ API والاتصال بنجاح!"
    });
  } catch (err: any) {
    const msg = err instanceof Error ? err.message : String(err);
    const isCredit = msg.includes("402") || msg.toLowerCase().includes("credit") || msg.toLowerCase().includes("balance") || msg.toLowerCase().includes("payment");
    res.status(400).json({
      ok: false,
      error: isCredit
        ? "رصيد حساب OpenRouter الخاص بك غير كافٍ لتشغيل هذا النموذج المدفوع. يرجى شحن رصيدك عبر openrouter.ai/credits أو اختيار نموذج مجاني."
        : msg.slice(0, 300)
    });
  }
});

router.patch("/client/notifications/mark-read", async (req, res) => {
  try {
    await db
      .update(notificationsTable)
      .set({ isRead: true })
      .where(and(eq(notificationsTable.userId, req.session.userId!), eq(notificationsTable.isRead, false)));
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, "Mark client notifications read error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// PATCH /client/notifications/:id/read
router.patch("/client/notifications/:id/read", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      res.status(400).json({ error: "Invalid ID" });
      return;
    }
    await db
      .update(notificationsTable)
      .set({ isRead: true })
      .where(and(eq(notificationsTable.id, id), eq(notificationsTable.userId, req.session.userId!)));
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, "Mark single client notification read error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// DELETE /client/notifications/:id
router.delete("/client/notifications/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      res.status(400).json({ error: "Invalid ID" });
      return;
    }
    await db
      .delete(notificationsTable)
      .where(and(eq(notificationsTable.id, id), eq(notificationsTable.userId, req.session.userId!)));
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, "Delete client notification error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// DELETE /client/notifications
router.delete("/client/notifications", async (req, res) => {
  try {
    await db
      .delete(notificationsTable)
      .where(eq(notificationsTable.userId, req.session.userId!));
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, "Clear client notifications error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// POST /client/chatbot-trial ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â try the client's chatbot using platform AI key
router.post("/client/chatbot-trial", async (req, res) => {
  try {
    const messages: { role: string; content: string }[] = req.body?.messages ?? [];
    if (!Array.isArray(messages) || messages.length === 0) {
      res.status(400).json({ error: "messages array is required" });
      return;
    }
    const latestUserMessage =
      [...messages]
        .reverse()
        .find((message) => message.role === "user" && typeof message.content === "string")
        ?.content
        ?.trim() ?? "";
    if (!latestUserMessage) {
      res.status(400).json({ error: "messages must include a user message" });
      return;
    }

    // Load the client's company config
    const [company] = await db
      .select({
        name: companiesTable.name,
        generalInfo: companiesTable.generalInfo,
        systemPrompt: companiesTable.systemPrompt,
          securityPrompt: companiesTable.securityPrompt,
        isActive: companiesTable.isActive,
      })
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    if (!company) {
      res.status(404).json({ error: "No company found" });
      return;
    }

    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      res.status(503).json({ error: "Platform AI not configured" });
      return;
    }

    // Build system prompt from company config
    const parts: string[] = [];
    if (company.systemPrompt?.trim()) {
      parts.push(company.systemPrompt.trim());
    } else {
      parts.push(`You are a helpful assistant for ${company.name}.`);
    }
    if (company.generalInfo?.trim()) {
      parts.push(`\n\nCompany info:\n${company.generalInfo.trim()}`);
    }
    parts.push("\n\nNote: This is a preview/trial session.");
    parts.push(`\n\n${ANTI_HALLUCINATION_INSTRUCTION}`);
    parts.push(`\n\n${CONVERSATIONAL_MEMORY_INSTRUCTION}`);
    parts.push(`\n\n${getLanguageInstruction(latestUserMessage)}`);
    const systemContent = parts.join("");

    const { default: OpenAI } = await import("openai");
    const openai = new OpenAI({ apiKey });

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");

    const stream = await openai.chat.completions.create(
      buildOpenAiChatParams("gpt-4o-mini", [
        { role: "system", content: systemContent },
        ...messages.map((m) => ({
          role: m.role as "user" | "assistant",
          content: m.content,
        })),
      ], { maxTokens: 1024, stream: true })
    );

    let fullResponse = "";
    for await (const chunk of stream) {
      const content = chunk.choices[0]?.delta?.content;
      if (content) fullResponse += content;
    }

    res.write(`data: ${JSON.stringify({ content: enforceResponseLanguage(fullResponse, latestUserMessage) })}\n\n`);
    res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
    res.end();
  } catch (err) {
    logger.error({ err }, "chatbot trial error");
    try {
      res.write(`data: ${JSON.stringify({ error: "AI error, please try again" })}\n\n`);
      res.end();
    } catch {
      res.status(500).json({ error: "Internal server error" });
    }
  }
});

// ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ Universal multi-provider streaming chat ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬
// POST /client/multi-ai/chat ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â uses admin-saved test keys per provider
router.post("/client/multi-ai/chat", async (req, res) => {
  try {
    const { provider, model, messages: chatMessages } = req.body as {
      provider: string;
      model: string;
      messages: Array<{ role: string; content: string }>;
    };

    if (!provider || !model || !Array.isArray(chatMessages) || chatMessages.length === 0) {
      res.status(400).json({ error: "provider, model, and messages are required" });
      return;
    }

    // Validate provider + model against the hourly-refreshed provider catalog.
    // This keeps newly released models usable without a code change.
    const modelCatalog = await getAiModelCatalog();
    const allowedModels = modelCatalog.providers[provider as keyof typeof modelCatalog.providers]
      ? new Set(modelCatalog.providers[provider as keyof typeof modelCatalog.providers].map((item) => item.id))
      : undefined;
    if (!allowedModels) {
      res.status(400).json({ error: `Unknown provider: ${provider}` });
      return;
    }
    if (!allowedModels.has(model)) {
      res.status(400).json({ error: `Model '${model}' is not allowed for provider '${provider}'` });
      return;
    }

    // Look up admin-saved test key for this provider
    const entry = await getAdminConfigEntry(`ai_test_key_${provider}`);
    const apiKey = entry.value ?? "";

    if (!apiKey) {
      res.status(400).json({
        error: `No API key configured for ${provider}. Ask your admin to add it in Settings ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ AI Tester.`,
      });
      return;
    }

    const SYSTEM = "You are a helpful AI assistant. Answer clearly and concisely.";
    const formatted = chatMessages.map((m) => ({
      role: m.role as "user" | "assistant",
      content: m.content,
    }));

    // SSE
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");

    if (provider === "anthropic") {
      const Anthropic = (await import("@anthropic-ai/sdk")).default;
      const client = new Anthropic({ apiKey });
      const effectiveModel = sanitizeAnthropicModel(model);
      const anthropicMessages = formatAnthropicMessages(formatted);
      try {
        const stream = client.messages.stream({
          model: effectiveModel, max_tokens: 2048, system: SYSTEM,
          messages: anthropicMessages,
        });
        for await (const event of stream) {
          if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
            res.write(`data: ${JSON.stringify({ content: event.delta.text })}\n\n`);
          }
        }
      } catch (anthropicErr: any) {
        const fallbackStreamModel = isAnthropicFreeModel(effectiveModel)
          ? (effectiveModel !== "claude-3-5-haiku-20241022" ? "claude-3-5-haiku-20241022" : null)
          : (effectiveModel !== "claude-3-5-sonnet-20241022" ? "claude-3-5-sonnet-20241022" : "claude-3-5-haiku-20241022");

        if (fallbackStreamModel) {
          const fallbackStream = client.messages.stream({
            model: fallbackStreamModel, max_tokens: 2048, system: SYSTEM,
            messages: anthropicMessages,
          });
          for await (const event of fallbackStream) {
            if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
              res.write(`data: ${JSON.stringify({ content: event.delta.text })}\n\n`);
            }
          }
        } else {
          throw anthropicErr;
        }
      }
    } else if (provider === "google") {
      const { GoogleGenerativeAI } = await import("@google/generative-ai");
      const genAI    = new GoogleGenerativeAI(apiKey);
      const effectiveModel = sanitizeGoogleModel(model);
      const genModel = genAI.getGenerativeModel({ model: effectiveModel, systemInstruction: SYSTEM });
      const lastMsg = formatted[formatted.length - 1].content;
      const history = formatGeminiHistory(formatted.slice(0, -1));
      const chat    = genModel.startChat({ history });
      const result  = await chat.sendMessageStream(lastMsg);
      for await (const chunk of result.stream) {
        const text = chunk.text();
        if (text) res.write(`data: ${JSON.stringify({ content: text })}\n\n`);
      }
    } else if (provider === "openrouter") {
      const OpenAI   = (await import("openai")).default;
      const openai   = new OpenAI({
        apiKey,
        baseURL: "https://openrouter.ai/api/v1",
        defaultHeaders: getOpenRouterHeaders(),
      });
      const effectiveModel = sanitizeOpenRouterModel(model);
      let stream;
      try {
        const chatParams = buildOpenRouterChatParams(
          effectiveModel,
          [{ role: "system", content: SYSTEM }, ...formatted],
          { maxTokens: 2048, stream: true }
        );
        stream = await openai.chat.completions.create(chatParams);
      } catch (openRouterErr: any) {
        if (isOpenRouterFreeModel(effectiveModel) && effectiveModel !== "openrouter/free") {
          const fallbackParams = buildOpenRouterChatParams(
            "openrouter/free",
            [{ role: "system", content: SYSTEM }, ...formatted],
            { maxTokens: 2048, stream: true }
          );
          stream = await openai.chat.completions.create(fallbackParams);
        } else {
          throw openRouterErr;
        }
      }
      for await (const chunk of stream) {
        const text = chunk.choices[0]?.delta?.content;
        if (text) res.write(`data: ${JSON.stringify({ content: text })}\n\n`);
      }
    } else {
      // openai
      const OpenAI = (await import("openai")).default;
      const openai = new OpenAI({ apiKey });
      const stream = await openai.chat.completions.create(
        buildOpenAiChatParams(model, [{ role: "system", content: SYSTEM }, ...formatted], {
          maxTokens: 2048,
          stream: true,
        })
      );
      for await (const chunk of stream) {
        const text = chunk.choices[0]?.delta?.content;
        if (text) res.write(`data: ${JSON.stringify({ content: text })}\n\n`);
      }
    }

    res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
    res.end();
  } catch (err: any) {
    logger.error({ err }, "multi-AI chat error");
    try {
      res.write(`data: ${JSON.stringify({ error: err?.message ?? "AI error, please try again" })}\n\n`);
      res.end();
    } catch {
      res.status(500).json({ error: "Internal server error" });
    }
  }
});

// POST /client/test-messenger ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â verify the company's Messenger Page Access Token via Meta Graph API
router.post("/client/test-messenger", async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: "Client access required" });
  try {
    const [company] = await db.select().from(companiesTable).where(eq(companiesTable.clientId, req.session.userId!));
    if (!company?.messengerApiKey) return res.status(400).json({ ok: false, error: "No Messenger Page Access Token saved." });

    const url = `https://graph.facebook.com/me?access_token=${encodeURIComponent(company.messengerApiKey)}&fields=id,name`;
    const metaRes = await fetch(url);
    const data = await metaRes.json() as { id?: string; name?: string; error?: MetaGraphError };

    if (data.error) {
      const metaError = getMessengerMetaError(data.error);
      return res.json({
        ok: false,
        code: metaError.code,
        requiresPageAccess: metaError.requiresPageAccess,
        error: metaError.message,
      });
    }
    return res.json({ ok: true, name: data.name ?? null, id: data.id ?? null });
  } catch (err) {
    logger.error({ err }, "Test messenger connection error");
    return res.status(500).json({ ok: false, error: "Internal server error" });
  }
});

// POST /client/test-whatsapp ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â verify the company's WhatsApp API Token via Meta Graph API
router.post("/client/test-whatsapp", async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: "Client access required" });
  try {
    const [company] = await db.select().from(companiesTable).where(eq(companiesTable.clientId, req.session.userId));
    if (!company?.whatsappApiToken || !company?.whatsappPhoneNumberId)
      return res.status(400).json({ ok: false, error: "No WhatsApp credentials saved." });

    const url = `https://graph.facebook.com/v18.0/${encodeURIComponent(company.whatsappPhoneNumberId)}?access_token=${encodeURIComponent(company.whatsappApiToken)}&fields=id,display_phone_number,verified_name`;
    const metaRes = await fetch(url);
    const data = await metaRes.json() as any;

    if (data.error) return res.json({ ok: false, error: data.error.message ?? "Invalid credentials." });
    return res.json({ ok: true, phone: data.display_phone_number ?? null, name: data.verified_name ?? null, id: data.id ?? null });
  } catch (err) {
    logger.error({ err }, "Test whatsapp connection error");
    return res.status(500).json({ ok: false, error: "Internal server error" });
  }
});

// GET /client/platform-webhooks ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â return platform-level webhook URLs + verify tokens
router.get("/client/platform-webhooks", async (req, res) => {
  try {
    const cfgMap = await getAdminConfigMap(["whatsapp_verify_token", "messenger_verify_token"]);
    const baseUrl = getAppBaseUrl(req);

    res.json({
      messenger: {
        webhookUrl: `${baseUrl}/api/messenger/webhook`,
        verifyToken: cfgMap.get("messenger_verify_token") || null,
      },
      whatsapp: {
        webhookUrl: `${baseUrl}/api/whatsapp/webhook`,
        verifyToken: cfgMap.get("whatsapp_verify_token") || null,
      },
    });
  } catch (err) {
    logger.error({ err }, "Get platform webhooks error");
    res.status(500).json({ error: "Internal server error" });
  }
});


// â”€â”€ Malfunctions â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// ── Malfunctions ───────────────────────────────────────────────────────────
router.get("/client/malfunctions", async (req, res) => {
  try {
    if (!(req.session as any).companyId) {
      res.json([]);
      return;
    }
    const list = await db.select().from(malfunctionsTable)
      .where(and(
        eq(malfunctionsTable.isActive, true),
        eq(malfunctionsTable.companyId, (req.session as any).companyId)
      ))
      .orderBy(desc(malfunctionsTable.createdAt));
    res.json(list);
  } catch (err) {
    logger.error({ err }, "Failed to fetch active malfunctions for client");
    res.status(500).json({ error: "Internal Server Error" });
  }
});

router.post("/client/malfunctions", async (req, res) => {
  try {
    let companyId = (req.session as any).companyId;
    if (!companyId && req.session.userId) {
      const [comp] = await db.select({ id: companiesTable.id }).from(companiesTable).where(eq(companiesTable.clientId, req.session.userId)).limit(1);
      if (comp) companyId = comp.id;
    }
    if (!companyId) {
      res.status(400).json({ error: "Company required to report malfunction" });
      return;
    }
    const { title, description } = req.body as { title?: string; description?: string };
    if (!title || !description) {
      res.status(400).json({ error: "Missing title or description" });
      return;
    }
    const [company] = await db.select({ name: companiesTable.name }).from(companiesTable).where(eq(companiesTable.id, companyId)).limit(1);

    const result = await db.insert(malfunctionsTable).values({
      companyId,
      title,
      description,
      source: "client",
      isActive: true,
    }).returning();

    // Notify admin bell icon and admin recipient email
    sendMalfunctionNotification({
      id: result[0].id,
      title,
      description,
      source: "client",
      companyId,
      companyName: company?.name,
    }).catch((err) => logger.error({ err }, "Failed to send malfunction notification"));

    res.json(result[0]);
  } catch (err) {
    logger.error({ err }, "Failed to report malfunction from client");
    res.status(500).json({ error: "Internal Server Error" });
  }
});



router.post("/client/chat/reply", async (req, res) => {
  try {
    const { sessionId, message, resolveHandoff } = req.body;
    if (!sessionId || message === undefined) {
      res.status(400).json({ error: "Missing sessionId or message" });
      return;
    }

    const [myCompany] = await db
      .select()
      .from(companiesTable)
      .where(eq(companiesTable.clientId, req.session.userId!))
      .limit(1);

    if (!myCompany) {
      res.status(404).json({ error: "Company not found" });
      return;
    }

    
    if (sessionId.startsWith("ticket_")) {
      const ticketId = parseInt(sessionId.replace("ticket_", ""), 10);
      if (resolveHandoff) {
        if (!isNaN(ticketId)) {
          await db
            .update(ticketsTable)
            .set({ status: "resolved", updatedAt: new Date() })
            .where(eq(ticketsTable.id, ticketId));
        }

        await db
          .update(chatLogsTable)
          .set({ isHandoff: false, isRead: true })
          .where(eq(chatLogsTable.sessionId, sessionId));

        await db.insert(chatLogsTable).values({
          companyId: myCompany.id,
          channel: "website" as any,
          sessionId,
          customerMessage: "",
          botResponse: "[HANDOFF_RESOLVED] تم حل المشكلة وإغلاق التذكرة",
          isHandoff: false,
          isRead: true,
        });

        res.json({ success: true, ok: true });
        return;
      }

      if (message) {
        await db.insert(chatLogsTable).values({
          companyId: myCompany.id,
          channel: "website" as any,
          sessionId,
          customerMessage: "",
          botResponse: "[Human] " + message,
          isHandoff: true,
          isRead: false,
        });

        // Notify admins about the new message on the ticket
        const admins = await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.role, "admin"));
        if (admins.length > 0) {
          await db.insert(notificationsTable).values(
            admins.map((a) => ({
              userId: a.id,
              type: "ticket",
              title: `💬 [رد جديد على تذكرة مشكلة #${ticketId}]`,
              message: `أضاف العميل رداً جديداً في صندوق الوارد: "${message.slice(0, 100)}..."`,
              companyId: myCompany.id,
              isRead: false,
            }))
          ).catch(() => {});
        }

        res.json({ success: true, ok: true });
        return;
      }

      res.json({ success: true, ok: true });
      return;
    }

    const [log] = await db
      .select()
      .from(chatLogsTable)
      .where(eq(chatLogsTable.sessionId, sessionId))
      .limit(1);

    if (!log) {
      res.status(404).json({ error: "Session not found in logs" });
      return;
    }
    const channel = log.channel;


    if (!resolveHandoff && message) {
        if (channel === "whatsapp") {
          const recipientPhone = sessionId.replace("wa_", "");
          if (myCompany.whatsappPhoneNumberId && myCompany.whatsappApiToken) {
            await sendWhatsAppMessage(myCompany.whatsappPhoneNumberId, myCompany.whatsappApiToken, recipientPhone, message);
          }
        } else if (channel === "telegram") {
          const chatId = parseInt(sessionId.replace("tg_", ""), 10);
          if (myCompany.telegramBotApiKey) {
            await sendTelegramMessage(myCompany.telegramBotApiKey, chatId, message);
          }
        } else if (channel === "messenger") {
          const senderId = sessionId.replace("fb_", "");
          if (myCompany.messengerApiKey) {
            await sendMessengerMessage(myCompany.messengerApiKey, senderId, message);
          }
        }
    }

    if (!resolveHandoff && message) {
        await db.insert(chatLogsTable).values({
          companyId: myCompany.id,
          channel: channel as any,
          sessionId,
          customerMessage: "",
          botResponse: "[Human] " + message,
          isHandoff: true,
          });
    }

    if (resolveHandoff) {
      await db.insert(chatLogsTable).values({
        companyId: myCompany.id,
        channel: channel as any,
        sessionId,
        customerMessage: "",
        botResponse: "[HANDOFF_RESOLVED]",
        isHandoff: false,
        });
    }

    res.json({ success: true, ok: true });
  } catch (err) {
    logger.error({ err }, "Reply error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/client/leads", async (req, res) => {
  if (!req.session.userId) {
    res.status(401).json({ error: "Client access required" });
    return;
  }
  try {
    const [company] = await db.select().from(companiesTable).where(eq(companiesTable.clientId, req.session.userId));
    if (!company) {
      res.status(404).json({ error: "Company not found" });
      return;
    }

    const leads = await db.select().from(leadsTable).where(eq(leadsTable.companyId, company.id)).orderBy(sql`created_at DESC`);
    res.json(leads);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.delete("/client/leads/:id", async (req, res) => {
  if (!req.session.userId) {
    res.status(401).json({ error: "Client access required" });
    return;
  }
  try {
    const [company] = await db.select().from(companiesTable).where(eq(companiesTable.clientId, req.session.userId));
    if (!company) {
      res.status(404).json({ error: "Company not found" });
      return;
    }
    const leadId = parseInt(req.params.id);
    if (isNaN(leadId)) {
      res.status(400).json({ error: "Invalid lead ID" });
      return;
    }
    const [lead] = await db.select().from(leadsTable).where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, company.id)));
    if (!lead) {
      res.status(404).json({ error: "Lead not found" });
      return;
    }
    await db.delete(leadsTable).where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, company.id)));
    res.json({ success: true });
  } catch (err: any) {
    logger.error("Error deleting lead:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/client/leads", async (req, res) => {
  if (!req.session.userId) {
    res.status(401).json({ error: "Client access required" });
    return;
  }
  try {
    const [company] = await db.select().from(companiesTable).where(eq(companiesTable.clientId, req.session.userId));
    if (!company) {
      res.status(404).json({ error: "Company not found" });
      return;
    }
    const { name, phone, email, interest, appointmentDate, doctor, bookingType, status, notes, channel } = req.body;
    const [created] = await db.insert(leadsTable).values({
      companyId: company.id,
      sessionId: `manual_${Date.now()}`,
      channel: channel || "manual",
      name: name || null,
      phone: phone || null,
      email: email || null,
      interest: interest || null,
      appointmentDate: appointmentDate || null,
      doctor: doctor || null,
      status: status || "pending",
      bookingType: bookingType || "new_checkup",
      notes: notes || null,
    }).returning();
    res.status(201).json(created);
  } catch (err: any) {
    logger.error("Error creating lead:", err);
    res.status(500).json({ error: err.message });
  }
});

router.patch("/client/leads/:id", async (req, res) => {
  if (!req.session.userId) {
    res.status(401).json({ error: "Client access required" });
    return;
  }
  try {
    const [company] = await db.select().from(companiesTable).where(eq(companiesTable.clientId, req.session.userId));
    if (!company) {
      res.status(404).json({ error: "Company not found" });
      return;
    }
    const leadId = parseInt(req.params.id);
    if (isNaN(leadId)) {
      res.status(400).json({ error: "Invalid lead ID" });
      return;
    }
    const [lead] = await db.select().from(leadsTable).where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, company.id)));
    if (!lead) {
      res.status(404).json({ error: "Lead not found" });
      return;
    }
    const { status, appointmentDate, doctor, bookingType, notes, name, phone, email, interest } = req.body;
    const updates: Record<string, any> = {};
    if (status !== undefined) updates.status = status;
    if (appointmentDate !== undefined) updates.appointmentDate = appointmentDate;
    if (doctor !== undefined) updates.doctor = doctor;
    if (bookingType !== undefined) updates.bookingType = bookingType;
    if (notes !== undefined) updates.notes = notes;
    if (name !== undefined) updates.name = name;
    if (phone !== undefined) updates.phone = phone;
    if (email !== undefined) updates.email = email;
    if (interest !== undefined) updates.interest = interest;

    const [updated] = await db.update(leadsTable).set(updates).where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, company.id))).returning();
    res.json(updated);
  } catch (err: any) {
    logger.error("Error updating lead:", err);
    res.status(500).json({ error: err.message });
  }
});


  // GET /client/canned-responses
  router.get("/client/canned-responses", async (req, res) => {
    try {
      const [company] = await db.select().from(companiesTable).where(eq(companiesTable.clientId, req.session.userId!)).limit(1);
      if (!company) { res.status(404).json({ error: "No company found" }); return; }
      const responses = await db.select().from(cannedResponsesTable).where(eq(cannedResponsesTable.companyId, company.id));
      res.json(responses);
    } catch (err) {
      logger.error({ err }, "Get canned responses error");
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // POST /client/canned-responses
  router.post("/client/canned-responses", async (req, res) => {
    try {
      const { title, content } = req.body;
      const [company] = await db.select().from(companiesTable).where(eq(companiesTable.clientId, req.session.userId!)).limit(1);
      if (!company) { res.status(404).json({ error: "No company found" }); return; }
      const [newResponse] = await db.insert(cannedResponsesTable).values({ companyId: company.id, title, content }).returning();
      res.json(newResponse);
    } catch (err) {
      logger.error({ err }, "Post canned responses error");
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // DELETE /client/canned-responses/:id
  router.delete("/client/canned-responses/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const [company] = await db.select().from(companiesTable).where(eq(companiesTable.clientId, req.session.userId!)).limit(1);
      if (!company) { res.status(404).json({ error: "No company found" }); return; }
      await db.delete(cannedResponsesTable).where(and(eq(cannedResponsesTable.id, parseInt(id)), eq(cannedResponsesTable.companyId, company.id)));
      res.json({ success: true });
    } catch (err) {
      logger.error({ err }, "Delete canned responses error");
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // GET /client/packages/catalog, /packages/catalog, /packages
  router.get(["/client/packages/catalog", "/packages/catalog", "/packages"], async (req, res) => {
    try {
      const [row] = await db
        .select()
        .from(adminConfigTable)
        .where(eq(adminConfigTable.key, "packages_catalog"));

      if (!row || !row.value) {
        res.json(DEFAULT_PACKAGES_CATALOG);
        return;
      }

      try {
        const parsed = JSON.parse(row.value);
        const activePackages = (Array.isArray(parsed.packages) ? parsed.packages : DEFAULT_PACKAGES_CATALOG.packages)
          .filter((p: any) => p.isActive !== false)
          .sort((a: any, b: any) => (a.sortOrder || 0) - (b.sortOrder || 0));

        const activeTopups = (Array.isArray(parsed.topupPacks) ? parsed.topupPacks : DEFAULT_PACKAGES_CATALOG.topupPacks)
          .filter((tp: any) => tp.isActive !== false)
          .map((tp: any) => ({
            ...tp,
            formatted:
              tp.formatted === "+1000K" ||
              tp.formatted === "1000K" ||
              tp.formatted?.toLowerCase() === "+1000k" ||
              tp.formatted?.toLowerCase() === "1000k" ||
              Number(tp.tokens) === 1_000_000
                ? "1m"
                : tp.formatted,
          }));

        res.json({
          packages: activePackages,
          topupPacks: activeTopups,
          updatedAt: row.updatedAt?.toISOString() || new Date().toISOString(),
        });
      } catch {
        res.json(DEFAULT_PACKAGES_CATALOG);
      }
    } catch (err) {
      logger.error({ err }, "Get client packages catalog error");
      res.status(500).json({ error: "Failed to load packages" });
    }
  });

// GET /client/knowledge-gaps — CSAT summary + top unanswered/handoff/negative-feedback questions
router.get("/client/knowledge-gaps", requireClient, async (req, res) => {
  try {
    const [company] = await db.select().from(companiesTable).where(eq(companiesTable.clientId, req.session.userId!)).limit(1);
    if (!company) {
      res.status(404).json({ error: "Company not found" });
      return;
    }

    const logs = await db
      .select({
        id: chatLogsTable.id,
        channel: chatLogsTable.channel,
        customerMessage: chatLogsTable.customerMessage,
        botResponse: chatLogsTable.botResponse,
        isHandoff: chatLogsTable.isHandoff,
        feedback: chatLogsTable.feedback,
        createdAt: chatLogsTable.createdAt,
      })
      .from(chatLogsTable)
      .where(eq(chatLogsTable.companyId, company.id))
      .orderBy(desc(chatLogsTable.createdAt))
      .limit(500);

    let positiveCount = 0;
    let negativeCount = 0;
    let handoffCount = 0;

    const gapGroups = new Map<
      string,
      {
        id: number;
        question: string;
        botResponse: string;
        reason: "negative_feedback" | "handoff" | "both";
        channel: string;
        createdAt: string;
        occurrences: number;
      }
    >();

    for (const log of logs) {
      if (log.feedback === "up") positiveCount++;
      if (log.feedback === "down") negativeCount++;
      if (log.isHandoff) handoffCount++;

      const isNeg = log.feedback === "down";
      const isHo = Boolean(log.isHandoff);
      if (!isNeg && !isHo) continue;

      const question = (log.customerMessage || "").trim();
      if (!question || question.length < 3) continue;
      const normKey = question.toLowerCase().replace(/\s+/g, " ").slice(0, 140);

      const existing = gapGroups.get(normKey);
      const reason: "negative_feedback" | "handoff" | "both" =
        isNeg && isHo ? "both" : isNeg ? "negative_feedback" : "handoff";

      if (existing) {
        existing.occurrences += 1;
        if (existing.reason !== reason) existing.reason = "both";
      } else {
        gapGroups.set(normKey, {
          id: log.id,
          question,
          botResponse: (log.botResponse || "").trim(),
          reason,
          channel: log.channel,
          createdAt: log.createdAt.toISOString(),
          occurrences: 1,
        });
      }
    }

    const totalRated = positiveCount + negativeCount;
    const satisfactionRate = totalRated > 0 ? Math.round((positiveCount / totalRated) * 100) : null;
    const gaps = Array.from(gapGroups.values())
      .sort((a, b) => b.occurrences - a.occurrences || new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(0, 25);

    res.json({
      stats: {
        totalRated,
        positiveCount,
        negativeCount,
        handoffCount,
        satisfactionRate,
      },
      gaps,
    });
  } catch (err) {
    logger.error({ err }, "Get client knowledge gaps error");
    res.status(500).json({ error: "Failed to load knowledge gaps" });
  }
});

export default router;
