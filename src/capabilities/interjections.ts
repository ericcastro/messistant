import whatsappWeb from "whatsapp-web.js";
import { downloadMessageMedia, readCachedSticker } from "../whatsapp/media.js";
import { selectQuotedMessage } from "../whatsapp/quote.js";
import type { NormalizedMessageEvent } from "../whatsapp/types.js";
import { isCapabilityAuthorized } from "./access.js";
import type { Capability, CapabilityContext } from "./types.js";

export const interjectionPrefix = "🗯️ Messistant Interjection:";
export const triggerOptions = {
  incoming: "Incoming only",
  outgoing: "Outgoing only (my messages)",
  both: "Both incoming and outgoing",
};

// Existing configurations predate outgoing triggers.
export function triggerDirection(value: unknown) {
  return value === "both" || value === "outgoing" ? value : "incoming";
}

export const stickerName = /^[a-z0-9_-]{1,48}$/i;
const command = /^!(sticker|unsticker)(?:\s+(.+))?$/i;

export function parseRules(source: string) {
  const rules = new Map<string, string[]>();
  for (const [index, line] of source.split("\n").entries()) {
    if (!line.trim()) continue;
    const separator = line.indexOf("=");
    const keyword = line.slice(0, separator).trim().normalize().toLowerCase();
    const replies = line
      .slice(separator + 1)
      .split("|")
      .map((s) => s.trim());
    if (
      separator < 1 ||
      !keyword ||
      keyword.length > 128 ||
      replies.some(
        (r) => !r || (/^sticker:/i.test(r) && !stickerName.test(r.slice(8))),
      )
    ) {
      throw new Error(
        `Line ${
          index + 1
        } needs a keyword (up to 128 characters) and replies, e.g. dance = 🕺 | 💃 | sticker:party`,
      );
    }
    if (rules.has(keyword))
      throw new Error(
        `Duplicate keyword on line ${index + 1}. Combine replies with |.`,
      );
    rules.set(keyword, replies);
  }
  return rules;
}

async function manageSticker(
  event: NormalizedMessageEvent,
  { database, logger }: CapabilityContext,
) {
  const match = command.exec(event.body.trim());
  const name = match?.[2]?.toLowerCase().replace(/^:([^:]+):$/, "$1");
  if (!name || !stickerName.test(name)) {
    await event.raw.reply(
      "Use a name with 1–48 letters (a-z), digits, underscores or hyphens.",
    );
    return;
  }
  if (match?.[1]?.toLowerCase() === "unsticker") {
    const deleted = database.deleteSticker(event.accountId, name);
    await event.raw.reply(
      deleted ? `Removed sticker:${name}.` : "Sticker not found.",
    );
    return;
  }
  const quoted = await selectQuotedMessage(event);
  if (quoted?.type !== "sticker") {
    await event.raw.reply("Reply directly to a sticker with !sticker name.");
    return;
  }
  const media = await downloadMessageMedia(quoted).catch((err: unknown) => {
    logger.debug(
      { err },
      "Sticker download failed, checking WhatsApp Web cache",
    );
    return null;
  });
  const webp =
    media?.mimetype === "image/webp" && media.data
      ? Buffer.from(media.data, "base64")
      : await readCachedSticker(quoted).catch((err: unknown) => {
          logger.warn({ err }, "Could not read the cached WhatsApp sticker");
          return null;
        });
  if (!webp?.length) {
    const id =
      quoted.id?._serialized ||
      (quoted.id?.id && `true_${event.chatId}_${quoted.id.id}`);
    const selfIds = [
      event.chatId,
      event.accountId,
      ...(event.selfChatIds ?? []),
    ];
    if (
      id &&
      selfIds.some((chat) => id.startsWith(`true_${chat}_`)) &&
      database.linkSticker(event.accountId, name, id)
    ) {
      await event.raw.reply(
        `Linked sticker:${name}. Keep the original in your self-chat so WhatsApp can forward it. Upload a WebP in Interjections for a permanent copy.`,
      );
      return;
    }
    await event.raw.reply(
      `Couldn't load that sticker. Existing stickers are unchanged. Upload ${name}.webp in Interjections instead.`,
    );
    return;
  }
  database.saveSticker(event.accountId, name, webp);
  await event.raw.reply(`Saved sticker:${name} for Interjections.`);
}

export const interjectionsCapability: Capability = {
  defaults: {
    id: "interjections",
    name: "Interjections",
    description:
      "Reply to keywords in direct and group chats. Select your self-chat to test keywords there.",
    triggerLabel: "🗯️ Keywords",
    enabled: false,
    accessMode: "allowlist",
    groupIds: [],
    directChatIds: [],
    settings: { replyPrefix: interjectionPrefix, rules: "", triggerOn: "both" },
  },
  matches(event) {
    if (!event.accountId || event.messageType !== "chat") return false;
    if (event.chatType === "self") {
      return (
        event.fromMe &&
        (command.test(event.body.trim()) ||
          !event.body.trimStart().startsWith("!"))
      );
    }
    return (
      (event.chatType === "direct" || event.chatType === "group") &&
      !event.chatId.endsWith("@newsletter") &&
      !event.body.trimStart().startsWith("!")
    );
  },
  authorize(event, config, database) {
    if (!config.enabled || config.accessMode === "disabled") return false;
    if (event.chatType === "self" && event.fromMe) {
      if (command.test(event.body.trim())) return true;
      if (config.accessMode === "allowlist") {
        // The chat picker and live messages can use different IDs for the same account.
        const allowed = database.resolveAllowedChatIds(config);
        return [
          event.chatId,
          event.accountId,
          ...(event.selfChatIds ?? []),
        ].some((id) => allowed.has(id));
      }
    }
    if (event.chatType !== "self") {
      const direction = triggerDirection(config.settings.triggerOn);
      if (
        direction !== "both" &&
        direction !== (event.fromMe ? "outgoing" : "incoming")
      ) {
        return false;
      }
    }
    return isCapabilityAuthorized(config, event, database);
  },
  async execute(event, context) {
    if (
      event.chatType === "self" &&
      event.fromMe &&
      command.test(event.body.trim())
    )
      return manageSticker(event, context);
    const {
      database,
      configuration: { settings },
    } = context;
    const { accountId, chatId, raw } = event;
    const prefix = String(settings.replyPrefix || interjectionPrefix);
    const body = event.body.normalize().toLowerCase();
    const marker = prefix.normalize().toLowerCase();
    if (
      body === marker ||
      body.startsWith(marker + "\n") ||
      body.startsWith(marker + " ")
    )
      return;
    const rotationChat = event.chatType === "self" ? accountId : chatId;
    for (const [keyword, replies] of parseRules(String(settings.rules ?? ""))) {
      const literal = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const word = new RegExp(
        `(?<![\\p{L}\\p{M}\\p{N}_])${literal}(?![\\p{L}\\p{M}\\p{N}_])`,
        "u",
      );
      if (!word.test(body)) continue;

      const start = database.interjectionPosition(
        accountId,
        rotationChat,
        keyword,
      );
      for (let offset = 0; offset < replies.length; offset++) {
        const index = (start + offset) % replies.length;
        const reply = replies[index]!;
        if (/^sticker:/i.test(reply)) {
          const name = reply.slice(8).toLowerCase();
          const webp = database.getSticker(accountId, name);
          if (webp) {
            const media = new whatsappWeb.MessageMedia(
              "image/webp",
              webp.toString("base64"),
            );
            await raw.reply(prefix);
            await raw.reply(media, chatId, { sendMediaAsSticker: true });
          } else {
            const id = database.stickerMessageId(accountId, name);
            if (!id) continue;
            const source = await event.resolveSticker?.(id).catch(() => null);
            if (
              !source ||
              source.id._serialized !== id ||
              !source.fromMe ||
              source.type !== "sticker"
            ) {
              context.logger.warn(
                "Linked sticker unavailable, skipping this reply",
              );
              continue;
            }
            await raw.reply(prefix);
            await source.forward(chatId);
          }
        } else {
          await raw.reply(`${prefix}\n${reply}`);
        }
        database.setInterjectionPosition(
          accountId,
          rotationChat,
          keyword,
          (index + 1) % replies.length,
        );
        return;
      }
      return;
    }
  },
};
