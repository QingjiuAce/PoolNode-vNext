#!/usr/bin/env python3
"""准备本地测试环境（只用于测试，不进入生产部署）。

做的事：
  1. 生成测试文件（调用 tests/make-test-data.py）
  2. 把 preview/site 复制到测试根目录
  3. 由 nginx/poolnode-locations.inc 生成测试版（替换 alias 路径；
     非 Linux 平台额外去掉 disable_symlinks）
  4. 由 tests/nginx.test.conf 生成实际配置（替换路径占位符）
  5. 生成自签名证书与最小 mime.types
  6. 生成 manifest.json

用法：
  python3 tests/prepare-env.py --root /tmp/pn-test --perf-mib 64
  nginx -p <root>/nginx -c <root>/nginx/conf/poolnode.test.conf
"""

import argparse
import os
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
PREVIEW = os.path.dirname(HERE)

MIME_TYPES = """types {
    text/html                 html htm;
    text/css                  css;
    text/javascript           js;
    application/json          json;
    application/octet-stream  bin zip exe;
    image/png                 png;
    image/svg+xml             svg;
    text/plain                txt;
}
"""


def run(command, **kwargs):
    print("+ " + " ".join(command))
    return subprocess.run(command, check=True, **kwargs)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", required=True, help="测试根目录，例如 /tmp/pn-test")
    parser.add_argument("--perf-mib", type=int, default=64)
    parser.add_argument("--skip-data", action="store_true", help="不重新生成测试文件")
    args = parser.parse_args()

    root = os.path.abspath(args.root)
    site = os.path.join(root, "site")
    data = os.path.join(root, "data")
    conf_dir = os.path.join(root, "nginx", "conf")
    logs = os.path.join(root, "nginx", "logs")
    temp = os.path.join(root, "nginx", "temp")

    for path in (conf_dir, logs, temp):
        os.makedirs(path, exist_ok=True)
    for name in ("body", "proxy", "fastcgi", "uwsgi", "scgi"):
        os.makedirs(os.path.join(temp, name), exist_ok=True)

    if not args.skip_data:
        run([sys.executable, os.path.join(HERE, "make-test-data.py"),
             "--dir", data, "--perf-mib", str(args.perf_mib)])

    if os.path.isdir(site):
        shutil.rmtree(site)
    shutil.copytree(os.path.join(PREVIEW, "site"), site)

    # 测试版 locations：直接复用生产规则，只改路径 / 去掉平台相关指令
    source = os.path.join(PREVIEW, "nginx", "poolnode-locations.inc")
    with open(source, encoding="utf-8") as handle:
        inc = handle.read()
    inc = inc.replace("/srv/poolnode/preview/data/", data.replace("\\", "/") + "/")
    if not sys.platform.startswith("linux"):
        # disable_symlinks 只有 Linux / FreeBSD 构建支持，其他平台（例如 Windows）必须删掉
        inc = inc.replace("    disable_symlinks on;\n", "")
        inc = inc.replace("# （仅 Linux / FreeBSD 构建支持；其他平台请删掉这一行）\n", "")
    with open(os.path.join(conf_dir, "poolnode-locations.test.inc"), "w", encoding="utf-8", newline="\n") as handle:
        handle.write("# 由 tests/prepare-env.py 从 nginx/poolnode-locations.inc 生成，请勿手改\n" + inc)

    with open(os.path.join(conf_dir, "mime.types"), "w", encoding="utf-8", newline="\n") as handle:
        handle.write(MIME_TYPES)

    template_path = os.path.join(HERE, "nginx.test.conf")
    with open(template_path, encoding="utf-8") as handle:
        template = handle.read()
    conf = (template
            .replace("__TEST_ROOT__", root.replace("\\", "/"))
            .replace("__REPO__", PREVIEW.replace("\\", "/")))
    with open(os.path.join(conf_dir, "poolnode.test.conf"), "w", encoding="utf-8", newline="\n") as handle:
        handle.write(conf)

    cert = os.path.join(conf_dir, "test.crt")
    key = os.path.join(conf_dir, "test.key")
    if not (os.path.isfile(cert) and os.path.isfile(key)):
        run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
             "-keyout", key, "-out", cert, "-days", "2",
             "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    run([sys.executable, os.path.join(PREVIEW, "scripts", "build-manifest.py"),
         "--dir", data, "--out", os.path.join(site, "manifest.json")])

    print("\n测试环境已就绪:")
    print("  root   " + root)
    print("  site   " + site)
    print("  data   " + data)
    print("  conf   " + os.path.join(conf_dir, "poolnode.test.conf"))
    print("\n启动 Nginx（示例）:")
    print("  nginx -p {0} -c {0}/nginx/conf/poolnode.test.conf".format(root))
    return 0


if __name__ == "__main__":
    sys.exit(main())
