import { selectQuotedMessage } from "../whatsapp/quote.js";
import type { Message } from "whatsapp-web.js";
import type { Capability } from "./types.js";
import type { CapabilityConfiguration } from "../config/types.js";
import type { MessistantDatabase } from "../persistence/database.js";
import type { NormalizedMessageEvent } from "../whatsapp/types.js";
import {
  downloadMessageMedia,
  mediaMetadataAvailability,
} from "../whatsapp/media.js";
import { isCapabilityAuthorized } from "./access.js";

const defaultMaximumBytes = 20 * 1024 * 1024;
const defaultMaximumSeconds = 10 * 60;
const defaultTranscriptionPrompt =
  "The speaker may switch between languages, including within the same sentence. Transcribe each phrase exactly in the language spoken. Preserve code-switching and original wording. Do not translate.";
const defaultReplyPrefix = "📝 Transcript by Messistant:";

function numberSetting(
  settings: Record<string, unknown>,
  key: string,
  fallback: number,
): number {
  const value = settings[key];
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

function extensionForMimeType(mimeType: string): string {
  if (mimeType.includes("ogg")) return "ogg";
  if (mimeType.includes("mpeg")) return "mp3";
  if (mimeType.includes("mp4")) return "m4a";
  if (mimeType.includes("wav")) return "wav";
  if (mimeType.includes("webm")) return "webm";
  return "ogg";
}

export function isSttCommand(body: string): boolean {
  return body.trim().toLowerCase() === "!stt";
}

function transcriptionMessageId(message: Message): string {
  const id = message.id as unknown as {
    _serialized?: unknown;
    id?: unknown;
  };
  if (typeof id._serialized === "string" && id._serialized.trim()) {
    return id._serialized;
  }
  return typeof id.id === "string" ? id.id : "";
}

export function selectQuotedVoiceNote(
  event: NormalizedMessageEvent,
): Promise<Message | null> {
  return selectQuotedMessage(event, () =>
    event.recentMessages
      .toReversed()
      .find((message) => message.type === "ptt" && message.hasMedia),
  );
}

export function isVoiceTranscriptionAuthorized(
  event: NormalizedMessageEvent,
  configuration: CapabilityConfiguration,
  database: MessistantDatabase,
): boolean {
  if (!configuration.enabled || configuration.accessMode === "disabled") {
    return false;
  }
  if (isSttCommand(event.body)) {
    return event.fromMe;
  }
  if (configuration.settings.automaticEnabled !== true) {
    return false;
  }
  if (event.chatType === "self" && event.fromMe) {
    return true;
  }
  return isCapabilityAuthorized(configuration, event, database);
}

export const voiceTranscriptionCapability: Capability = {
  defaults: {
    id: "voice-transcription",
    name: "Voice-note transcription",
    description:
      "Transcribes allowlisted voice notes automatically, or any quoted voice note when you reply with !stt.",
    triggerLabel: "Voice note / !stt",
    enabled: true,
    accessMode: "allowlist",
    groupIds: [],
    directChatIds: [],
    settings: {
      maxBytes: defaultMaximumBytes,
      maxSeconds: defaultMaximumSeconds,
      language: "",
      prompt: defaultTranscriptionPrompt,
      replyPrefix: defaultReplyPrefix,
      automaticEnabled: false,
      configurationVersion: 5,
    },
  },

  migrateConfiguration(configuration) {
    if (configuration.settings.configurationVersion === 5) {
      return configuration;
    }

    return {
      ...configuration,
      accessMode:
        configuration.accessMode === "owner_or_allowlist"
          ? "allowlist"
          : configuration.accessMode === "owner_any_chat"
            ? "self_chat_only"
        : configuration.accessMode,
      settings: {
        ...configuration.settings,
        prompt:
          typeof configuration.settings.prompt === "string" &&
          configuration.settings.prompt.trim()
            ? configuration.settings.prompt
            : defaultTranscriptionPrompt,
        replyPrefix: defaultReplyPrefix,
        automaticEnabled: false,
        configurationVersion: 5,
      },
      enabled: true,
    };
  },

  authorize(event, configuration, database) {
    return isVoiceTranscriptionAuthorized(event, configuration, database);
  },

  matches(event) {
    return (
      isSttCommand(event.body) ||
      (event.messageType === "ptt" &&
        event.hasMedia &&
        (!event.fromMe || event.chatType === "self"))
    );
  },

  async execute(event, context) {
    const manual = isSttCommand(event.body);
    const target = manual ? await selectQuotedVoiceNote(event) : event.raw;
    if (!target) {
      await event.raw.reply("Reply to a voice note with !stt to transcribe it.");
      return;
    }
    if (target.type !== "ptt") {
      await event.raw.reply("The quoted message is not a voice note.");
      return;
    }

    const targetMessageId = transcriptionMessageId(target);
    if (targetMessageId) {
      if (context.database.hasProcessedVoiceNote(targetMessageId)) {
        context.logger.info(
          { messageId: event.id, targetMessageId },
          "Skipped duplicate voice transcription",
        );
        return;
      }
    }

    const maxBytes = numberSetting(
      context.configuration.settings,
      "maxBytes",
      defaultMaximumBytes,
    );
    const maxSeconds = numberSetting(
      context.configuration.settings,
      "maxSeconds",
      defaultMaximumSeconds,
    );

    const targetSeconds = Number(target.duration ?? 0);
    if (targetSeconds > maxSeconds) {
      await event.raw.reply(
        `That voice note is longer than the configured ${Math.round(maxSeconds / 60)} minute limit.`,
      );
      return;
    }

    const media = await downloadMessageMedia(target);
    if (!media?.data) {
      const availability = mediaMetadataAvailability(target);
      context.logger.warn(
        { messageId: event.id, availability },
        "WhatsApp exposed a voice note without downloadable media",
      );
      throw new Error(
        `WhatsApp could not download the voice note. Media metadata: ${JSON.stringify(availability)}`,
      );
    }

    const audio = Buffer.from(media.data, "base64");
    if (audio.byteLength > maxBytes) {
      await event.raw.reply(
        `That voice note is larger than the configured ${Math.floor(maxBytes / 1024 / 1024)} MB limit.`,
      );
      return;
    }

    const mimeType = media.mimetype.split(";")[0]?.trim() || "audio/ogg";
    const languageValue = context.configuration.settings.language;
    const language =
      typeof languageValue === "string" && languageValue.trim()
        ? languageValue.trim()
        : undefined;
    const promptValue = context.configuration.settings.prompt;
    const prompt =
      typeof promptValue === "string" && promptValue.trim()
        ? promptValue.trim()
        : defaultTranscriptionPrompt;
    const transcript = await context.openAi.transcribe({
      audio,
      filename: `voice-note.${extensionForMimeType(mimeType)}`,
      mimeType,
      ...(language ? { language } : {}),
      prompt,
      idempotencyKey: targetMessageId || context.requestKey,
    });
    if (targetMessageId) {
      context.database.markVoiceNoteProcessed(targetMessageId);
    }
    const prefixValue = context.configuration.settings.replyPrefix;
    const prefix =
      typeof prefixValue === "string" && prefixValue.trim()
        ? prefixValue.trim()
        : defaultReplyPrefix;

    await event.raw.reply(`${prefix}\n${transcript}`);
  },
};
