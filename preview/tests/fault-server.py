#!/usr/bin/env python3
"""故障注入服务器 —— 只用于测试回退逻辑，不属于生产部署。

它同时扮演两件事：
  1. 一个"坏"文件服务器：可以按文件名、按 Range 序号、按请求顺序注入故障。
  2. 一个静态站点：把 preview/site 和 tests/harness.html 提供出去，
     并动态生成指向这些故障文件的 manifest.json。

另外提供 /stats（记录每个请求的 mode/status/已发送字节）和 /stats/reset。

用法：
  python3 tests/fault-server.py --port 18081 --site preview/site
"""

import argparse
import hashlib
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlparse

MIB = 1024 * 1024
CHUNK = 262144

BASE_SIZE = MIB + 999          # 5 段（256 KiB）：4 满段 + 999 字节
TAIL_SIZE = 4 * CHUNK + 1      # 5 段，最后一段恰好 1 字节
FLIP_SIZE = 2 * MIB            # 8 段，用于"前一批成功、下一批失败"


def make_payload(size, seed):
    pattern = bytes(((index * 37 + seed * 13) & 0xFF) for index in range(4096))
    return (pattern * (size // len(pattern) + 1))[:size]


PAYLOADS = {
    "base": make_payload(BASE_SIZE, 3),
    "tail": make_payload(TAIL_SIZE, 5),
    "flip": make_payload(FLIP_SIZE, 7),
    "alt": make_payload(BASE_SIZE, 9),      # 同尺寸不同内容，用于"换版"
}
SHA = {name: hashlib.sha256(body).hexdigest() for name, body in PAYLOADS.items()}

# 每个场景：
#   payload   —— 使用哪份内容
#   range     —— 所有 Range 请求统一使用的故障模式
#   whole     —— 整文件请求（无 Range）使用的模式
#   per_index —— 按 Range 请求序号（0 起）指定故障模式，未列出的走 default
#   flip_after—— 第 N 个之后的 Range 请求改用 alt 内容（模拟跨批换版）
SCENARIOS = {
    # 整个文件所有 Range 同一故障（原有 D1~D6）
    "range-200.bin": {"range": "status200", "payload": "base"},
    "range-416.bin": {"range": "status416", "payload": "base"},
    "range-500.bin": {"range": "status500", "payload": "base"},
    "bad-content-range.bin": {"range": "badcontentrange", "payload": "base"},
    "short-range-body.bin": {"range": "shortbody", "payload": "base"},
    "drop-multi.bin": {"range": "drop", "payload": "base"},
    "drop-both.bin": {"range": "drop", "whole": "drop", "payload": "base"},

    # 定点故障：只有指定序号的 Range 失败
    "seg2-500.bin": {"per_index": {1: "status500"}, "payload": "base"},
    "last-range-500.bin": {"per_index": {4: "status500"}, "payload": "base"},
    "tail-1b-500.bin": {"per_index": {4: "status500"}, "payload": "tail"},
    "batch2-fail.bin": {"per_index": {4: "status500"}, "payload": "flip"},
    "one-bad-cr.bin": {"per_index": {1: "badcontentrange"}, "payload": "base"},

    # 同批兄弟请求还在流式发送时，另一个请求失败
    "sibling-fail.bin": {"per_index": {0: "slow", 1: "status500"}, "payload": "base"},

    # 响应头异常
    "total-wrong.bin": {"range": "totalwrong", "payload": "base"},
    "total-star.bin": {"range": "totalstar", "payload": "base"},
    "cl-mismatch.bin": {"range": "clmismatch", "payload": "base"},
    "body-long.bin": {"range": "bodylong", "payload": "base"},
    "encoding-gzip.bin": {"range": "fkencoding", "payload": "base"},

    # 跨批换版：前 4 段是 A，后面是 B（同尺寸不同内容）
    "flip-version.bin": {"flip_after": 4, "payload": "base"},
}

# /manifest-bad/ 下使用的坏条目：1 个合法 + 6 个各坏一处（共 7 条）
BAD_MANIFEST = {
    "generatedAt": "fault-server",
    "files": [
        {"id": "ok", "name": "range-200.bin", "url": "/files/range-200.bin",
         "size": BASE_SIZE, "sha256": SHA["base"]},
        {"id": "bad-size", "name": "bad-size.bin", "url": "/files/range-200.bin",
         "size": "123", "sha256": SHA["base"]},
        {"id": "bad-sha", "name": "bad-sha.bin", "url": "/files/range-200.bin",
         "size": BASE_SIZE, "sha256": "abc"},
        {"id": "bad-url", "name": "bad-url.bin", "url": "files/range-200.bin",
         "size": BASE_SIZE, "sha256": SHA["base"]},
        {"id": "neg-size", "name": "neg-size.bin", "url": "/files/range-200.bin",
         "size": -1, "sha256": SHA["base"]},
        {"id": "no-name", "url": "/files/range-200.bin",
         "size": BASE_SIZE, "sha256": SHA["base"]},
        "不是对象",
    ],
}

# /manifest-wrong-sha/：条目结构合法，但 SHA-256 与真实内容不符 → 页面应显示校验失败
WRONG_SHA_MANIFEST = {
    "generatedAt": "fault-server",
    "files": [
        {"id": "wrong-sha", "name": "range-200.bin", "url": "/files/range-200.bin",
         "size": BASE_SIZE, "sha256": "0" * 64},
    ],
}

CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json",
    ".css": "text/css; charset=utf-8",
}

LOG_LOCK = threading.Lock()
COUNTER_LOCK = threading.Lock()
RANGE_COUNTERS = {}
REQUESTS = []


def log(message):
    with LOG_LOCK:
        print(message, flush=True)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "PoolNodeFaultServer/2.0"

    def log_message(self, fmt, *args):
        log("[fault] " + fmt % args)

    # ---------------------------------------------------------------- helpers
    def _send(self, status, headers, body=b""):
        self.send_response(status)
        for key, value in headers.items():
            self.send_header(key, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body and self.command != "HEAD":
            self.wfile.write(body)

    def _serve_static(self, path):
        relative = path.lstrip("/")
        variant = ""
        for prefix in ("manifest-bad", "manifest-wrong-sha"):
            if relative.startswith(prefix):
                variant = prefix
                relative = relative[len(prefix):].lstrip("/")
                break
        if relative in ("", "/"):
            relative = "index.html"

        if relative == "manifest.json":
            if variant == "manifest-bad":
                payload = BAD_MANIFEST
            elif variant == "manifest-wrong-sha":
                payload = WRONG_SHA_MANIFEST
            else:
                payload = self.server.manifest()
            self._send(200, {
                "Content-Type": "application/json",
                "Cache-Control": "no-store",
            }, json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8"))
            return

        if relative == "harness.html":
            target = os.path.join(self.server.tests_dir, "harness.html")
        else:
            target = os.path.join(self.server.site_dir, relative)
            target = os.path.normpath(target)
            if not target.startswith(os.path.normpath(self.server.site_dir)):
                self._send(404, {}, b"not found")
                return

        if not os.path.isfile(target):
            self._send(404, {}, b"not found")
            return

        with open(target, "rb") as handle:
            body = handle.read()
        content_type = CONTENT_TYPES.get(os.path.splitext(target)[1], "application/octet-stream")
        self._send(200, {"Content-Type": content_type, "Cache-Control": "no-store"}, body)

    def _next_range_index(self, name):
        with COUNTER_LOCK:
            index = RANGE_COUNTERS.get(name, 0)
            RANGE_COUNTERS[name] = index + 1
            return index

    def _resolve_mode(self, behaviour, index):
        if "per_index" in behaviour:
            return behaviour["per_index"].get(index, behaviour.get("default", "ok"))
        return behaviour.get("range", "ok")

    def _record(self, entry):
        with COUNTER_LOCK:
            REQUESTS.append(entry)
        return entry

    def _serve_fault(self, name, range_header, behaviour):
        payload = PAYLOADS[behaviour.get("payload", "base")]

        if not range_header:
            mode = behaviour.get("whole", "ok")
            self._record({"file": name, "index": None, "range": None, "mode": mode,
                          "status": 200, "sent": len(payload), "expected": len(payload),
                          "aborted": False})
            if mode == "drop":
                self._partial_then_drop(200, {}, payload)
                return
            self._send(200, {
                "Content-Type": "application/octet-stream",
                "Accept-Ranges": "bytes",
            }, payload)
            return

        index = self._next_range_index(name)
        header = range_header.strip()
        if not header.startswith("bytes="):
            self._send(416, {"Content-Range": "bytes */" + str(len(payload))})
            return
        start_text, _, end_text = header[len("bytes="):].partition("-")
        start = int(start_text)
        end = int(end_text) if end_text else len(payload) - 1
        end = min(end, len(payload) - 1)
        length = end - start + 1

        mode = self._resolve_mode(behaviour, index)
        flip_after = behaviour.get("flip_after")
        if flip_after is not None and index >= flip_after:
            payload = PAYLOADS["alt"]

        log("[fault] {} #{} range={}-{} mode={}".format(name, index, start, end, mode))
        body = payload[start:end + 1]

        def record(status, sent, aborted=False):
            self._record({"file": name, "index": index, "range": header, "mode": mode,
                          "status": status, "sent": sent, "expected": length, "aborted": aborted})

        if mode == "status200":
            record(200, len(payload))
            self._send(200, {
                "Content-Type": "application/octet-stream",
                "Accept-Ranges": "bytes",
            }, payload)
            return
        if mode == "status416":
            record(416, 0)
            self._send(416, {"Content-Range": "bytes */" + str(len(payload))})
            return
        if mode == "status500":
            record(500, 0)
            self._send(500, {"Content-Type": "text/plain; charset=utf-8"}, b"injected failure\n")
            return

        if mode == "badcontentrange":
            record(206, len(body))
            self._send(206, {
                "Content-Type": "application/octet-stream",
                "Content-Range": "bytes {}-{}/{}".format(start + 1, end + 1, len(payload)),
            }, body)
            return
        if mode == "totalwrong":
            record(206, len(body))
            self._send(206, {
                "Content-Type": "application/octet-stream",
                "Content-Range": "bytes {}-{}/{}".format(start, end, len(payload) + 7),
            }, body)
            return
        if mode == "totalstar":
            record(206, len(body))
            self._send(206, {
                "Content-Type": "application/octet-stream",
                "Content-Range": "bytes {}-{}/*".format(start, end),
            }, body)
            return
        if mode == "fkencoding":
            record(206, len(body))
            self._send(206, {
                "Content-Type": "application/octet-stream",
                "Content-Encoding": "gzip",
                "Content-Range": "bytes {}-{}/{}".format(start, end, len(payload)),
            }, body)
            return
        if mode == "clmismatch":
            record(206, len(body))
            self._truncate_after_headers(206, {
                "Content-Type": "application/octet-stream",
                "Content-Range": "bytes {}-{}/{}".format(start, end, len(payload)),
                "Content-Length": str(length + 1),
            }, body)
            return
        if mode == "bodylong":
            record(206, len(body) + 64)
            self._truncate_after_headers(206, {
                "Content-Type": "application/octet-stream",
                "Content-Range": "bytes {}-{}/{}".format(start, end, len(payload)),
                "Content-Length": str(length),
            }, body + b"\xEE" * 64)
            return
        if mode == "shortbody":
            record(206, max(1, len(body) // 3), aborted=True)
            self._truncate_after_headers(206, {
                "Content-Type": "application/octet-stream",
                "Content-Range": "bytes {}-{}/{}".format(start, end, len(payload)),
                "Content-Length": str(len(body)),
            }, body[:max(1, len(body) // 3)])
            return
        if mode == "drop":
            record(206, len(body) // 2, aborted=True)
            self._partial_then_drop(206, {
                "Content-Type": "application/octet-stream",
                "Content-Range": "bytes {}-{}/{}".format(start, end, len(payload)),
            }, body)
            return
        if mode == "slow":
            # 慢慢发，用来验证同批兄弟请求失败时它会被取消
            entry = record(206, 0)
            self.send_response(206)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Range", "bytes {}-{}/{}".format(start, end, len(payload)))
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            try:
                for offset in range(0, len(body), 16384):
                    self.wfile.write(body[offset:offset + 16384])
                    self.wfile.flush()
                    entry["sent"] += min(16384, len(body) - offset)
                    threading.Event().wait(0.05)
            except OSError:
                entry["aborted"] = True
            self.close_connection = True
            try:
                self.connection.close()
            except OSError:
                pass
            return

        # ok
        record(206, len(body))
        self._send(206, {
            "Content-Type": "application/octet-stream",
            "Content-Range": "bytes {}-{}/{}".format(start, end, len(payload)),
        }, body)

    def _truncate_after_headers(self, status, headers, body):
        """按给定头部发响应，然后写 body 并断开连接。"""
        self.send_response(status)
        for key, value in headers.items():
            self.send_header(key, value)
        self.end_headers()
        try:
            self.wfile.write(body)
            self.wfile.flush()
        except OSError:
            pass
        self.close_connection = True
        try:
            self.connection.close()
        except OSError:
            pass

    def _partial_then_drop(self, status, headers, body):
        self.send_response(status)
        for key, value in headers.items():
            self.send_header(key, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body[:len(body) // 2])
        self.wfile.flush()
        self.close_connection = True
        try:
            self.connection.close()
        except OSError:
            pass

    # ---------------------------------------------------------------- routing
    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        path = unquote(urlparse(self.path).path)
        if path == "/stats":
            with COUNTER_LOCK:
                body = json.dumps({"requests": list(REQUESTS)}, ensure_ascii=False).encode("utf-8")
            self._send(200, {"Content-Type": "application/json", "Cache-Control": "no-store"}, body)
            return
        if path == "/stats/reset":
            with COUNTER_LOCK:
                del REQUESTS[:]
                RANGE_COUNTERS.clear()
            self._send(200, {"Content-Type": "application/json"}, b'{"reset": true}')
            return
        if path.startswith("/files/"):
            name = path[len("/files/"):]
            if name in SCENARIOS:
                self._serve_fault(name, self.headers.get("Range"), SCENARIOS[name])
                return
            self._send(404, {}, b"not found")
            return
        self._serve_static(path)


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address, site_dir, tests_dir):
        super().__init__(address, Handler)
        self.site_dir = site_dir
        self.tests_dir = tests_dir

    def manifest(self):
        files = []
        for name in sorted(SCENARIOS):
            payload_name = SCENARIOS[name].get("payload", "base")
            files.append({
                "id": name.rsplit(".", 1)[0],
                "name": name,
                "url": "/files/" + name,
                "size": len(PAYLOADS[payload_name]),
                "sha256": SHA[payload_name],
            })
        return {"generatedAt": "fault-server", "files": files}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=18081)
    parser.add_argument("--site", required=True)
    parser.add_argument("--tests", default=os.path.dirname(os.path.abspath(__file__)))
    parser.add_argument("--host", default="127.0.0.1")
    args = parser.parse_args()

    server = Server((args.host, args.port), os.path.abspath(args.site), os.path.abspath(args.tests))
    log("[fault] listening on http://{}:{}".format(args.host, args.port))
    log("[fault] scenarios={} payloads={}".format(len(SCENARIOS), {k: len(v) for k, v in PAYLOADS.items()}))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
