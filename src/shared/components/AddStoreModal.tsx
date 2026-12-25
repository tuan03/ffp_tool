import { useEffect, useState } from "react";

import { AppIcon } from "./AppIcon";
import { useDialogFocus } from "../hooks/useDialogFocus";
import { parseProxyInput, previewShopifyDomain } from "../utils/store-form-helpers";

export interface AddedStoreInfo {
  readonly storeId: string;
  readonly shopDomain: string;
  readonly seoProfileId?: string;
  readonly productTypes?: readonly string[];
  readonly defaultProductType?: string;
}

interface SeoProfileOption {
  readonly profileId: string;
  readonly profileVersion: string;
  readonly storeName: string;
  readonly niche: string;
}

export interface AddStoreModalProps {
  readonly isOpen: boolean;
  readonly onClose: () => void;
  readonly onStoreAdded: (store: AddedStoreInfo) => void;
  readonly onStoreUpdated?: (store: AddedStoreInfo) => void;
  readonly editStoreId?: string | null;
}

const fieldInput =
  "h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 shadow-2xs transition placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/15 disabled:opacity-55 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100";
const fieldLabel = "grid gap-1 text-xs font-medium text-slate-700 dark:text-slate-300";
const fieldHint = "text-[11px] leading-snug text-slate-500 dark:text-slate-400";

export function AddStoreModal({
  isOpen,
  onClose,
  onStoreAdded,
  onStoreUpdated,
  editStoreId,
}: AddStoreModalProps): React.JSX.Element | null {
  const isEditMode = Boolean(editStoreId);

  const [storeId, setStoreId] = useState("");
  const [storeIdTouched, setStoreIdTouched] = useState(false);
  const [shopDomain, setShopDomain] = useState("");
  const [seoProfileId, setSeoProfileId] = useState("");
  const [seoProfiles, setSeoProfiles] = useState<readonly SeoProfileOption[]>([]);
  const [productTypesInput, setProductTypesInput] = useState("");
  const [authType, setAuthType] = useState<"client_credentials" | "static_access_token">("client_credentials");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [accessToken, setAccessToken] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const [enableProxy, setEnableProxy] = useState(true);
  const [proxyUrl, setProxyUrl] = useState("");
  const [proxyUsername, setProxyUsername] = useState("");
  const [proxyPassword, setProxyPassword] = useState("");
  const [showProxyPassword, setShowProxyPassword] = useState(false);
  const [proxyAutoSplitNotice, setProxyAutoSplitNotice] = useState(false);

  const [isLoading, setIsLoading] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  const [isTestingProxy, setIsTestingProxy] = useState(false);
  const [isLoadingDetails, setIsLoadingDetails] = useState(false);
  const [isLoadingProfiles, setIsLoadingProfiles] = useState(false);
  const [proxyCheckResult, setProxyCheckResult] = useState<{
    success: boolean;
    ip?: string;
    country?: string;
    latencyMs?: number;
    usedSavedPassword?: boolean;
    error?: string;
  } | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ type: "success" | "warning" | "error"; text: string } | null>(null);
  const dialogRef = useDialogFocus({ isOpen, onClose: handleClose });

  useEffect(() => {
    if (!isOpen) return;
    let isMounted = true;
    setIsLoadingProfiles(true);
    void fetch("/api/stores/seo-profiles")
      .then(async (response) => {
        const payload: unknown = await response.json();
        if (!response.ok || !payload || typeof payload !== "object") {
          throw new Error("Không tải được danh sách SEO profile.");
        }
        const profiles = (payload as { data?: { profiles?: unknown } }).data?.profiles;
        if (!Array.isArray(profiles)) {
          throw new Error("Danh sách SEO profile không hợp lệ.");
        }
        const validProfiles = profiles.filter((profile): profile is SeoProfileOption => {
          if (!profile || typeof profile !== "object") return false;
          const candidate = profile as Record<string, unknown>;
          return (
            typeof candidate.profileId === "string" &&
            typeof candidate.profileVersion === "string" &&
            typeof candidate.storeName === "string" &&
            typeof candidate.niche === "string"
          );
        });
        if (isMounted) setSeoProfiles(validProfiles);
      })
      .catch(() => {
        if (isMounted) {
          setSeoProfiles([]);
          setStatusMessage({
            type: "error",
            text: "Không tải được danh sách SEO profile. Kiểm tra kết nối Gateway rồi thử lại.",
          });
        }
      })
      .finally(() => {
        if (isMounted) setIsLoadingProfiles(false);
      });
    return () => {
      isMounted = false;
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) {
      resetForm();
      return;
    }
    if (!editStoreId) {
      resetForm();
      return;
    }

    let isMounted = true;
    async function loadStoreDetails() {
      setIsLoadingDetails(true);
      setStatusMessage(null);
      try {
        const res = await fetch(`/api/stores/get?storeId=${encodeURIComponent(editStoreId!)}`);
        const json = await res.json();
        if (isMounted && json.success && json.data?.store) {
          const s = json.data.store;
          setStoreId(s.storeId || editStoreId!);
          setStoreIdTouched(true);
          setShopDomain(s.shopDomain || "");
          setSeoProfileId(s.seoProfileId || "");
          setProductTypesInput(Array.isArray(s.productTypes) ? s.productTypes.join(", ") : "");
          setAuthType(s.authType === "static" ? "static_access_token" : "client_credentials");
          setClientId(s.clientId || "");
          setClientSecret("");
          setAccessToken("");
          setEnableProxy(Boolean(s.hasProxy || s.proxyUrl));
          setProxyUrl(s.proxyUrl || "");
          setProxyUsername(s.proxyUsername || "");
          setProxyPassword("");
          setProxyAutoSplitNotice(false);
          setProxyCheckResult(null);
        }
      } catch (err) {
        if (isMounted) {
          setStatusMessage({
            type: "error",
            text: err instanceof Error ? err.message : "Không tải được thông tin store.",
          });
        }
      } finally {
        if (isMounted) setIsLoadingDetails(false);
      }
    }
    void loadStoreDetails();
    return () => {
      isMounted = false;
    };
  }, [isOpen, editStoreId]);

  if (!isOpen) return null;

  function resetForm(): void {
    setStoreId("");
    setStoreIdTouched(false);
    setShopDomain("");
    setSeoProfileId("");
    setProductTypesInput("");
    setAuthType("client_credentials");
    setClientId("");
    setClientSecret("");
    setAccessToken("");
    setShowSecret(false);
    setEnableProxy(true);
    setProxyUrl("");
    setProxyUsername("");
    setProxyPassword("");
    setShowProxyPassword(false);
    setProxyAutoSplitNotice(false);
    setStatusMessage(null);
    setProxyCheckResult(null);
    setIsTestingProxy(false);
    setIsLoadingDetails(false);
  }

  function handleClose(): void {
    if (isLoading || isTesting || isTestingProxy) return;
    resetForm();
    onClose();
  }

  function handleShopDomainChange(rawValue: string): void {
    setShopDomain(rawValue);
    if (!isEditMode && !storeIdTouched) {
      const preview = previewShopifyDomain(rawValue);
      if (preview) {
        setStoreId(preview.handle.replace(/[^a-z0-9_-]/g, ""));
      }
    }
  }

  function handleProxyUrlChange(rawValue: string): void {
    setProxyCheckResult(null);
    const parsed = parseProxyInput(rawValue);
    if (parsed && parsed.didSplitCredentials) {
      setProxyUrl(parsed.url);
      if (parsed.username !== undefined) setProxyUsername(parsed.username);
      if (parsed.password !== undefined) setProxyPassword(parsed.password);
      setProxyAutoSplitNotice(true);
      return;
    }
    setProxyAutoSplitNotice(false);
    setProxyUrl(rawValue);
  }

  function getNormalizedProxyUrl(): string {
    const trimmed = proxyUrl.trim();
    if (!trimmed) return "";
    const parsed = parseProxyInput(trimmed);
    return parsed ? parsed.url : trimmed;
  }

  async function handleCheckProxy(): Promise<void> {
    const normalizedUrl = getNormalizedProxyUrl();
    if (!normalizedUrl) {
      setProxyCheckResult({
        success: false,
        error: "Vui lòng nhập Proxy URL (hoặc dán chuỗi ip:port:user:pass) trước khi kiểm tra.",
      });
      return;
    }
    if (normalizedUrl !== proxyUrl.trim()) {
      setProxyUrl(normalizedUrl);
    }

    setIsTestingProxy(true);
    setProxyCheckResult(null);

    try {
      const res = await fetch("/api/proxy/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          storeId: isEditMode ? (editStoreId || storeId.trim()) : undefined,
          url: normalizedUrl,
          username: proxyUsername.trim() || undefined,
          password: proxyPassword.trim() || undefined,
        }),
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        setProxyCheckResult({
          success: false,
          latencyMs: data.data?.latencyMs,
          usedSavedPassword: Boolean(data.data?.usedSavedPassword),
          error: data.error?.message || "Kiểm tra proxy thất bại.",
        });
        return;
      }

      setProxyCheckResult({
        success: true,
        ip: data.data.ip,
        country: data.data.country,
        latencyMs: data.data.latencyMs,
        usedSavedPassword: Boolean(data.data.usedSavedPassword),
      });
    } catch (err: unknown) {
      setProxyCheckResult({
        success: false,
        error: err instanceof Error ? err.message : "Lỗi mạng khi kiểm tra proxy.",
      });
    } finally {
      setIsTestingProxy(false);
    }
  }

  function buildPayload(testOnly: boolean) {
    const trimmedId = storeId.trim().toLowerCase();
    const trimmedDomain = shopDomain.trim();
    const normalizedProxyUrl = getNormalizedProxyUrl();

    let auth: Record<string, unknown> | undefined;
    if (isEditMode) {
      if (authType === "client_credentials") {
        if (clientId.trim() || clientSecret.trim()) {
          auth = {
            type: "client_credentials",
            clientId: clientId.trim() || undefined,
            clientSecret: clientSecret.trim() || undefined,
          };
        }
      } else if (accessToken.trim()) {
        auth = {
          type: "static_access_token",
          accessToken: accessToken.trim(),
        };
      }
    } else {
      auth =
        authType === "client_credentials"
          ? {
              type: "client_credentials",
              clientId: clientId.trim(),
              clientSecret: clientSecret.trim(),
            }
          : {
              type: "static_access_token",
              accessToken: accessToken.trim(),
            };
    }

    const proxy = enableProxy
      ? normalizedProxyUrl
        ? {
            url: normalizedProxyUrl,
            username: proxyUsername.trim() || undefined,
            password: proxyPassword.trim() || undefined,
            failClosed: true,
          }
        : undefined
      : isEditMode
        ? null
        : undefined;

    const parsedProductTypes = productTypesInput
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    return {
      storeId: trimmedId,
      shopDomain: trimmedDomain || undefined,
      seoProfileId: seoProfileId.trim() || undefined,
      auth,
      proxy,
      testOnly,
      productTypes: parsedProductTypes.length > 0 ? parsedProductTypes : undefined,
      defaultProductType: parsedProductTypes.length > 0 ? parsedProductTypes[0] : undefined,
    };
  }

  function validateInput(): string | null {
    if (!storeId.trim()) return "Vui lòng nhập Store ID (ví dụ: dizzy).";
    if (!isEditMode && !shopDomain.trim()) return "Vui lòng nhập Shopify Domain (ví dụ: dizzy.myshopify.com).";
    if (!seoProfileId.trim()) return "Vui lòng chọn SEO profile cho store.";

    if (!isEditMode) {
      if (authType === "client_credentials") {
        if (!clientId.trim()) return "Vui lòng nhập Client ID từ Shopify Partner App.";
        if (!clientSecret.trim()) return "Vui lòng nhập Client Secret từ Shopify Partner App.";
      } else if (!accessToken.trim()) {
        return "Vui lòng nhập Access Token (shpat_...).";
      }
    }

    if (enableProxy && !getNormalizedProxyUrl()) {
      return "Vui lòng nhập Proxy URL (hoặc tắt công tắc Proxy nếu đây là store test).";
    }
    return null;
  }

  async function handleTestConnection(): Promise<void> {
    const errorMsg = validateInput();
    if (errorMsg) {
      setStatusMessage({ type: "error", text: errorMsg });
      return;
    }

    const normalizedProxyUrl = getNormalizedProxyUrl();
    if (enableProxy && normalizedProxyUrl && normalizedProxyUrl !== proxyUrl.trim()) {
      setProxyUrl(normalizedProxyUrl);
    }

    setIsTesting(true);
    setStatusMessage(null);

    try {
      const payload = buildPayload(true);
      const endpoint = isEditMode ? "/api/stores/update" : "/api/stores/register";
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error?.message || "Kiểm tra kết nối thất bại.");
      }

      const discovered = (data.data?.productTypes as string[]) || [];
      const discoveredText =
        discovered.length > 0
          ? ` · Quét được ${discovered.length} loại SP (${discovered.slice(0, 3).join(", ")}${discovered.length > 3 ? "…" : ""})`
          : "";
      const usingProxy = Boolean(data.data?.usingProxy);
      const proxyHost = typeof data.data?.proxyHost === "string" ? data.data.proxyHost : "";
      const routeText = usingProxy
        ? `Đi qua Proxy (${proxyHost || normalizedProxyUrl})`
        : "Cảnh báo: đang gọi TRỰC TIẾP không qua Proxy";

      setStatusMessage({
        type: usingProxy ? "success" : "warning",
        text: `Kết nối thành công tới ${data.data?.shopDomain || shopDomain} · ${routeText}${discoveredText}.`,
      });

      if (!productTypesInput.trim() && discovered.length > 0) {
        setProductTypesInput(discovered.join(", "));
      }
    } catch (err: unknown) {
      setStatusMessage({
        type: "error",
        text: err instanceof Error ? err.message : "Không thể kết nối với Shopify.",
      });
    } finally {
      setIsTesting(false);
    }
  }

  async function handleSubmit(event: React.FormEvent): Promise<void> {
    event.preventDefault();

    const errorMsg = validateInput();
    if (errorMsg) {
      setStatusMessage({ type: "error", text: errorMsg });
      return;
    }

    setIsLoading(true);
    setStatusMessage(null);

    try {
      const payload = buildPayload(false);
      const endpoint = isEditMode ? "/api/stores/update" : "/api/stores/register";
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error?.message || (isEditMode ? "Cập nhật store thất bại." : "Đăng ký store thất bại."));
      }

      const registeredStore = data.data?.store;
      const finalStoreId = registeredStore?.storeId || storeId.trim().toLowerCase();
      const finalShopDomain = registeredStore?.shopDomain || shopDomain.trim().toLowerCase();
      const finalSeoProfileId = registeredStore?.seoProfileId || seoProfileId.trim();
      const parsedTypes = productTypesInput
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const finalProductTypes =
        registeredStore?.productTypes || (parsedTypes.length > 0 ? parsedTypes : undefined);
      const finalDefaultType = registeredStore?.defaultProductType || finalProductTypes?.[0];

      resetForm();
      if (isEditMode) {
        onStoreUpdated?.({
          storeId: finalStoreId,
          shopDomain: finalShopDomain,
          seoProfileId: finalSeoProfileId,
          productTypes: finalProductTypes,
          defaultProductType: finalDefaultType,
        });
      } else {
        onStoreAdded({
          storeId: finalStoreId,
          shopDomain: finalShopDomain,
          seoProfileId: finalSeoProfileId,
          productTypes: finalProductTypes,
          defaultProductType: finalDefaultType,
        });
      }
      onClose();
    } catch (err: unknown) {
      setStatusMessage({
        type: "error",
        text:
          err instanceof Error
            ? err.message
            : isEditMode
              ? "Không thể cập nhật store."
              : "Không thể đăng ký store.",
      });
    } finally {
      setIsLoading(false);
    }
  }

  const domainPreview = previewShopifyDomain(shopDomain);
  const showNormalizedDomainHint =
    Boolean(shopDomain.trim()) &&
    Boolean(domainPreview) &&
    domainPreview?.normalized !== shopDomain.trim().toLowerCase();

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      aria-label={isEditMode ? "Chỉnh sửa Shopify Store" : "Thêm & Kết nối Shopify Store mới"}
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/30 p-4 backdrop-blur-xs"
      role="dialog"
    >
      <div className="flex max-h-[90vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-slate-200/90 bg-white text-slate-900 shadow-xl dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100">
        <header className="flex shrink-0 items-start justify-between gap-3 border-b border-slate-200/80 px-5 py-4 dark:border-slate-800">
          <div className="min-w-0">
            <h3 className="text-base font-semibold tracking-tight text-slate-900 dark:text-slate-100">
              {isEditMode ? `Chỉnh sửa store · ${editStoreId}` : "Thêm Shopify Store mới"}
            </h3>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              {isEditMode
                ? "Cập nhật thông tin kết nối, xác thực Shopify hoặc đổi Proxy riêng cho store."
                : "Kết nối trực tiếp qua Gateway với xác thực Shopify và Proxy riêng (Fail-closed)."}
            </p>
          </div>
          <button
            aria-label="Đóng cấu hình store"
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 disabled:opacity-40 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            disabled={isLoading || isTesting}
            type="button"
            onClick={handleClose}
          >
            <AppIcon name="close" className="size-4" />
          </button>
        </header>

        {isLoadingDetails ? (
          <div className="flex items-center justify-center gap-2 py-14 text-xs text-slate-500 dark:text-slate-400">
            <span className="inline-block size-4 animate-spin rounded-full border-2 border-blue-600 border-t-transparent" />
            <span>Đang tải cấu hình store…</span>
          </div>
        ) : (
          <form
            className="flex min-h-0 flex-1 flex-col"
            onSubmit={handleSubmit}
            autoComplete="off"
            data-lpignore="true"
            data-1p-ignore="true"
          >
            <input type="text" style={{ display: "none" }} tabIndex={-1} aria-hidden="true" autoComplete="off" />
            <input type="password" style={{ display: "none" }} tabIndex={-1} aria-hidden="true" autoComplete="new-password" />

            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
              {/* 1. Store Identity & SEO Profile */}
              <div className="space-y-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className={fieldLabel}>
                    <span>
                      Shopify Domain <span className="text-red-500">*</span>
                    </span>
                    <input
                      className={fieldInput + " font-mono text-xs"}
                      disabled={isLoading || isTesting}
                      placeholder="vd: store.myshopify.com hoặc link admin"
                      required
                      type="text"
                      name="ffp_new_shop_domain"
                      autoComplete="off"
                      data-lpignore="true"
                      data-1p-ignore="true"
                      value={shopDomain}
                      onChange={(e) => handleShopDomainChange(e.target.value)}
                    />
                    {showNormalizedDomainHint ? (
                      <span className="text-[11px] font-medium text-blue-600 dark:text-blue-400">
                        → {domainPreview?.normalized}
                      </span>
                    ) : (
                      <span className={fieldHint}>Hỗ trợ slug, domain myshopify hoặc dán link admin</span>
                    )}
                  </label>

                  <label className={fieldLabel}>
                    <span>
                      Store ID <span className="text-red-500">*</span>
                      {isEditMode && <span className="ml-1 font-normal text-slate-400">(Cố định)</span>}
                    </span>
                    <input
                      className={fieldInput + " font-mono text-xs" + (isEditMode ? " cursor-not-allowed bg-slate-50 dark:bg-slate-900" : "")}
                      disabled={isLoading || isTesting || isEditMode}
                      placeholder="vd: preaureum-real"
                      required
                      type="text"
                      name="ffp_new_store_id"
                      autoComplete="off"
                      data-lpignore="true"
                      data-1p-ignore="true"
                      value={storeId}
                      onChange={(e) => {
                        setStoreIdTouched(true);
                        setStoreId(e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ""));
                      }}
                    />
                    <span className={fieldHint}>Chữ thường, số, dấu gạch ngang/dưới</span>
                  </label>
                </div>

                <label className={fieldLabel}>
                  <span>
                    SEO Profile <span className="text-red-500">*</span>
                  </span>
                  <select
                    className={fieldInput + " text-xs"}
                    disabled={isLoading || isTesting || isLoadingProfiles}
                    name="ffp_seo_profile_id"
                    required
                    value={seoProfileId}
                    onChange={(event) => setSeoProfileId(event.target.value)}
                  >
                    <option value="">
                      {isLoadingProfiles ? "Đang tải SEO profile…" : "Chọn chính sách SEO cho store"}
                    </option>
                    {seoProfiles.map((profile) => (
                      <option key={profile.profileId} value={profile.profileId}>
                        {profile.storeName} — {profile.niche} (v{profile.profileVersion})
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              {/* 2. Shopify Auth */}
              <div className="space-y-3 rounded-xl border border-slate-200/80 bg-slate-50/70 p-3.5 dark:border-slate-800 dark:bg-slate-950/40">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">Xác thực Shopify</span>
                  <div
                    role="tablist"
                    aria-label="Phương thức xác thực Shopify"
                    className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 dark:border-slate-700 dark:bg-slate-900"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={authType === "client_credentials"}
                      onClick={() => setAuthType("client_credentials")}
                      className={
                        "rounded-md px-2.5 py-1 text-[11px] font-medium transition " +
                        (authType === "client_credentials"
                          ? "bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900"
                          : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100")
                      }
                    >
                      Client Credentials
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={authType === "static_access_token"}
                      onClick={() => setAuthType("static_access_token")}
                      className={
                        "rounded-md px-2.5 py-1 text-[11px] font-medium transition " +
                        (authType === "static_access_token"
                          ? "bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900"
                          : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100")
                      }
                    >
                      Static Token
                    </button>
                  </div>
                </div>

                {authType === "client_credentials" ? (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className={fieldLabel}>
                      <span>
                        Client ID {!isEditMode && <span className="text-red-500">*</span>}
                      </span>
                      <input
                        className={fieldInput + " font-mono text-xs"}
                        disabled={isLoading || isTesting}
                        placeholder={isEditMode ? "Để trống để giữ nguyên" : "Partner App Client ID"}
                        type="text"
                        name="ffp_shopify_client_id"
                        autoComplete="off"
                        data-lpignore="true"
                        value={clientId}
                        onChange={(e) => setClientId(e.target.value)}
                      />
                    </label>
                    <label className={fieldLabel}>
                      <span>
                        Client Secret {!isEditMode && <span className="text-red-500">*</span>}
                      </span>
                      <div className="relative">
                        <input
                          className={fieldInput + " pr-12 font-mono text-xs"}
                          disabled={isLoading || isTesting}
                          placeholder={isEditMode ? "•••••••• (giữ nguyên)" : "Partner App Client Secret"}
                          type={showSecret ? "text" : "password"}
                          name="ffp_shopify_client_secret"
                          autoComplete="new-password"
                          data-lpignore="true"
                          data-1p-ignore="true"
                          value={clientSecret}
                          onChange={(e) => setClientSecret(e.target.value)}
                        />
                        <button
                          type="button"
                          onClick={() => setShowSecret(!showSecret)}
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] font-medium text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
                        >
                          {showSecret ? "Ẩn" : "Hiện"}
                        </button>
                      </div>
                    </label>
                  </div>
                ) : (
                  <label className={fieldLabel}>
                    <span>
                      Admin API Access Token {!isEditMode && <span className="text-red-500">*</span>}
                    </span>
                    <div className="relative">
                      <input
                        className={fieldInput + " pr-12 font-mono text-xs"}
                        disabled={isLoading || isTesting}
                        placeholder={isEditMode ? "•••••••• (để trống nếu giữ token cũ)" : "shpat_xxxxxxxxxxxxxxxxxxxxxxxx"}
                        type={showSecret ? "text" : "password"}
                        name="ffp_shopify_access_token"
                        autoComplete="new-password"
                        data-lpignore="true"
                        data-1p-ignore="true"
                        value={accessToken}
                        onChange={(e) => setAccessToken(e.target.value)}
                      />
                      <button
                        type="button"
                        onClick={() => setShowSecret(!showSecret)}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] font-medium text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
                      >
                        {showSecret ? "Ẩn" : "Hiện"}
                      </button>
                    </div>
                  </label>
                )}
              </div>

              {/* 3. Proxy riêng (Fail-closed) */}
              <div className="space-y-3 rounded-xl border border-slate-200/80 bg-slate-50/70 p-3.5 dark:border-slate-800 dark:bg-slate-950/40">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                      Proxy riêng cho Store (Fail-closed)
                    </span>
                    <p className={fieldHint + " mt-0.5"}>
                      Chặn gọi Shopify nếu Proxy chết · hỗ trợ dán nhanh dạng{" "}
                      <code className="font-mono text-[10px]">ip:port:user:pass</code> hoặc{" "}
                      <code className="font-mono text-[10px]">http://user:pass@ip:port</code>.
                    </p>
                  </div>
                  <label className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 text-xs font-medium text-slate-700 dark:text-slate-300">
                    <input
                      type="checkbox"
                      checked={enableProxy}
                      onChange={(e) => {
                        setEnableProxy(e.target.checked);
                        setProxyCheckResult(null);
                      }}
                      disabled={isLoading || isTesting}
                      className="size-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                    />
                    <span>Bật</span>
                  </label>
                </div>

                {!enableProxy ? (
                  <div className="rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-200">
                    Cảnh báo: Đang tắt Proxy. Mọi API Shopify của store này sẽ đi trực tiếp bằng IP máy chủ — chỉ nên
                    tắt cho store dev/test.
                  </div>
                ) : (
                  <div className="space-y-2.5 border-t border-slate-200/80 pt-2.5 dark:border-slate-800">
                    <label className={fieldLabel}>
                      <span className="flex items-center justify-between gap-2">
                        <span>
                          Proxy URL / Dán nhanh <span className="text-red-500">*</span>
                        </span>
                        {proxyAutoSplitNotice && (
                          <span className="font-medium text-emerald-700 dark:text-emerald-400">
                            Đã tự tách IP, Username &amp; Password
                          </span>
                        )}
                      </span>
                      <input
                        className={fieldInput + " font-mono text-xs"}
                        disabled={isLoading || isTesting}
                        placeholder="vd: 45.134.95.39:53758:user:pass hoặc http://ip:port"
                        type="text"
                        name="ffp_proxy_url"
                        autoComplete="off"
                        value={proxyUrl}
                        onChange={(e) => handleProxyUrlChange(e.target.value)}
                      />
                    </label>

                    <div className="grid gap-3 sm:grid-cols-2">
                      <label className={fieldLabel}>
                        <span>Proxy Username</span>
                        <input
                          className={fieldInput + " font-mono text-xs"}
                          disabled={isLoading || isTesting}
                          placeholder="username"
                          type="text"
                          name="ffp_proxy_username"
                          autoComplete="off"
                          data-lpignore="true"
                          value={proxyUsername}
                          onChange={(e) => {
                            setProxyUsername(e.target.value);
                            setProxyCheckResult(null);
                          }}
                        />
                      </label>

                      <label className={fieldLabel}>
                        <span>Proxy Password</span>
                        <div className="relative">
                          <input
                            className={fieldInput + " pr-12 font-mono text-xs"}
                            disabled={isLoading || isTesting}
                            placeholder={isEditMode ? "•••••••• (giữ mật khẩu cũ)" : "password"}
                            type={showProxyPassword ? "text" : "password"}
                            name="ffp_proxy_password"
                            autoComplete="new-password"
                            data-lpignore="true"
                            data-1p-ignore="true"
                            value={proxyPassword}
                            onChange={(e) => {
                              setProxyPassword(e.target.value);
                              setProxyCheckResult(null);
                            }}
                          />
                          <button
                            type="button"
                            onClick={() => setShowProxyPassword(!showProxyPassword)}
                            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] font-medium text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
                          >
                            {showProxyPassword ? "Ẩn" : "Hiện"}
                          </button>
                        </div>
                      </label>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      <button
                        type="button"
                        onClick={() => void handleCheckProxy()}
                        disabled={isLoading || isTesting || isTestingProxy || !proxyUrl.trim()}
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 shadow-2xs transition hover:border-slate-400 hover:bg-slate-50 disabled:opacity-45 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                      >
                        {isTestingProxy ? (
                          <>
                            <span className="inline-block size-3 animate-spin rounded-full border-2 border-current border-t-transparent" />
                            <span>Đang kiểm tra…</span>
                          </>
                        ) : (
                          <span>Kiểm tra Proxy</span>
                        )}
                      </button>

                      {proxyCheckResult && (
                        <div
                          className={
                            "flex-1 rounded-lg border px-2.5 py-1.5 text-xs leading-snug " +
                            (proxyCheckResult.success
                              ? "border-emerald-200 bg-emerald-50/80 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-300"
                              : "border-red-200 bg-red-50/80 text-red-700 dark:border-red-900 dark:bg-red-950/50 dark:text-red-300")
                          }
                        >
                          {proxyCheckResult.success ? (
                            <span className="font-medium">
                              ✓ IP {proxyCheckResult.ip}
                              {proxyCheckResult.country ? ` (${proxyCheckResult.country})` : ""}
                              {proxyCheckResult.latencyMs !== undefined ? ` · ${proxyCheckResult.latencyMs}ms` : ""}
                              {proxyCheckResult.usedSavedPassword ? " · dùng mật khẩu đã lưu" : ""}
                            </span>
                          ) : (
                            <span>✕ {proxyCheckResult.error || "Proxy không kết nối được"}</span>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* 4. Optional Niche / Product Types (collapsible) */}
              <details
                open={Boolean(productTypesInput.trim())}
                className="rounded-xl border border-slate-200/80 px-3.5 py-2.5 text-xs dark:border-slate-800"
              >
                <summary className="cursor-pointer select-none font-medium text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100">
                  Tùy chọn nâng cao · Loại sản phẩm chính (tự quét nếu để trống)
                </summary>
                <div className="pt-2.5">
                  <input
                    className={fieldInput + " text-xs"}
                    disabled={isLoading || isTesting}
                    placeholder="vd: Blanket, Quilt, Bedding Set (phân cách bằng dấu phẩy)"
                    type="text"
                    value={productTypesInput}
                    onChange={(e) => setProductTypesInput(e.target.value)}
                  />
                </div>
              </details>

              {statusMessage && (
                <div
                  role={statusMessage.type === "error" ? "alert" : "status"}
                  className={
                    "rounded-lg border px-3 py-2 text-xs leading-relaxed " +
                    (statusMessage.type === "success"
                      ? "border-emerald-200 bg-emerald-50/80 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-300"
                      : statusMessage.type === "warning"
                        ? "border-amber-200 bg-amber-50/80 text-amber-800 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-200"
                        : "border-red-200 bg-red-50/80 text-red-700 dark:border-red-900 dark:bg-red-950/50 dark:text-red-300")
                  }
                >
                  {statusMessage.text}
                </div>
              )}
            </div>

            <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-slate-200/80 bg-slate-50/70 px-5 py-3.5 dark:border-slate-800 dark:bg-slate-950/50">
              <button
                type="button"
                onClick={() => void handleTestConnection()}
                disabled={isLoading || isTesting || isTestingProxy}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 shadow-2xs transition hover:border-slate-300 hover:bg-slate-50 disabled:opacity-45 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                {isTesting ? (
                  <>
                    <span className="inline-block size-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
                    <span>Đang kiểm tra…</span>
                  </>
                ) : (
                  <span>Kiểm tra kết nối Shopify</span>
                )}
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleClose}
                  disabled={isLoading || isTesting}
                  className="inline-flex h-9 items-center rounded-lg px-3.5 text-xs font-medium text-slate-600 transition hover:bg-slate-200/60 disabled:opacity-45 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={isLoading || isTesting}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-blue-600 px-4 text-xs font-semibold text-white shadow-2xs transition hover:bg-blue-700 disabled:opacity-45"
                >
                  {isLoading ? (
                    <>
                      <span className="inline-block size-3.5 animate-spin rounded-full border-2 border-white border-t-transparent" />
                      <span>{isEditMode ? "Đang lưu…" : "Đang thêm…"}</span>
                    </>
                  ) : (
                    <span>{isEditMode ? "Lưu thay đổi" : "Lưu Store"}</span>
                  )}
                </button>
              </div>
            </footer>
          </form>
        )}
      </div>
    </div>
  );
}
