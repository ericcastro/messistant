import { interjectionsCapability, interjectionSets, withSets } from "../src/capabilities/interjections.js";
import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import type { Message } from "whatsapp-web.js";
import { CapabilityDispatcher } from "../src/capabilities/dispatcher.js";
import { selectReferenceBody } from "../src/capabilities/explain.js";
import type { Capability } from "../src/capabilities/types.js";
import {
  isSttCommand,
  isVoiceTranscriptionAuthorized,
  selectQuotedVoiceNote,
  voiceTranscriptionCapability,
} from "../src/capabilities/voice-transcription.js";
import type { SettingsService } from "../src/config/settings.js";
import type { OpenAiService } from "../src/openai/service.js";
import type { NormalizedMessageEvent } from "../src/whatsapp/types.js";
import { serializeMessageId } from "../src/whatsapp/message-id.js";
import { downloadMessageMedia } from "../src/whatsapp/media.js";
import { temporaryDatabase } from "./helpers.js";

function fakeMessage(input: Record<string, unknown>): Message {
  return input as unknown as Message;
}

function event(
  overrides: Partial<NormalizedMessageEvent> = {},
): NormalizedMessageEvent {
  const raw = fakeMessage({
    id: {
      fromMe: true,
      remote: "me@lid",
      id: "ABC",
      _serialized: "true_me@lid_ABC",
    },
    from: "me@c.us",
    to: "me@lid",
    fromMe: true,
    timestamp: Math.floor(Date.now() / 1000),
    type: "chat",
    body: "!test",
    hasMedia: false,
    reply: vi.fn(),
  });
  return {
    id: "true_me@lid_ABC",
    occurredAt: Date.now(),
    body: "!test",
    chatId: "me@lid",
    chatName: "You",
    actorId: "me@c.us",
    accountId: "me@c.us",
    direction: "outgoing",
    chatType: "self",
    fromMe: true,
    messageType: "chat",
    voiceSeconds: 0,
    hasMedia: false,
    recentMessages: [],
    sendMessage: vi.fn(),
    raw,
    ...overrides,
  };
}

describe("message processing regressions", () => {
  it("reconstructs whatsapp-web.js IDs when _serialized is absent", () => {
    const message = fakeMessage({
      id: {
        fromMe: true,
        remote: { _serialized: "92410533118177@lid" },
        id: "3EB0123456789",
      },
      from: "33640400988@c.us",
      to: "92410533118177@lid",
      fromMe: true,
      timestamp: 1_784_859_098,
      type: "chat",
      body: "!conj cagar",
    });

    expect(serializeMessageId(message, "92410533118177@lid")).toBe(
      "true_92410533118177@lid_3EB0123456789",
    );
  });

  it("executes a fresh event once and only records historical replays", async () => {
    const { database, cleanup } = temporaryDatabase();
    const execute = vi.fn(async () => undefined);
    const capability: Capability = {
      defaults: {
        id: "test",
        name: "Test",
        description: "Test",
        triggerLabel: "!test",
        enabled: true,
        accessMode: "everyone",
        groupIds: [],
        directChatIds: [],
        settings: {},
      },
      matches: () => true,
      execute,
    };
    const dispatcher = new CapabilityDispatcher(
      [capability],
      database,
      {
        getGlobal: () => ({ retentionDays: 30 }),
      } as unknown as SettingsService,
      {} as OpenAiService,
      pino({ level: "silent" }),
    );

    const fresh = event();
    await dispatcher.handle(fresh);
    await dispatcher.handle(fresh);
    await dispatcher.handle(
      event({
        id: "historical",
        occurredAt:
          Date.now() - CapabilityDispatcher.maximumExecutionAgeMs - 1,
      }),
    );

    expect(execute).toHaveBeenCalledTimes(1);
    expect(database.getTotalMessageCount()).toBe(2);
    cleanup();
  });

  it("resolves !!! from the observed chat buffer without a page-side chat lookup", async () => {
    const getChat = vi.fn();
    const previous = fakeMessage({
      id: { _serialized: "previous" },
      body: "Qué quilombo, che.",
    });
    const command = event({
      recentMessages: [previous],
      raw: fakeMessage({
        id: { _serialized: "command" },
        body: "!!!",
        hasQuotedMsg: false,
        getChat,
      }),
    });

    await expect(selectReferenceBody(command, -1)).resolves.toBe(
      "Qué quilombo, che.",
    );
    expect(getChat).not.toHaveBeenCalled();
  });

  it("upgrades voice settings to automatic allowlist and multilingual transcription", () => {
    const { database, cleanup } = temporaryDatabase();
    database.ensureCapability({
      ...voiceTranscriptionCapability.defaults,
      accessMode: "owner_or_allowlist",
      settings: {
        maxBytes: 20 * 1024 * 1024,
        maxSeconds: 10 * 60,
        language: "",
        replyPrefix: "📝 Transcript:",
        configurationVersion: 2,
      },
    });

    new CapabilityDispatcher(
      [voiceTranscriptionCapability],
      database,
      {} as SettingsService,
      {} as OpenAiService,
      pino({ level: "silent" }),
    );

    expect(database.getCapability("voice-transcription")).toMatchObject({
      accessMode: "allowlist",
      settings: {
        configurationVersion: 5,
        prompt: expect.stringContaining("Do not translate"),
        automaticEnabled: false,
      },
    });
    cleanup();
  });

  it("downloads voice media directly from event metadata when ID lookup fails", async () => {
    const downloadMedia = vi.fn().mockResolvedValue(undefined);
    const evaluate = vi.fn().mockResolvedValue({
      data: "dm9pY2U=",
      mimetype: "audio/ogg",
      filename: null,
      filesize: 5,
    });
    const message = fakeMessage({
      downloadMedia,
      client: { pupPage: { evaluate } },
      rawData: {
        directPath: "/v/t62.7117/example",
        encFilehash: "encrypted",
        filehash: "plain",
        mediaKey: "key",
        mediaKeyTimestamp: 1_784_861_355,
        type: "ptt",
        mimetype: "audio/ogg; codecs=opus",
        size: 5,
      },
    });
    await expect(
      downloadMessageMedia(message),
    ).resolves.toMatchObject({ data: "dm9pY2U=" });
    expect(downloadMedia).toHaveBeenCalledOnce();
    expect(evaluate).toHaveBeenCalledOnce();
  });

  it("matches self-chat voice notes without matching owner's notes to other chats", () => {
    expect(
      voiceTranscriptionCapability.matches(
        event({
          messageType: "ptt",
          hasMedia: true,
          chatType: "self",
        }),
      ),
    ).toBe(true);
    expect(
      voiceTranscriptionCapability.matches(
        event({
          messageType: "ptt",
          hasMedia: true,
          chatId: "friend@c.us",
          chatType: "direct",
        }),
      ),
    ).toBe(false);
    expect(
      voiceTranscriptionCapability.matches(
        event({
          messageType: "ptt",
          hasMedia: true,
          chatId: "friend@c.us",
          chatType: "direct",
          fromMe: false,
          direction: "incoming",
        }),
      ),
    ).toBe(true);
  });

  it("recognizes !stt and resolves its quoted voice note from recent messages", async () => {
    const quotedVoice = fakeMessage({
      id: { id: "VOICE", _serialized: "false_friend@c.us_VOICE" },
      type: "ptt",
      duration: 8,
      hasMedia: true,
    });
    const getQuotedMessage = vi.fn();
    const command = event({
      body: " !STT ",
      chatId: "friend@c.us",
      chatType: "direct",
      recentMessages: [quotedVoice],
      raw: fakeMessage({
        id: { id: "COMMAND", _serialized: "true_friend@c.us_COMMAND" },
        type: "chat",
        body: "!stt",
        hasQuotedMsg: true,
        rawData: { quotedMsg: { id: { id: "VOICE" }, type: "ptt" } },
        getQuotedMessage,
      }),
    });

    expect(isSttCommand(command.body)).toBe(true);
    expect(voiceTranscriptionCapability.matches(command)).toBe(true);
    await expect(selectQuotedVoiceNote(command)).resolves.toBe(quotedVoice);
    expect(getQuotedMessage).not.toHaveBeenCalled();
  });

  it("resolves a visibly quoted voice note when whatsapp-web.js omits hasQuotedMsg", async () => {
    const quotedVoice = fakeMessage({
      id: { id: "VOICE", _serialized: "false_friend@c.us_VOICE" },
      type: "ptt",
      duration: 14,
      hasMedia: true,
    });
    const otherVoice = fakeMessage({
      id: { id: "OTHER", _serialized: "false_friend@c.us_OTHER" },
      type: "ptt",
      duration: 3,
      hasMedia: true,
    });
    const command = event({
      body: "!stt",
      chatId: "friend@c.us",
      chatType: "direct",
      recentMessages: [quotedVoice, otherVoice],
      raw: fakeMessage({
        id: { id: "COMMAND", _serialized: "true_friend@c.us_COMMAND" },
        type: "chat",
        body: "!stt",
        hasQuotedMsg: false,
        rawData: { quotedStanzaID: "VOICE" },
        getQuotedMessage: vi.fn(),
      }),
    });

    await expect(selectQuotedVoiceNote(command)).resolves.toBe(quotedVoice);
  });

  it("falls back to the most recent observed voice note when quote metadata is missing", async () => {
    const quotedVoice = fakeMessage({
      id: { id: "VOICE", _serialized: "false_friend@c.us_VOICE" },
      type: "ptt",
      duration: 14,
      hasMedia: true,
    });
    const command = event({
      body: "!stt",
      chatId: "friend@c.us",
      chatType: "direct",
      recentMessages: [quotedVoice],
      raw: fakeMessage({
        id: { id: "COMMAND", _serialized: "true_friend@c.us_COMMAND" },
        type: "chat",
        body: "!stt",
        hasQuotedMsg: false,
        rawData: {},
        getQuotedMessage: vi.fn(),
      }),
    });

    await expect(selectQuotedVoiceNote(command)).resolves.toBe(quotedVoice);
  });

  it("loads an older quoted voice note by stanza ID after the recent buffer resets", async () => {
    const quotedVoice = fakeMessage({
      id: { id: "VOICE", _serialized: "true_friend@c.us_VOICE" },
      type: "ptt",
      duration: 14,
      hasMedia: true,
    });
    const getMessageById = vi.fn(async (messageId: string) =>
      messageId === "true_friend@c.us_VOICE" ? quotedVoice : null,
    );
    const command = event({
      body: "!stt",
      chatId: "friend@c.us",
      chatType: "direct",
      recentMessages: [],
      raw: fakeMessage({
        id: { id: "COMMAND", _serialized: "true_friend@c.us_COMMAND" },
        type: "chat",
        body: "!stt",
        hasQuotedMsg: false,
        rawData: { contextInfo: { stanzaId: "VOICE" } },
        client: { getMessageById },
        getQuotedMessage: vi.fn(),
      }),
    });

    await expect(selectQuotedVoiceNote(command)).resolves.toBe(quotedVoice);
    expect(getMessageById).toHaveBeenCalledWith(
      "true_friend@c.us_VOICE",
    );
  });

  it("keeps automatic transcription allowlisted while !stt works owner-only anywhere", () => {
    const { database, cleanup } = temporaryDatabase();
    const configuration = {
      ...voiceTranscriptionCapability.defaults,
      directChatIds: ["friend@c.us"],
      settings: {
        ...voiceTranscriptionCapability.defaults.settings,
        automaticEnabled: true,
      },
    };

    expect(
      isVoiceTranscriptionAuthorized(
        event({
          body: "!stt",
          chatId: "stranger@c.us",
          chatType: "direct",
        }),
        configuration,
        database,
      ),
    ).toBe(true);
    expect(
      isVoiceTranscriptionAuthorized(
        event({
          body: "!stt",
          chatId: "friend@c.us",
          chatType: "direct",
          fromMe: false,
          direction: "incoming",
        }),
        { ...configuration, accessMode: "everyone" },
        database,
      ),
    ).toBe(false);
    expect(
      isVoiceTranscriptionAuthorized(
        event({
          body: "",
          messageType: "ptt",
          hasMedia: true,
          chatId: "friend@c.us",
          chatType: "direct",
          fromMe: false,
          direction: "incoming",
        }),
        configuration,
        database,
      ),
    ).toBe(true);
    expect(
      isVoiceTranscriptionAuthorized(
        event({
          body: "",
          messageType: "ptt",
          hasMedia: true,
          chatId: "stranger@c.us",
          chatType: "direct",
          fromMe: false,
          direction: "incoming",
        }),
        configuration,
        database,
      ),
    ).toBe(false);
    cleanup();
  });
});

describe("Interjections", () => {
  function setup() {
    const { database, cleanup } = temporaryDatabase();
    const dispatcher = new CapabilityDispatcher(
      [interjectionsCapability],
      database,
      {
        getGlobal: () => ({ retentionDays: 30 }),
      } as unknown as SettingsService,
      {} as OpenAiService,
      pino({ level: "silent" }),
    );
    const reply = vi.fn();
    let id = 0;
    const send = (
      body: string,
      overrides: Partial<NormalizedMessageEvent> = {},
    ) =>
      dispatcher.handle(
        event({
          id: String(++id),
          body,
          chatType: "group",
          chatId: "a@g.us",
          fromMe: false,
          direction: "incoming",
          sendMessage: reply,
          raw: fakeMessage({ reply: vi.fn() }),
          ...overrides,
        }),
      );
    const enable = (rules: string, replyPrefix?: string, triggerOn?: string) =>
      database.updateCapability({
        ...interjectionsCapability.defaults,
        enabled: true,
        directChatIds: ["a@g.us", "b@c.us"],
        settings: { rules, replyPrefix, triggerOn },
      });
    return { database, cleanup, reply, send, enable };
  }

  it("migrates existing rules once and keeps the next response", async () => {
    const { database, cleanup, reply, send, enable } = setup();
    try {
      enable("dance = first | second", "Hi", "both");
      await send("dance");
      const restart = () =>
        new CapabilityDispatcher(
          [interjectionsCapability],
          database,
          {} as SettingsService,
          {} as OpenAiService,
          pino({ level: "silent" }),
        );
      restart();
      restart();
      const config = database.getCapability("interjections")!;
      expect(config.settings.sets).toEqual([
        expect.objectContaining({
          id: "default",
          name: "Default",
          enabled: true,
          rules: "dance = first | second",
          directChatIds: ["a@g.us", "b@c.us"],
          triggerOn: "both",
        }),
      ]);
      await send("dance");
      expect(reply.mock.calls).toEqual([["Hi\nfirst"], ["Hi\nsecond"]]);
    } finally {
      cleanup();
    }
  });

  it("prioritizes enabled sets, isolates audiences and rotates wildcards per chat and set", async () => {
    const { database, cleanup, reply, send, enable } = setup();
    try {
      enable("dance = party");
      const config = database.getCapability("interjections")!;
      const first = interjectionSets(config)[0]!;
      database.saveAccessGroup({
        id: "team",
        name: "Team",
        chatIds: ["a@g.us"],
      });
      const away = {
        ...first,
        id: "away",
        name: "Away",
        directChatIds: [],
        groupIds: ["team"],
        rules: "* = later | soon",
        replyPrefix: "Away",
      };
      const other = {
        ...away,
        id: "other",
        accessMode: "everyone" as const,
        replyPrefix: "",
        enabled: false,
      };
      const save = () =>
        database.updateCapability(withSets(config, [first, away, other], "Hi"));
      save();
      await send("dance");
      await send("hello");
      await send("", { messageType: "ptt" });
      await send("hello", { chatId: "b@c.us", chatType: "direct" });
      await send("Away\nlater", { fromMe: true });
      await send("!stats");
      await send("", { messageType: "revoked" });
      expect(reply.mock.calls).toEqual([
        ["Hi\nparty"],
        ["Away\nlater"],
        ["Away\nsoon"],
      ]);
      other.enabled = true;
      save();
      await send("a");
      away.enabled = false;
      save();
      await send("a");
      await send("b");
      await send("c", { chatId: "b@c.us", chatType: "direct" });
      expect(reply.mock.calls.slice(3)).toEqual([
        ["Away\nlater"],
        ["Hi\nlater"],
        ["Hi\nsoon"],
        ["Hi\nlater"],
      ]);
      database.updateCapability({
        ...database.getCapability("interjections")!,
        enabled: false,
      });
      await send("anything");
      expect(reply).toHaveBeenCalledTimes(7);
    } finally {
      cleanup();
    }
  });

  it("ignores outgoing sticker echoes under a wildcard", async () => {
    const { database, cleanup, reply, send, enable } = setup();
    try {
      enable("* = sticker:party", "Hi", "both");
      database.saveSticker("me@c.us", "party", Buffer.from("abc"));
      reply
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ id: { _serialized: "echo" } });
      await send("anything");
      await send("", { id: "echo", fromMe: true, messageType: "sticker" });
      expect(reply).toHaveBeenCalledTimes(2);
    } finally {
      cleanup();
    }
  });

  it("rotates in allowlisted self-chat across WhatsApp IDs without echoing replies", async () => {
    const { database, cleanup, reply, send, enable } = setup();
    try {
      const self = {
        chatType: "self",
        fromMe: true,
        direction: "outgoing",
        chatId: "me@lid",
        selfChatIds: ["me@lid", "me@c.us"],
      } as const;
      enable("dance = 🕺 | 💃\ninterjection = loop");
      await send("dance", self);
      expect(reply).not.toHaveBeenCalled();

      database.updateCapability({
        ...database.getCapability("interjections")!,
        directChatIds: ["me@c.us"],
      });
      await send("dance", self);
      await send("🗯️ Messistant Interjection:\n🕺", self);
      await send("🗯️ Messistant Interjection:", self);
      await send("!stt", self);
      await send("dance", { ...self, chatId: "me@c.us" });
      expect(reply.mock.calls).toEqual([
        ["🗯️ Messistant Interjection:\n🕺"],
        ["🗯️ Messistant Interjection:\n💃"],
      ]);
    } finally {
      cleanup();
    }
  });

  it.each([
    ["incoming", ["Dance!\nfirst"]],
    ["outgoing", ["Dance!\nfirst"]],
    ["both", ["Dance!\nfirst", "Dance!\nsecond"]],
  ] as const)("filters direct and group messages in %s mode", async (mode, expected) => {
    const { cleanup, reply, send, enable } = setup();
    try {
      enable("dance = first | second", "Dance!", mode);
      const outgoing = { fromMe: true, direction: "outgoing" } as const;
      await send("dance", { ...outgoing, chatId: "other@g.us" });
      await send("dance", { ...outgoing, chatType: "status" });
      await send("!conj dance", outgoing);
      await send("Dance!\nfirst", outgoing);
      await send("Dance!", outgoing);
      expect(reply).not.toHaveBeenCalled();
      for (const chat of [
        { chatType: "direct", chatId: "b@c.us" },
        { chatType: "group", chatId: "a@g.us" },
      ] as const) {
        reply.mockClear();
        await send("dance", { ...chat, ...outgoing });
        expect(reply).toHaveBeenCalledTimes(mode === "incoming" ? 0 : 1);
        await send("dance", chat);
        expect(reply.mock.calls).toEqual(expected.map(text => [text]));
      }
    } finally {
      cleanup();
    }
  });

  it("limits replies to incoming allowed messages and rotates per chat and keyword", async () => {
    const { cleanup, reply, send, enable } = setup();
    try {
      await send("dance");
      enable("dance = 🕺 | 💃\nsí señor = hola");
      await send("dancer");
      await send("dance", { fromMe: true });
      await send("dance", { chatId: "other@g.us" });
      await send("dance", { chatType: "status" });
      await send("!conj dance");
      await send("🗯️ Messistant Interjection: dance");
      expect(reply).not.toHaveBeenCalled();
      await Promise.all([send("Let's DANCE! sí señor"), send("dance")]);
      await send("dance", { chatId: "b@c.us", chatType: "direct" });
      await send("¡SÍ SEÑOR!");
      await send("dance");
      expect(reply.mock.calls).toEqual(
        ["🕺", "💃", "🕺", "hola", "🕺"].map((text) => [
          `🗯️ Messistant Interjection:\n${text}`,
        ]),
      );
    } finally {
      cleanup();
    }
  });

  it("sends imported WebPs without quotes and skips removed stickers", async () => {
    const { database, cleanup, reply, send, enable } = setup();
    try {
      enable("dance = sticker:party | yay", "Hey!");
      database.saveSticker("me@c.us", "party", Buffer.from("abc"));
      const self = { chatType: "self", fromMe: true, chatId: "me@lid" } as const;
      await send("!sticker party", self);
      await send("!unsticker party", self);
      expect(reply).not.toHaveBeenCalled();
      expect(database.stickerNames("other@c.us")).toEqual([]);
      await send("dance");
      expect(reply.mock.calls).toEqual([
        ["Hey!"],
        [
          expect.objectContaining({ mimetype: "image/webp", data: "YWJj" }),
          { sendMediaAsSticker: true },
        ],
      ]);
      await send("dance");
      expect(reply).toHaveBeenLastCalledWith("Hey!\nyay");
      database.deleteSticker("me@c.us", "party");
      reply.mockClear();
      await send("dance");
      expect(reply.mock.calls).toEqual([["Hey!\nyay"]]);
    } finally {
      cleanup();
    }
  });
});
