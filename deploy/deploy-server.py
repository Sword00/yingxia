#!/usr/bin/env python3
"""
影匣发布上传服务（只监听 127.0.0.1，由 nginx 反代 /fp/deploy/ 与 /site/）

为什么不用 nginx dav：这条路线上 dav + alias 反复 409/500，且规则难维护。
这里只用 Python 标准库，逻辑一眼能看懂：校验令牌 → 校验文件名 → 原子写入。

路由：
  PUT  /fp/deploy/<name>   → /www/wwwroot/fp-updates/fp/<name>
  PUT  /site/<name>        → /www/wwwroot/fp-updates/<name>
  GET  /health             → ok

令牌与文件都在 /www/wwwroot/fp-updates/ 下，服务以 www 用户运行。
"""
import os
import re
import sys
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = "/www/wwwroot/fp-updates"
TOKEN_FILE = os.path.join(ROOT, ".deploy-token")
SAFE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
MAX_BYTES = 4 * 1024 * 1024


def token() -> str:
    try:
        with open(TOKEN_FILE, encoding="ascii") as f:
            return f.read().strip()
    except OSError:
        return ""


class Handler(BaseHTTPRequestHandler):
    server_version = "yingxia-deploy/1"

    def log_message(self, fmt, *args):  # 少打日志
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    def _deny(self, code, msg):
        body = msg.encode()
        self.send_response(code)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"ok")
            return
        # 回读：GET /fp/deploy/<name> 或 /site/<name>（发布脚本上传后校验用；文件本身是公开内容）
        m = re.match(r"^/(fp/deploy|site)/([^/]+)$", self.path)
        if m:
            kind, name = m.group(1), m.group(2)
            if not SAFE.match(name):
                self._deny(400, "文件名不合法")
                return
            target = os.path.join(ROOT, "fp" if kind == "fp/deploy" else "", name)
            try:
                with open(target, "rb") as f:
                    data = f.read(MAX_BYTES)
            except OSError:
                self._deny(404, "没有这个文件")
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)
            return
        self._deny(404, "路径不支持")

    def do_PUT(self):
        expected = token()
        if not expected or self.headers.get("X-Deploy-Token", "") != expected:
            self._deny(403, "令牌不对")
            return

        m = re.match(r"^/(fp/deploy|site)/([^/]+)$", self.path)
        if not m:
            self._deny(404, "路径不支持")
            return
        kind, name = m.group(1), m.group(2)
        if not SAFE.match(name):
            self._deny(400, "文件名不合法")
            return

        target_dir = os.path.join(ROOT, "fp") if kind == "fp/deploy" else ROOT
        os.makedirs(target_dir, exist_ok=True)
        dest = os.path.join(target_dir, name)

        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_BYTES:
            self._deny(413, "大小不对")
            return

        # 先写临时文件，成功后原子替换，避免并发/中断留下半个文件
        fd, tmp = tempfile.mkstemp(dir=target_dir, prefix=".put-")
        try:
            remaining = length
            with os.fdopen(fd, "wb") as f:
                while remaining > 0:
                    chunk = self.rfile.read(min(65536, remaining))
                    if not chunk:
                        raise IOError("客户端提前断开")
                    f.write(chunk)
                    remaining -= len(chunk)
            os.chmod(tmp, 0o644)
            os.replace(tmp, dest)
        except Exception as e:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            self._deny(500, "写入失败: %s" % e)
            return

        self.send_response(204)
        self.end_headers()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8799
    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print("deploy server on 127.0.0.1:%d" % port, flush=True)
    srv.serve_forever()
