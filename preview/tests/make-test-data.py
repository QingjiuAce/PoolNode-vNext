#!/usr/bin/env python3
"""生成 PoolNode Preview 的本地测试文件。

内容用固定种子的 LCG 生成，可重复、不可压缩，便于验证分段与哈希。
用法：
  python3 tests/make-test-data.py --dir /tmp/pn-test/data --perf-mib 64
"""

import argparse
import os
import sys

MIB = 1024 * 1024
MASK64 = (1 << 64) - 1


class Lcg:
    def __init__(self, seed):
        self.state = seed & MASK64

    def next_byte(self):
        self.state = (self.state * 6364136223846793005 + 1442695040888963407) & MASK64
        return (self.state >> 33) & 0xFF


def build_block(seed, size=MIB):
    """生成一块可重复的伪随机数据（LCG 输出，不可压缩）。"""
    lcg = Lcg(seed)
    block = bytearray(size)
    for index in range(size):
        block[index] = lcg.next_byte()
    return bytes(block)


def write_file(path, size, seed):
    # 只生成一块 1 MiB 的随机数据，然后按 MiB 序号改头 8 字节后拼接，
    # 这样大文件也是"内容各不相同但不可压缩"，生成速度快很多。
    block = build_block(seed)
    written = 0
    index = 0
    with open(path, "wb") as handle:
        while written < size:
            chunk = min(MIB, size - written)
            piece = bytearray(block[:chunk])
            # 只有 ≥8 字节的块才改头，否则切片赋值会把短块撑长（1 字节文件会变成 8 字节）
            if chunk >= 8:
                piece[0:8] = index.to_bytes(8, "little")
            handle.write(piece)
            written += chunk
            index += 1


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dir", required=True)
    parser.add_argument("--perf-mib", type=int, default=0,
                        help="额外生成一个该大小的 perf 文件（MiB），0 表示不生成")
    args = parser.parse_args()

    os.makedirs(args.dir, exist_ok=True)

    # 分段边界用文件：覆盖 0 / 1 B / 1 MiB-1 / 恰好 4 MiB / 4 MiB+1 / 恰好 16 MiB / 16 MiB+1 / 64 MiB
    targets = [
        ("zero-length.bin", 0, 33),
        ("tiny-1b.bin", 1, 44),
        ("small-1kib.txt", 1024, 11),
        ("chunk-minus-1.bin", 4 * MIB - 1, 55),
        ("chunk-exact-4mib.bin", 4 * MIB, 66),
        ("chunk-plus-1.bin", 4 * MIB + 1, 77),
        ("four-chunks-16mib.bin", 16 * MIB, 88),
        ("four-chunks-plus-1.bin", 16 * MIB + 1, 99),
        ("demo-16mib.bin", 16 * MIB + 12345, 22),
    ]
    if args.perf_mib > 0:
        targets.append(("perf-{0}mib.bin".format(args.perf_mib), args.perf_mib * MIB, 44))

    for name, size, seed in targets:
        path = os.path.join(args.dir, name)
        write_file(path, size, seed)
        print("{:<24} {:>12} bytes".format(name, os.path.getsize(path)))

    # 完整性测试用：内容正确，但其中一个字节被改过。
    # 用它的 URL + 正确文件的 SHA-256 去下载，应该校验失败。
    source = os.path.join(args.dir, "demo-16mib.bin")
    corrupt = os.path.join(args.dir, "demo-corrupt.bin")
    with open(source, "rb") as handle:
        payload = bytearray(handle.read())
    payload[len(payload) // 2] ^= 0xFF
    with open(corrupt, "wb") as handle:
        handle.write(payload)
    print("{:<24} {:>12} bytes (篡改副本)".format("demo-corrupt.bin", os.path.getsize(corrupt)))

    # 以下文件用于验证 Nginx 的拒绝规则，都不应出现在 manifest 里，
    # 且直链请求必须被拒绝（FINDING-002）
    extras = {
        ".hidden-file": b"hidden\n",
        "notes.part": b"partial download\n",
        "notes.tmp": b"temp file\n",
        "notes.crdownload": b"chromium partial\n",
        "notes.partial": b"partial download 2\n",
        "backup~": b"editor backup file\n",
        "Thumbs.db": b"windows thumbnail cache\n",
        "manifest.json": b'{"files": [], "note": "data dir copy"}\n',
        "secret.txt": b"excluded via --exclude only\n",
    }
    for name, payload in extras.items():
        with open(os.path.join(args.dir, name), "wb") as handle:
            handle.write(payload)
        print("{:<24} {:>12} bytes (不应出现在 manifest / 应被 Nginx 拒绝)".format(name, len(payload)))

    subdir = os.path.join(args.dir, "subdir")
    os.makedirs(subdir, exist_ok=True)
    with open(os.path.join(subdir, "inside.txt"), "wb") as handle:
        handle.write(b"should not be reachable via /files/subdir/\n")
    print("{:<24} {}".format("subdir/inside.txt", "(用于目录访问测试)"))

    return 0


if __name__ == "__main__":
    sys.exit(main())
