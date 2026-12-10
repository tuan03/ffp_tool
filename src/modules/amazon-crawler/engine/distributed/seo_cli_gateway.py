"""Coordinator-to-gateway transport. Long-lived machine credentials stay on the server."""
import base64
import hashlib
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
import uuid

from cryptography.fernet import Fernet
from .client_credentials import _NoRedirect

JOB_TOOLS = frozenset(("job_get_context", "job_get_image", "job_search_taxonomy_categories",
                       "job_get_tag_context", "job_get_category_metafields",
                       "job_save_analysis", "job_resolve_customizer", "job_research_keywords", "job_choose_keywords", "job_submit_draft", "job_status"))

SEO_DIAGNOSTIC_CODES = frozenset(("KEYWORD_CONFLICT", "CUSTOMIZER_FORM_MISSING", "SEO_DESCRIPTION_POLICY", "SEO_PERSONALIZATION_UNVERIFIED"))

PRODUCT_BLOCKERS = frozenset(("PRODUCT_IDENTITY_AMBIGUOUS", "IMAGE_UNUSABLE", "STALE_SOURCE",
                              "VALIDATION_REPAIR_EXHAUSTED", "CLASSIFICATION_UNRESOLVED", "CLASSIFICATION_AMBIGUOUS",
                              "CLASSIFICATION_RULES_NOT_MET", "CLASSIFICATION_RULES_UNSUPPORTED")) | SEO_DIAGNOSTIC_CODES


class GatewayError(RuntimeError):
    pass


class SeoGateway:
    def __init__(self):
        self.origin = "http://127.0.0.1:" + str(int(os.getenv("GATEWAY_PORT", "3001")))

    def cipher(self):
        secret = os.getenv("GATEWAY_AUTH_TOKEN")
        if not secret:
            raise GatewayError("GATEWAY_AUTH_UNAVAILABLE")
        return Fernet(base64.urlsafe_b64encode(hashlib.sha256(("seo-cli-grant-v1:" + secret).encode()).digest()))

    def request(self, path, authorization, body=None):
        req = urllib.request.Request(self.origin + path, data=json.dumps(body).encode() if body is not None else None,
                                     headers={"Authorization": authorization, "Content-Type": "application/json",
                                              "Accept": "application/json, text/event-stream", "X-FFP-Agent": "1"})
        try:
            with urllib.request.build_opener(_NoRedirect()).open(req, timeout=55) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            try:
                detail = json.load(error).get("error", {})
                code = detail.get("code") if isinstance(detail, dict) else ""
            except (ValueError, OSError):
                code = ""
            raise GatewayError(code if isinstance(code, str) and code.isupper() else "GATEWAY_HTTP_" + str(error.code)) from None
        except (ValueError, OSError):
            raise GatewayError("GATEWAY_UNAVAILABLE") from None

    def admin(self, action, store, body=None, **filters):
        credentials = os.environ.get("FFP_OPERATOR_USERNAME", "") + ":" + os.environ.get("FFP_OPERATOR_PASSWORD", "")
        auth = base64.b64encode(credentials.encode()).decode()
        return self.request("/api/seo-agent/" + action + "?" + urllib.parse.urlencode({"storeId": store, **filters}), "Basic " + auth, body)

    def rpc(self, token, method, params):
        return self.request("/mcp/seo-worker", "Bearer " + token,
                            {"jsonrpc": "2.0", "id": uuid.uuid4().hex, "method": method, "params": params})

    def tool(self, token, name, **arguments):
        envelope = self.rpc(token, "tools/call", {"name": name, "arguments": arguments})
        result = envelope.get("result", {})
        if "error" in envelope or not result.get("content"):
            raise GatewayError("WORKER_PROTOCOL_ERROR")
        payload = json.loads(result["content"][0]["text"])
        if result.get("isError"):
            raise GatewayError(payload.get("error", {}).get("code", "WORKER_FAILED"))
        return payload


def scoped_rpc(gateway, token, lease, message):
    """Expose the current job's evidence and validators, with native MCP image blocks."""
    method, params = message.get("method"), message.get("params", {})
    response = {"jsonrpc": "2.0", "id": message.get("id")}
    if method == "initialize":
        upstream = gateway.rpc(token, method, params)["result"]
        response["result"] = {**upstream, "capabilities": {"tools": {}, "resources": {}},
                              "instructions": "Process only the assigned product. Read ffp://seo-worker/contracts for validated SEO rules. Session and lease management are automatic."}
    elif method == "tools/list":
        tools = gateway.rpc(token, method, {})["result"]["tools"]
        permitted = []
        for tool in tools:
            if tool["name"] in JOB_TOOLS:
                schema = dict(tool["inputSchema"])
                hidden = {"lease", "jobId"}
                schema["properties"] = {k: v for k, v in schema.get("properties", {}).items() if k not in hidden}
                schema["required"] = [k for k in schema.get("required", []) if k not in hidden]
                permitted.append({**tool, "inputSchema": schema})
        permitted.append({"name": "job_report_blocker", "description": "Record the product blocker after permitted repairs. For classification include up to three affected collectionIds from this store. Use CLASSIFICATION_AMBIGUOUS for unresolved, mutually exclusive interpretations. Independently justified collections can be submitted together.",
                          "inputSchema": {"type": "object", "properties": {"code": {"type": "string",
                              "enum": sorted(PRODUCT_BLOCKERS)}, "collectionIds": {"type": "array", "maxItems": 3,
                              "items": {"type": "string", "maxLength": 100, "pattern": "^gid://shopify/Collection/[0-9]+$"}}},
                              "required": ["code"], "additionalProperties": False}})
        response["result"] = {"tools": permitted}
    elif method == "tools/call" and params.get("name") in JOB_TOOLS:
        name = params["name"]
        args = dict(params.get("arguments") or {})
        args.update({"jobId": lease["jobId"]} if name == "job_status" else {"lease": lease})
        upstream = gateway.rpc(token, method, {"name": name, "arguments": args})
        response.update({key: upstream[key] for key in ("result", "error") if key in upstream})
    elif method in ("resources/list", "resources/templates/list") or (method == "resources/read" and params.get("uri") == "ffp://seo-worker/contracts"):
        response["result"] = gateway.rpc(token, method, params)["result"]
    elif method == "ping":
        response["result"] = {}
    else:
        response["error"] = {"code": -32601, "message": "Method unavailable for this assignment"}
    return response


def extract_mcp_error(response):
    """Return (code, summary) when an MCP JSON-RPC reply reports an error; otherwise None."""
    if not isinstance(response, dict):
        return None
    if isinstance(response.get("error"), dict):
        err = response["error"]
        return str(err.get("code", "RPC_ERROR"))[:80], str(err.get("message", ""))[:300]
    result = response.get("result")
    if not isinstance(result, dict) or not result.get("isError"):
        return None
    text = ""
    content = result.get("content")
    if isinstance(content, list) and content and isinstance(content[0], dict):
        text = str(content[0].get("text") or "")
    try:
        parsed = json.loads(text)
    except (ValueError, TypeError):
        return "TOOL_ERROR", text[:300]
    err = parsed.get("error") if isinstance(parsed, dict) else None
    if not isinstance(err, dict):
        return "TOOL_ERROR", text[:300]
    code = str(err.get("code") or "TOOL_ERROR")[:80]
    if code == "KEYWORD_CONFLICT" and isinstance(err.get("rejectedKeywords"), list):
        keywords = [keyword for keyword in err["rejectedKeywords"][:10] if isinstance(keyword, str)
                    and re.fullmatch(r"[\w '-]{1,120}", keyword) and len(keyword.split()) >= 2]
        if keywords:
            return code, ("Từ khóa bị từ chối: " + ", ".join(keywords))[:300]
    reasons = err.get("reasons") if isinstance(err.get("reasons"), list) else []
    detail = "; ".join(str(r) for r in reasons if r) or str(err.get("hint") or text)
    return code, detail[:300]
