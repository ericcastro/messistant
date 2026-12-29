import type { Message, MessageMedia } from "whatsapp-web.js";

interface RawMediaMetadata {
  directPath: unknown;
  encFilehash: unknown;
  filehash: unknown;
  mediaKey: unknown;
  mediaKeyTimestamp: unknown;
  type: unknown;
  mimetype: unknown;
  filename: unknown;
  size: unknown;
}

interface PageEvaluator {
  evaluate<Result, Argument>(
    pageFunction: (argument: Argument) => Promise<Result>,
    argument: Argument,
  ): Promise<Result>;
}

interface InternalMessage {
  client?: { pupPage?: PageEvaluator };
  rawData?: Record<string, unknown>;
}

export interface MediaMetadataAvailability {
  browserPage: boolean;
  directPath: boolean;
  encFilehash: boolean;
  filehash: boolean;
  mediaKey: boolean;
  mediaKeyTimestamp: boolean;
}

function internals(message: Message): {
  page: PageEvaluator | null;
  metadata: RawMediaMetadata;
} {
  const internal = message as unknown as InternalMessage;
  const raw = internal.rawData ?? {};
  return {
    page: internal.client?.pupPage ?? null,
    metadata: {
      directPath: raw.directPath,
      encFilehash: raw.encFilehash,
      filehash: raw.filehash,
      mediaKey: raw.mediaKey,
      mediaKeyTimestamp: raw.mediaKeyTimestamp,
      type: raw.type,
      mimetype: raw.mimetype,
      filename: raw.filename,
      size: raw.size,
    },
  };
}

export function mediaMetadataAvailability(
  message: Message,
): MediaMetadataAvailability {
  const { page, metadata } = internals(message);
  return {
    browserPage: Boolean(page),
    directPath: Boolean(metadata.directPath),
    encFilehash: Boolean(metadata.encFilehash),
    filehash: Boolean(metadata.filehash),
    mediaKey: Boolean(metadata.mediaKey),
    mediaKeyTimestamp: Boolean(metadata.mediaKeyTimestamp),
  };
}

async function downloadFromEventMetadata(
  message: Message,
): Promise<MessageMedia | null> {
  const { page, metadata } = internals(message);
  if (!page || !metadata.directPath || !metadata.mediaKey) {
    return null;
  }

  const result = await page.evaluate(
    async (media): Promise<{
      data: string;
      mimetype: string;
      filename: string | null;
      filesize: number | null;
    } | null> => {
      const browserWindow = window as unknown as {
        require(name: string): {
          downloadManager: {
            downloadAndMaybeDecrypt(input: Record<string, unknown>): Promise<
              ArrayBuffer
            >;
          };
        };
        WWebJS: {
          arrayBufferToBase64Async(data: ArrayBuffer): Promise<string>;
        };
      };
      const mockQpl = {
        addAnnotations() {
          return this;
        },
        addPoint() {
          return this;
        },
      };

      try {
        const decryptedMedia = await browserWindow
          .require("WAWebDownloadManager")
          .downloadManager.downloadAndMaybeDecrypt({
            directPath: media.directPath,
            encFilehash: media.encFilehash,
            filehash: media.filehash,
            mediaKey: media.mediaKey,
            mediaKeyTimestamp: media.mediaKeyTimestamp,
            type: media.type,
            signal: new AbortController().signal,
            downloadQpl: mockQpl,
          });
        return {
          data:
            await browserWindow.WWebJS.arrayBufferToBase64Async(
              decryptedMedia,
            ),
          mimetype:
            typeof media.mimetype === "string"
              ? media.mimetype
              : "application/octet-stream",
          filename:
            typeof media.filename === "string" ? media.filename : null,
          filesize: typeof media.size === "number" ? media.size : null,
        };
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          "status" in error &&
          error.status === 404
        ) {
          return null;
        }
        throw error;
      }
    },
    metadata,
  );

  return result;
}

export async function downloadMessageMedia(
  message: Message,
): Promise<MessageMedia | null> {
  let standardError: unknown = null;
  try {
    const media = await message.downloadMedia();
    if (media?.data) {
      return media;
    }
  } catch (error) {
    standardError = error;
  }

  try {
    const media = await downloadFromEventMetadata(message);
    if (media?.data) {
      return media;
    }
  } catch (fallbackError) {
    throw new AggregateError(
      [standardError, fallbackError].filter(Boolean),
      "Both WhatsApp media download paths failed.",
    );
  }

  if (standardError) {
    throw new Error("WhatsApp's standard media download failed.", {
      cause: standardError,
    });
  }
  return null;
}

// Both download paths above use WAWebDownloadManager. A sticker that WhatsApp
// already rendered can still be available locally when that manager fails.
export async function readCachedSticker(
  message: Message,
): Promise<Buffer | null> {
  const { page, metadata } = internals(message);
  const id = message.id?._serialized;
  const hash = typeof metadata.filehash === "string" ? metadata.filehash : "";
  if (message.type !== "sticker" || !page || (!id && !hash)) return null;

  const data = await page.evaluate(
    async ({ id, hash }) => {
      type MediaBlob =
        | Blob
        | FormData
        | {
            url?(): string;
            formData?(): Blob | FormData;
          };
      interface StickerModel {
        type: string;
        filehash?: string;
        mediaData?: { mediaBlob?: MediaBlob; renderableUrl?: string };
      }
      const web = window as unknown as {
        require(name: "WAWebCollections"): {
          Msg: { get(id: string): StickerModel | undefined };
        };
        require(name: "WAWebMediaInMemoryBlobCache"): {
          InMemoryMediaBlobCache: {
            get(hash: string): Promise<MediaBlob | undefined>;
          };
        };
        WWebJS: {
          arrayBufferToBase64Async(data: ArrayBuffer): Promise<string>;
        };
      };
      const model = id
        ? web.require("WAWebCollections").Msg.get(id)
        : undefined;
      if (
        model &&
        (model.type !== "sticker" ||
          (hash && model.filehash && hash !== model.filehash))
      ) {
        return null;
      }
      const filehash = hash || model?.filehash;
      const media = model?.mediaData;
      const sources: (MediaBlob | string | undefined)[] = [
        media?.mediaBlob,
        media?.renderableUrl,
      ];
      if (filehash) {
        try {
          sources.push(
            await web
              .require("WAWebMediaInMemoryBlobCache")
              .InMemoryMediaBlobCache.get(filehash),
          );
        } catch {
          // Some WhatsApp builds only expose the message's own media blob.
        }
      }
      for (const source of sources) {
        if (!source) continue;
        try {
          let value: Blob | FormData | string | undefined;
          if (
            typeof source === "string" ||
            source instanceof Blob ||
            source instanceof FormData
          ) {
            value = source;
          } else {
            value = source.formData?.() ?? source.url?.();
          }
          if (typeof value === "string") {
            if (
              !value.startsWith("blob:") ||
              new URL(value).origin !== location.origin
            )
              continue;
            value = await (await fetch(value)).blob();
          }
          if (value instanceof FormData) {
            const files: Blob[] = [];
            value.forEach((part) => {
              if (part instanceof Blob) files.push(part);
            });
            value = files[0];
          }
          if (!(value instanceof Blob) || !value.size) continue;
          const bytes = await value.arrayBuffer();
          const header = new DataView(bytes);
          if (
            bytes.byteLength < 12 ||
            header.getUint32(0) !== 0x52494646 ||
            header.getUint32(8) !== 0x57454250
          )
            continue; // RIFF ... WEBP
          return await web.WWebJS.arrayBufferToBase64Async(bytes);
        } catch {
          // An expired object URL need not invalidate the other cache entries.
        }
      }
      return null;
    },
    { id, hash },
  );
  return data ? Buffer.from(data, "base64") : null;
}
