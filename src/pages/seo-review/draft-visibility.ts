interface DraftScopeInput<T> {
  catalog: readonly T[];
  shopify: ReadonlyMap<string, { status: string }> | undefined;
  filter: string;
  hasShopifyError: boolean;
}

interface DraftScope<T> {
  phase: "checking" | "unavailable" | "ready";
  drafts: readonly T[];
  rows: readonly T[];
}

export function selectDraftScope<T extends { gid: string }>({
  catalog, shopify, filter, hasShopifyError,
}: DraftScopeInput<T>): DraftScope<T> {
  // FFP records the audit outcome. Only a completed Shopify snapshot establishes Draft membership.
  if (!shopify && catalog.length && filter !== "all") {
    return { phase: hasShopifyError ? "unavailable" : "checking", drafts: [], rows: [] };
  }

  const drafts = catalog.filter((row) => shopify?.get(row.gid)?.status === "DRAFT");
  if (filter === "all") return { phase: "ready", drafts, rows: catalog };
  if (filter === "excluded") {
    const rows = catalog.filter((row) => {
      const status = shopify?.get(row.gid)?.status;
      return Boolean(status && status !== "DRAFT");
    });
    return { phase: "ready", drafts, rows };
  }
  return { phase: "ready", drafts, rows: drafts };
}
