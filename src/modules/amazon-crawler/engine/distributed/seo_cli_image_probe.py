"""Verify a CLI really reads native MCP images across two turns before enabling AGY SEO."""
import asyncio
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import secrets
import tempfile
import threading

from PIL import Image


async def verify_images(turn, work):
    ticket = secrets.token_urlsafe(24)
    palette = {"red": (255, 0, 0), "green": (0, 255, 0), "blue": (0, 0, 255),
               "yellow": (255, 255, 0), "black": (0, 0, 0), "white": (255, 255, 255)}
    colors = secrets.SystemRandom().sample(list(palette), 2)
    seen, answers = [], []
    current = ""

    class Probe(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            if self.path != "/mcp" or self.headers.get("Authorization") != "Bearer " + ticket or not 0 < length < 65536:
                self.send_error(403)
                return
            message = json.loads(self.rfile.read(length))
            if "id" not in message:
                self.send_response(202)
                self.end_headers()
                return
            method, params = message["method"], message.get("params", {})
            if method == "initialize":
                result = {"protocolVersion": params["protocolVersion"], "serverInfo": {"name": "ffp-image-check", "version": "1"},
                          "capabilities": {"tools": {}}}
            elif method == "tools/list":
                result = {"tools": [{"name": "job_get_image", "description": "Read the current image",
                                     "inputSchema": {"type": "object", "properties": {}}},
                                    {"name": "job_save_analysis", "description": "Report the observed color",
                                     "inputSchema": {"type": "object", "properties": {"color": {"type": "string"}},
                                                     "required": ["color"]}}]}
            elif method == "tools/call" and params["name"] == "job_get_image":
                buffer = io.BytesIO()
                Image.new("RGB", (96, 96), palette[current]).save(buffer, format="PNG")
                seen.append(current)
                result = {"content": [{"type": "image", "mimeType": "image/png",
                                       "data": base64.b64encode(buffer.getvalue()).decode()}]}
            elif method == "tools/call" and params["name"] == "job_save_analysis":
                answers.append(str(params["arguments"].get("color", "")).strip().lower())
                result = {"content": [{"type": "text", "text": "Recorded."}]}
            else:
                result = {}
            raw = json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": result}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    with tempfile.TemporaryDirectory(prefix="ffp-seo-image-check-") as folder:
        root = Path(folder)
        with ThreadingHTTPServer(("127.0.0.1", 0), Probe) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                for current in colors:
                    answers.clear()
                    await asyncio.wait_for(turn({**work, "ticket": ticket}, root, root / "thread",
                        f"http://127.0.0.1:{server.server_port}/mcp", "Read the current test image via "
                        "job_get_image. Call job_save_analysis with its solid color in one English word. Stop."), 150)
                    if current not in seen or answers != [current]:
                        return False
                return True
            finally:
                await asyncio.to_thread(server.shutdown)
                thread.join()
