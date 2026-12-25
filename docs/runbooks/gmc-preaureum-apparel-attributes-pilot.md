# GMC Pilot Runbook — `preaureum_real` Apparel Attributes (`age_group`, `gender`, `color`)

- **Ngày triển khai thử nghiệm:** 2026-12-25
- **Store:** `preaureum_real` (`preaureum.com`, 2.832 sản phẩm Active tại thời điểm ghi nhận)
- **Google Merchant Center ID:** `5874299921`
- **Sales Channel đẩy feed:** Shopify `Google & YouTube` (`gid://shopify/Publication/208218423367`), Item ID dạng `shopify_zz_<productId>_<variantId>`
- **Nhánh code áp dụng tự động cho sản phẩm mới:** `cua`

---

## 1. Vấn đề gốc (Root Cause)

1. Toàn bộ sản phẩm `preaureum_real` nằm trong danh mục `Apparel & Accessories > Handbags, Wallets & Cases > Handbags` (`aa-5-4`, `aa-5-4-16`, `aa-5-4-19`) nên GMC yêu cầu 3 thuộc tính: `age_group`, `gender`, `color`. Thiếu 3 trường này bị gắn `Eligible (limited)`.
2. App **Google & YouTube** tạo sẵn variant metafield definitions (`mm-google-shopping.age_group`, `mm-google-shopping.gender`, `mm-google-shopping.condition`) nhưng toàn bộ variant trên store đều trống (`[]`).
3. 3 Standard Category Metafield Definitions của Shopify (`shopify.color-pattern`, `shopify.age-group`, `shopify.target-gender`) trước ngày 2026-12-25 chưa từng được kích hoạt (`active: false`, `choices: 0`), nên SEO Worker AI buộc phải bỏ trống (`decision: "missing"`).
4. Sản phẩm chỉ có option `Size` (+ optional `Matching Wallet`), không có option `Color` (và **không được thêm option `Color`** để tránh đổi Variant ID / mất lịch sử Google Ads).

---

## 2. Cấu hình đã bật trên `preaureum_real` (2026-12-25)

Đã bật 3 Standard Category Metafield Definitions và nạp đầy đủ metaobject chuẩn có gắn `taxonomy_reference` chính thức của Shopify:

| Metafield | MetafieldDefinition ID | MetaobjectDefinition ID | Số choices đã nạp | Giá trị mặc định cho Preaureum |
|---|---|---|---|---|
| `shopify.color-pattern` | `628491780167` | `45437386823` | 19 màu chuẩn (`Black`, `White`, `Brown`, `Beige`, `Pink`, `Red`, `Blue`, `Navy`, `Green`, `Purple`, `Yellow`, `Orange`, `Gray`, `Gold`, `Silver`, `Bronze`, `Rose gold`, `Clear`, `Multicolor`) | Theo ảnh thực tế từng túi |
| `shopify.age-group` | `628491878471` | `45437419591` | 6 (`Adults`, `Teens`, `Kids`, `Toddlers`, `Babies`, `Newborn`) | `Adults` (`gid://shopify/Metaobject/387777626183`) → GMC `adult` |
| `shopify.target-gender` | `628491976775` | `45437452359` | 3 (`Female`, `Male`, `Unisex`) | `Female` (`gid://shopify/Metaobject/387777822791`) → GMC `female` |

---

## 3. Danh sách 5 sản phẩm Pilot (A/B test trước khi backfill toàn bộ 2.832 sản phẩm)

Tất cả 5 sản phẩm đều là hàng **ACTIVE** và đã bật trên kênh **Google & YouTube**. Chỉ ghi metafield, **không sửa Variant ID, giá, option, tiêu đề hay mô tả**.

- **Nhóm A (3 sản phẩm):** Ghi Shopify Category Metafields (`shopify.age-group`, `shopify.target-gender`, `shopify.color-pattern`) + Variant `mm-google-shopping.{age_group, gender, condition}`.
- **Nhóm B (2 sản phẩm):** Giống Nhóm A **+ ghi thêm `mm-google-shopping.color`** ở cả Product và Variant để kiểm chứng xem kênh Google & YouTube đọc màu từ `shopify.color-pattern` hay cần thêm `mm-google-shopping.color`.

| # | Nhóm | Shopify Product ID | Tên sản phẩm | Màu đã gán | Số biến thể | Mẫu GMC Item ID để tra nhanh |
|---|---|---|---|---|---|---|
| 1 | **A** | `9089862565959` | Christmas Gingerbread House Caramel Drip Handbag | `Brown`, `Beige` | 6 | `shopify_zz_9089862565959_49753170935879` |
| 2 | **A** | `9333217853511` | Pastel Pink Floral Bookshop Handbag | `Pink` | 3 | `shopify_zz_9333217853511_50878708809799` |
| 3 | **A** | `9331156123719` | Personalized Autumn Bookstore Handbag with Blue Arched Windows | `Blue`, `Brown` | 6 | `shopify_zz_9331156123719_50867145310279` |
| 4 | **B** | `9305428328519` | Personalized Grandmother Butterfly Floral Handbag – Burgundy | `Red` (`mm-google-shopping.color = Burgundy`) | 6 | `shopify_zz_9305428328519_50652676816967` |
| 5 | **B** | `9303945150535` | Custom Photo Mom and Nana Handbag – Leopard Print & Pink Roses | `Brown`, `Pink` (`mm-google-shopping.color = Brown/Pink`) | 3 | `shopify_zz_9303945150535_50646613786695` |

---

## 4. Kết quả Pilot & Backfill toàn bộ (Hoàn tất 2026-12-25)

### Kết quả Pilot 5 sản phẩm (xác nhận sau ~4 giờ)
- [x] `Missing age group`: **Hết lỗi trên cả 5 sản phẩm**
- [x] `Missing gender`: **Hết lỗi trên cả 5 sản phẩm**
- [x] `Missing color` **Nhóm A** (`9089862565959`, `9333217853511`, `9331156123719`): **Hết lỗi** → xác nhận kênh Shopify `Google & YouTube` đọc trực tiếp từ Category Metafield `shopify.color-pattern`.
- [x] `Missing color` **Nhóm B** (`9305428328519`, `9303945150535`): **Hết lỗi**.
- [x] Variant ID / Item ID (`shopify_zz_...`) giữ nguyên 100%, không ảnh hưởng lịch sử Google Ads.

### Kết quả Backfill toàn bộ store `preaureum_real` (2026-12-25 22:07–22:21 GMT+7)
- **Đường truyền:** 100% qua proxy riêng của `preaureum_real` (`http://68.170.3.182:46678`, `failClosed: true`).
- **Tổng số sản phẩm Active đã quét:** **2.832 / 2.832 (100%)**
  - **2.826** sản phẩm cập nhật ở lượt chính (**16.159** variants) trong 12 phút 45 giây.
  - **5** sản phẩm pilot đã đủ dữ liệu được bỏ qua an toàn (`skippedComplete = 5`).
  - **1** sản phẩm bị thiếu `category: null` (`gid://shopify/Product/9136866852935` — *Embossed Botanical Floral Tile Mosaic Handbag*, 6 variants) đã được gán lại danh mục `aa-5-4` (*Handbags*) và cập nhật đủ **21/21** metafields ngay sau đó.
- **Độ phủ trích xuất màu (`shopify.color-pattern`):**
  - **2.818** sản phẩm (99.68%) trích xuất chính xác 1–3 màu thực tế từ Title / Tags / Alt ảnh / Description.
  - **9** sản phẩm họa tiết đa sắc không nêu tên màu được gán `Multicolor` chuẩn GMC.
- **Tỷ lệ hoàn tất cuối cùng:** **2.832 / 2.832 sản phẩm Active (`0` lỗi còn sót)**.
- **Lưu ý theo dõi:** Google & YouTube sẽ đồng bộ dần 2.832 sản phẩm sang GMC trong ~4–24 giờ tới.

---

## 5. Phạm vi code tự động đã triển khai trên nhánh `cua`

- `gateway/seo-worker/google-shopping-metafields.ts`: suy diễn `mm-google-shopping.{age_group, gender, condition, color}` từ kết quả AI `categoryMetafields` + fallback mặc định (`adult` / `female` / `new`) cho danh mục `Apparel & Accessories` (`aa-*`) và profile `preaureum-handbags`.
- `src/modules/shopify-sync/types.ts` & `src/modules/shopify-sync/service.ts`: hỗ trợ `variantMetafields` ghi xuống mọi variant khi sync sản phẩm mới/cập nhật từ pipeline.
- `scripts/shopify-pipeline-worker.ts`: tự động ghép `googleShoppingPlan` cho sản phẩm crawl/SEO Queue mới.
- `gateway/seo-worker/publish-transport.ts`: tự động đồng bộ `mm-google-shopping.*` xuống variant khi Auto SEO publish sản phẩm thuộc `aa-*` / `preaureum`.
- `gateway/seo-worker/workflow.ts` & `tools/seo-agent-pack/skill/SKILL.md`: hướng dẫn AI luôn chủ động điền `shopify.color-pattern`, `shopify.age-group`, `shopify.target-gender` khi store đã kích hoạt.
