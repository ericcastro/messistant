import whatsappWeb from "whatsapp-web.js";
import { z } from "zod";
import type { CapabilityConfiguration } from "../config/types.js";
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

const setSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  name: z.string().trim().min(1),
  enabled: z.boolean(),
  accessMode: z.enum(["allowlist", "everyone"]),
  directChatIds: z.array(z.string()),
  groupIds: z.array(z.string()),
  triggerOn: z.enum(["incoming", "outgoing", "both"]),
  replyPrefix: z.string().trim(),
  rules: z.string().trim(),
});
export type InterjectionSet = z.infer<typeof setSchema>;

export function parseSets(value: unknown): InterjectionSet[] {
  const result = setSchema.array().safeParse(value);
  if (!result.success)
    throw new Error("Check set names, audiences and trigger directions.");
  const ids = new Set<string>();
  for (const set of result.data) {
    if (ids.has(set.id)) throw new Error("Duplicate set ID.");
    ids.add(set.id);
    try {
      parseRules(set.rules);
    } catch (error) {
      throw new Error(set.name + " — " + (error as Error).message);
    }
  }
  return result.data;
}

export function interjectionSets(
  config: CapabilityConfiguration,
): InterjectionSet[] {
  if (Array.isArray(config.settings.sets))
    return config.settings.sets as InterjectionSet[];
  return [
    {
      id: "default",
      name: "Default",
      enabled: config.accessMode !== "disabled",
      accessMode: config.accessMode === "everyone" ? "everyone" : "allowlist",
      directChatIds: config.directChatIds,
      groupIds: config.groupIds,
      triggerOn: triggerDirection(config.settings.triggerOn),
      replyPrefix: "",
      rules: String(config.settings.rules ?? ""),
    },
  ];
}

export function withSets(
  config: CapabilityConfiguration,
  sets: InterjectionSet[],
  replyPrefix: string,
): CapabilityConfiguration {
  return {
    ...config,
    accessMode: "allowlist",
    // The admin chat picker also needs IDs from sets that are currently off.
    directChatIds: [...new Set(sets.flatMap((set) => set.directChatIds))],
    groupIds: [...new Set(sets.flatMap((set) => set.groupIds))],
    settings: { replyPrefix: replyPrefix || interjectionPrefix, sets },
  };
}

const messageTypes = new Set([
  "chat",
  "audio",
  "ptt",
  "image",
  "video",
  "document",
  "sticker",
  "location",
  "vcard",
  "multi_vcard",
  "poll_creation",
  "list_response",
  "buttons_response",
  "interactive",
  "groups_v4_invite",
  "product",
  "order",
  "oversized",
]);

export const interjectionsCapability: Capability = {
  defaults: {
    id: "interjections",
    name: "Interjections",
    description:
      "Manage automatic replies by audience. The master switch controls all sets.",
    triggerLabel: "🗯️ Keywords",
    enabled: false,
    accessMode: "allowlist",
    groupIds: [],
    directChatIds: [],
    settings: { replyPrefix: interjectionPrefix, rules: "", triggerOn: "both" },
  },
  migrateConfiguration(config) {
    if (Array.isArray(config.settings.sets)) return config;
    return withSets(
      config,
      interjectionSets(config),
      String(config.settings.replyPrefix || interjectionPrefix),
    );
  },
  matches(event) {
    if (!event.accountId || !messageTypes.has(event.messageType)) return false;
    if (event.messageType === "chat" && event.body.trimStart().startsWith("!"))
      return false;
    if (event.chatType === "self") return event.fromMe;
    return (
      (event.chatType === "direct" || event.chatType === "group") &&
      !event.chatId.endsWith("@newsletter")
    );
  },
  authorize(_event, config) {
    // Each set has its own audience, checked before matching any of its rules.
    return config.enabled && config.accessMode !== "disabled";
  },
  async execute(event, { database, configuration }) {
    const { accountId, chatId, sendMessage } = event;
    const sets = interjectionSets(configuration);
    const fallback = String(
      configuration.settings.replyPrefix || interjectionPrefix,
    );
    const body =
      event.messageType === "chat" ? event.body.normalize().toLowerCase() : "";
    for (const prefix of [
      fallback,
      ...sets
        .filter((set) => set.enabled)
        .map((set) => set.replyPrefix)
        .filter(Boolean),
    ]) {
      const marker = prefix.normalize().toLowerCase();
      if (
        body === marker ||
        body.startsWith(marker + "\n") ||
        body.startsWith(marker + " ")
      )
        return;
    }
    const self = event.chatType === "self";
    const ids = self
      ? [chatId, accountId, ...(event.selfChatIds ?? [])]
      : [chatId];
    for (const set of sets) {
      if (!set.enabled) continue;
      if (
        !self &&
        set.triggerOn !== "both" &&
        set.triggerOn !== (event.fromMe ? "outgoing" : "incoming")
      )
        continue;
      if (set.accessMode !== "everyone") {
        const allowed = database.resolveAllowedChatIds(set);
        if (!ids.some((id) => allowed.has(id))) continue;
      }
      const prefix = set.replyPrefix || fallback;
      // Preserve the original rotation key for migrated rules.
      const chat = self ? accountId : chatId;
      const rotationChat =
        set.id === "default" ? chat : JSON.stringify([set.id, chat]);
      for (const [keyword, replies] of parseRules(set.rules)) {
        const literal = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const word = new RegExp(
          `(?<![\\p{L}\\p{M}\\p{N}_])${literal}(?![\\p{L}\\p{M}\\p{N}_])`,
          "u",
        );
        if (keyword !== "*" && !word.test(body)) continue;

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
    }
  },
};
