import { db, chatLogsTable } from "@workspace/db";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import { logger } from "./logger";

export const POSITIVE_REACTION_EMOJIS = new Set([
  "👍",
  "❤️",
  "❤",
  "🔥",
  "🎉",
  "👏",
  "🤩",
  "💯",
  "😍",
  "🙏",
  "🥰",
  "😁",
  "👌",
  "✅",
]);

export const NEGATIVE_REACTION_EMOJIS = new Set([
  "👎",
  "😡",
  "🤬",
  "💔",
  "😢",
  "😭",
  "🤮",
  "💩",
  "❌",
  "😞",
  "😒",
]);

const MESSENGER_POSITIVE_KEYWORDS = new Set(["like", "love", "care", "haha", "wow", "smile"]);
const MESSENGER_NEGATIVE_KEYWORDS = new Set(["sad", "angry", "dislike"]);

export function mapEmojiToCsatFeedback(
  emoji?: string | null,
  reactionName?: string | null,
): "up" | "down" | undefined {
  if (emoji) {
    if (POSITIVE_REACTION_EMOJIS.has(emoji)) return "up";
    if (NEGATIVE_REACTION_EMOJIS.has(emoji)) return "down";
  }
  if (reactionName) {
    const key = reactionName.toLowerCase();
    if (MESSENGER_POSITIVE_KEYWORDS.has(key)) return "up";
    if (MESSENGER_NEGATIVE_KEYWORDS.has(key)) return "down";
  }
  return undefined;
}

export async function recordChannelReactionFeedback(params: {
  companyId: number;
  channel: "telegram" | "whatsapp" | "messenger";
  sessionId: string;
  externalMessageId?: string | null;
  feedback: "up" | "down" | null;
}): Promise<void> {
  const { companyId, channel, sessionId, externalMessageId, feedback } = params;

  const updated = externalMessageId
    ? await db
        .update(chatLogsTable)
        .set({ feedback })
        .where(
          and(
            eq(chatLogsTable.companyId, companyId),
            eq(chatLogsTable.channel, channel),
            eq(chatLogsTable.sessionId, sessionId),
            eq(chatLogsTable.externalMessageId, externalMessageId),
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
          eq(chatLogsTable.companyId, companyId),
          eq(chatLogsTable.channel, channel),
          eq(chatLogsTable.sessionId, sessionId),
          isNotNull(chatLogsTable.botResponse),
        ),
      )
      .orderBy(desc(chatLogsTable.createdAt))
      .limit(1);

    if (latestLog) {
      await db
        .update(chatLogsTable)
        .set({
          feedback,
          ...(externalMessageId ? { externalMessageId } : {}),
        })
        .where(eq(chatLogsTable.id, latestLog.id));
    }
  }

  logger.info({ companyId, channel, sessionId, feedback }, "Channel CSAT reaction recorded");
}
