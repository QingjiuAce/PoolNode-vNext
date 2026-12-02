#!/usr/bin/env python3
"""生成 PoolNode vNext Preview 的静态 manifest.json。

只使用 Python 标准库：
  * 扫描文件目录（不递归、不跟随符号链接）
  * 流式计算每个文件的 SHA-256（分块读取，不整文件入内存）
  * 通过临时文件 + os.replace 原子替换 manifest

用法：
  python3 scripts/build-manifest.py
  python3 scripts/build-manifest.py --dir ../data --out ../site/manifest.json
"""

import argparse
import errno
import hashlib
import json
import os
import re
import sys
import tempfile
from datetime import datetime, timezone

CHUNK_SIZE = 1024 * 1024

# 不发布的文件：隐藏文件、临时/半成品文件、本脚本自己的产物
EXCLUDE_NAMES = {".gitkeep", ".DS_Store", "Thumbs.db", "manifest.json"}
EXCLUDE_SUFFIXES = (".part", ".tmp", ".crdownload", ".partial", "~")
EXCLUDE_PREFIXES = ("." ,)


def fail(message):
    print("error: " + message, file=sys.stderr)
    return 1


class ManifestError(Exception):
    """扫描过程中的硬错误：不写 manifest，保留旧版本。"""


def is_publishable(entry, extra_excludes):
    """entry 是 os.DirEntry。返回 (bool, 原因)。"""
    name = entry.name

    if entry.is_symlink():
        return False, "symlink"
    if entry.is_dir(follow_symlinks=False):
        return False, "directory"
    if not entry.is_file(follow_symlinks=False):
        return False, "not a regular file"
    if name in EXCLUDE_NAMES:
        return False, "excluded name"
    if name.lower().endswith(EXCLUDE_SUFFIXES):
        return False, "temp file"
    if name.startswith(EXCLUDE_PREFIXES):
        return False, "hidden file"
    if name in extra_excludes:
        return False, "user excluded"
    return True, ""


# 判定「还是不是同一个文件版本」的身份字段。
# st_ctime_ns 在 Windows 上 fd-stat 与 path-stat 之间会出现精度差异（同一文件也不相等），
# 所以只在 POSIX 上参与比较；Windows 用 dev/ino/size/mtime_ns 已足够识别替换与改写。
IDENTITY_FIELDS = ("st_dev", "st_ino", "st_size", "st_mtime_ns")
if os.name == "posix":
    IDENTITY_FIELDS = IDENTITY_FIELDS + ("st_ctime_ns",)

# 测试钩子：读取完毕、做一致性复核之前调用（注入"生成期间文件被替换"的场景）。
# 生产运行时保持 None，不产生任何行为。
TEST_HOOK_AFTER_READ = None


def identity(stat_result):
    return tuple(getattr(stat_result, name) for name in IDENTITY_FIELDS)


def describe_identity(stat_result):
    return "dev={} ino={} size={} mtime_ns={} ctime_ns={}".format(
        stat_result.st_dev, stat_result.st_ino, stat_result.st_size,
        stat_result.st_mtime_ns, stat_result.st_ctime_ns)


def file_digest(path):
    """在同一个 fd 上流式计算 SHA-256，并确认整个过程中文件版本没有变化。

    返回 (hexdigest, read_bytes)。发现变化时抛 ManifestError。
    """
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags)
    except OSError as error:
        if error.errno in (errno.ELOOP, errno.EMLINK):
            raise ManifestError("拒绝跟随符号链接: {}".format(os.path.basename(path)))
        raise

    try:
        before = os.fstat(fd)
        digest = hashlib.sha256()
        read_bytes = 0
        while True:
            block = os.read(fd, CHUNK_SIZE)
            if not block:
                break
            digest.update(block)
            read_bytes += len(block)
        if TEST_HOOK_AFTER_READ is not None:
            TEST_HOOK_AFTER_READ(path)
        after = os.fstat(fd)
    finally:
        os.close(fd)

    if identity(before) != identity(after) or read_bytes != after.st_size:
        raise ManifestError(
            "文件在读取期间发生变化: {}（读前 {}，读后 {}，实际读取 {} 字节）".format(
                os.path.basename(path), describe_identity(before),
                describe_identity(after), read_bytes))

    # 还要确认路径当前指向的仍是同一个 inode：读取期间被原子替换时，fd 上的 stat 不会变
    try:
        current = os.stat(path, follow_symlinks=False)
    except OSError as error:
        raise ManifestError("文件在生成 Manifest 期间被删除或移走: {}（{}）".format(
            os.path.basename(path), error))
    if identity(current) != identity(after):
        raise ManifestError(
            "文件在读取完成后被替换: {}（读取时 {}，当前 {}）".format(
                os.path.basename(path), describe_identity(after), describe_identity(current)))

    return digest.hexdigest(), read_bytes


def make_id(name, used):
    base = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-") or "file"
    candidate = base
    counter = 2
    while candidate in used:
        candidate = "{}-{}".format(base, counter)
        counter += 1
    used.add(candidate)
    return candidate


def build(file_dir, public_path, extra_excludes):
    files = []
    skipped = []
    used_ids = set()

    with os.scandir(file_dir) as iterator:
        entries = sorted(iterator, key=lambda item: item.name)

    for entry in entries:
        ok, reason = is_publishable(entry, extra_excludes)
        if not ok:
            skipped.append((entry.name, reason))
            continue

        path = os.path.join(file_dir, entry.name)
        try:
            digest, read_bytes = file_digest(path)
        except ManifestError:
            raise
        except OSError as error:
            raise ManifestError("读取失败: {}（{}）".format(entry.name, error))
        files.append({
            "id": make_id(entry.name, used_ids),
            "name": entry.name,
            "url": "{}/{}".format(public_path.rstrip("/"), quote_name(entry.name)),
            "size": read_bytes,
            "sha256": digest,
        })

    return files, skipped


def quote_name(name):
    from urllib.parse import quote
    return quote(name, safe="!$&'()*+,;=:@-._~")


def write_atomic(payload, out_path):
    out_dir = os.path.dirname(os.path.abspath(out_path))
    os.makedirs(out_dir, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".manifest-", suffix=".json", dir=out_dir)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, out_path)
    except BaseException:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)
        raise


def main():
    script_dir = os.path.dirname(os.path.abspath(__file__))
    preview_dir = os.path.dirname(script_dir)

    parser = argparse.ArgumentParser(description="生成 PoolNode Preview 的 manifest.json")
    parser.add_argument("--dir", default=os.path.join(preview_dir, "data"),
                        help="要发布的文件目录（默认 preview/data）")
    parser.add_argument("--out", default=os.path.join(preview_dir, "site", "manifest.json"),
                        help="输出的 manifest.json 路径（默认 preview/site/manifest.json）")
    parser.add_argument("--public-path", default="/files",
                        help="文件在站点中的 URL 前缀（默认 /files）")
    parser.add_argument("--exclude", action="append", default=[],
                        help="额外排除的文件名，可重复")
    args = parser.parse_args()

    file_dir = os.path.abspath(args.dir)
    if not os.path.isdir(file_dir):
        return fail("目录不存在: {}".format(file_dir))
    if os.path.dirname(file_dir) == file_dir:
        return fail("拒绝扫描文件系统根目录: {}".format(file_dir))
    if not args.public_path.startswith("/"):
        return fail("--public-path 必须以 / 开头")

    try:
        files, skipped = build(file_dir, args.public_path, set(args.exclude))
    except ManifestError as error:
        # 扫描失败就直接退出，不写任何东西 —— 旧的 manifest.json 原样保留
        return fail(str(error))
    except OSError as error:
        return fail("读取文件失败: {}".format(error))

    manifest = {
        "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "files": files,
    }
    payload = json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=False) + "\n"
    write_atomic(payload, args.out)

    total_bytes = sum(item["size"] for item in files)
    print("manifest: {}".format(os.path.abspath(args.out)))
    print("files:    {} ({} bytes)".format(len(files), total_bytes))
    for item in files:
        print("  - {:<40} {:>12}  {}".format(item["name"], item["size"], item["sha256"]))
    if skipped:
        print("skipped:")
        for name, reason in skipped:
            print("  - {:<40} {}".format(name, reason))
    return 0


if __name__ == "__main__":
    sys.exit(main())
