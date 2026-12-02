# Amazon ASIN discovery

Open **Distributed Crawler → Tìm ASIN tự động**. Choose a store, enter a search phrase such as **leather handbag christmas**, and optionally enter the number of ASINs to find. The agent searches the original phrase first, then close model-generated variations. Only relevant products verified missing from this store count toward the target. Leaving the target blank searches the keyword list to exhaustion. The complete last page is kept, so reaching a target of 10 can return more than 10 candidates.

## Windows requirements

Use a discovery-capable Windows Agent (5.3.15 or later) and an authenticated Codex or AGY CLI on that machine. The coordinator and Windows Agent must both support discovery. Codex models are read from its local model catalog. AGY uses its installed model list and requires Node.js for the per-job MCP helper. The agent's local headless setting applies. The Amazon US shipping ZIP is 90001.

MCP supplies the selected task, store collections and product titles to the selected model. Suggestions are stored in FFP for review. The search uses the coordinator's operator authentication, connected worker identity and page leases. It does not need an SEO worker token or a new model API key.

Agent 5.3.14 adds **Mức suy luận** next to the model selector. Codex reports each model’s supported levels and default. AGY models with level-specific IDs appear as one model with the available levels. For other AGY models, the selector offers the installed CLI’s session effort options. The selected model and effort apply to keyword generation and collection suggestions, and are saved with the run.

## Review and recovery

Results, page position, niche and selection are persisted by the coordinator. Product identity is the exact child ASIN. Repeated search hits add keyword provenance to a single row. Shopify verification reads all pages of the store's `custom.amazon_asin` metafield, including draft and archived products. Completed store indexes can be reused for up to three minutes. A manual verification retry refreshes the index. Queue/Review activity and previous export or dismissal are labels on otherwise selectable missing products.

Each result is assessed for product type, material and requested design before it qualifies for export. For ambiguous candidates the agent consults the main image where available. Uncertain and rejected items have separate review tabs and do not count toward the target. Historical runs retain their original results and are labelled accordingly. The complete Amazon page is saved before AI classification. After three pages without a previously unseen ASIN for one keyword, the agent advances to the next keyword. A challenge, unexpected result layout, missing CLI, expired quota or failed Shopify read can pause the run. Choose **Kiểm tra lại và tiếp tục** after correcting the cause, optionally selecting a different connected machine, runner or model. **Dừng tìm** preserves confirmed results and fences late agent responses.

Select rows under **Chưa có trên Shopify** to copy ASINs or download TXT. **Đã có trên Shopify** links each match to its Shopify Admin product. Discovery finishes at export and performs only reads against Shopify.

Use **Xóa** beside an ASIN, **Xóa đã chọn** for selected matches, or **Xóa lượt tìm** beside the history selector. Confirming removal hides the results from this run, including after refresh. Deleting an active run also stops it. Prior export history remains available when the same ASIN appears in another run.
