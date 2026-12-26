import http from "node:http";

import { PostgresCustomGptQueue } from "../../custom-gpt-seo/postgres-queue";
import { autoSeoTagContextHash } from "../../seo-worker/auto-seo-tags";
import { handleWorkerHeartbeat, handleWorkerMcp } from "../../seo-worker/mcp-handler";
import { createWorkerWorkflowEngine } from "../../seo-worker/workflow-engine";

const [schema] = process.argv.slice(2);
const databaseUrl = process.env.SEO_QUEUE_TEST_DATABASE_URL;
if (!databaseUrl || !/^seo_worker_http_[a-f0-9]{32}$/.test(schema ?? "")) throw new Error("TEST_CONFIGURATION_REQUIRED");
const queue = new PostgresCustomGptQueue({ databaseUrl, schema });
await queue.initialize();
const engine = createWorkerWorkflowEngine(queue.workers, {
  checkSource: async () => undefined,
  downloadImage: async () => ({ bytes: Buffer.from("png"), contentType: "image/png", extension: "png" }),
  tagContext: async (storeId, productId) => {
    const context = {
      version: 1 as const, storeId, productId,
      originalTags: [], protectedTags: [], variantOptions: [], collectionRules: [],
    };
    return { ...context, sourceHash: autoSeoTagContextHash(context) };
  },
});
const server = http.createServer((request, response) => {
  if (request.url === "/mcp/seo-worker/heartbeat") {
    void handleWorkerHeartbeat(request, response, queue.workers);
    return;
  }
  void handleWorkerMcp(request, response, queue.workers, engine);
});
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address !== "string") process.send?.({ port: address.port });
});
