# Luồng sản phẩm vừa cào qua Codex MCP

```mermaid
flowchart LR
    A["ĐẦU VÀO<br/>Ảnh và dữ liệu sản phẩm<br/>Chính sách store và catalog"] --> B["CODEX XỬ LÝ<br/>Xem ảnh, kiểm tra sản phẩm<br/>Phân loại và viết nội dung"] --> C["KẾT QUẢ<br/>Bản nháp nội dung<br/>Category, thuộc tính, tag<br/>Kết quả audit và lỗi"]
```

| Đưa cho Codex qua MCP | Codex làm gì | Codex trả về |
|---|---|---|
| Toàn bộ ảnh | Nhận diện sản phẩm, họa tiết, phong cách | Phân tích và bằng chứng từ ảnh |
| Niche và chính sách store | Xác định đúng loại hàng, tuân thủ quy tắc nội dung; nghiên cứu và kiểm tra trùng từ khóa | Title, Description, SEO title/meta, AEO summary/FAQ |
| Từng ảnh sản phẩm | Mô tả đúng từng ảnh | Alt text riêng cho từng ảnh |
| Catalog collection và Product type | Chọn phân loại phù hợp | Collection, Product type và lý do |
| Danh mục và thuộc tính Shopify | Chọn Category; đối chiếu bằng chứng và lựa chọn hợp lệ | Category; thuộc tính đề xuất/giữ/báo thiếu |
| Ảnh + variants/options + policy áp dụng | Tạo tag theo họa tiết và từng loại hàng bán | Search intent/tag kèm bằng chứng; không có tag kỹ thuật |
| Ảnh + JSON Customizer hiện tại/nguồn, khi job giao audit | Kiểm tra static/custom; giữ, xóa, khôi phục hoặc dựng JSON | Kết quả audit và JSON đích khi cần |
| Các nhóm size, khi job có giao | Làm sạch cách viết, giữ nguyên kích thước/lựa chọn | Nhãn size đã kiểm tra |

```mermaid
flowchart LR
    A["Kết quả Codex"] --> B["Server kiểm tra<br/>Chuẩn hóa tag<br/>Dựng AEO HTML/JSON-LD"] --> C["Review và duyệt"] --> D["Server sync Shopify<br/>Đọc lại xác nhận"]
    B -->|"Có lỗi: sửa phần sai"| A
```

- **Ảnh quyết định thiết kế và dấu hiệu cá nhân hóa.** Variants/policy xác nhận loại hàng bán. Dữ liệu nguồn Etsy được cung cấp thêm để đối chiếu.
- **Job có audit:** ảnh static → đề xuất xóa Customizer dù JSON cũ tồn tại. Có bằng chứng custom → giữ/khôi phục/dựng JSON phù hợp; thiếu dữ liệu cần thiết → chặn sync.
- **Không đoán để điền đủ.** Thuộc tính chưa xác minh thì giữ/báo thiếu. Server bỏ tag `asin:*`, `ffp-source:*`, `seo:*` và giữ tag collection/vận hành hợp lệ.
- **Server xử lý riêng:** Brand/Vendor, giá, SKU, barcode/GTIN, tồn kho, vận chuyển và kênh xuất bản. Codex không tự ghi Shopify.

Phạm vi: luồng Amazon/Etsy vừa cào. Dữ liệu được lấy theo từng bước qua MCP, không gửi toàn bộ trong một lần. Code hiện ở local, chưa triển khai VPS.
