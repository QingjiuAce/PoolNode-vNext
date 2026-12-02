#!/usr/bin/env python3
"""Manifest 生成的文件版本竞态测试（FINDING-003）。

用模块内的 TEST_HOOK_AFTER_READ 钩子在「读取完毕、复核之前」注入变化，
不依赖 sleep 或线程调度，结果是确定性的。

用法：python3 tests/test-manifest-identity.py
"""

import hashlib
import importlib.util
import json
import os
import pathlib
import shutil
import sys
import tempfile

HERE = pathlib.Path(__file__).resolve().parent
PREVIEW = HERE.parent
SCRIPT = PREVIEW / "scripts" / "build-manifest.py"

RESULTS = []


class PlatformRefused(Exception):
    """测试钩子里的操作被平台拒绝（例如 Windows 不允许替换打开中的文件）。"""


def record(name, status, detail):
    RESULTS.append({"name": name, "status": status, "detail": detail})
    print("  {:<4}  {}  | {}".format(status, name, detail))


def load_module():
    spec = importlib.util.spec_from_file_location("build_manifest_under_test", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def write_file(path, size, seed):
    payload = bytes((index * 31 + seed) & 0xFF for index in range(size))
    path.write_bytes(payload)
    return payload


def main():
    module = load_module()
    root = pathlib.Path(tempfile.mkdtemp(prefix="pn-manifest-race-"))
    print("测试目录: " + str(root))
    try:
        data = root / "data"
        data.mkdir()

        # 1) 正常情况：哈希与大小必须与 hashlib 一致
        payload = write_file(data / "normal.bin", 300000, 7)
        files, _ = module.build(str(data), "/files", set())
        entry = [item for item in files if item["name"] == "normal.bin"][0]
        expected = hashlib.sha256(payload).hexdigest()
        record("正常文件生成", "PASS" if entry["sha256"] == expected and entry["size"] == len(payload) else "FAIL",
               "size={} sha256={}".format(entry["size"], entry["sha256"][:16] + "…"))

        # 2) 读取期间原地改写同尺寸内容
        target = data / "race-modify.bin"
        write_file(target, 200000, 11)
        def hook_modify(path):
            if os.path.basename(path) == "race-modify.bin":
                with open(path, "r+b") as handle:
                    handle.seek(0)
                    handle.write(b"\x00" * 200000)
                handle = None
        module.TEST_HOOK_AFTER_READ = hook_modify
        try:
            module.build(str(data), "/files", set())
            record("读取期间原地改写", "FAIL", "没有检测到变化，仍然生成了 Manifest")
        except module.ManifestError as error:
            record("读取期间原地改写", "PASS", str(error)[:96])
        except OSError as error:
            record("读取期间原地改写", "FAIL", "意外异常: {}".format(error))
        finally:
            module.TEST_HOOK_AFTER_READ = None

        # 3) 读取期间同尺寸原子替换
        target = data / "race-replace.bin"
        write_file(target, 200000, 13)
        replacement = data / "race-replace.new"
        write_file(replacement, 200000, 99)
        def hook_replace(path):
            if os.path.basename(path) == "race-replace.bin":
                try:
                    os.replace(replacement, path)
                except OSError as error:
                    raise PlatformRefused(str(error))
        module.TEST_HOOK_AFTER_READ = hook_replace
        try:
            module.build(str(data), "/files", set())
            record("读取期间原子替换", "FAIL", "没有检测到 inode 变化")
        except module.ManifestError as error:
            record("读取期间原子替换", "PASS", str(error)[:96])
        except PlatformRefused as error:
            # Windows 上打开中的文件不能被 os.replace 替换，属于平台限制
            record("读取期间原子替换", "SKIP", "平台不允许替换打开中的文件: {}".format(error))
        except OSError as error:
            record("读取期间原子替换", "FAIL", "意外异常: {}".format(error))
        finally:
            module.TEST_HOOK_AFTER_READ = None
            if replacement.exists():
                replacement.unlink()

        # 4) 读取完成后文件被删除
        target = data / "race-delete.bin"
        write_file(target, 100000, 17)
        def hook_delete(path):
            if os.path.basename(path) == "race-delete.bin":
                try:
                    os.unlink(path)
                except OSError as error:
                    raise PlatformRefused(str(error))
        module.TEST_HOOK_AFTER_READ = hook_delete
        try:
            module.build(str(data), "/files", set())
            record("读取完成后被删除", "FAIL", "没有检测到删除")
        except PlatformRefused as error:
            record("读取完成后被删除", "SKIP", "平台不允许删除打开中的文件: {}".format(error))
        except module.ManifestError as error:
            record("读取完成后被删除", "PASS", str(error)[:96])
        except OSError as error:
            record("读取完成后被删除", "FAIL", "意外异常: {}".format(error))
        finally:
            module.TEST_HOOK_AFTER_READ = None

        # 5) 失败时不得覆盖旧 Manifest
        out = root / "site" / "manifest.json"
        out.parent.mkdir(exist_ok=True)
        sentinel = '{"generatedAt": "OLD", "files": []}\n'
        out.write_text(sentinel, encoding="utf-8")
        original_build = module.build
        def failing_build(*args, **kwargs):
            raise module.ManifestError("注入的失败")
        module.build = failing_build
        saved_argv = sys.argv
        sys.argv = ["build-manifest.py", "--dir", str(data), "--out", str(out)]
        try:
            code = module.main()
        finally:
            module.build = original_build
            sys.argv = saved_argv
        unchanged = out.read_text(encoding="utf-8") == sentinel
        record("失败时保留旧 Manifest", "PASS" if code == 1 and unchanged else "FAIL",
               "退出码={} 旧内容保持不变={}".format(code, unchanged))

        # 6) 正常 CLI 生成后 JSON 合法且可被 json.loads
        sys.argv = ["build-manifest.py", "--dir", str(data), "--out", str(out)]
        code = module.main()
        try:
            parsed = json.loads(out.read_text(encoding="utf-8"))
            record("CLI 生成合法 JSON", "PASS" if code == 0 and "files" in parsed else "FAIL",
                   "退出码={} files={}".format(code, len(parsed.get("files", []))))
        except ValueError as error:
            record("CLI 生成合法 JSON", "FAIL", "JSON 解析失败: {}".format(error))
    finally:
        shutil.rmtree(root, ignore_errors=True)

    failed = [item for item in RESULTS if item["status"] == "FAIL"]
    skipped = [item for item in RESULTS if item["status"] == "SKIP"]
    print("\nManifest 竞态测试: {} 通过，{} 失败，{} 跳过".format(
        len(RESULTS) - len(failed) - len(skipped), len(failed), len(skipped)))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
