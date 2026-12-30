"""Coordinator-to-gateway transport v2. Long-lived machine credentials stay on the server."""
import base64
import hashlib
import http.client
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
import uuid

from cryptography.fernet import Fernet
from .client_credentials import _NoRedirect

PROTOCOL_VERSION = "2"
CLIENT_HEADER = "ffp-seo-cli/2.0.0"

SEO_DIAGNOSTIC_CODES = frozenset((
    "KEYWORD_CONFLICT",
    "CUSTOMIZER_FORM_MISSING",
    "SEO_DESCRIPTION_POLICY",
    "SEO_PERSONALIZATION_UNVERIFIED",
))

PRODUCT_BLOCKERS = frozenset((
    "PRODUCT_IDENTITY_AMBIGUOUS",
    "IMAGE_UNUSABLE",
    "STALE_SOURCE",
    "VALIDATION_REPAIR_EXHAUSTED",
    "CLASSIFICATION_UNRESOLVED",
    "CLASSIFICATION_AMBIGUOUS",
    "CLASSIFICATION_RULES_NOT_MET",
    "CLASSIFICATION_RULES_UNSUPPORTED",
)) | SEO_DIAGNOSTIC_CODES


class GatewayError(RuntimeError):
    pass


def work_token_for(lease):
    lease_id = str(lease.get("leaseId") or "assigned")
    lease_version = int(lease.get("leaseVersion") or 1)
    return f"wk_{lease_id}_v{lease_version}"


class SeoGateway:
    def __init__(self):
        self.origin = "http://127.0.0.1:" + str(int(os.getenv("GATEWAY_PORT", "3001")))

    def cipher(self):
        secret = os.getenv("GATEWAY_AUTH_TOKEN")
        if not secret:
            raise GatewayError("GATEWAY_AUTH_UNAVAILABLE")
        return Fernet(base64.urlsafe_b64encode(hashlib.sha256(("seo-cli-grant-v1:" + secret).encode()).digest()))

    def request(self, path, authorization, body=None, extra_headers=None):
        headers = {
            "Authorization": authorization,
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "X-FFP-Agent": "1",
            "X-FFP-MCP-Protocol": PROTOCOL_VERSION,
            "X-FFP-Client": CLIENT_HEADER,
        }
        if extra_headers:
            headers.update(extra_headers)
        req = urllib.request.Request(
            self.origin + path,
            data=json.dumps(body).encode() if body is not None else None,
            headers=headers,
        )
        try:
            with urllib.request.build_opener(_NoRedirect()).open(req, timeout=55) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            try:
                detail = json.load(error).get("error", {})
                code = detail.get("code") if isinstance(detail, dict) else ""
            except (ValueError, OSError, http.client.HTTPException):
                code = ""
            raise GatewayError(
                code if isinstance(code, str) and code.isupper() else "GATEWAY_HTTP_" + str(error.code)
            ) from None
        except (ValueError, OSError, http.client.HTTPException):
            raise GatewayError("GATEWAY_UNAVAILABLE") from None

    def admin(self, action, store, body=None, **filters):
        credentials = os.environ.get("FFP_OPERATOR_USERNAME", "") + ":" + os.environ.get("FFP_OPERATOR_PASSWORD", "")
        auth = base64.b64encode(credentials.encode()).decode()
        return self.request(
            "/api/seo-agent/" + action + "?" + urllib.parse.urlencode({"storeId": store, **filters}),
            "Basic " + auth,
            body,
        )

    def rpc(self, token, method, params, assigned_work_token=None, request_id=None):
        extra = {"X-FFP-Request-Id": request_id or uuid.uuid4().hex}
        if assigned_work_token:
            extra["X-FFP-Assigned-Work-Token"] = assigned_work_token
        return self.request(
            "/mcp/seo-worker",
            "Bearer " + token,
            {"jsonrpc": "2.0", "id": uuid.uuid4().hex, "method": method, "params": params},
            extra_headers=extra,
        )

    def tool(self, token, name, **arguments):
        reply = self.request(
            "/mcp/seo-worker/control",
            "Bearer " + token,
            {"action": name, "arguments": arguments},
        )
        if not isinstance(reply, dict) or not reply.get("ok") or "result" not in reply:
            raise GatewayError("WORKER_PROTOCOL_ERROR")
        return reply["result"]


def scoped_rpc(gateway, token, lease, message):
    """Forward job-scoped v2 MCP requests with server-enforced X-FFP-Assigned-Work-Token fencing."""
    method, params = message.get("method"), message.get("params", {})
    response = {"jsonrpc": "2.0", "id": message.get("id")}
    assigned_token = work_token_for(lease)
    if method == "initialize":
        upstream = gateway.rpc(token, method, params, assigned_work_token=assigned_token)["result"]
        response["result"] = {
            **upstream,
            "capabilities": {"tools": {}},
        }
    elif method == "tools/list":
        tools = list(gateway.rpc(token, method, {}, assigned_work_token=assigned_token)["result"]["tools"])
        permitted = []
        for tool in tools:
            if not str(tool.get("name") or "").startswith("job_"):
                continue
            schema = dict(tool.get("inputSchema") or {"type": "object", "properties": {}})
            hidden = {"lease", "jobId", "workToken"}
            schema["properties"] = {k: v for k, v in schema.get("properties", {}).items() if k not in hidden}
            if "required" in schema:
                schema["required"] = [k for k in schema.get("required", []) if k not in hidden]
            permitted.append({**tool, "inputSchema": schema})
            # 5.3.38 probes this name before starting a turn. Keep the alias
            # inside the ticket-scoped relay, never on the direct MCP endpoint.
            if tool.get("name") == "job_begin":
                permitted.append({
                    **permitted[-1],
                    "name": "job_get_context",
                    "description": (
                        "Compatibility alias for job_begin. The workspace includes labeled images. "
                        "Follow nextAction and use job_read_images only for remainingImageIds. "
                        "The advertised v2 tools replace older skill steps."
                    ),
                })
        permitted.append({
            "name": "job_report_blocker",
            "description": "Record an unresolvable product-specific blocker after permitted repairs. For classification blockers include up to three affected collectionIds from this store.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "code": {"type": "string", "enum": sorted(PRODUCT_BLOCKERS)},
                    "collectionIds": {
                        "type": "array",
                        "maxItems": 3,
                        "items": {
                            "type": "string",
                            "maxLength": 100,
                            "pattern": "^gid://shopify/Collection/[0-9]+$",
                        },
                    },
                },
                "required": ["code"],
                "additionalProperties": False,
            },
        })
        response["result"] = {"tools": permitted}
    elif method == "tools/call" and isinstance(params.get("name"), str) and params["name"].startswith("job_"):
        name = params["name"]
        raw_args = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
        if name == "job_get_context":
            name, raw_args = "job_begin", {}
        clean_args = {k: v for k, v in raw_args.items() if k not in ("lease", "jobId", "workToken")}
        upstream = gateway.rpc(
            token,
            method,
            {"name": name, "arguments": clean_args},
            assigned_work_token=assigned_token,
        )
        response.update({key: upstream[key] for key in ("result", "error") if key in upstream})
    elif method == "ping":
        response["result"] = {}
    else:
        response["error"] = {"code": -32601, "message": "Method unavailable for this assignment"}
    return response


def _argument_error(message):
    # SDK validation can be either a JSON-RPC error or a tool result. Keep field paths,
    # never echo rejected arguments or truncate the message before finding later fields.
    fields = re.findall(r"\bat ([a-zA-Z][\w.\[\]-]{0,99})", message)
    paths = ", ".join(sorted(set(fields)))[:220]
    return "MCP_INVALID_ARGUMENTS", "Dữ liệu MCP thiếu hoặc sai định dạng" + (": " + paths if paths else ".")


def extract_mcp_error(response):
    """Return (code, summary) when an MCP JSON-RPC reply reports an error; otherwise None."""
    if not isinstance(response, dict):
        return None
    if isinstance(response.get("error"), dict):
        err = response["error"]
        if str(err.get("code")) == "-32602" and "Invalid arguments for tool" in str(err.get("message")):
            return _argument_error(str(err["message"]))
        return str(err.get("code", "RPC_ERROR"))[:80], str(err.get("message", ""))[:300]
    result = response.get("result")
    if not isinstance(result, dict) or not result.get("isError"):
        return None
    text = ""
    content = result.get("content")
    if isinstance(content, list) and content and isinstance(content[0], dict):
        text = str(content[0].get("text") or "")
    if text.startswith("MCP error -32602:") and "Invalid arguments for tool" in text:
        return _argument_error(text)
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
