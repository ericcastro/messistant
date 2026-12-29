import whatsappWeb from "whatsapp-web.js";
import { isCapabilityAuthorized } from "./access.js";
import type { Capability } from "./types.js";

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
    if (event.body.trimStart().startsWith("!")) return false;
    if (event.chatType === "self") return event.fromMe;
    return (
      (event.chatType === "direct" || event.chatType === "group") &&
      !event.chatId.endsWith("@newsletter")
    );
  },
  authorize(event, config, database) {
    if (!config.enabled || config.accessMode === "disabled") return false;
    if (event.chatType === "self" && event.fromMe) {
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
    const {
      database,
      configuration: { settings },
    } = context;
    const { accountId, chatId, sendMessage } = event;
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
          if (!webp) continue;
          const media = new whatsappWeb.MessageMedia(
            "image/webp",
            webp.toString("base64"),
          );
          await sendMessage(prefix);
          await sendMessage(media, { sendMediaAsSticker: true });
        } else {
          await sendMessage(`${prefix}\n${reply}`);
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
