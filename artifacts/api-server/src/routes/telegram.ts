import {
  triggerHandoffNotification,
  triggerNewMessageNotification,
  isHandoffRequested,
} from "../lib/handoff";
import {
  notifyNewConversation,
  notifyNewLead,
  notifyNewOrder,
} from "../lib/companyNotification";
import {
  isSessionInHandoff,
  HANDOFF_SYSTEM_PROMPT,
  LEAD_GEN_SYSTEM_PROMPT,
  METRICS_SYSTEM_PROMPT,
  extractLeadData,
  extractMetrics,
} from '../lib/handoff';
import { reportSystemMalfunction } from "../lib/malfunctions";
import { resolveCompanyAi, assertCompanyQuotaNotExceeded, type ResolvedAiConfig } from "../lib/supportAi";
import { Router } from "express";
import { downloadTelegramAudio, transcribeAudio, generateVoiceResponse, sendTelegramVoiceNote } from '../lib/audio';
import { db, companiesTable, chatLogsTable, leadsTable } from "@workspace/db";
import { eq, and, asc, desc, isNotNull } from "drizzle-orm";
import { logger } from "../lib/logger";
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenerativeAI } from "@google/generative-ai";
import { sanitizeGoogleModel, formatGeminiHistory, sanitizeOpenAiModel, buildOpenAiChatParams, buildOpenRouterChatParams, sanitizeOpenRouterModel, isOpenRouterFreeModel, stripThinkingTags, getOpenRouterHeaders, sanitizeAnthropicModel, isAnthropicFreeModel, formatAnthropicMessages, extractAnthropicText } from "../lib/aiModels";
import { syncConversationToSheet } from "../lib/googleSheets";
import { getCalendarPromptSection } from "../lib/googleCalendar";
import { getKnowledgeFilesPromptSection } from "../lib/knowledgeFiles";
import { getWebsiteKnowledgeSection } from "../lib/websiteSync";
import { getWordPressKnowledgeSection } from "../lib/wordpressSync";
import { getRestApiKnowledgeSection } from "../lib/restApiSync";
import { getShopifyKnowledgeSection } from "../lib/shopifySync";
import { LANGUAGE_MATCH_INSTRUCTION, OUTPUT_FORMAT_INSTRUCTION, ANTI_HALLUCINATION_INSTRUCTION, CONVERSATIONAL_MEMORY_INSTRUCTION, DEFAULT_PERSONALITY_PROMPT, buildWelcomeInstruction, buildKnownCustomerContext } from "../lib/promptInstructions";
import { enforceResponseLanguage, getLanguageInstruction, localizedChannelMessage } from "../lib/language";
import { requireAuth } from "../middlewares/requireAuth";
import { webhookLimiter, apiLimiter } from "../lib/security";
import { createTelegramWebhookSecret, hashTelegramWebhookSecret, verifyTelegramWebhookSecret } from "../lib/telegramWebhookSecurity";

const router = Router();

async function callAI(company: typeof companiesTable.$inferSelect, userMessage: string, history: { role: "user" | "assistant"; content: string }[], overrideAiConfig?: ResolvedAiConfig, knownCustomerContext?: string, isFirstMessage?: boolean): Promise<string> {
  const { apiKey, provider, model } = overrideAiConfig ?? await resolveCompanyAi(company);
  

  let sysContent = company.systemPrompt?.trim() || DEFAULT_PERSONALITY_PROMPT;
  sysContent += HANDOFF_SYSTEM_PROMPT;
  sysContent += LEAD_GEN_SYSTEM_PROMPT;
  sysContent += METRICS_SYSTEM_PROMPT;
    if (company.securityPrompt) sysContent += `\n\nSecurity Instructions:\n${company.securityPrompt}`;
  sysContent += `\n\n${LANGUAGE_MATCH_INSTRUCTION}`;
  sysContent += `\n\n${getLanguageInstruction(userMessage)}`;
  sysContent += `\n\n${OUTPUT_FORMAT_INSTRUCTION}`;
  sysContent += `\n\n${ANTI_HALLUCINATION_INSTRUCTION}`;
  sysContent += `\n\n${CONVERSATIONAL_MEMORY_INSTRUCTION}`;
  sysContent += `\n\n${buildWelcomeInstruction(company, Boolean(isFirstMessage))}`;
  if (knownCustomerContext) {
    sysContent += `\n\n${knownCustomerContext}`;
  }
  if (company.generalInfo) sysContent += `\n\nCompany Info:\n${company.generalInfo}`;

  sysContent += await getWebsiteKnowledgeSection(company);
  sysContent += await getWordPressKnowledgeSection(company.id);
  sysContent += await getRestApiKnowledgeSection(company.id);
  sysContent += await getShopifyKnowledgeSection(company.id);
  sysContent += await getKnowledgeFilesPromptSection(company.id, userMessage);

  

  if (provider === "anthropic") {
    const client = new Anthropic({ apiKey });
    const effectiveModel = sanitizeAnthropicModel(model);
    const anthropicMsgs = formatAnthropicMessages(history, userMessage);
    let resp;
    try {
      resp = await client.messages.create({
        model: effectiveModel,
        max_tokens: 1024,
        system: sysContent || undefined,
        messages: anthropicMsgs,
      });
    } catch (err: any) {
      if (isAnthropicFreeModel(effectiveModel)) {
        if (effectiveModel !== "claude-3-5-haiku-20241022") {
          logger.warn({ effectiveModel, err: err?.message }, "Anthropic free model error in Telegram; falling back to claude-3-5-haiku-20241022");
          resp = await client.messages.create({
            model: "claude-3-5-haiku-20241022",
            max_tokens: 1024,
            system: sysContent || undefined,
            messages: anthropicMsgs,
          });
        } else {
          throw err;
        }
      } else {
        const fallbackPaidModel = effectiveModel !== "claude-3-5-sonnet-20241022"
          ? "claude-3-5-sonnet-20241022"
          : "claude-3-5-haiku-20241022";
        logger.warn({ effectiveModel, fallbackPaidModel, err: err?.message }, "Anthropic paid model error in Telegram; falling back to resilient tier");
        resp = await client.messages.create({
          model: fallbackPaidModel,
          max_tokens: 1024,
          system: sysContent || undefined,
          messages: anthropicMsgs,
        });
      }
    }
    return extractAnthropicText(resp.content);

  } else if (provider === "google") {
    const genAI = new GoogleGenerativeAI(apiKey);
    const effectiveModel = sanitizeGoogleModel(model);
    const genModel = genAI.getGenerativeModel({
      model: effectiveModel,
      systemInstruction: sysContent || undefined,
    });
    const chat = genModel.startChat({
      history: formatGeminiHistory(history),
    });
    const result = await chat.sendMessage(userMessage);
    return result.response.text();

  } else if (provider === "openrouter") {
    const openrouter = new OpenAI({
      apiKey,
      baseURL: "https://openrouter.ai/api/v1",
      defaultHeaders: getOpenRouterHeaders(),
    });
    const effectiveModel = sanitizeOpenRouterModel(model);
    const msgs: Array<{ role: string; content: string }> = [];
    if (sysContent) msgs.push({ role: "system", content: sysContent });
    history.forEach(h => msgs.push({ role: h.role, content: h.content }));
    msgs.push({ role: "user", content: userMessage });
    let completion;
    try {
      const chatParams = buildOpenRouterChatParams(effectiveModel, msgs, { maxTokens: 1024 });
      completion = await openrouter.chat.completions.create(chatParams);
    } catch (err: any) {
      if (isOpenRouterFreeModel(effectiveModel) && effectiveModel !== "openrouter/free") {
        logger.warn({ effectiveModel, err: err?.message }, "OpenRouter free model error in Telegram; falling back to openrouter/free");
        const fallbackParams = buildOpenRouterChatParams("openrouter/free", msgs, { maxTokens: 1024 });
        completion = await openrouter.chat.completions.create(fallbackParams);
      } else {
        throw err;
      }
    }
    const reply = completion.choices?.[0]?.message?.content || "";
    return stripThinkingTags(reply);

  } else {
    const openai = new OpenAI({ apiKey });
    const msgs: OpenAI.Chat.ChatCompletionMessageParam[] = [];
    if (sysContent) msgs.push({ role: "system", content: sysContent });
    history.forEach(h => msgs.push({ role: h.role, content: h.content }));
    msgs.push({ role: "user", content: userMessage });
    const completion = await openai.chat.completions.create(
      buildOpenAiChatParams(model, msgs, { maxTokens: 1024 })
    );
    return (completion.choices?.[0]?.message?.content || "") as string;
  }
}

export async function sendTelegramMessage(botToken: string, chatId: number, text: string): Promise<number | null> {
  const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: "Markdown" }),
  });
  try {
    const data = (await res.json()) as { ok?: boolean; result?: { message_id?: number } };
    return data.ok && typeof data.result?.message_id === "number" ? data.result.message_id : null;
  } catch {
    return null;
  }
}

const POSITIVE_REACTION_EMOJIS = new Set(["👍", "❤️", "❤", "🔥", "🎉", "👏", "🤩", "💯", "😍", "🙏", "🥰", "😁", "👌", "✅"]);
const NEGATIVE_REACTION_EMOJIS = new Set(["👎", "😡", "🤬", "💔", "😢", "😭", "🤮", "💩", "❌", "😞", "😒"]);

function mapTelegramReactionToFeedback(reactions: unknown): "up" | "down" | null | undefined {
  if (!Array.isArray(reactions)) return undefined;
  if (reactions.length === 0) return null;
  for (const r of reactions) {
    const emoji = typeof r?.emoji === "string" ? r.emoji : "";
    if (POSITIVE_REACTION_EMOJIS.has(emoji)) return "up";
    if (NEGATIVE_REACTION_EMOJIS.has(emoji)) return "down";
  }
  return undefined;
}

router.post(["/telegram/webhook", "/webhook/telegram"], webhookLimiter, async (req, res) => {
  let company: typeof companiesTable.$inferSelect | undefined;
  try {
    const headerSecretToken = req.get("x-telegram-bot-api-secret-token");
    if (!headerSecretToken) {
      res.status(401).json({ error: "Missing Telegram webhook secret token" });
      return;
    }

    const secretHash = hashTelegramWebhookSecret(headerSecretToken);
    const [foundCompany] = await db
      .select()
      .from(companiesTable)
      .where(eq(companiesTable.telegramWebhookSecretHash, secretHash))
      .limit(1);

    if (!foundCompany || !foundCompany.telegramWebhookSecretHash ||
        !verifyTelegramWebhookSecret(headerSecretToken, foundCompany.telegramWebhookSecretHash)) {
      logger.warn({ ip: req.ip }, "Telegram webhook rejected: invalid secret token");
      res.status(401).json({ error: "Invalid Telegram webhook secret token" });
      return;
    }

    company = foundCompany;
    if (company.telegramEnabled === false) {
      res.sendStatus(200);
      logger.info({ companyId: company.id }, "Telegram webhook dropped: channel is disabled by admin");
      return;
    }

    const update = req.body;

    if (!update || typeof update !== "object") {
      res.status(400).json({ error: "Invalid Telegram update payload" });
      return;
    }

    // Handle Telegram message reactions (👍 / 👎) for CSAT tracking
    if (update.message_reaction && update.message_reaction.chat?.id) {
      res.sendStatus(200);
      const reaction = update.message_reaction;
      const reactionChatId: number = reaction.chat.id;
      const reactionSessionId = `tg_${reactionChatId}`;
      const newFeedback = mapTelegramReactionToFeedback(reaction.new_reaction);
      const oldFeedback = mapTelegramReactionToFeedback(reaction.old_reaction);
      const resolvedFeedback =
        newFeedback === "up" || newFeedback === "down"
          ? newFeedback
          : newFeedback === null && (oldFeedback === "up" || oldFeedback === "down")
            ? null
            : undefined;

      if (resolvedFeedback !== undefined) {
        const extMsgId = reaction.message_id ? String(reaction.message_id) : null;
        let updated = extMsgId
          ? await db
              .update(chatLogsTable)
              .set({ feedback: resolvedFeedback })
              .where(
                and(
                  eq(chatLogsTable.companyId, company.id),
                  eq(chatLogsTable.channel, "telegram"),
                  eq(chatLogsTable.sessionId, reactionSessionId),
                  eq(chatLogsTable.externalMessageId, extMsgId),
                ),
              )
              .returning({ id: chatLogsTable.id })
          : [];

        if (updated.length === 0) {
          const [latestLog] = await db
            .select({ id: chatLogsTable.id })
            .from(chatLogsTable)
            .where(
              and(
                eq(chatLogsTable.companyId, company.id),
                eq(chatLogsTable.channel, "telegram"),
                eq(chatLogsTable.sessionId, reactionSessionId),
                isNotNull(chatLogsTable.botResponse),
              ),
            )
            .orderBy(desc(chatLogsTable.createdAt))
            .limit(1);

          if (latestLog) {
            await db
              .update(chatLogsTable)
              .set({
                feedback: resolvedFeedback,
                ...(extMsgId ? { externalMessageId: extMsgId } : {}),
              })
              .where(eq(chatLogsTable.id, latestLog.id));
          }
        }
        logger.info({ companyId: company.id, sessionId: reactionSessionId, feedback: resolvedFeedback }, "Telegram CSAT reaction recorded");
      }
      return;
    }

    const message = update.message || update.edited_message;
    if (!message) {
      res.sendStatus(200);
      return;
    }

    const chatId: number = message.chat.id;
    const sessionId = `tg_${chatId}`;
    let userText: string = message.text || "";
    let isVoice = false;

    const currentCompany = foundCompany;
    res.sendStatus(200);

    if (!userText && (message.voice || message.audio)) {
      try {
        const fileId = message.voice ? message.voice.file_id : message.audio.file_id;
        const buffer = await downloadTelegramAudio(company.telegramBotApiKey!, fileId);
        const transcript = await transcribeAudio(company, buffer, "voice.ogg", "audio/ogg");
        userText = "[رسالة صوتية] " + transcript;
        isVoice = true;
      } catch (err) {
        logger.error({ err }, "Error transcribing telegram audio");
        if (company.telegramBotApiKey && chatId) {
          await sendTelegramMessage(
            company.telegramBotApiKey,
            chatId,
            "🎙️ عذراً، لم أتمكن من الاستماع إلى التسجيل الصوتي بوضوح. هل يمكنك كتابة استفسارك نصياً أو إعادة إرساله؟"
          );
        }
        return;
      }
    }

    if (!userText) return;

    if (!company.isActive) {
      await sendTelegramMessage(company.telegramBotApiKey!, chatId, localizedChannelMessage(
        userText,
        "âš ï¸ Ù‡Ø°Ù‡ Ø§Ù„Ø®Ø¯Ù…Ø© ØºÙŠØ± Ù†Ø´Ø·Ø© Ø­Ø§Ù„ÙŠÙ‹Ø§. ÙŠØ±Ø¬Ù‰ Ø§Ù„ØªÙˆØ§ØµÙ„ Ù…Ø¹ Ø§Ù„Ø¯Ø¹Ù….",
        "âš ï¸ This chatbot is currently inactive. Please contact support.",
      ));
      return;
    }

    let aiConfig: ResolvedAiConfig;
    try {
      await assertCompanyQuotaNotExceeded(company);
      aiConfig = await resolveCompanyAi(company);
    } catch (configErr: any) {
      void reportSystemMalfunction(
        `AI Unavailable for ${company.name} (Telegram)`,
        configErr?.message || "AI configuration failed or token quota not allocated",
        company.id,
        configErr
      );
      await sendTelegramMessage(company.telegramBotApiKey!, chatId, localizedChannelMessage(
        userText,
        "نعتذر، المساعد الذكي غير متاح حالياً. يرجى التواصل مع فريق خدمة العملاء مباشرة.",
        "We apologize, the smart assistant is currently unavailable. Please contact customer support directly.",
      ));
      return;
    }

    const recentLogs = await db
      .select()
      .from(chatLogsTable)
      .where(and(eq(chatLogsTable.companyId, company.id), eq(chatLogsTable.sessionId, sessionId)))
      .orderBy(desc(chatLogsTable.createdAt))
      .limit(30);

    const priorLogs = recentLogs.reverse();

    const isFirstMessage = !priorLogs || priorLogs.length === 0;

    if (isFirstMessage) {
      notifyNewConversation(
        { id: currentCompany.id, name: currentCompany.name },
        { channel: "telegram", sessionId, initialMessage: userText }
      ).catch((e) => logger.warn({ err: e, companyId: currentCompany.id }, "Telegram new conversation email failed"));
    }

    const history: { role: "user" | "assistant"; content: string }[] = [];
    for (const log of priorLogs) {
      history.push({ role: "user", content: log.customerMessage });
      if (log.botResponse) history.push({ role: "assistant", content: log.botResponse });
    }

    // Lookup any previously collected customer info (lead or history) to prevent the AI from forgetting or repeatedly asking
    let knownCustomerContext = "";
    try {
      const [knownLead] = await db
        .select()
        .from(leadsTable)
        .where(and(eq(leadsTable.companyId, company.id), eq(leadsTable.sessionId, sessionId)))
        .limit(1);

      knownCustomerContext = buildKnownCustomerContext(knownLead, history);
    } catch {
      knownCustomerContext = buildKnownCustomerContext(null, history);
    }

    if (isSessionInHandoff(priorLogs)) {
      await db.insert(chatLogsTable).values({
        companyId: company.id,
        channel: "telegram",
        sessionId,
        customerMessage: userText,
        botResponse: null,
        isHandoff: true
      });

      // Notify client of new message
      triggerNewMessageNotification(company, sessionId, "telegram", userText);
      return;
    }

    let rawReply: string;
    try {
      rawReply = await callAI(company, userText, history, aiConfig, knownCustomerContext, isFirstMessage);
    } catch (aiErr: any) {
      void reportSystemMalfunction(
        `Telegram AI Generation Error: ${company.name}`,
        aiErr?.message || "Failed to generate AI response",
        company.id,
        aiErr
      );
      await sendTelegramMessage(company.telegramBotApiKey!, chatId, localizedChannelMessage(
        userText,
        "نعتذر، حدث خطأ في معالجة الرد الذكي. يرجى المحاولة مرة أخرى لاحقاً.",
        "We apologize, an error occurred while generating the AI response. Please try again later.",
      ));
      return;
    }
    const { cleanResponse: tempResponse, leadData } = extractLeadData(rawReply);
    const { cleanResponse, metrics } = extractMetrics(tempResponse);
    let aiReply = enforceResponseLanguage(cleanResponse, userText, undefined, company.name);
    let isHandoff = false;

    if (leadData && sessionId && typeof sessionId === "string") {
      let existingLead = null;

      // 1. Try to find by phone (if provided) to merge leads across channels/sessions
      if (leadData.phone) {
        const [byPhone] = await db
          .select()
          .from(leadsTable)
          .where(
            and(
              eq(leadsTable.companyId, company.id),
              eq(leadsTable.phone, leadData.phone)
            )
          )
          .limit(1);
        if (byPhone) existingLead = byPhone;
      }

      // 2. If not found by phone, try to find by current sessionId
      if (!existingLead) {
        const [bySession] = await db
          .select()
          .from(leadsTable)
          .where(
            and(
              eq(leadsTable.companyId, company.id),
              eq(leadsTable.sessionId, sessionId)
            )
          )
          .limit(1);
        if (bySession) existingLead = bySession;
      }

      if (existingLead) {
        // Only update the phone if we didn't have one before and we just got one,
        // or if we matched by sessionId and the phone is changing.
        // Also update sessionId to the latest one so future messages track correctly.
        await db
          .update(leadsTable)
          .set({
            name: leadData.name || existingLead.name,
            email: leadData.email || existingLead.email,
            phone: leadData.phone || existingLead.phone,
            interest: leadData.interest || existingLead.interest,
            appointmentDate: leadData.appointmentDate || existingLead.appointmentDate,
            doctor: leadData.doctor || existingLead.doctor,
            bookingType: leadData.bookingType || existingLead.bookingType,
            notes: leadData.notes || existingLead.notes,
            sessionId: sessionId,
            channel: "telegram" // Update channel to the most recent one used
          })
          .where(eq(leadsTable.id, existingLead.id));
      } else {
        await db.insert(leadsTable).values({
          companyId: company.id,
          channel: "telegram",
          sessionId,
          name: leadData.name || null,
          email: leadData.email || null,
          phone: leadData.phone || null,
          interest: leadData.interest || null,
          appointmentDate: leadData.appointmentDate || null,
          doctor: leadData.doctor || null,
          status: "pending",
          bookingType: leadData.bookingType || "new_checkup",
          notes: leadData.notes || null,
        });

        // Event 3: New lead
        notifyNewLead(
          { id: currentCompany.id, name: currentCompany.name },
          {
            name: leadData.name || null,
            email: leadData.email || null,
            phone: leadData.phone || null,
            interest: leadData.interest || null,
            appointmentDate: leadData.appointmentDate || null,
            doctor: leadData.doctor || null,
            bookingType: leadData.bookingType || null,
            notes: leadData.notes || null,
            channel: "telegram",
            sessionId,
          }
        ).catch((e) => logger.warn({ err: e, companyId: currentCompany.id }, "Telegram new lead email failed"));
      }
    }

    if (isHandoffRequested(userText, rawReply, aiReply)) {
      aiReply = localizedChannelMessage(userText, "سيتم وضعك في قائمة الانتظار.", "You will be placed on the waiting list.");
      isHandoff = true;
      await triggerHandoffNotification(currentCompany, sessionId, "telegram").catch((err) => logger.warn({ err, companyId: currentCompany.id }, "Telegram handoff notification failed"));
    }

    // Event 5: New order (detected via intent or keywords)
    const orderKeywords = ["طلب جديد", "شراء", "اشتريت", "طلبية", "order", "purchase"];
    const isOrderDetected =
      metrics?.intent === "purchase" ||
      (metrics?.intent as string) === "order" ||
      orderKeywords.some(k => userText.toLowerCase().includes(k) || (leadData?.interest && leadData.interest.toLowerCase().includes(k)));

    if (isOrderDetected) {
      notifyNewOrder(
        { id: currentCompany.id, name: currentCompany.name },
        {
          customerName: leadData?.name || null,
          customerEmail: leadData?.email || null,
          customerPhone: leadData?.phone || null,
          items: leadData?.interest || userText.trim(),
          notes: `Detected via Telegram chat (${sessionId})`,
          channel: "telegram",
        }
      ).catch((e) => logger.warn({ err: e, companyId: currentCompany.id }, "Telegram new order email failed"));
    }

    const [insertedLog] = await db.insert(chatLogsTable).values({
      companyId: company.id,
      channel: "telegram",
      sessionId,
      customerMessage: userText,
      botResponse: aiReply,
      isHandoff,
        sentiment: metrics?.sentiment || null,
        intent: metrics?.intent || null,
      }).returning({ id: chatLogsTable.id });
    triggerNewMessageNotification(company, sessionId, "telegram", userText);

    // Voice response if incoming message was voice or voice replies enabled
    if (isVoice || company.voiceReplyEnabled) {
      try {
        const voiceBuffer = await generateVoiceResponse(company, aiReply);
        if (voiceBuffer) {
          await sendTelegramVoiceNote(company.telegramBotApiKey!, chatId, voiceBuffer);
        }
      } catch (voiceErr) {
        logger.warn({ voiceErr, chatId }, "Telegram voice response failed, sending text only");
      }
    }

    // Always send text as well so user can both listen and read
    const sentTgMessageId = await sendTelegramMessage(company.telegramBotApiKey!, chatId, aiReply);
    if (sentTgMessageId && insertedLog?.id) {
      await db
        .update(chatLogsTable)
        .set({ externalMessageId: String(sentTgMessageId) })
        .where(eq(chatLogsTable.id, insertedLog.id));
    }

    void syncConversationToSheet(company, [
      ...history,
      { role: "user", content: userText },
      { role: "assistant", content: aiReply },
    ]);

    logger.info({ companyId: company.id, chatId, sessionId }, "Telegram message handled");
  } catch (err) {
      logger.error({ err }, "Telegram webhook error");
      if (company && company.id) {
        void reportSystemMalfunction(
          "عطل في ربط تيليجرام (Telegram Webhook Error)",
          "حدث خطأ غير متوقع أثناء معالجة رسالة عبر تيليجرام. يرجى التأكد من صلاحية البوت.",
          company.id,
          err
        );
      }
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

router.post("/telegram/register-webhook", requireAuth, apiLimiter, async (req, res) => {
  try {
    const { companyId } = req.body;
    const [company] = req.session.role === "admin"
      ? await db.select().from(companiesTable).where(eq(companiesTable.id, companyId)).limit(1)
      : await db.select().from(companiesTable).where(eq(companiesTable.clientId, req.session.userId!)).limit(1);

    if (!company || !company.telegramBotApiKey) {
      res.status(404).json({ error: "No company found or missing Telegram Bot API Key" });
      return;
    }

    const token = company.telegramBotApiKey;
    const webhookSecret = createTelegramWebhookSecret();
    const webhookUrl = getAppBaseUrl(req) + "/api/telegram/webhook";
    await db.update(companiesTable)
      .set({ telegramWebhookSecretHash: hashTelegramWebhookSecret(webhookSecret) })
      .where(eq(companiesTable.id, company.id));

    const tgRes = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: webhookUrl,
        allowed_updates: ["message", "edited_message", "message_reaction"],
        secret_token: webhookSecret,
      }),
    });
    const tgData = await tgRes.json() as { ok: boolean; description?: string };

    if (!tgData.ok) {
      res.status(400).json({ error: `Telegram error: ${tgData.description}` });
      return;
    }

    res.json({ ok: true, message: "Webhook registered with Telegram successfully" });
  } catch (err) {
    logger.error("Register Telegram webhook error");
    res.status(500).json({ error: "Failed to register webhook" });
  }
});

router.get("/telegram/webhook-info/:companyId", requireAuth, apiLimiter, async (req, res) => {
  try {
    const companyId = Number(req.params.companyId);
    if (!companyId) {
      res.status(400).json({ error: "Invalid company ID" });
      return;
    }

    const [company] = await db.select().from(companiesTable).where(eq(companiesTable.id, companyId)).limit(1);
    if (!company || !company.telegramBotApiKey) {
      res.status(404).json({ error: "No company found or missing Telegram Bot API Key" });
      return;
    }

    // Verify ownership
    if (req.session.role !== "admin" && company.clientId !== req.session.userId) {
      res.status(403).json({ error: "Forbidden: You do not own this chatbot" });
      return;
    }

    const tgRes = await fetch(`https://api.telegram.org/bot${company.telegramBotApiKey}/getWebhookInfo`);
    const tgData = await tgRes.json() as { ok: boolean; result?: { url: string; pending_update_count: number; last_error_message?: string } };

    res.json(tgData);
  } catch (err) {
    logger.error({ err }, "Get Telegram webhook info error");
    res.status(500).json({ error: "Failed to get webhook info" });
  }
});

export default router;





