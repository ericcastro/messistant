import { interjectionsCapability } from "../src/capabilities/interjections.js";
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
          raw: fakeMessage({ reply }),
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

  it("recovers a quoted sticker from its browser blob when both downloads fail", async () => {
    const { database, cleanup, reply, send, enable } = setup();
    const webp = Buffer.from(
      "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA",
      "base64",
    );
    const id = "true_me@lid_STICKER";
    const get = vi.fn().mockReturnValueOnce({
      type: "sticker",
      filehash: "hash",
      mediaData: { mediaBlob: { formData: () => new Blob([webp]) } },
    });
    const cache = vi.fn();
    vi.stubGlobal("window", {
      require: (module: string) => {
        if (module === "WAWebCollections") return { Msg: { get } };
        if (module === "WAWebMediaInMemoryBlobCache")
          return { InMemoryMediaBlobCache: { get: cache } };
        throw new Error("Download manager unavailable");
      },
      WWebJS: {
        arrayBufferToBase64Async: async (bytes: ArrayBuffer) =>
          Buffer.from(bytes).toString("base64"),
      },
    });
    try {
      enable("dance = sticker:faraona1");
      const evaluate = vi.fn(
        async (fn: (arg: unknown) => Promise<unknown>, arg: unknown) => fn(arg),
      );
      const quoted = fakeMessage({
        type: "sticker",
        id: { _serialized: id },
        client: { pupPage: { evaluate } },
        rawData: {
          type: "sticker",
          directPath: "/media",
          mediaKey: "key",
          filehash: "hash",
        },
        downloadMedia: vi
          .fn()
          .mockRejectedValue(new Error("Standard download failed")),
      });
      const self = {
        chatType: "self",
        fromMe: true,
        chatId: "me@lid",
        raw: fakeMessage({ reply, getQuotedMessage: async () => quoted }),
      } as const;
      await send("!sticker :faraona1:", self);
      expect(evaluate).toHaveBeenCalledTimes(2);
      expect(get).toHaveBeenCalledWith(id);
      expect(database.getSticker("me@c.us", "faraona1")).toEqual(webp);
      expect(reply).toHaveBeenLastCalledWith(
        "Saved sticker:faraona1 for Interjections.",
      );

      get.mockReturnValueOnce({
        type: "sticker",
        filehash: "hash",
        mediaData: { mediaBlob: { formData: () => new Blob(["invalid"]) } },
      });
      await send("!sticker faraona1", self);
      expect(reply).toHaveBeenLastCalledWith(
        expect.stringContaining("Couldn't load that sticker"),
      );
      expect(database.getSticker("me@c.us", "faraona1")).toEqual(webp);

      const url = "blob:https://web.whatsapp.com/local-sticker";
      vi.stubGlobal("location", new URL("https://web.whatsapp.com"));
      const fetchBlob = vi.fn(async () => new Response(webp));
      vi.stubGlobal("fetch", fetchBlob);
      get.mockReturnValueOnce({
        type: "sticker",
        mediaData: { renderableUrl: url },
      });
      await send("!sticker local", self);
      expect(fetchBlob).toHaveBeenCalledWith(url);
      expect(database.getSticker("me@c.us", "local")).toEqual(webp);

      cache.mockResolvedValue(new Blob([webp]));
      await send("!sticker party", self);
      expect(cache).toHaveBeenCalledWith("hash");
      expect(database.getSticker("me@c.us", "party")).toEqual(webp);
    } finally {
      vi.unstubAllGlobals();
      cleanup();
    }
  });

  it("links a self-chat sticker on download failure and forwards only the original sticker", async () => {
    const { database, cleanup, reply, send, enable } = setup();
    try {
      enable("dance = sticker:faraona1 | next", "Hey!");
      const id = "true_me@lid_STICKER";
      const forward = vi.fn();
      const quoted = fakeMessage({
        id: { _serialized: id }, fromMe: true, type: "sticker", forward,
        downloadMedia: vi.fn().mockRejectedValue(new Error("download failed")),
      });
      const self = {
        chatType: "self", fromMe: true, chatId: "me@lid",
        raw: fakeMessage({ reply, getQuotedMessage: async () => quoted }),
      } as const;
      await send("!sticker faraona1", self);
      expect(database.listStickers("me@c.us")).toEqual([{ name: "faraona1", linked: true }]);
      expect(database.listStickers("other@c.us")).toEqual([]);
      const resolveSticker = vi.fn().mockResolvedValue(quoted);
      reply.mockClear();
      await send("dance", { resolveSticker });
      expect(resolveSticker).toHaveBeenCalledWith(id);
      expect(reply.mock.calls).toEqual([["Hey!"]]);
      expect(forward).toHaveBeenCalledWith("a@g.us");
      await send("dance", { resolveSticker });
      expect(reply).toHaveBeenLastCalledWith("Hey!\nnext");
      resolveSticker.mockResolvedValue({ ...quoted, type: "chat" });
      reply.mockClear();
      await send("dance", { resolveSticker });
      expect(reply.mock.calls).toEqual([["Hey!\nnext"]]);
      expect(forward).toHaveBeenCalledTimes(1);
      await send("!unsticker faraona1", self);
      expect(database.listStickers("me@c.us")).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it("imports only self-chat stickers, sends the prefix first and skips removed stickers", async () => {
    const { database, cleanup, reply, send, enable } = setup();
    try {
      enable("dance = sticker:party | yay", "Hey!");
      const downloadMedia = vi.fn(async () => ({
        mimetype: "image/webp",
        data: "YWJj",
      }));
      const raw = fakeMessage({
        reply,
        getQuotedMessage: async () => ({ type: "sticker", downloadMedia }),
      });
      await send("!sticker party", { raw });
      await send("!sticker party", { fromMe: true, raw });
      expect(downloadMedia).not.toHaveBeenCalled();
      const self = {
        fromMe: true,
        chatType: "self",
        chatId: "me@lid",
        raw,
      } as const;
      await send("!sticker party", self);
      expect(database.listStickers("me@c.us")).toEqual([{name: "party", linked: false}]);
      expect(database.listStickers("other@c.us")).toEqual([]);
      reply.mockClear();
      await send("dance");
      expect(reply.mock.calls).toEqual([
        ["Hey!"],
        [
          expect.objectContaining({ mimetype: "image/webp", data: "YWJj" }),
          "a@g.us",
          { sendMediaAsSticker: true },
        ],
      ]);
      await send("dance");
      expect(reply).toHaveBeenLastCalledWith("Hey!\nyay");
      await send("!unsticker party", self);
      expect(database.listStickers("me@c.us")).toEqual([]);
      await send("dance");
      expect(reply).toHaveBeenLastCalledWith("Hey!\nyay");
    } finally {
      cleanup();
    }
  });
});
