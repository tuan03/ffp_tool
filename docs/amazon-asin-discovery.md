# Amazon ASIN discovery

Open **Distributed Crawler → Tìm ASIN tự động**. Choose a store, enter a search phrase such as **leather handbag christmas**, and optionally enter the number of ASINs to find. The agent searches the original phrase first, then close model-generated variations. Only relevant products verified missing from this store count toward the target. Leaving the target blank searches the keyword list to exhaustion. Classification stops once the requested number of verified matches is reached.

## Windows requirements

In Windows Agent 5.3.18 or later, open **Cài đặt → Cấu hình Codex / AGY**. Use **Tự tìm** or select the installed executable. Select a model and reasoning level for each configured CLI. Select the default CLI for SEO Queue and save. Preferences belong to the Windows account and survive agent updates. Leaving both paths empty enables ordinary crawling only.

**Kiểm tra kết nối** checks the installed program, model, local MCP transport and the FFP worker API without sending a prompt. The two results apply to discovery and SEO separately. Provider quota errors can still occur during a real job. AGY uses ACP in a sandbox with per-task MCP setup and unattended permission handling.

For discovery, choose a connected Windows Agent under **Máy xử lý**. The page shows that machine's default CLI, model and reasoning level and remembers your choice for each store in this browser. The coordinator checks that the selected machine is ready before assigning the search to it. For **SEO Queue**, choose the authorized machine. The batch uses that machine's local SEO settings and resumes its conversation on the same machine. The Windows **Công việc** and **Lịch sử** tabs show the store, step and confirmed progress. Amazon discovery uses the agent's local browser mode and US ZIP 90001.

## Review and recovery

Results, page position, niche and selection are persisted by the coordinator. Product identity is the exact child ASIN. Repeated search hits add keyword provenance to a single row. Shopify verification reads all pages of the store's `custom.amazon_asin` metafield, including draft and archived products. Completed store indexes can be reused for up to three minutes. A manual verification retry refreshes the index. Queue/Review activity and previous export or dismissal are labels on otherwise selectable missing products.

Each result is assessed for product type, material and requested design before it qualifies for export. For ambiguous candidates the agent consults the main image where available. Uncertain and rejected items have separate review tabs and do not count toward the target. Historical runs retain their original results and are labelled accordingly. The complete Amazon page is saved before AI classification. After three pages without a previously unseen ASIN for one keyword, the agent advances to the next keyword. A challenge, unexpected result layout, missing CLI, expired quota or failed Shopify read can pause the run. After correcting the cause, select the machine that should continue the search and click **Tiếp tục trên [tên máy]** to resume from the stored page. **Dừng tìm** preserves confirmed results and fences late agent responses.

Select rows under **Chưa có trên Shopify** to copy ASINs or download TXT. **Đã có trên Shopify** links each match to its Shopify Admin product. Discovery finishes at export and performs only reads against Shopify.

Use **Xóa** beside an ASIN, **Xóa đã chọn** for selected matches, or **Xóa lượt tìm** beside the history selector. Confirming removal hides the results from this run, including after refresh. Deleting an active run also stops it. Prior export history remains available when the same ASIN appears in another run.
