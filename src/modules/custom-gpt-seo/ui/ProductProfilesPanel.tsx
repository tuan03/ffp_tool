import { useCallback, useEffect, useState } from "react";

interface ProductProfileVariantDraft {
  readonly code: string;
  readonly options: Readonly<Record<string, string>>;
  readonly price: number;
  readonly compareAtPrice?: number | null;
  readonly currency?: string;
  readonly skuSuffix?: string;
}

interface ProductProfileDescriptionTemplateDraft {
  readonly prefixHtml: string;
  readonly suffixHtml: string;
  readonly aiCopyRules: readonly string[];
}

export interface StoreProductProfileRecord {
  readonly storeId: string;
  readonly profileKey: string;
  readonly displayName: string;
  readonly shopifyProductType: string;
  readonly visualRecognitionGuide: string;
  readonly breadcrumbHints: readonly string[];
  readonly optionOrder: readonly string[];
  readonly salesPolicy?: {
    readonly fixedPrices: boolean;
    readonly requiredCollectionHandle: string;
    readonly categorySearch: string;
  };
  readonly variants: readonly ProductProfileVariantDraft[];
  readonly descriptionTemplate: ProductProfileDescriptionTemplateDraft;
  readonly isActive: boolean;
  readonly version: number;
  readonly updatedAt: number;
}

interface ProductProfilesPanelProps {
  readonly storeId: string;
}

interface EditorState {
  profileKey: string;
  displayName: string;
  shopifyProductType: string;
  visualRecognitionGuide: string;
  breadcrumbHintsText: string;
  optionOrderText: string;
  variantsJson: string;
  prefixHtml: string;
  suffixHtml: string;
  aiCopyRulesText: string;
  isActive: boolean;
}

const EMPTY_EDITOR: EditorState = {
  profileKey: "",
  displayName: "",
  shopifyProductType: "",
  visualRecognitionGuide: "",
  breadcrumbHintsText: "",
  optionOrderText: "Size",
  variantsJson: JSON.stringify(
    [
      { code: "SM", options: { Size: "Small" }, price: 29.9, currency: "USD" },
      { code: "MD", options: { Size: "Medium" }, price: 39.9, currency: "USD" },
    ],
    null,
    2,
  ),
  prefixHtml: "",
  suffixHtml: "",
  aiCopyRulesText: "",
  isActive: true,
};

function profileToEditor(profile: StoreProductProfileRecord): EditorState {
  return {
    profileKey: profile.profileKey,
    displayName: profile.displayName,
    shopifyProductType: profile.shopifyProductType,
    visualRecognitionGuide: profile.visualRecognitionGuide,
    breadcrumbHintsText: profile.breadcrumbHints.join(", "),
    optionOrderText: profile.optionOrder.join(", "),
    variantsJson: JSON.stringify(profile.variants, null, 2),
    prefixHtml: profile.descriptionTemplate.prefixHtml,
    suffixHtml: profile.descriptionTemplate.suffixHtml,
    aiCopyRulesText: profile.descriptionTemplate.aiCopyRules.join("\n"),
    isActive: profile.isActive,
  };
}

export function ProductProfilesPanel({ storeId }: ProductProfilesPanelProps) {
  const [profiles, setProfiles] = useState<readonly StoreProductProfileRecord[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [noticeMessage, setNoticeMessage] = useState<string | null>(null);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [viewingProfile, setViewingProfile] = useState<StoreProductProfileRecord | null>(null);
  const [isCreating, setIsCreating] = useState<boolean>(false);
  const [editor, setEditor] = useState<EditorState>(EMPTY_EDITOR);
  const [importJson, setImportJson] = useState<string>("");
  const [isImportOpen, setIsImportOpen] = useState<boolean>(false);

  const isEditorOpen = isCreating || editingKey !== null;

  useEffect(() => {
    if (!viewingProfile && !isEditorOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (isEditorOpen) {
        setIsCreating(false);
        setEditingKey(null);
      } else if (viewingProfile) {
        setViewingProfile(null);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [viewingProfile, isEditorOpen]);

  const loadProfiles = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const response = await fetch(`/api/product-profiles?storeId=${encodeURIComponent(storeId)}`, {
        cache: "no-store",
      });
      if (!response.ok) {
        throw new Error(`HTTP ${String(response.status)}`);
      }
      const payload = (await response.json()) as { profiles?: StoreProductProfileRecord[] };
      setProfiles(Array.isArray(payload.profiles) ? payload.profiles : []);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Không tải được danh sách hồ sơ loại sản phẩm.");
    } finally {
      setIsLoading(false);
    }
  }, [storeId]);

  useEffect(() => {
    void loadProfiles();
  }, [loadProfiles]);

  const handleOpenCreate = () => {
    setViewingProfile(null);
    setIsCreating(true);
    setEditingKey(null);
    setEditor(EMPTY_EDITOR);
    setErrorMessage(null);
    setNoticeMessage(null);
  };

  const handleOpenView = (profile: StoreProductProfileRecord) => {
    setIsCreating(false);
    setEditingKey(null);
    setViewingProfile(profile);
    setErrorMessage(null);
  };

  const handleOpenEdit = (profile: StoreProductProfileRecord) => {
    setViewingProfile(null);
    setIsCreating(false);
    setEditingKey(profile.profileKey);
    setEditor(profileToEditor(profile));
    setErrorMessage(null);
    setNoticeMessage(null);
  };

  const handleCloseEditor = () => {
    setIsCreating(false);
    setEditingKey(null);
  };

  const handleSave = async () => {
    setIsSaving(true);
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      const parsedVariants = JSON.parse(editor.variantsJson) as unknown;
      if (!Array.isArray(parsedVariants)) {
        throw new Error("Danh sách variants JSON phải là một mảng JSON (có thể để [] nếu chưa có bảng giá/size).");
      }
      const optionOrder = editor.optionOrderText
        .split(",")
        .map(item => item.trim())
        .filter(Boolean);
      const breadcrumbHints = editor.breadcrumbHintsText
        .split(",")
        .map(item => item.trim())
        .filter(Boolean);
      const aiCopyRules = editor.aiCopyRulesText
        .split(/\r?\n/)
        .map(item => item.trim())
        .filter(Boolean);

      const response = await fetch(`/api/product-profiles?storeId=${encodeURIComponent(storeId)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          profileKey: editor.profileKey.trim().toLowerCase(),
          displayName: editor.displayName.trim(),
          shopifyProductType: editor.shopifyProductType.trim(),
          visualRecognitionGuide: editor.visualRecognitionGuide.trim(),
          breadcrumbHints,
          optionOrder,
          variants: parsedVariants,
          descriptionTemplate: {
            prefixHtml: editor.prefixHtml,
            suffixHtml: editor.suffixHtml,
            aiCopyRules,
          },
          isActive: editor.isActive,
        }),
      });
      const payload = (await response.json()) as { error?: { message?: string } };
      if (!response.ok) {
        throw new Error(payload.error?.message ?? `Lưu hồ sơ thất bại (HTTP ${String(response.status)})`);
      }
      setNoticeMessage(`Đã lưu hồ sơ "${editor.displayName.trim()}" cho store ${storeId}.`);
      handleCloseEditor();
      await loadProfiles();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Không thể lưu hồ sơ.");
    } finally {
      setIsSaving(false);
    }
  };

  const handleDelete = async (profileKey: string) => {
    setIsSaving(true);
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      const response = await fetch(
        `/api/product-profiles?storeId=${encodeURIComponent(storeId)}&profileKey=${encodeURIComponent(profileKey)}`,
        { method: "DELETE" },
      );
      if (!response.ok) {
        throw new Error(`Xóa hồ sơ thất bại (HTTP ${String(response.status)})`);
      }
      setNoticeMessage(`Đã xóa hồ sơ "${profileKey}" khỏi store ${storeId}.`);
      if (editingKey === profileKey) handleCloseEditor();
      await loadProfiles();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Không thể xóa hồ sơ.");
    } finally {
      setIsSaving(false);
    }
  };

  const handleExportJson = async () => {
    const exported = profiles.map(({ storeId: _s, version: _v, updatedAt: _u, ...rest }) => rest);
    await navigator.clipboard?.writeText(JSON.stringify({ profiles: exported }, null, 2));
    setNoticeMessage("Đã sao chép JSON hồ sơ của store vào clipboard (có thể dán sang store khác để nhân bản).");
  };

  const handleImportJson = async () => {
    setIsSaving(true);
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      const parsed = JSON.parse(importJson) as { profiles?: unknown[] } | unknown[];
      const list = Array.isArray(parsed) ? parsed : parsed.profiles;
      if (!Array.isArray(list) || list.length === 0) {
        throw new Error("JSON nhập vào cần là mảng hồ sơ hoặc object { profiles: [...] }.");
      }
      const response = await fetch(`/api/product-profiles/import?storeId=${encodeURIComponent(storeId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profiles: list }),
      });
      const payload = (await response.json()) as { count?: number; error?: { message?: string } };
      if (!response.ok) {
        throw new Error(payload.error?.message ?? `Import thất bại (HTTP ${String(response.status)})`);
      }
      setNoticeMessage(`Đã nhập ${String(payload.count ?? list.length)} hồ sơ loại sản phẩm cho store ${storeId}.`);
      setImportJson("");
      setIsImportOpen(false);
      await loadProfiles();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Import JSON thất bại.");
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs dark:border-slate-700 dark:bg-slate-900">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Hồ sơ loại sản phẩm — Store <span className="font-mono text-blue-600 dark:text-blue-400">{storeId}</span>
            </h2>
            <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
              Mỗi store sở hữu bộ hồ sơ hoàn toàn độc lập. Khi chạy SEO, AI sẽ nhìn <strong>hình ảnh sản phẩm gốc</strong> (kèm breadcrumb lá dự phòng) để chọn đúng hồ sơ size, bảng giá và khung mô tả; nếu không khớp loại nào, AI sẽ báo <strong>Loại sản phẩm mới</strong> để bạn bổ sung tại đây.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleOpenCreate}
              className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700"
            >
              + Thêm loại sản phẩm
            </button>
            <button
              type="button"
              onClick={() => setIsImportOpen(prev => !prev)}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              Import JSON
            </button>
            <button
              type="button"
              disabled={profiles.length === 0}
              onClick={() => void handleExportJson()}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              Copy JSON (nhân bản store)
            </button>
          </div>
        </div>

        {errorMessage && (
          <div role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900 dark:bg-red-950/50 dark:text-red-200">
            {errorMessage}
          </div>
        )}
        {noticeMessage && (
          <div role="status" className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-200">
            {noticeMessage}
          </div>
        )}

        {isImportOpen && (
          <div className="mt-3 space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3 dark:border-slate-700 dark:bg-slate-800/60">
            <label htmlFor="import-profiles-json" className="block text-xs font-medium text-slate-700 dark:text-slate-200">
              Dán JSON hồ sơ loại sản phẩm để nhập hàng loạt cho store {storeId}:
            </label>
            <textarea
              id="import-profiles-json"
              rows={6}
              value={importJson}
              onChange={event => setImportJson(event.target.value)}
              placeholder='{"profiles": [...]}'
              className="w-full rounded-lg border border-slate-300 bg-white p-2 font-mono text-xs text-slate-900 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setIsImportOpen(false)}
                className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs text-slate-700 dark:border-slate-600 dark:text-slate-200"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={isSaving || !importJson.trim()}
                onClick={() => void handleImportJson()}
                className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
              >
                {isSaving ? "Đang nhập…" : "Nhập hồ sơ"}
              </button>
            </div>
          </div>
        )}
      </div>

      {viewingProfile !== null && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="view-profile-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/55 p-4 backdrop-blur-xs"
          onClick={() => setViewingProfile(null)}
        >
          <div
            className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl dark:border-slate-700 dark:bg-slate-900"
            onClick={event => event.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4 dark:border-slate-800">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h3 id="view-profile-modal-title" className="text-base font-semibold text-slate-900 dark:text-slate-100">
                    {viewingProfile.displayName}
                  </h3>
                  <span
                    className={
                      viewingProfile.isActive
                        ? "rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300"
                        : "rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-400"
                    }
                  >
                    {viewingProfile.isActive ? "Đang bật" : "Tạm tắt"}
                  </span>
                </div>
                <p className="mt-0.5 font-mono text-xs text-slate-500 dark:text-slate-400">
                  {viewingProfile.profileKey} · Shopify Type: {viewingProfile.shopifyProductType} · v{String(viewingProfile.version)}
                </p>
              </div>
              <button
                type="button"
                aria-label="Đóng cửa sổ xem hồ sơ"
                onClick={() => setViewingProfile(null)}
                className="rounded-lg px-2 py-1 text-sm text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
              >
                ✕
              </button>
            </div>

            <div className="space-y-4 overflow-y-auto px-5 py-4 text-xs">
              <section className="space-y-2 rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 dark:border-slate-800 dark:bg-slate-800/40">
                <h4 className="font-semibold text-slate-800 dark:text-slate-200">Nhận diện hình ảnh &amp; Breadcrumb gợi ý cho AI</h4>
                <p className="leading-relaxed text-slate-700 dark:text-slate-300">{viewingProfile.visualRecognitionGuide}</p>
                {viewingProfile.breadcrumbHints.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-1">
                    <span className="text-[11px] text-slate-500 dark:text-slate-400">Breadcrumb lá:</span>
                    {viewingProfile.breadcrumbHints.map(hint => (
                      <span
                        key={hint}
                        className="rounded-md bg-white px-2 py-0.5 text-[11px] text-slate-700 ring-1 ring-slate-200 dark:bg-slate-900 dark:text-slate-300 dark:ring-slate-700"
                      >
                        {hint}
                      </span>
                    ))}
                  </div>
                )}
              </section>

              <section className="space-y-2">
                <div className="flex items-center justify-between">
                  <h4 className="font-semibold text-slate-800 dark:text-slate-200">
                    Bảng Size / Option &amp; Giá ({String(viewingProfile.variants.length)} biến thể)
                  </h4>
                  {viewingProfile.optionOrder.length > 0 && (
                    <span className="text-[11px] text-slate-500 dark:text-slate-400">
                      Options: {viewingProfile.optionOrder.join(" / ")}
                    </span>
                  )}
                </div>

                {viewingProfile.salesPolicy?.fixedPrices && (
                  <p className="text-xs text-slate-600 dark:text-slate-300">
                    Giá cố định theo hồ sơ, bỏ qua giá cộng thêm và giá gạch ngang của lô.
                    {" "}Collection bắt buộc <strong>{viewingProfile.salesPolicy.requiredCollectionHandle}</strong>
                    {" · "}Danh mục Shopify <strong>{viewingProfile.salesPolicy.categorySearch}</strong>
                  </p>
                )}
                {viewingProfile.variants.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-amber-300 bg-amber-50/70 px-4 py-3 text-amber-800 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
                    Hồ sơ này chưa điền bảng size/giá. AI vẫn sẽ nhận diện đúng loại sản phẩm qua ảnh; bạn có thể bấm <strong>Chỉnh sửa hồ sơ này</strong> bất cứ lúc nào để thêm bảng giá.
                  </div>
                ) : (
                  <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-700">
                    <table className="min-w-full divide-y divide-slate-200 text-left text-xs dark:divide-slate-800">
                      <thead className="bg-slate-50 text-[11px] font-semibold text-slate-600 dark:bg-slate-800/80 dark:text-slate-300">
                        <tr>
                          <th className="px-3 py-2">#</th>
                          <th className="px-3 py-2">Mã</th>
                          {viewingProfile.optionOrder.map(optionName => (
                            <th key={optionName} className="px-3 py-2">{optionName}</th>
                          ))}
                          <th className="px-3 py-2 text-right">Giá bán</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 bg-white dark:divide-slate-800 dark:bg-slate-900">
                        {viewingProfile.variants.map((variant, index) => (
                          <tr key={variant.code} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                            <td className="px-3 py-1.5 text-slate-400">{String(index + 1)}</td>
                            <td className="px-3 py-1.5 font-mono text-[11px] text-slate-600 dark:text-slate-400">{variant.code}</td>
                            {viewingProfile.optionOrder.map(optionName => (
                              <td key={optionName} className="px-3 py-1.5 text-slate-800 dark:text-slate-200">
                                {variant.options[optionName] ?? "—"}
                              </td>
                            ))}
                            <td className="px-3 py-1.5 text-right font-mono font-medium text-slate-900 dark:text-slate-100">
                              ${variant.price.toFixed(2)}
                              {typeof variant.compareAtPrice === "number" && (
                                <span className="ml-1.5 text-[11px] font-normal text-slate-400 line-through">
                                  ${variant.compareAtPrice.toFixed(2)}
                                </span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              <section className="space-y-2.5">
                <h4 className="font-semibold text-slate-800 dark:text-slate-200">Khung mô tả chung &amp; Quy tắc AI</h4>
                {viewingProfile.descriptionTemplate.aiCopyRules.length > 0 && (
                  <ul className="list-disc space-y-1 pl-5 text-slate-700 dark:text-slate-300">
                    {viewingProfile.descriptionTemplate.aiCopyRules.map(rule => (
                      <li key={rule}>{rule}</li>
                    ))}
                  </ul>
                )}
                {viewingProfile.descriptionTemplate.prefixHtml && (
                  <div className="space-y-1">
                    <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Prefix HTML (ghép đầu mô tả):</div>
                    <pre className="max-h-36 overflow-auto whitespace-pre-wrap rounded-lg border border-slate-200 bg-slate-50 p-2.5 font-mono text-[11px] text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200">
                      {viewingProfile.descriptionTemplate.prefixHtml}
                    </pre>
                  </div>
                )}
                {viewingProfile.descriptionTemplate.suffixHtml && (
                  <div className="space-y-1">
                    <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Suffix HTML (ghép cuối mô tả):</div>
                    <pre className="max-h-52 overflow-auto whitespace-pre-wrap rounded-lg border border-slate-200 bg-slate-50 p-2.5 font-mono text-[11px] text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200">
                      {viewingProfile.descriptionTemplate.suffixHtml}
                    </pre>
                  </div>
                )}
                {!viewingProfile.descriptionTemplate.prefixHtml &&
                  !viewingProfile.descriptionTemplate.suffixHtml &&
                  viewingProfile.descriptionTemplate.aiCopyRules.length === 0 && (
                    <p className="text-slate-500 dark:text-slate-400">Chưa cấu hình khung mô tả chung.</p>
                  )}
              </section>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-slate-200 bg-slate-50/70 px-5 py-3 dark:border-slate-800 dark:bg-slate-900">
              <button
                type="button"
                onClick={() => handleOpenEdit(viewingProfile)}
                className="rounded-lg bg-blue-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-blue-700"
              >
                Chỉnh sửa hồ sơ này
              </button>
              <button
                type="button"
                onClick={() => setViewingProfile(null)}
                className="rounded-lg border border-slate-300 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                Đóng
              </button>
            </div>
          </div>
        </div>
      )}

      {isEditorOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="edit-profile-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/55 p-4 backdrop-blur-xs"
          onClick={handleCloseEditor}
        >
          <div
            className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl dark:border-slate-700 dark:bg-slate-900"
            onClick={event => event.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5 dark:border-slate-800">
              <h3 id="edit-profile-modal-title" className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                {isCreating ? "Thêm loại sản phẩm mới" : `Chỉnh sửa hồ sơ: ${editingKey}`}
              </h3>
              <button
                type="button"
                aria-label="Đóng cửa sổ chỉnh sửa"
                onClick={handleCloseEditor}
                className="rounded-lg px-2 py-1 text-sm text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
              >
                ✕
              </button>
            </div>

            <div className="space-y-3 overflow-y-auto px-5 py-4">
              {errorMessage && (
                <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900 dark:bg-red-950/50 dark:text-red-200">
                  {errorMessage}
                </div>
              )}

          <div className="grid gap-3 md:grid-cols-3">
            <label className="grid gap-1 text-xs font-medium text-slate-700 dark:text-slate-300">
              <span>Mã hồ sơ (profileKey)</span>
              <input
                type="text"
                disabled={!isCreating}
                value={editor.profileKey}
                onChange={event => setEditor(prev => ({ ...prev, profileKey: event.target.value }))}
                placeholder="vd: blanket, bedding, quilt, mug"
                className="rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs disabled:bg-slate-100 dark:border-slate-700 dark:bg-slate-800"
              />
            </label>
            <label className="grid gap-1 text-xs font-medium text-slate-700 dark:text-slate-300">
              <span>Tên hiển thị</span>
              <input
                type="text"
                value={editor.displayName}
                onChange={event => setEditor(prev => ({ ...prev, displayName: event.target.value }))}
                placeholder="vd: Blanket / Throw (8 variants)"
                className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
              />
            </label>
            <label className="grid gap-1 text-xs font-medium text-slate-700 dark:text-slate-300">
              <span>Shopify Product Type</span>
              <input
                type="text"
                value={editor.shopifyProductType}
                onChange={event => setEditor(prev => ({ ...prev, shopifyProductType: event.target.value }))}
                placeholder="vd: Blanket, Bedding, Rug"
                className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
              />
            </label>
          </div>

          <label className="grid gap-1 text-xs font-medium text-slate-700 dark:text-slate-300">
            <span>Hướng dẫn nhận diện bằng HÌNH ẢNH cho AI (nguồn ưu tiên số 1)</span>
            <textarea
              rows={2}
              value={editor.visualRecognitionGuide}
              onChange={event => setEditor(prev => ({ ...prev, visualRecognitionGuide: event.target.value }))}
              placeholder="Mô tả hình dáng sản phẩm trong ảnh để AI nhận diện chính xác, không bị lừa bởi tiêu đề..."
              className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
            />
          </label>

          <div className="grid gap-3 md:grid-cols-2">
            <label className="grid gap-1 text-xs font-medium text-slate-700 dark:text-slate-300">
              <span>Gợi ý Breadcrumb lá Amazon (dự phòng, cách nhau bởi dấu phẩy)</span>
              <input
                type="text"
                value={editor.breadcrumbHintsText}
                onChange={event => setEditor(prev => ({ ...prev, breadcrumbHintsText: event.target.value }))}
                placeholder="Throws, Throw Blankets, Bed Blankets"
                className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
              />
            </label>
            <label className="grid gap-1 text-xs font-medium text-slate-700 dark:text-slate-300">
              <span>Thứ tự Option trên Shopify (tối đa 3, cách nhau bởi dấu phẩy)</span>
              <input
                type="text"
                value={editor.optionOrderText}
                onChange={event => setEditor(prev => ({ ...prev, optionOrderText: event.target.value }))}
                placeholder="Material, Size"
                className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
              />
            </label>
          </div>

          <label className="grid gap-1 text-xs font-medium text-slate-700 dark:text-slate-300">
            <span>Bảng Size & Bảng Giá (JSON variants — Server tự lắp khi AI chọn đúng hồ sơ)</span>
            <textarea
              rows={7}
              value={editor.variantsJson}
              onChange={event => setEditor(prev => ({ ...prev, variantsJson: event.target.value }))}
              className="rounded-lg border border-slate-300 p-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-800"
            />
          </label>

          <div className="grid gap-3 md:grid-cols-2">
            <label className="grid gap-1 text-xs font-medium text-slate-700 dark:text-slate-300">
              <span>Khung mô tả mở đầu cố định (Prefix HTML — Server tự ghép)</span>
              <textarea
                rows={3}
                value={editor.prefixHtml}
                onChange={event => setEditor(prev => ({ ...prev, prefixHtml: event.target.value }))}
                placeholder="<p><strong>Available in ...</strong></p>"
                className="rounded-lg border border-slate-300 p-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-800"
              />
            </label>
            <label className="grid gap-1 text-xs font-medium text-slate-700 dark:text-slate-300">
              <span>Khung mô tả cuối bài cố định (Suffix HTML — bảng size/chất liệu/bảo quản)</span>
              <textarea
                rows={3}
                value={editor.suffixHtml}
                onChange={event => setEditor(prev => ({ ...prev, suffixHtml: event.target.value }))}
                placeholder="<h3>Care & Sizing</h3><ul>...</ul>"
                className="rounded-lg border border-slate-300 p-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-800"
              />
            </label>
          </div>

          <label className="grid gap-1 text-xs font-medium text-slate-700 dark:text-slate-300">
            <span>Quy tắc viết bài cho AI riêng của loại sản phẩm này (mỗi dòng 1 quy tắc)</span>
            <textarea
              rows={2}
              value={editor.aiCopyRulesText}
              onChange={event => setEditor(prev => ({ ...prev, aiCopyRulesText: event.target.value }))}
              className="rounded-lg border border-slate-300 p-2 text-xs dark:border-slate-700 dark:bg-slate-800"
            />
          </label>

            </div>

            <div className="flex items-center justify-between border-t border-slate-200 bg-slate-50/70 px-5 py-3 dark:border-slate-800 dark:bg-slate-900">
              <label className="inline-flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={editor.isActive}
                  onChange={event => setEditor(prev => ({ ...prev, isActive: event.target.checked }))}
                />
                Kích hoạt hồ sơ này cho AI phân loại
              </label>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={handleCloseEditor}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                >
                  Hủy
                </button>
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={() => void handleSave()}
                  className="rounded-lg bg-blue-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  {isSaving ? "Đang lưu…" : "Lưu hồ sơ"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {isLoading ? (
        <div className="rounded-xl border border-slate-200 bg-white p-6 text-center text-xs text-slate-500 dark:border-slate-700 dark:bg-slate-900">
          Đang tải hồ sơ loại sản phẩm…
        </div>
      ) : profiles.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-6 text-center text-xs text-slate-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400">
          Store <strong>{storeId}</strong> chưa có hồ sơ loại sản phẩm nào. Bấm <strong>+ Thêm loại sản phẩm</strong> hoặc <strong>Import JSON</strong> để tạo bộ size, bảng giá và mô tả chung cho AI tự phân loại.
        </div>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {profiles.map(profile => {
            const prices = profile.variants.map(v => v.price);
            const minPrice = prices.length ? Math.min(...prices) : 0;
            const maxPrice = prices.length ? Math.max(...prices) : 0;
            return (
              <article
                key={profile.profileKey}
                className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-4 shadow-xs dark:border-slate-700 dark:bg-slate-900"
              >
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{profile.displayName}</h3>
                      <p className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                        {profile.profileKey} · Shopify Type: {profile.shopifyProductType} · v{String(profile.version)}
                      </p>
                    </div>
                    <span
                      className={
                        profile.isActive
                          ? "rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300"
                          : "rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-400"
                      }
                    >
                      {profile.isActive ? "Đang bật" : "Tạm tắt"}
                    </span>
                  </div>
                  <p className="text-xs text-slate-600 dark:text-slate-300">{profile.visualRecognitionGuide}</p>
                  <div className="flex flex-wrap gap-2 text-[11px] text-slate-600 dark:text-slate-400">
                    {profile.variants.length > 0 ? (
                      <span className="rounded bg-slate-100 px-2 py-0.5 dark:bg-slate-800">
                        {String(profile.variants.length)} biến thể (${minPrice.toFixed(2)} – ${maxPrice.toFixed(2)})
                      </span>
                    ) : (
                      <span className="rounded bg-amber-50 px-2 py-0.5 font-medium text-amber-700 dark:bg-amber-950/60 dark:text-amber-300">
                        Chưa điền bảng size/giá
                      </span>
                    )}
                    {profile.optionOrder.length > 0 && (
                      <span className="rounded bg-slate-100 px-2 py-0.5 dark:bg-slate-800">
                        Options: {profile.optionOrder.join(" / ")}
                      </span>
                    )}
                    {(profile.descriptionTemplate.prefixHtml || profile.descriptionTemplate.suffixHtml) && (
                      <span className="rounded bg-blue-50 px-2 py-0.5 text-blue-700 dark:bg-blue-950 dark:text-blue-300">
                        Có khung mô tả chung
                      </span>
                    )}
                  </div>
                </div>
                <div className="mt-3 flex items-center justify-end gap-2 border-t border-slate-100 pt-2.5 dark:border-slate-800">
                  <button
                    type="button"
                    onClick={() => handleOpenView(profile)}
                    className="rounded-lg border border-blue-200 bg-blue-50/70 px-2.5 py-1 text-xs font-medium text-blue-700 hover:bg-blue-100 dark:border-blue-800 dark:bg-blue-950/50 dark:text-blue-300"
                  >
                    Xem
                  </button>
                  <button
                    type="button"
                    onClick={() => handleOpenEdit(profile)}
                    className="rounded-lg border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200"
                  >
                    Chỉnh sửa
                  </button>
                  <button
                    type="button"
                    disabled={isSaving}
                    onClick={() => void handleDelete(profile.profileKey)}
                    className="rounded-lg border border-red-200 px-2.5 py-1 text-xs font-medium text-red-600 hover:bg-red-50 dark:border-red-900 dark:text-red-300"
                  >
                    Xóa
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
