import type { Message } from "whatsapp-web.js";
import type { NormalizedMessageEvent } from "./types.js";

function runtimeMessageId(message: Message): string {
  const id = message.id as unknown as { id?: unknown };
  return typeof id.id === "string" ? id.id : "";
}

function quotedMessageReference(event: NormalizedMessageEvent): {
  id: string;
  raw: Record<string, unknown> | null;
} | null {
  const eventData = event.raw.rawData as unknown as
    | Record<string, unknown>
    | undefined;
  if (!eventData) {
    return null;
  }
  const quoted =
    [eventData.quotedMsg, eventData.quotedMsgObj].find(
      (value): value is Record<string, unknown> =>
        Boolean(value) && typeof value === "object" && !Array.isArray(value),
    ) ?? null;
  const context = [eventData.contextInfo, eventData.msgContextInfo].find(
    (value): value is Record<string, unknown> =>
      Boolean(value) && typeof value === "object" && !Array.isArray(value),
  );
  const quotedId =
    quoted?.id && typeof quoted.id === "object" && "id" in quoted.id
      ? quoted.id.id
      : [
          eventData.quotedStanzaID,
          eventData.quotedStanzaId,
          eventData.stanzaId,
          context?.quotedStanzaID,
          context?.quotedStanzaId,
          context?.stanzaId,
        ].find((value): value is string => typeof value === "string");
  return typeof quotedId === "string" ? { id: quotedId, raw: quoted } : null;
}

async function loadQuotedMessageById(
  event: NormalizedMessageEvent,
  stanzaId: string,
): Promise<Message | null> {
  const internal = event.raw as unknown as {
    client?: { getMessageById?(messageId: string): Promise<Message | null> };
  };
  const getMessageById = internal.client?.getMessageById;
  if (!getMessageById) {
    return null;
  }

  for (const fromMe of [true, false]) {
    try {
      const message = await getMessageById.call(
        internal.client,
        `${String(fromMe)}_${event.chatId}_${stanzaId}`,
      );
      if (message) {
        return message;
      }
    } catch {
      // Try the other direction, then the live quoted-message lookup.
    }
  }
  return null;
}

function messageFromEmbeddedQuote(
  event: NormalizedMessageEvent,
  raw: Record<string, unknown>,
  stanzaId: string,
): Message {
  const command = event.raw as unknown as {
    client?: unknown;
  };
  return {
    id: raw.id && typeof raw.id === "object" ? raw.id : { id: stanzaId },
    type: raw.type,
    duration: raw.duration,
    hasMedia: Boolean(raw.directPath),
    rawData: raw,
    client: command.client,
    downloadMedia: async () => undefined,
  } as unknown as Message;
}

export async function selectQuotedMessage(
  event: NormalizedMessageEvent,
  fallback?: () => Message | undefined,
): Promise<Message | null> {
  const quotedReference = quotedMessageReference(event);
  if (quotedReference) {
    const recent = event.recentMessages
      .toReversed()
      .find((message) => runtimeMessageId(message) === quotedReference.id);
    if (recent) {
      return recent;
    }
    const loaded = await loadQuotedMessageById(event, quotedReference.id);
    if (loaded) {
      return loaded;
    }
  }

  const mutableMessage = event.raw as unknown as { hasQuotedMsg: boolean };
  const originalHasQuotedMessage = mutableMessage.hasQuotedMsg;
  try {
    // Current WhatsApp builds can render a quote while omitting quotedMsg from
    // the serialized event. Force the library to query the live message model.
    mutableMessage.hasQuotedMsg = true;
    const quoted = await event.raw.getQuotedMessage();
    if (quoted) {
      return quoted;
    }
  } catch {
    // The observed-message buffer remains available below.
  } finally {
    mutableMessage.hasQuotedMsg = originalHasQuotedMessage;
  }

  const recent = fallback?.();
  if (recent) return recent;

  return quotedReference?.raw
    ? messageFromEmbeddedQuote(event, quotedReference.raw, quotedReference.id)
    : null;
}
