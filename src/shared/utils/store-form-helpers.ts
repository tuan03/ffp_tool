export interface ParsedProxyInput {
  readonly url: string;
  readonly username?: string;
  readonly password?: string;
  readonly didSplitCredentials: boolean;
}

/**
 * Parses common copy-pasted proxy formats into normalized HTTP/HTTPS URL + optional credentials:
 * - http(s)://user:pass@host:port
 * - user:pass@host:port
 * - host:port:user:pass
 * - host:port
 * - http(s)://host:port
 */
export function parseProxyInput(raw: string): ParsedProxyInput | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  // 1. Full URL with protocol: http(s)://[user[:pass]@]host:port
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (!parsed.hostname || !parsed.port) return null;
      const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
      const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
      const cleanUrl = `${parsed.protocol}//${parsed.hostname}:${parsed.port}`;
      return {
        url: cleanUrl,
        username,
        password,
        didSplitCredentials: Boolean(username || password),
      };
    } catch {
      return null;
    }
  }

  // 2. user:pass@host:port (missing protocol)
  if (trimmed.includes("@")) {
    return parseProxyInput(`http://${trimmed}`);
  }

  // 3. host:port:user:pass (most common proxy provider export format)
  const parts = trimmed.split(":");
  if (parts.length >= 4) {
    const [host, port, username, ...passwordRest] = parts;
    const password = passwordRest.join(":");
    if (host && /^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535 && username) {
      return {
        url: `http://${host}:${port}`,
        username,
        password: password || undefined,
        didSplitCredentials: true,
      };
    }
  }

  // 4. host:port (bare host and port without scheme)
  if (parts.length === 2) {
    const [host, port] = parts;
    if (host && /^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535) {
      return {
        url: `http://${host}:${port}`,
        didSplitCredentials: false,
      };
    }
  }

  return null;
}

export interface PreviewedShopDomain {
  readonly normalized: string;
  readonly handle: string;
}

/**
 * Mirrors backend normalizeShopDomain so the form can preview normalized myshopify.com domains
 * and suggest a Store ID when the user pastes an admin URL or store slug.
 */
export function previewShopifyDomain(raw: string): PreviewedShopDomain | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const handleRegex = /^[a-z0-9][a-z0-9-]*[a-z0-9]$|^[a-z0-9]$/;

  const adminMatch = trimmed.match(/^(?:https?:\/\/)?admin\.shopify\.com(?::\d+)?\/store\/([a-zA-Z0-9-]+)(?:[/?#].*)?$/i);
  if (adminMatch) {
    const handle = adminMatch[1].toLowerCase();
    return handleRegex.test(handle) ? { normalized: `${handle}.myshopify.com`, handle } : null;
  }

  if (/^(?:https?:\/\/)?admin\.shopify\.com(?::\d+)?(?:[/?#].*)?$/i.test(trimmed)) {
    return null;
  }

  const clean = trimmed
    .replace(/^https?:\/\//i, "")
    .replace(/[/?#].*$/, "")
    .replace(/:\d+$/, "")
    .toLowerCase();

  if (!clean.includes(".")) {
    return handleRegex.test(clean) ? { normalized: `${clean}.myshopify.com`, handle: clean } : null;
  }

  if (!clean.endsWith(".myshopify.com")) return null;
  const handle = clean.slice(0, -".myshopify.com".length);
  return handleRegex.test(handle) ? { normalized: clean, handle } : null;
}
