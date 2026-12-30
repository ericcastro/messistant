import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CapabilityDispatcher } from "../src/capabilities/dispatcher.js";
import { capabilities } from "../src/capabilities/registry.js";
import type { Environment } from "../src/config/env.js";
import { SettingsService } from "../src/config/settings.js";
import { OpenAiService } from "../src/openai/service.js";
import type { MessistantDatabase } from "../src/persistence/database.js";
import { AuthService } from "../src/security/auth.js";
import { SecretVault } from "../src/security/secrets.js";
import { createWebServer } from "../src/web/server.js";
import { WhatsAppService } from "../src/whatsapp/service.js";
import { temporaryDatabase } from "./helpers.js";

describe("admin server", () => {
  let database: MessistantDatabase;
  let cleanup: () => void;
  let directory: string;

  beforeEach(() => {
    ({ database, cleanup, directory } = temporaryDatabase());
  });

  afterEach(() => cleanup());

  it("protects the dashboard and accepts the bootstrap credentials", async () => {
    const logger = pino({ level: "silent" });
    const environment: Environment = {
      host: "127.0.0.1",
      port: 3000,
      dataDir: directory,
      logLevel: "silent",
      puppeteerNoSandbox: false,
    };
    const settings = new SettingsService(
      database,
      new SecretVault(directory),
      environment,
    );
    const auth = new AuthService(database);
    const openAi = new OpenAiService(settings);
    const whatsapp = new WhatsAppService(environment, logger);
    new CapabilityDispatcher(
      capabilities,
      database,
      settings,
      openAi,
      logger,
    );
    const server = await createWebServer({
      environment,
      logger,
      database,
      settings,
      auth,
      openAi,
      whatsapp,
      capabilities,
    });

    const protectedResponse = await server.inject({
      method: "GET",
      url: "/dashboard",
    });
    expect(protectedResponse.statusCode).toBe(302);
    expect(protectedResponse.headers.location).toBe("/login");

    const loginResponse = await server.inject({
      method: "POST",
      url: "/login",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: "username=admin&password=admin",
    });
    expect(loginResponse.statusCode).toBe(302);
    const cookie = loginResponse.headers["set-cookie"];
    expect(cookie).toContain("messistant_session=");

    const dashboardResponse = await server.inject({
      method: "GET",
      url: "/dashboard",
      headers: {
        cookie: Array.isArray(cookie) ? cookie[0] ?? "" : (cookie ?? ""),
      },
    });
    expect(dashboardResponse.statusCode).toBe(200);
    expect(dashboardResponse.body).toContain("The assist is live.");

    const loginPage = await server.inject({
      method: "GET",
      url: "/login",
    });
    expect(loginPage.body).toContain("data-typewriter-text");
    expect(loginPage.body).not.toContain("Messi assists.<br>Messages are messy.");

    const status = whatsapp.getStatus();
    vi.spyOn(whatsapp, "getStatus").mockReturnValue({ ...status, phase: "ready", accountId: "me@c.us" });
    const sticker = Buffer.from("sample sticker");
    database.saveSticker("me@c.us", "party", sticker);
    database.saveSticker("other@c.us", "private", sticker);
    const headers = { cookie: Array.isArray(cookie) ? cookie[0] ?? "" : (cookie ?? "") };
    const url = "/api/stickers/party";
    expect((await server.inject({ url })).statusCode).toBe(401);
    const preview = await server.inject({ url, headers });
    expect(preview.headers["content-type"]).toBe("image/webp");
    expect(preview.headers["cache-control"]).toBe("no-store");
    expect(preview.rawPayload).toEqual(sticker);
    const hidden = await server.inject({ url: "/api/stickers/private", headers });
    expect(hidden.statusCode).toBe(404);

    const capabilitiesResponse = await server.inject({
      method: "GET",
      url: "/capabilities?selected=conjugate",
      headers: {
        cookie: Array.isArray(cookie) ? cookie[0] ?? "" : (cookie ?? ""),
      },
    });
    expect(capabilitiesResponse.statusCode).toBe(200);
    expect(capabilitiesResponse.body).toContain('data-sticker="party"');
    expect(capabilitiesResponse.body).toContain('src="/api/stickers/party"');
    expect(capabilitiesResponse.body).not.toContain('data-sticker="private"');
    expect(capabilitiesResponse.body).toContain("data-capability-tabs");
    expect(capabilitiesResponse.body).toContain("Assist registry");
    expect(capabilitiesResponse.body).toContain("Reply with <code>!stt</code>");
    expect(capabilitiesResponse.body).toContain(
      'data-capability-target="conjugate"',
    );
    expect(capabilitiesResponse.body).toContain(
      'id="capability-panel-conjugate"',
    );

    expect(capabilitiesResponse.body).toContain("🗯️ Messistant Interjection:");
    const csrf = capabilitiesResponse.body.match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";
    expect(capabilitiesResponse.body).toContain('<option value="both" selected>');
    const data = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";
    const upload = (token: string, image: string) => server.inject({
      method: "POST", url: "/api/stickers", headers,
      payload: { csrf: token, name: "coffee", data: image },
    });
    expect((await upload("", data)).statusCode).toBe(403);
    expect((await upload(csrf, "invalid")).statusCode).toBe(400);
    expect((await upload(csrf, data)).statusCode).toBe(200);
    expect(database.getSticker("me@c.us", "coffee")).toEqual(Buffer.from(data, "base64"));
    const remove = (name: string, token: string) => server.inject({
      method: "DELETE", url: `/api/stickers/${name}`, headers,
      payload: { csrf: token },
    });
    expect((await remove("coffee", "")).statusCode).toBe(403);
    expect((await remove("private", csrf)).statusCode).toBe(404);
    expect(database.getSticker("other@c.us", "private")).toEqual(sticker);
    expect((await remove("coffee", csrf)).statusCode).toBe(204);
    expect(database.getSticker("me@c.us", "coffee")).toBeUndefined();
    expect((await server.inject({ url: "/api/stickers/coffee", headers })).statusCode).toBe(404);
    const set = { id: "default", name: "Default", enabled: true, accessMode: "allowlist", directChatIds: ["a@c.us"], groupIds: [], replyPrefix: "" };
    const away = { ...set, id: "away", name: "Away", enabled: false, accessMode: "everyone", rules: "* = Later | Soon", triggerOn: "incoming" };
    const saveRules = (rules: string, triggerOn = "outgoing") => server.inject({
      method: "POST",
      url: "/capabilities/interjections",
      headers: {
        accept: "application/json",
        cookie: Array.isArray(cookie) ? cookie[0] ?? "" : (cookie ?? ""),
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: new URLSearchParams({
        csrf, sets: JSON.stringify([{...set, rules, triggerOn}, away]), replyPrefix: "  Hey! ", enabled: "true",
      }).toString(),
    });
    expect((await saveRules("dance = 🕺 | 💃")).json()).toEqual({ saved: true });
    expect((await saveRules("dance = 🕺 | ")).statusCode).toBe(400);
    expect((await saveRules("dance = 💃", "invalid")).statusCode).toBe(400);
    const updated = await server.inject({ url: "/capabilities?selected=interjections", headers });
    expect(updated.body).toContain('<option value="outgoing" selected>');
    expect(database.getCapability("interjections")?.settings).toEqual({
      sets: [{...set, triggerOn: "outgoing", rules: "dance = 🕺 | 💃"}, away],
      replyPrefix: "Hey!",
    });
    await server.close();
  });
});
