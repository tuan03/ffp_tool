import { resolveStoreProfile } from "../src/modules/seo-content";

import { GatewayError } from "./errors";
import { normalizeShopDomain, type StoreRegistry } from "./store-registry";
import type { ShopifyGraphqlClient } from "./shopify-graphql-client";
import type { TokenProvider } from "./token-provider";
import type { StoreAuthConfig, StoreConfig, StoreProxyConfig } from "./types";
import { toStoreSummary, type GatewayStoreSummary } from "./operations/store-management";
import { evictProxyAgent } from "./proxy-transport";
import { persistStoreToConfigFile, removeStoreFromConfigFile } from "./store-config-loader";

export type StoreAuthInput =
  | {
      readonly type: "static_access_token";
      readonly accessToken: string;
    }
  | {
      readonly type: "client_credentials";
      readonly clientId: string;
      readonly clientSecret: string;
    };

export interface RegisterStoreInput {
  readonly storeId: string;
  readonly seoProfileId?: string;
  readonly shopDomain: string;
  readonly apiVersion?: string;
  readonly auth: StoreAuthInput;
  readonly proxy?: StoreProxyConfig;
  readonly skipVerify?: boolean;
  readonly productTypes?: readonly string[];
  readonly defaultProductType?: string;
}

export interface UpdateStoreCredentialsInput {
  readonly storeId: string;
  readonly seoProfileId?: string;
  readonly shopDomain?: string;
  readonly auth?: StoreAuthInput;
  readonly proxy?: StoreProxyConfig | null;
  readonly apiVersion?: string;
  readonly skipVerify?: boolean;
  readonly productTypes?: readonly string[];
  readonly defaultProductType?: string;
}

export interface StoreRegistrationResult {
  readonly store: GatewayStoreSummary;
  readonly registered: boolean;
}

export interface StoreUpdateResult {
  readonly store: GatewayStoreSummary;
  readonly updated: boolean;
}

export interface StoreDisconnectResult {
  readonly storeId: string;
  readonly disconnected: boolean;
}

export interface StoreControlPlaneOptions {
  readonly storeRegistry: StoreRegistry;
  readonly tokenProvider: TokenProvider;
  readonly graphqlClient: ShopifyGraphqlClient;
  readonly persistConfigFile?: string | boolean;
}

const PREFLIGHT_STORE_CONNECTION_QUERY = `
  query StoreConnectionTest {
    shop {
      id
      name
      myshopifyDomain
    }
  }
`;

interface PreflightShopQueryResponse {
  readonly shop?: {
    readonly id?: string | null;
    readonly name?: string | null;
    readonly myshopifyDomain?: string | null;
  } | null;
}

function mapAuthInputToStoreAuthConfig(auth: StoreAuthInput): StoreAuthConfig {
  if (!auth || typeof auth !== "object") {
    throw new GatewayError("Authentication configuration is required", "SHOPIFY_INVALID_INPUT", 400);
  }

  if (auth.type === "static_access_token") {
    const token = typeof auth.accessToken === "string" ? auth.accessToken.trim() : "";
    if (!token) {
      throw new GatewayError("accessToken cannot be empty", "SHOPIFY_INVALID_INPUT", 400);
    }
    return {
      type: "static",
      staticToken: token,
    };
  }

  if (auth.type === "client_credentials") {
    const clientId = typeof auth.clientId === "string" ? auth.clientId.trim() : "";
    const clientSecret = typeof auth.clientSecret === "string" ? auth.clientSecret.trim() : "";
    if (!clientId) {
      throw new GatewayError("clientId cannot be empty", "SHOPIFY_INVALID_INPUT", 400);
    }
    if (!clientSecret) {
      throw new GatewayError("clientSecret cannot be empty", "SHOPIFY_INVALID_INPUT", 400);
    }
    return {
      type: "client_credentials",
      clientId,
      clientSecret,
    };
  }

  throw new GatewayError("Unsupported authentication type", "SHOPIFY_INVALID_INPUT", 400);
}

function normalizeSeoProfileId(seoProfileId: string | undefined): string | undefined {
  if (seoProfileId === undefined) return undefined;
  const normalized = seoProfileId.trim();
  if (!normalized) {
    throw new GatewayError("seoProfileId cannot be empty", "SHOPIFY_INVALID_INPUT", 400);
  }
  const profile = resolveStoreProfile({ profileId: normalized });
  if (!profile) {
    throw new GatewayError(`Unknown SEO profile: ${normalized}`, "SHOPIFY_INVALID_INPUT", 400);
  }
  return profile.profileId;
}

/**
 * Server-only Store Control Plane.
 * Manages store onboarding, credential storage, preflight verification,
 * and token cache invalidation.
 * Not exposed to the React browser module.
 */
export class StoreControlPlane {
  private readonly storeRegistry: StoreRegistry;
  private readonly tokenProvider: TokenProvider;
  private readonly graphqlClient: ShopifyGraphqlClient;
  private readonly verifiedStoreIds = new Set<string>();
  private readonly persistConfigFile?: string | boolean;

  public constructor(options: StoreControlPlaneOptions) {
    this.storeRegistry = options.storeRegistry;
    this.tokenProvider = options.tokenProvider;
    this.graphqlClient = options.graphqlClient;
    this.persistConfigFile = options.persistConfigFile;
  }

  /**
   * Preflight verifies credentials against Shopify Admin GraphQL before persisting.
   */
  private async verifyStoreCredentials(storeConfig: StoreConfig): Promise<void> {
    try {
      const response = await this.graphqlClient.query<PreflightShopQueryResponse>(
        storeConfig,
        PREFLIGHT_STORE_CONNECTION_QUERY,
        {},
        { isWrite: false },
      );

      if (!response?.shop?.id && !response?.shop?.myshopifyDomain) {
        throw new GatewayError(
          "Shopify preflight connection test returned empty shop response",
          "SHOPIFY_AUTH_FAILED",
          401,
        );
      }
    } catch (err: unknown) {
      // Invalidate token cache in case a bad/half-exchanged token was cached
      this.tokenProvider.invalidate?.(storeConfig.storeId);

      if (err instanceof GatewayError) {
        throw err;
      }

      // Ensure no raw secrets are leaked in the error
      throw new GatewayError(
        "Shopify credential preflight verification failed",
        "SHOPIFY_AUTH_FAILED",
        401,
        undefined,
        err,
      );
    }
  }

  /**
   * Safely discovers distinct product types configured on Shopify without throwing errors.
   */
  private async discoverShopifyProductTypes(storeConfig: StoreConfig): Promise<string[]> {
    try {
      const response = await this.graphqlClient.query<{
        productTypes?: { edges?: ReadonlyArray<{ node?: string | null }> | null };
      }>(
        storeConfig,
        `query GetProductTypes { productTypes(first: 50) { edges { node } } }`,
        {},
        { isWrite: false },
      );
      return (response.productTypes?.edges ?? [])
        .map((e) => e?.node?.trim())
        .filter((t): t is string => Boolean(t));
    } catch {
      return [];
    }
  }

  /**
   * Registers a store after strict domain normalization and preflight credential verification.
   */
  public async registerStore(input: RegisterStoreInput): Promise<StoreRegistrationResult> {
    if (!input || typeof input !== "object") {
      throw new GatewayError("Registration input must be an object", "SHOPIFY_INVALID_INPUT", 400);
    }

    const storeId = typeof input.storeId === "string" ? input.storeId.trim() : "";
    if (!storeId) {
      throw new GatewayError("storeId is required for store registration", "SHOPIFY_INVALID_INPUT", 400);
    }

    if (await this.storeRegistry.hasStore(storeId)) {
      throw new GatewayError(
        `Store ID '${storeId}' đã tồn tại. Vui lòng dùng chức năng Chỉnh sửa store hoặc chọn Store ID khác.`,
        "SHOPIFY_INVALID_INPUT",
        409,
      );
    }

    const normalizedDomain = normalizeShopDomain(input.shopDomain);
    const storeAuth = mapAuthInputToStoreAuthConfig(input.auth);
    const apiVersion =
      typeof input.apiVersion === "string" && input.apiVersion.trim() !== ""
        ? input.apiVersion.trim()
        : "2026-07";

    const candidateConfig: StoreConfig = {
      storeId,
      seoProfileId: normalizeSeoProfileId(input.seoProfileId),
      shopDomain: normalizedDomain,
      apiVersion,
      auth: storeAuth,
      proxy: input.proxy,
    };

    // If re-registering existing store, invalidate existing cache first
    this.tokenProvider.invalidate?.(storeId);

    // Preflight verification before persisting
    let discoveredTypes: string[] = [];
    if (input.skipVerify !== true) {
      await this.verifyStoreCredentials(candidateConfig);
      discoveredTypes = await this.discoverShopifyProductTypes(candidateConfig);
    }

    const mergedProductTypes =
      input.productTypes && input.productTypes.length > 0
        ? input.productTypes
        : discoveredTypes.length > 0
        ? discoveredTypes
        : undefined;

    const defaultProductType =
      input.defaultProductType ||
      (mergedProductTypes && mergedProductTypes.length > 0 ? mergedProductTypes[0] : undefined);

    const finalConfig: StoreConfig = {
      ...candidateConfig,
      productTypes: mergedProductTypes,
      defaultProductType,
    };

    // Persist to registry
    try {
      await this.storeRegistry.registerStore(finalConfig);
    } catch (persistErr: unknown) {
      this.tokenProvider.invalidate?.(storeId);
      throw persistErr;
    }

    await this.persistStoreToConfigFile(finalConfig);

    this.verifiedStoreIds.add(finalConfig.storeId);

    return {
      store: toStoreSummary(finalConfig, true),
      registered: true,
    };
  }

  private async persistStoreToConfigFile(storeConfig: StoreConfig): Promise<void> {
    if (this.persistConfigFile) {
      try {
        const file = typeof this.persistConfigFile === "string" ? this.persistConfigFile : "stores.local.json";
        await persistStoreToConfigFile(storeConfig, { configFile: file });
      } catch (fileErr: unknown) {
        // Non-fatal warning if persisting to file fails
        console.warn("[StoreControlPlane] Warning: Failed to persist store to config file:", fileErr);
      }
    }
  }

  /**
   * Updates credentials for an existing store after preflight verification.
   */
  public async updateStoreCredentials(
    input: UpdateStoreCredentialsInput,
  ): Promise<StoreUpdateResult> {
    if (!input || typeof input !== "object") {
      throw new GatewayError("Update input must be an object", "SHOPIFY_INVALID_INPUT", 400);
    }

    const storeId = typeof input.storeId === "string" ? input.storeId.trim() : "";
    if (!storeId) {
      throw new GatewayError("storeId is required", "SHOPIFY_INVALID_INPUT", 400);
    }

    const existing = await this.storeRegistry.getStore(storeId);
    if (!existing) {
      throw new GatewayError(`Store not found: ${storeId}`, "SHOPIFY_NOT_FOUND", 404);
    }

    const shopDomain =
      typeof input.shopDomain === "string" && input.shopDomain.trim() !== ""
        ? normalizeShopDomain(input.shopDomain)
        : existing.shopDomain;

    let storeAuth = existing.auth;
    if (input.auth) {
      if (input.auth.type === "client_credentials") {
        const clientId = input.auth.clientId?.trim() || existing.auth.clientId || "";
        const clientSecret = input.auth.clientSecret?.trim() || existing.auth.clientSecret || "";
        if (!clientId || !clientSecret) {
          throw new GatewayError("clientId and clientSecret are required", "SHOPIFY_INVALID_INPUT", 400);
        }
        storeAuth = { type: "client_credentials", clientId, clientSecret };
      } else if (input.auth.type === "static_access_token") {
        const token = input.auth.accessToken?.trim() || existing.auth.staticToken || "";
        if (!token) {
          throw new GatewayError("accessToken cannot be empty", "SHOPIFY_INVALID_INPUT", 400);
        }
        storeAuth = { type: "static", staticToken: token };
      }
    }

    let proxyConfig = existing.proxy;
    if (input.proxy === null) {
      proxyConfig = undefined;
    } else if (input.proxy !== undefined) {
      const pUrl = input.proxy.url?.trim();
      if (pUrl) {
        const pPassword =
          input.proxy.password !== undefined && input.proxy.password.trim() !== ""
            ? input.proxy.password.trim()
            : existing.proxy?.password;
        proxyConfig = {
          url: pUrl,
          username: input.proxy.username?.trim() || undefined,
          password: pPassword || undefined,
          failClosed: input.proxy.failClosed !== false,
        };
      } else {
        proxyConfig = undefined;
      }
    }

    const apiVersion =
      typeof input.apiVersion === "string" && input.apiVersion.trim() !== ""
        ? input.apiVersion.trim()
        : existing.apiVersion;

    const mergedProductTypes =
      input.productTypes !== undefined ? input.productTypes : existing.productTypes;

    const defaultProductType =
      input.defaultProductType !== undefined ? input.defaultProductType : existing.defaultProductType;

    const seoProfileId =
      input.seoProfileId !== undefined ? normalizeSeoProfileId(input.seoProfileId) : existing.seoProfileId;

    const candidateConfig: StoreConfig = {
      ...existing,
      seoProfileId,
      shopDomain,
      apiVersion,
      auth: storeAuth,
      proxy: proxyConfig,
      productTypes: mergedProductTypes,
      defaultProductType,
    };

    // Invalidate token cache before testing new credentials
    this.tokenProvider.invalidate?.(storeId);

    // Preflight verification with new credentials
    if (input.skipVerify !== true) {
      await this.verifyStoreCredentials(candidateConfig);
    }

    // Update in store registry
    try {
      await this.storeRegistry.updateStore(candidateConfig);
    } catch (persistErr: unknown) {
      this.tokenProvider.invalidate?.(storeId);
      throw persistErr;
    }

    const proxyChanged =
      (existing.proxy?.url ?? "") !== (candidateConfig.proxy?.url ?? "") ||
      (existing.proxy?.username ?? "") !== (candidateConfig.proxy?.username ?? "") ||
      (existing.proxy?.password ?? "") !== (candidateConfig.proxy?.password ?? "");
    if (existing.proxy?.url && proxyChanged) {
      evictProxyAgent(existing.proxy);
    }

    await this.persistStoreToConfigFile(candidateConfig);

    this.verifiedStoreIds.add(candidateConfig.storeId);

    return {
      store: toStoreSummary(candidateConfig, true),
      updated: true,
    };
  }

  /**
   * Disconnects a store from the registry and purges cached tokens.
   */
  public async disconnectStore(storeId: string): Promise<StoreDisconnectResult> {
    const trimmedId = typeof storeId === "string" ? storeId.trim() : "";
    if (!trimmedId) {
      throw new GatewayError("storeId is required", "SHOPIFY_INVALID_INPUT", 400);
    }

    this.verifiedStoreIds.delete(trimmedId);

    // Invalidate token cache before removal
    this.tokenProvider.invalidate?.(trimmedId);

    const existing = await this.storeRegistry.getStore(trimmedId);
    if (existing?.proxy?.url) {
      evictProxyAgent(existing.proxy);
    }

    const exists = await this.storeRegistry.hasStore(trimmedId);
    if (exists) {
      await this.storeRegistry.removeStore(trimmedId);
      if (this.persistConfigFile) {
        try {
          const file = typeof this.persistConfigFile === "string" ? this.persistConfigFile : "stores.local.json";
          await removeStoreFromConfigFile(trimmedId, { configFile: file });
        } catch {
          // ignore file remove error
        }
      }
    }

    // Invalidate token cache after removal
    this.tokenProvider.invalidate?.(trimmedId);

    return {
      storeId: trimmedId,
      disconnected: exists,
    };
  }

  /**
   * Preflight tests store credentials against Shopify without registering or persisting.
   */
  public async testStoreConnection(
    input: RegisterStoreInput | UpdateStoreCredentialsInput,
  ): Promise<{
    connected: boolean;
    shopDomain: string;
    storeId: string;
    usingProxy: boolean;
    proxyHost?: string;
    productTypes?: readonly string[];
    defaultProductType?: string;
  }> {
    if (!input || typeof input !== "object") {
      throw new GatewayError("Input must be an object", "SHOPIFY_INVALID_INPUT", 400);
    }
    const storeId = typeof input.storeId === "string" ? input.storeId.trim() : "test-store";
    const existing = await this.storeRegistry.getStore(storeId);
    const normalizedDomain =
      input.shopDomain && input.shopDomain.trim()
        ? normalizeShopDomain(input.shopDomain)
        : existing?.shopDomain;

    if (!normalizedDomain) {
      throw new GatewayError("shopDomain is required", "SHOPIFY_INVALID_INPUT", 400);
    }

    let storeAuth: StoreAuthConfig;
    if (input.auth) {
      if (input.auth.type === "client_credentials") {
        const clientId = input.auth.clientId?.trim() || existing?.auth.clientId || "";
        const clientSecret = input.auth.clientSecret?.trim() || existing?.auth.clientSecret || "";
        if (!clientId || !clientSecret) {
          throw new GatewayError("clientId and clientSecret are required", "SHOPIFY_INVALID_INPUT", 400);
        }
        storeAuth = { type: "client_credentials", clientId, clientSecret };
      } else {
        const token = input.auth.accessToken?.trim() || existing?.auth.staticToken || "";
        if (!token) {
          throw new GatewayError("accessToken cannot be empty", "SHOPIFY_INVALID_INPUT", 400);
        }
        storeAuth = { type: "static", staticToken: token };
      }
    } else if (existing) {
      storeAuth = existing.auth;
    } else {
      throw new GatewayError("Authentication configuration is required", "SHOPIFY_INVALID_INPUT", 400);
    }

    const apiVersion =
      typeof input.apiVersion === "string" && input.apiVersion.trim() !== ""
        ? input.apiVersion.trim()
        : existing?.apiVersion || "2026-07";

    let proxyConfig: StoreProxyConfig | undefined =
      input.proxy !== undefined
        ? (input.proxy === null ? undefined : input.proxy)
        : existing?.proxy;

    if (proxyConfig && !proxyConfig.password && existing?.proxy?.password) {
      proxyConfig = {
        ...proxyConfig,
        password: existing.proxy.password,
      };
    }

    const candidateConfig: StoreConfig = {
      storeId,
      seoProfileId:
        input.seoProfileId !== undefined
          ? normalizeSeoProfileId(input.seoProfileId)
          : existing?.seoProfileId,
      shopDomain: normalizedDomain,
      apiVersion,
      auth: storeAuth,
      proxy: proxyConfig,
    };

    await this.verifyStoreCredentials(candidateConfig);
    const discoveredTypes = await this.discoverShopifyProductTypes(candidateConfig);
    const mergedTypes =
      input.productTypes && input.productTypes.length > 0
        ? input.productTypes
        : discoveredTypes.length > 0
        ? discoveredTypes
        : undefined;

    let proxyHost: string | undefined;
    if (proxyConfig?.url) {
      try {
        proxyHost = new URL(proxyConfig.url).host;
      } catch {
        proxyHost = undefined;
      }
    }

    return {
      connected: true,
      shopDomain: normalizedDomain,
      storeId,
      usingProxy: Boolean(proxyConfig?.url),
      proxyHost,
      productTypes: mergedTypes,
      defaultProductType: input.defaultProductType || mergedTypes?.[0],
    };
  }

  /**
   * Resolves saved proxy credentials for server-side proxy checks during store edits
   * without ever exposing stored passwords back to the browser.
   */
  public async resolveProxyForCheck(input: {
    readonly storeId?: string;
    readonly url: string;
    readonly username?: string;
    readonly password?: string;
  }): Promise<{ readonly url: string; readonly username?: string; readonly password?: string; readonly usedSavedPassword: boolean }> {
    const trimmedUrl = input.url.trim();
    const trimmedUser = input.username?.trim() || undefined;
    const trimmedPass = input.password?.trim() || undefined;
    if (trimmedPass || !input.storeId?.trim()) {
      return { url: trimmedUrl, username: trimmedUser, password: trimmedPass, usedSavedPassword: false };
    }
    const existing = await this.storeRegistry.getStore(input.storeId.trim());
    if (!existing?.proxy?.password) {
      return { url: trimmedUrl, username: trimmedUser, password: undefined, usedSavedPassword: false };
    }
    let sameHost = existing.proxy.url.trim() === trimmedUrl;
    if (!sameHost) {
      try {
        sameHost = new URL(existing.proxy.url).host === new URL(trimmedUrl).host;
      } catch {
        sameHost = false;
      }
    }
    if (!sameHost) {
      return { url: trimmedUrl, username: trimmedUser, password: undefined, usedSavedPassword: false };
    }
    return {
      url: trimmedUrl,
      username: trimmedUser ?? existing.proxy.username,
      password: existing.proxy.password,
      usedSavedPassword: true,
    };
  }

  /**
   * Retrieves a sanitized store summary (never exposes secrets or tokens).
   */
  public async getStore(storeId: string): Promise<{ store: GatewayStoreSummary | null }> {
    const trimmedId = typeof storeId === "string" ? storeId.trim() : "";
    if (!trimmedId) {
      throw new GatewayError("storeId is required", "SHOPIFY_INVALID_INPUT", 400);
    }

    const store = await this.storeRegistry.getStore(trimmedId);
    if (!store) {
      return { store: null };
    }
    const resolvedProfileId =
      store.seoProfileId ?? resolveStoreProfile({ storeId: store.storeId, siteDomain: store.shopDomain })?.profileId;
    return {
      store: toStoreSummary(
        resolvedProfileId ? { ...store, seoProfileId: resolvedProfileId } : store,
        this.verifiedStoreIds.has(trimmedId) ? true : undefined,
      ),
    };
  }

  /**
   * Lists all stores with sanitized summaries (never exposes secrets or tokens).
   */
  public async listStores(): Promise<{ stores: readonly GatewayStoreSummary[]; total: number }> {
    const all = await this.storeRegistry.listStores();
    const summaries = all.map((s) =>
      toStoreSummary(s, this.verifiedStoreIds.has(s.storeId) ? true : undefined),
    );
    return {
      stores: summaries,
      total: summaries.length,
    };
  }
}
