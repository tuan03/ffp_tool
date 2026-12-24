import type { StoreConfig } from "../gateway/types";
import type { SeoStoreProfile } from "../src/modules/seo-content";

interface StoreProfileQuery {
  readonly profileId?: string;
  readonly storeId?: string;
  readonly siteDomain?: string;
}

export interface ResolvePipelineStoreProfileInput {
  readonly storeId: string;
  readonly stores: readonly StoreConfig[];
  readonly reloadStores: () => readonly StoreConfig[];
  readonly resolveProfile: (query: StoreProfileQuery) => SeoStoreProfile | undefined;
}

export interface ResolvedPipelineStoreProfile {
  readonly stores: readonly StoreConfig[];
  readonly storeConfig?: StoreConfig;
  readonly storeProfile?: SeoStoreProfile;
}

function resolveFromStores(
  storeId: string,
  stores: readonly StoreConfig[],
  resolveProfile: ResolvePipelineStoreProfileInput["resolveProfile"],
): Omit<ResolvedPipelineStoreProfile, "stores"> {
  const storeConfig = stores.find((store) => store.storeId === storeId);
  return {
    storeConfig,
    storeProfile: resolveProfile({
      profileId: storeConfig?.seoProfileId,
      storeId,
      siteDomain: storeConfig?.shopDomain,
    }),
  };
}

export function resolvePipelineStoreProfile(
  input: ResolvePipelineStoreProfileInput,
): ResolvedPipelineStoreProfile {
  const refreshedStores = input.reloadStores();
  const refreshed = resolveFromStores(input.storeId, refreshedStores, input.resolveProfile);
  return { stores: refreshedStores, ...refreshed };
}

interface DuplicateCheckGuard {
  run<T>(storeId: string, read: (isRetry: boolean) => Promise<T>): Promise<T>;
  reset(storeId: string): void;
}

function isAuthFailure(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "SHOPIFY_AUTH_FAILED";
}

export function createDuplicateCheckGuard(
  invalidate: (storeId: string) => void,
  clock: () => number = Date.now,
): DuplicateCheckGuard {
  const blockedUntil = new Map<string, number>();
  return {
    reset(storeId) {
      blockedUntil.delete(storeId);
    },
    async run(storeId, read) {
      if ((blockedUntil.get(storeId) ?? 0) > clock()) throw new Error("SHOPIFY_AUTH_HOLD");
      try {
        return await read(false);
      } catch (error) {
        if (!isAuthFailure(error)) throw error;
      }
      invalidate(storeId);
      try {
        return await read(true);
      } catch (error) {
        if (!isAuthFailure(error)) throw error;
        blockedUntil.set(storeId, clock() + 30_000);
        throw new Error("SHOPIFY_AUTH_HOLD", { cause: error });
      }
    },
  };
}
