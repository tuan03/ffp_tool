import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";

import type { ProductProfileRepository } from "./repository";
import { buildJeminiseSeedProfiles } from "./seed";
import { storeProductProfileInputSchema } from "./types";

const MAX_BODY_BYTES = 2_000_000;

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("PAYLOAD_TOO_LARGE");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? JSON.parse(text) : {};
}

export async function handleProductProfilesHttp(
  req: IncomingMessage,
  res: ServerResponse,
  repository: ProductProfileRepository,
): Promise<boolean> {
  const rawUrl = req.url ?? "";
  if (!rawUrl.startsWith("/api/product-profiles")) {
    return false;
  }
  const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
  const pathname = parsedUrl.pathname;
  const storeId = (parsedUrl.searchParams.get("storeId") ?? "").trim();
  if (!storeId) {
    sendJson(res, 400, { error: { code: "STORE_ID_REQUIRED", message: "storeId query parameter is required." } });
    return true;
  }

  try {
    if (req.method === "GET" && pathname === "/api/product-profiles") {
      const activeOnly = parsedUrl.searchParams.get("activeOnly") === "true";
      const profiles = activeOnly
        ? await repository.listProfiles(storeId, { activeOnly: true })
        : await repository.ensureStoreDefaultsSeeded(storeId);
      sendJson(res, 200, { storeId, profiles });
      return true;
    }

    if (req.method === "PUT" && pathname === "/api/product-profiles") {
      const body = await readJsonBody(req);
      const validated = storeProductProfileInputSchema.parse(body);
      const saved = await repository.upsertProfile(storeId, validated);
      sendJson(res, 200, { storeId, profile: saved });
      return true;
    }

    if (req.method === "DELETE" && pathname === "/api/product-profiles") {
      const profileKey = (parsedUrl.searchParams.get("profileKey") ?? "").trim();
      if (!profileKey) {
        sendJson(res, 400, { error: { code: "PROFILE_KEY_REQUIRED", message: "profileKey is required." } });
        return true;
      }
      const deleted = await repository.deleteProfile(storeId, profileKey);
      sendJson(res, deleted ? 200 : 404, { storeId, profileKey, deleted });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/product-profiles/import") {
      const body = await readJsonBody(req);
      const parsed = z.object({
        profiles: z.array(storeProductProfileInputSchema).min(1).max(100),
      }).strict().parse(body);
      const saved = await repository.importProfiles(storeId, parsed.profiles);
      sendJson(res, 200, { storeId, count: saved.length, profiles: saved });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/product-profiles/seed-jeminise") {
      const saved = await repository.importProfiles(storeId, buildJeminiseSeedProfiles());
      sendJson(res, 200, { storeId, count: saved.length, profiles: saved });
      return true;
    }

    sendJson(res, 405, { error: { code: "METHOD_NOT_ALLOWED" } });
    return true;
  } catch (error) {
    if (error instanceof z.ZodError) {
      sendJson(res, 400, {
        error: {
          code: "INVALID_PRODUCT_PROFILE",
          message: error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; "),
        },
      });
      return true;
    }
    const message = error instanceof Error ? error.message : "Product profile operation failed";
    sendJson(res, message === "PAYLOAD_TOO_LARGE" ? 413 : 400, {
      error: { code: "PRODUCT_PROFILE_ERROR", message },
    });
    return true;
  }
}
