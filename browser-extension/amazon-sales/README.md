# FFP Sales Pilot

Local experiment for Chrome on Windows. One extension instance processes a preselected batch of up to ten Amazon US ASINs. Results stay on the PC. This pilot does not update Shopify, the SEO Queue or the production rankings.

## Run on a development machine

Use a Python installation with the crawler dependencies. Keep the project and interpreter at the same paths while the host is registered.

1. Run `python scripts/amazon-sales-pilot.py install` from the repository root. This registers a current-user native messaging host for the single extension ID in the manifest.
2. Queue a batch with `python scripts/amazon-sales-pilot.py queue B000000001 B000000002`, replacing the sample ASINs. The request expires in 30 minutes. Use `cancel` to discard a waiting request.
3. In the intended Chrome profile open `chrome://extensions`, enable Developer mode and load this directory as an unpacked extension once. The pilot page opens on first install. For another batch, use the toolbar icon and **Nhận lô mới**.
4. Keep that page open. The pilot opens one Amazon tab at a time. **Dừng lô** stops the test. A sign-in or human check pauses work for the operator. The pilot never solves challenges.
5. Read the result with `python scripts/amazon-sales-pilot.py status`. If the page was closed mid-run, queue the unfinished ASINs again.

## Evidence

The reader inspects visible Product Summary and Xray cells on the assigned Amazon page. It does not open the Helium 10 toolbar, read cookies, call its API or invoke MCP. An installed extension alone does not guarantee an Xray table. Only a matching child row with an explicit ASIN-level sales heading counts. Summary and parent estimates are shown separately. Missing or conflicting units do not rank. The HTML fixture test uses a synthetic Xray table and provides no evidence of account entitlements.

## Compare an exported Xray report

Use the batch ID printed by the queue command. In Xray include all variations when exporting a US 30-day report. Then run

```powershell
python scripts/amazon-sales-pilot.py audit <batch-id> "C:\path\to\report.xlsx"
```

The local check reads CSV or the first worksheet of an XLSX file up to 12 MB. It joins exact child identifiers only and preserves zero units. `summaryUnits` is the original Chrome observation. `withUnits` counts explicit ASIN sales estimates, subject to manual confirmation of the marketplace and period when those columns are absent. `REPEATED_PARENT` flags multiple children that repeat the same positive parent total. `ABSENT` means the report has no row for that ASIN. Generic sales, relative strength and recent customer counts never fill missing unit sales. The command prints diagnostics without changing the batch or importing anything into FFP.

Append `--family B000000001` with an ASIN from the batch to inspect every organic entry in its export group. This mode requires an unambiguous Display Order prefix and ignores sponsored placements. Group numbers apply only inside that file. US Xray sales estimates can be fractional. Keep all reported decimal places when comparing products.

## Windows desktop export pilot

This is a local operator experiment, separate from the passive Chrome reader and the packaged agent. Use PowerShell 7 and a visible, unlocked Windows desktop. Keep the FFP pilot tab in a single Chrome window for the intended profile and pin Helium 10. Use an ASIN from a completed local pilot batch.

```powershell
python scripts/amazon-sales-pilot.py xray <batch-id> B000000001 --profile "Profile name"
```

The driver opens a new Amazon US tab in the FFP pilot window, checks the address and invokes Xray Product Research from the pinned Helium 10 popup. It validates the visible ASIN before selecting Export and CSV. It leaves the tab open for inspection. Use Chrome with English or Vietnamese browser controls and the English Xray labels. This experiment expects a listing with a visible Variations table.

Windows UI Automation brings Chrome to the foreground and briefly moves the pointer to the verified toolbar button. Avoid moving the pointer or switching tabs during the export. Only one local export can run at a time. The script does not accept site permissions, log in, solve verification prompts or change browser settings. Chrome must save in the Windows user's Downloads folder or show its standard Save As dialog. The pilot accepts a single new Helium 10 CSV, then prints the anchored variation group as JSON. The CSV and original pilot batch stay local. Run `python -m unittest testing.test_sales_xray_windows` for the offline tests.

- `DOWNLOAD_PERMISSION` means Chrome is waiting for the operator's decision. If a download completes afterwards, inspect the new file with `audit` instead of requesting a duplicate.
- `TARGET_NOT_ACTIVE` or `XRAY_ASIN_MISMATCH` means the page or visible group did not match the intended ASIN.
- `WINDOW_NOT_ACTIVE` means another window or cursor action interrupted the toolbar step. `VARIATIONS_NOT_READY` means the listing has no visible variation table or Xray is still loading.
- `CHECK_SAVE_DIALOG`, `NO_NEW_EXPORT` and `AMBIGUOUS_EXPORT` require checking the download. Existing files are never selected as a fallback.

## Cleanup

Remove the extension in Chrome and run `python scripts/amazon-sales-pilot.py remove`. This removes the dedicated registry entry, launcher and pending request. Local result files remain under `%LOCALAPPDATA%\FFP\SalesPilot` for inspection.

## Offline checks

Run `node --test testing/sales-pilot-observer.mjs` with Playwright Chromium installed or set `FFP_TEST_CHROMIUM` to the test browser path. The Python reader tests are part of `npm run test:engine`.
