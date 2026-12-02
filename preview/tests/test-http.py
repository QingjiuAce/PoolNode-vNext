#!/usr/bin/env python3
"""Nginx 层验收测试（A 组）：直接用 http.client 打真实 Nginx。

用法：
  python3 tests/test-http.py --base http://127.0.0.1:18080 --data ../data
  python3 tests/test-http.py --base https://127.0.0.1:18443 --data ../data --insecure
"""

import argparse
import hashlib
import http.client
import json
import os
import ssl
import sys
from urllib.parse import urlparse

RESULTS = []


def record(name, passed, detail):
    RESULTS.append({"name": name, "pass": bool(passed), "detail": detail})
    print(("  PASS  " if passed else "  FAIL  ") + name + ("  | " + detail if detail else ""))


def request(base, method, path, headers=None, read_body=True):
    parts = urlparse(base)
    if parts.scheme == "https":
        context = ssl._create_unverified_context()
        connection = http.client.HTTPSConnection(parts.hostname, parts.port, timeout=60, context=context)
    else:
        connection = http.client.HTTPConnection(parts.hostname, parts.port, timeout=60)
    connection.request(method, path, headers=headers or {})
    response = connection.getresponse()
    body = response.read() if read_body else b""
    connection.close()
    return response, body


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", default="http://127.0.0.1:18080")
    parser.add_argument("--data", required=True, help="preview/data 目录")
    parser.add_argument("--file", default="demo-16mib.bin", help="用于 Range 测试的文件名")
    args = parser.parse_args()

    data_dir = os.path.abspath(args.data)
    target = os.path.join(data_dir, args.file)
    size = os.path.getsize(target)
    with open(target, "rb") as handle:
        digest = hashlib.sha256()
        while True:
            block = handle.read(1024 * 1024)
            if not block:
                break
            digest.update(block)
    target_sha = digest.hexdigest()

    print("== A. Nginx ==")
    print("base={} file={} size={} sha256={}".format(args.base, args.file, size, target_sha))

    if args.base.startswith("https://"):
        response, body = request(args.base, "GET", "/")
        record("A9 HTTPS 正常工作",
               response.status == 200 and b"PoolNode" in body,
               "HTTP {} TLS=已建立 content-type={}".format(response.status, response.getheader("content-type")))

    response, body = request(args.base, "GET", "/")
    record("A1 页面可访问", response.status == 200 and b"PoolNode" in body,
           "HTTP {} content-type={} bytes={}".format(response.status, response.getheader("content-type"), len(body)))

    response, body = request(args.base, "GET", "/manifest.json")
    manifest_ok = False
    detail = "HTTP " + str(response.status)
    if response.status == 200:
        try:
            manifest = json.loads(body.decode("utf-8"))
            names = [item["name"] for item in manifest.get("files", [])]
            manifest_ok = args.file in names
            detail += " files={} contains_target={}".format(len(names), args.file in names)
        except ValueError as error:
            detail += " JSON 解析失败: " + str(error)
    record("A2 Manifest 可读取", manifest_ok, detail)

    response, body = request(args.base, "GET", "/files/" + args.file)
    body_sha = hashlib.sha256(body).hexdigest()
    record("A3 普通 GET 返回完整文件",
           response.status == 200 and len(body) == size and body_sha == target_sha,
           "HTTP {} bytes={} sha256_match={}".format(response.status, len(body), body_sha == target_sha))
    record("A3b Accept-Ranges 存在",
           response.getheader("accept-ranges") == "bytes",
           "Accept-Ranges={}".format(response.getheader("accept-ranges")))
    record("A3c 动态压缩已关闭（无 Content-Encoding）",
           response.getheader("content-encoding") is None,
           "Content-Encoding={}".format(response.getheader("content-encoding")))

    response, body = request(args.base, "HEAD", "/files/" + args.file)
    record("A4 HEAD 返回正确大小",
           response.status == 200 and response.getheader("content-length") == str(size) and body == b"",
           "HTTP {} Content-Length={} body={}B".format(response.status, response.getheader("content-length"), len(body)))

    response, body = request(args.base, "GET", "/files/" + args.file, {"Range": "bytes=0-1023"})
    with open(target, "rb") as handle:
        expect = handle.read(1024)
    record("A5 Range 返回 206",
           response.status == 206,
           "HTTP {} Content-Range={}".format(response.status, response.getheader("content-range")))
    record("A6 Content-Range 起止正确（前 1 KiB）",
           response.getheader("content-range") == "bytes 0-1023/" + str(size) and body == expect,
           "Content-Range={} bytes={} content_match={}".format(
               response.getheader("content-range"), len(body), body == expect))

    tail_start = size - 500
    response, body = request(args.base, "GET", "/files/" + args.file, {"Range": "bytes={}-{}".format(tail_start, size - 1)})
    with open(target, "rb") as handle:
        handle.seek(tail_start)
        expect_tail = handle.read(500)
    record("A6b Content-Range 起止正确（尾部 500 B）",
           response.status == 206
           and response.getheader("content-range") == "bytes {}-{}/{}".format(tail_start, size - 1, size)
           and body == expect_tail,
           "Content-Range={} bytes={}".format(response.getheader("content-range"), len(body)))

    response, body = request(args.base, "GET", "/files/" + args.file, {"Range": "bytes={}-".format(size - 10)})
    record("A6c 开放区间 Range 正常",
           response.status == 206 and len(body) == 10,
           "HTTP {} Content-Range={} bytes={}".format(response.status, response.getheader("content-range"), len(body)))

    response, body = request(args.base, "GET", "/files/does-not-exist.bin")
    record("A7 不存在的文件返回 404", response.status == 404, "HTTP {}".format(response.status))

    response, body = request(args.base, "GET", "/files/")
    record("A8 目录列表不可访问",
           response.status in (403, 404) and b"index of" not in body.lower() and b"inside.txt" not in body,
           "HTTP {} body={}B".format(response.status, len(body)))

    response, body = request(args.base, "GET", "/files/subdir/")
    record("A8b 子目录列表不可访问",
           response.status in (403, 404),
           "HTTP {}".format(response.status))

    response, body = request(args.base, "GET", "/files/.hidden-file")
    record("A8c 隐藏文件不可访问", response.status == 404, "HTTP {}".format(response.status))

    response, body = request(args.base, "GET", "/files/notes.part")
    record("A8d 半成品文件不可访问", response.status == 404, "HTTP {}".format(response.status))

    response, body = request(args.base, "GET", "/files/../../etc/passwd")
    record("A8e 路径穿越被拒绝", response.status in (400, 403, 404), "HTTP {}".format(response.status))

    response, body = request(args.base, "GET", "/files/%2e%2e/%2e%2e/etc/passwd")
    record("A8f URL 编码穿越被拒绝", response.status in (400, 403, 404), "HTTP {}".format(response.status))

    # FINDING-002：发布脚本默认排除的文件，直链必须被拒绝
    excluded_cases = [
        ("/files/backup~", "*~ 备份文件"),
        ("/files/Thumbs.db", "Thumbs.db 缩略图缓存"),
        ("/files/manifest.json", "数据目录里的 manifest.json"),
        ("/files/notes.tmp", "*.tmp"),
        ("/files/notes.crdownload", "*.crdownload"),
        ("/files/notes.partial", "*.partial"),
        ("/files/notes.part", "*.part"),
        ("/files/.hidden-file", "隐藏文件"),
    ]
    for index, (path, label) in enumerate(excluded_cases, start=20):
        response, body = request(args.base, "GET", path)
        record("A{} 直链拒绝：{}".format(index, label),
               response.status in (403, 404),
               "{} -> HTTP {}".format(path, response.status))

    # 边界如实记录：--exclude 只影响 Manifest，不构成访问控制
    response, body = request(args.base, "GET", "/files/secret.txt")
    record("A28 已知边界：--exclude 的文件仍可直链（仅 Manifest 过滤）",
           response.status == 200,
           "{} -> HTTP {}（这是设计边界，不是缺陷）".format("/files/secret.txt", response.status))

    # 加了拒绝规则后，正常文件与 Range 必须不受影响
    response, body = request(args.base, "GET", "/files/" + args.file, {"Range": "bytes=0-2047"})
    record("A29 拒绝规则不影响正常文件 Range",
           response.status == 206 and len(body) == 2048,
           "HTTP {} bytes={}".format(response.status, len(body)))

    failed = [item for item in RESULTS if not item["pass"]]
    print("\nA 组结果: {}/{} 通过".format(len(RESULTS) - len(failed), len(RESULTS)))
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
