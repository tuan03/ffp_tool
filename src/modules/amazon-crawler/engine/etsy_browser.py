"""Read public buyer controls from an already loaded Etsy listing."""
import re

from bs4 import BeautifulSoup


def listing_personalization(html: str) -> dict | None:
    """Recover a simple, explicitly identified personalization input only."""
    page = BeautifulSoup(html, "html.parser")
    if not page.select_one("h1"):
        return None
    fields = page.select(
        'textarea[id*="personalization" i],textarea[name*="personalization" i],'
        'input[type="text"][name*="personalization" i],'
        '[data-selector*="personalization" i] :is(textarea,input,select)'
    )
    fields = [field for field in fields if not field.has_attr("hidden") and field.get("type") != "hidden"
              and not field.find_parent(attrs={"hidden": True})]
    if len(fields) != 1 or fields[0].has_attr("disabled"):
        return None
    node = fields[0]
    if node.name != "textarea" and not (node.name == "input" and node.get("type") == "text"):
        return None
    label = page.find("label", attrs={"for": node["id"]}) if node.get("id") else None
    title = label.get_text(" ", strip=True) if label else node.get("aria-label", "Personalization")
    hints = [page.find(id=key) for key in node.get("aria-describedby", "").split()]
    instructions = " ".join(hint.get_text(" ", strip=True) for hint in hints if hint) or node.get("placeholder")
    return {"source": "etsy_public_form", "hasPersonalization": True, "questions": [{
        "id": "personalization", "type": "text_input", "label": title, "instructions": instructions,
        "required": node.has_attr("required") or node.get("aria-required") == "true",
        "maxCharacters": node.get("maxlength"),
    }]}


def single_etsy_axis(html: str) -> dict | None:
    page = BeautifulSoup(html, "html.parser")
    selects = page.select('select[id*="variation"],select[name*="variation"],[data-selector*="variation"] select,select[data-variation-number]')
    if len(selects) != 1 or not page.select_one("h1"):
        return None
    node = selects[0]
    if node.has_attr("disabled") or node.find_parent(attrs={"hidden": True}) or node.has_attr("hidden"):
        return None
    if page.select_one('[data-variation-id]:not(option):not(select), [role="listbox"], [aria-busy="true"]'):
        return None
    label = page.find("label", attrs={"for": node["id"]}) if node.get("id") else None
    name = (label.get_text(" ", strip=True) if label else node.get("aria-label", "")).strip(" *:")
    # Color and design selections can change the gallery. Use interactive extraction for them.
    if not re.fullmatch(r"(?:(?:handbag|bag|product)\s+)?sizes?", name, re.I):
        return None
    rows = []
    for option in node.find_all("option"):
        value = option.get_text(" ", strip=True)
        if (option.has_attr("disabled") or option.has_attr("hidden") or option.get("aria-disabled") == "true"
                or option.find_parent("optgroup", disabled=True) or not option.get("value")
                or re.match(r"^(?:select|choose|please)\b", value, re.I)):
            continue
        value = re.sub(r"\s*\((?:US)?\$\s*[\d,.]+\)\s*$", "", value).strip()
        if not value:
            return None
        rows.append({"optionValues": {name: value}})
    if not rows or len(rows) >= 2500:
        return None
    return {"etsyVariants": rows, "etsyInventoryComplete": True, "etsyVariationCount": 1}


ETSY_VARIANT_SCRIPT = r"""async ({ waitMs }) => {
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const selectQuery = [
        'select[id*="variation"]',
        'select[name*="variation"]',
        '[data-selector*="variation"] select',
        'select[data-variation-number]'
    ].join(',');
    const selects = () => Array.from(document.querySelectorAll(selectQuery)).filter(node =>
        node.getClientRects().length && !node.closest('[hidden],[aria-hidden="true"]'));
    const initialCount = selects().length;
    let complete = true;
    const clean = value => String(value || '').replace(/\s+/g, ' ').trim();
    const labelFor = (node, index) => {
        const id = node.id;
        const explicit = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : null;
        return clean(
            explicit?.textContent
            || node.getAttribute('aria-label')
            || node.closest('label')?.textContent?.split('\n')[0]
            || `Option ${index + 1}`
        );
    };
    const optionList = node => Array.from(node.options || []).filter(option => {
        const text = clean(option.textContent);
        return !option.disabled && !option.hidden && !option.closest('optgroup[disabled]') &&
                option.getAttribute('aria-disabled') !== 'true' && option.value && !/^select\b|^choose\b|^please\b/i.test(text);
    });
    const priceDetails = () => {
        const region = document.querySelector('[data-buy-box-region="price"]') || document;
        const isOriginal = node => !!node?.closest?.('[class*="strikethrough"], [class*="original"], s, del, .wt-text-strikethrough');
        const values = Array.from(region.querySelectorAll('[class*="currency-value"], [data-selector="price-only"]'))
            .map(node => ({ node, text: clean(node.textContent) }))
            .filter(item => /\d/.test(item.text));
        const symbolNode = region.querySelector('[class*="currency-symbol"]');
        const symbol = clean(symbolNode?.textContent || '$');
        const withCurrency = raw => {
            if (!raw) return '';
            if (/^(?:US\$|\$|USD)/i.test(raw)) return raw;
            if (symbol === '$' || symbol.toUpperCase() === 'US$' || symbol.toUpperCase() === 'USD') {
                return `$${raw}`;
            }
            return `${symbol}${raw}`;
        };
        const current = withCurrency(values.find(item => !isOriginal(item.node))?.text || '');
        const original = withCurrency(values.find(item => isOriginal(item.node))?.text || '');
        const regionText = clean(region.textContent);
        const discount = regionText.match(/(\d+(?:\.\d+)?)\s*%\s*off/i)?.[1] || '';
        if (current) return { priceText: current, originalPriceText: original, discountPercentage: discount };
        const candidates = regionText.match(/(?:US\$|\$|USD\s*)\s*\d[\d,]*(?:\.\d{1,2})?/gi) || [];
        return { priceText: candidates[0] || '', originalPriceText: candidates[1] || '', discountPercentage: discount };
    };
    const image = () => {
        const selectors = [
            '[data-carousel-pane="image-main"] img',
            '[data-carousel-pane] img',
            'img[data-src-zoom-image]',
            '[data-listing-page-image] img'
        ];
        for (const selector of selectors) {
            const node = document.querySelector(selector);
            const value = node?.getAttribute('data-src-zoom-image') || node?.currentSrc || node?.src;
            if (value && !value.startsWith('data:')) return value;
        }
        return '';
    };
    const records = [];
    const seen = new Set();
    const walk = async (depth, selected) => {
        if (records.length >= 2500) return;
        const current = selects();
        if (current.length !== initialCount) { complete = false; return; }
        if (!current.length) {
            records.push({ optionValues: {}, ...priceDetails(), imageUrl: image() });
            return;
        }
        if (depth >= current.length) {
            const key = JSON.stringify(selected);
            if (!seen.has(key)) {
                seen.add(key);
                records.push({ optionValues: { ...selected }, ...priceDetails(), imageUrl: image() });
            }
            return;
        }
        const node = current[depth];
        const label = labelFor(node, depth);
        const options = optionList(node);
        if (!options.length) {
            await walk(depth + 1, selected);
            return;
        }
        for (const option of options) {
            const latest = selects()[depth];
            if (!latest || latest.disabled || !optionList(latest).some(o => o.value === option.value)) {
                complete = false;
                continue;
            }
            latest.value = option.value;
            latest.dispatchEvent(new Event('input', { bubbles: true }));
            latest.dispatchEvent(new Event('change', { bubbles: true }));
            await sleep(waitMs);
            if (selects()[depth]?.value !== option.value) { complete = false; continue; }
            await walk(depth + 1, { ...selected, [label]: clean(option.textContent) });
        }
    };
    await walk(0, {});
    return { records: records.slice(0, 2500), variationCount: selects().length,
        inventoryComplete: complete && records.length < 2500 };
}"""
