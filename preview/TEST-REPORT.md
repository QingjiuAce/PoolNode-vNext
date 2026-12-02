# PoolNode vNext Preview — 测试报告

所有数据来自本机实跑。命令、日志、HTTP 响应头均为原始输出。

## 0. 本报告包含哪几轮

| 轮次 | 任务 | 环境 | 结果 | 状态 |
|---|---|---|---|---|
| 第一轮 | PN-VNEXT-PREVIEW-001 | Windows 11 + nginx 1.27.4 (Win) + Edge 158 | A 17/17 + 18/18，B/C/D/E/F 34/34 | 通过 |
| 第二轮 | PN-VNEXT-PREVIEW-002 | 同上（代码修复后回归） | A 17/17 + 18/18，浏览器 57/57 | 通过 |
| 第三轮 | PN-VNEXT-PREVIEW-002 | WSL2 Debian 13 + nginx 1.26.3 (Linux)，Edge 在 Windows 侧 | A 17/17 + 18/18，浏览器 57/57 | 通过 |

- 「Windows 测试」= 第一、二轮，全部在 Windows 上用 Windows 版 Nginx 跑。
- 「WSL Linux 测试」= 第三轮：Nginx / 故障注入 / 测试脚本全部跑在 WSL 里，浏览器是 Windows 的 Edge 通过 WSL2 localhost 转发访问，细节见第 8 节。
- 「浏览器真实测试」= 用 Edge（Chromium 158）通过 CDP 真实加载页面、真实发请求。
- 「OPFS 自动化测试」= 把 `showSaveFilePicker()` 换成 OPFS 句柄后跑引擎，**不等于**真实 Windows 文件选择验收。
- 「人工测试」= 真实保存对话框，**本次未做**，步骤见 README。
- 「CN2 测试」= **完全没有做**，本机 localhost 不代表线上链路。

## 1. 环境

| 项 | 第一/二轮（Windows） |
|---|---|
| 操作系统 | Windows 11 build 26200.9974 |
| Nginx | nginx/1.27.4（nginx.org Windows 构建，`nginx -t` 通过） |
| 浏览器 | Microsoft Edge 158.0.4370.45（`--headless=new`，CDP 驱动） |
| Node.js | v22.23.4 |
| Python | 3.13.12 |
| 端口 | 18080 HTTP / 18443 HTTPS（自签）/ 18081 故障注入 / 18090 测试回执，全部只绑 127.0.0.1 |

## 2. 代码审查与修复（第二轮）

逐文件读过 `engine.js` / `app.js` / `build-manifest.py` / 两个 Nginx 配置 / 测试脚本。发现并修复：

| # | 严重程度 | 问题 | 位置 | 修复 |
|---|---|---|---|---|
| 1 | 高 | **写盘失败时没有取消响应流**：`writable.write()` 抛错后循环直接退出，HTTP 响应体没有被 `cancel()`，后台请求继续收数据，连接和内存都不释放 | `site/engine.js` `downloadSingle()` | 写入包 try/catch，失败先 `reader.cancel()` 再抛 `write-failed` |
| 2 | 高 | **`planRanges()` 传入 0 或负数分段大小时死循环**（`start += 0` 原地打转），页面直接卡死 | `site/engine.js` `planRanges()` | 入口校验必须是正整数，抛 `invalid-chunk-size` |
| 3 | 中 | **Manifest 参数未校验**：`size` 是字符串 / 负数、`sha256` 不是 64 位十六进制时，直接拿去拼请求，行为不可预期 | `site/engine.js`（新增 `validateRequest()`）、`site/app.js`（新增 `normalizeEntry()`） | 引擎层抛 `manifest-invalid`；页面层跳过坏条目并在顶部列出，不再拿坏参数发请求 |
| 4 | 中 | **`Content-Range` 允许 `total` 为 `*`**，等于不校验"是不是同一个文件版本" | `site/engine.js` `fetchRange()` | `total` 缺失判 `range-header` 并回退单流；`total` 不等于 Manifest 大小判 `range-total` |
| 5 | 中 | **提前失败时不丢弃响应体**（非 206、Content-Range 不符、长度不符），连接挂着等 GC | `site/engine.js` `fetchRange()` / `downloadSingle()` | 加 `discard()` 显式 `body.cancel()` |
| 6 | 中 | **`build-manifest.py` 存在 TOCTOU**：`size` 来自 `stat`，哈希来自另一次读取，文件在两次之间被改会写出"旧大小 + 新哈希" | `scripts/build-manifest.py` | `file_sha256()` 同时返回实际读取字节数，与 `stat` 不一致就报错退出、不写 manifest |
| 7 | 低 | 扫描中途出错直接抛裸 traceback，用户看不出是哪个文件 | `scripts/build-manifest.py` | 新增 `ManifestError`，打印可读错误、退出码 1、旧 manifest 原样保留 |
| 8 | 低 | `downloadMulti()` 写入失败没有中止 controller、错误码不统一 | `site/engine.js` | 统一成 `write-failed`，写入失败时 `controller.abort()` |
| 9 | 文档 | README 说普通静态 Range 需要 `http_slice`，**这是错的** | `README.md` | 改为：静态 Range 由 `ngx_http_static_module` 自带；`ngx_http_slice_module` 是缓存拆分用、默认不编入，不需要它 |
| 10 | 测试 | 测试数据生成器把 1 MiB 块的头 8 字节写成序号，**短块会被切片赋值撑长**（1 字节文件变 8 字节） | `tests/make-test-data.py` | 只在 `chunk >= 8` 时改头 |
| 11 | 中（WSL 测出） | `prepare-env.py` **无条件**删掉 `disable_symlinks on;`，导致 Linux 上这条指令从来没被真正测过 | `tests/prepare-env.py` | 改成按平台判断：`sys.platform.startswith("linux")` 时保留 |
| 12 | 中（WSL 测出） | Debian 版 nginx 的 `--prefix` 与默认临时目录在 `/var/lib/nginx`，用解包二进制时 `nginx -t` 直接 `mkdir() failed` | `tests/nginx.test.conf` | 显式指定 `client_body_temp_path` 等五个临时目录到测试根目录 |

判定为「不需要修复」的：

- `close()` 只在所有校验之后调用 —— 复核了调用顺序，没有提前提交的路径。
- 回退不会无限重试 —— 回退是一次性的，单流再失败直接抛错，没有循环。
- 用户取消保存对话框被误判为网络错误 —— 不复存在：`showSaveFilePicker()` 的 `AbortError` 在 `app.js` 里单独处理，压根不会进 `runDownload()`。
- 流式读取 —— 单流用 `response.body.getReader()` 分块读、分块写，没有 `arrayBuffer()`。

## 3. A. Nginx 验收（Windows，两轮结果一致）

```
python3 tests/test-http.py --base http://127.0.0.1:18080   → 17/17
python3 tests/test-http.py --base https://127.0.0.1:18443  → 18/18
```

| 项 | 结果 | 实测 |
|---|---|---|
| 页面可访问 | 通过 | `200 text/html`，4974 B |
| Manifest 可读取 | 通过 | `200`，含目标文件 |
| 普通 GET | 通过 | `200`，16789561 B，sha256 与磁盘一致 |
| Accept-Ranges | 通过 | `Accept-Ranges: bytes` |
| 动态压缩 | 通过 | 无 `Content-Encoding` |
| HEAD | 通过 | `200`，`Content-Length: 16789561`，body 0 B |
| Range | 通过 | `206`，`Content-Range: bytes 0-1023/16789561` |
| 尾部 Range | 通过 | `bytes 16789061-16789560/16789561`，500 B |
| 开放区间 | 通过 | `bytes=16789551-` → 10 B |
| 404 | 通过 | 不存在的文件 `404` |
| 目录 | 通过 | `/files/` 与 `/files/subdir/` 均 `403`，无列表 |
| 隐藏文件 | 通过 | `.hidden-file` → `404` |
| 半成品 | 通过 | `notes.part` → `404` |
| 路径穿越 | 通过 | `../` 与 `%2e%2e` 均 `400` |
| HTTPS | 通过 | 自签证书，18/18 |

生产版两份配置（`poolnode-preview.conf` + `poolnode-locations.inc`）另做语法校验：路径替换后 `nginx: configuration file ... test is successful`。

## 4. B / C / D / E / F（第一轮，Windows）

第一轮浏览器测试 34/34 通过，覆盖：单流下载与字节数、SHA-256、多流 5 个 Range 区间与响应体长度、并发峰值 4、内存不整文件驻留、6 种故障回退、两种模式全失败、篡改哈希/大小、取消、原生降级链接真实可用。

## 5. 第二轮新增用例（Windows，57/57 通过）

在原有测试上补了三类，全部通过：

### 5.1 Range 规划边界（`R*`）

| 文件大小 | 段数 | 连续 | 无零长段 | 覆盖 | 末段 end |
|---|---:|---|---|---|---:|
| 0 B | 0 | ✓ | ✓ | 0/0 | -1（不构造任何 Range） |
| 1 B | 1 | ✓ | ✓ | 1/1 | 0 |
| 1 MiB-1 | 1 | ✓ | ✓ | 1048575/1048575 | 1048574 |
| 4 MiB | 1 | ✓ | ✓ | 4194304 | 4194303 |
| 4 MiB+1 | 2 | ✓ | ✓ | 4194305 | 4194304 |
| 16 MiB | 4 | ✓ | ✓ | 16777216 | 16777215 |
| 16 MiB+1 | 5 | ✓ | ✓ | 16777217 | 16777216 |
| 64 MiB | 16 | ✓ | ✓ | 67108864 | 67108863 |

### 5.2 真实下载边界尺寸（`X*`，多流，哈希由 Node 独立复核）

| 文件 | 大小 | Range 请求数 | 落到磁盘 | sha256 |
|---|---:|---:|---:|---|
| zero-length.bin | 0 B | 0 | 0 B | ✓ |
| tiny-1b.bin | 1 B | 1 | 1 B | ✓ |
| chunk-minus-1.bin | 4 MiB-1 | 1 | 4194303 B | ✓ |
| chunk-exact-4mib.bin | 4 MiB | 1 | 4194304 B | ✓ |
| chunk-plus-1.bin | 4 MiB+1 | 2 | 4194305 B | ✓ |
| four-chunks-16mib.bin | 16 MiB | 4 | 16777216 B | ✓ |
| four-chunks-plus-1.bin | 16 MiB+1 | 5 | 16777217 B | ✓ |

零字节文件没有发出任何 Range 请求，也没有出现 `bytes=0--1` 之类的非法区间。

### 5.3 Manifest 异常与写盘失败（`I*` / `W1` / `M*`）

| 用例 | 结果 | 实测 |
|---|---|---|
| size 是字符串 | 通过 | `manifest-invalid`，原文件未被覆盖 |
| size 是负数 | 通过 | `manifest-invalid` |
| sha256 只有 6 位 | 通过 | `manifest-invalid` |
| url 为空 | 通过 | `manifest-invalid` |
| 写盘第 1 MiB 后失败 | 通过 | `write-failed`，`写入本地文件失败：injected write failure`，原文件未被覆盖 |
| 坏 Manifest 页面 | 通过 | 7 条里 1 条合法 → 只渲染 1 行，顶部提示「Manifest 有 6 个条目无效，已跳过：…」 |
| 坏 Manifest 下下载 | 通过 | 该合法条目仍能下载成功，sha256 复核通过 |

## 6. SHA-256 实现校验（`tests/test-sha256.mjs`）

15/15 通过：

- 已知向量：空串 `e3b0c442…`、`"abc"` `ba7816bf…`、`"The quick brown fox…"` `d7a8fbb3…`
- 增量接口在不调用 `update()` 时输出空串哈希
- 同一 1 MiB+17 B 随机数据，按 1 / 7 / 63 / 64 / 65 / 1024 / 65536 / 1 MiB / 全长 分块增量计算，结果全部一致且等于 Node `crypto`
- 一次性接口与增量接口结果一致

## 7. 性能（仅本机 localhost，不代表线上）

| 轮次 | 模式 | 文件 | 连接数 | 耗时 | 平均速度 | SHA-256 |
|---|---|---|---:|---:|---:|---|
| 第一轮 | 单流（引擎层） | 64 MiB | 1 | 2.29 s | 27.9 MiB/s | 通过 |
| 第一轮 | 多流（引擎层） | 64 MiB | 4（峰值） | 1.55 s | 41.2 MiB/s | 通过 |
| 第二轮 | 单流（引擎层） | 64 MiB | 1 | 1.90 s | 33.6 MiB/s | 通过 |
| 第二轮 | 多流（引擎层） | 64 MiB | 4（峰值） | 1.38 s | 46.5 MiB/s | 通过 |
| 第二轮 | 单流（页面点击） | 16 MiB | 1 | 0.46 s | 34.5 MiB/s | 通过 |
| 第二轮 | 多流（页面点击） | 16 MiB | 4（峰值） | 0.34 s | 47.0 MiB/s | 通过 |
| 第三轮 WSL | 单流（引擎层） | 64 MiB | 1 | 2.13 s | 30.1 MiB/s | 通过 |
| 第三轮 WSL | 多流（引擎层） | 64 MiB | 4（峰值） | 1.43 s | 44.8 MiB/s | 通过 |
| 第三轮 WSL | 单流（页面点击） | 16 MiB | 1 | 0.45 s | 36.0 MiB/s | 通过 |
| 第三轮 WSL | 多流（页面点击） | 16 MiB | 4（峰值） | 0.29 s | 55.2 MiB/s | 通过 |

- 64 MiB 全程 JS 堆峰值 1.6–2.3 MiB（三轮），说明没有把文件读进 JS 内存。
- 三轮之间、以及同一轮多次之间都有 10%~20% 波动，属于本机缓存和调度噪声，不是改动带来的提升。
- 第三轮 WSL 的数据要多看一眼：Nginx 和文件都在 WSL 的 ext4 上，但浏览器在 Windows，走的是 WSL2 的 localhost 转发（不是真实公网链路，也不是 9p 文件系统）。它同样**不代表** CN2 性能。
- 这些数字只说明"在本机、无 RTT、无丢包"时功能正确、内存受控。**不能**当作 CN2 节点速度，也**不能**得出"多流一定比单流快"的结论 —— 真实高延迟链路上单流的瓶颈是单连接窗口，多流的收益会明显不同。

## 8. WSL Linux Initial Test（第三轮，已完成）

### 8.1 环境

| 项 | 实际值 |
|---|---|
| 发行版 | Debian GNU/Linux 13 (trixie)，`DEBIAN_VERSION_FULL=13.8` |
| Kernel | `6.18.58.1-microsoft-standard-WSL2` x86_64，WSL `Version=2` |
| 用户 | `uid=1000(BlueFatFish)`，**全程没有用 sudo** |
| Python | 3.13.5 (`/usr/bin/python3`) |
| Node.js | **WSL 内没有**（`node: command not found`，`npm` 只是 Windows PATH 透传）。浏览器测试用 Windows 侧 Node v22.23.4 执行 |
| Nginx | **1.26.3**（Debian 包，`apt-get download nginx` + `dpkg-deb -x` 解到 `$HOME`，没有安装到系统） |
| OpenSSL | 3.5.9（生成自签证书用） |
| 工作目录 | `/home/BlueFatFish/pn-preview-wsl.WBHHPn/` |
| 文件系统 | `/dev/sdd ext4`（WSL 原生，不是 `/mnt/c`） |
| 编译参数 | `--with-http_ssl_module --with-http_v2_module --with-http_slice_module` |

Nginx 只监听 `127.0.0.1:18080` / `127.0.0.1:18443`，`ss -ltnp` 确认。

### 8.2 配置与启动

```
$ nginx -t -p .../test/nginx/ -c conf/poolnode.test.conf
nginx: the configuration file ... syntax is ok
nginx: configuration file ... test is successful
```

这份配置直接由 `nginx/poolnode-locations.inc` 生成，**保留了 `disable_symlinks on;`**（Linux 支持）。启动后 `ss` 显示 nginx 以 pid 262/263 监听 18080 与 18443。

### 8.3 结果

| 项 | 结果 | 证据 |
|---|---|---|
| Nginx HTTP（A 组） | 17/17 | 在 WSL 里跑 `test-http.py`：`206`、`Content-Range: bytes 0-1023/16789561`、目录 403、穿越 400 全部通过 |
| Nginx HTTPS | 18/18 | 自签证书，18443 端口 |
| 符号链接拦截 | 通过 | `ln -s /etc/passwd data/evil-link` → `403`；指向 data 内部的软链同样 `403` |
| Manifest 排除软链 | 通过 | 两个软链都被跳过，输出 `skipped: evil-link symlink / inner-link.txt symlink` |
| Manifest 跨平台一致 | 通过 | WSL 重新生成 11 条，size+sha256 与 Windows 生成的完全一致；空文件 `e3b0c442…` |
| 浏览器（B/C/D/E/F + 边界） | 57/57 | Edge 158 在 Windows 侧，访问 `127.0.0.1:18080` 打到 WSL 的 Nginx |
| Nginx 访问日志 | 133 条请求 | 含 `range="bytes=16777216-16777216"` 这种 1 字节尾段，证明分段来自 WSL 的 Nginx |

浏览器测试确实打到 WSL 的 Nginx、不是别的实例：同一时刻 Windows 侧没有任何进程监听 18080，而 WSL 的 access log 记录了全部 133 个请求（包括上面那条 1 字节尾段）。

### 8.4 WSL 里发现并修掉的两个问题

1. `prepare-env.py` **无条件**删除 `disable_symlinks on;`（当初按 Windows 需求写的），导致 Linux 上这条安全指令从来没有被真正测过。已改为按平台判断，Linux 保留。
2. Debian nginx 的默认临时目录在 `/var/lib/nginx`（由软件包 postinst 创建），用解包二进制时 `nginx -t` 直接 `mkdir() failed`。已在测试配置里显式指定五个 temp path 到测试根目录。

## 9. 未覆盖 / 未验证

| 项 | 原因 |
|---|---|
| 真实系统保存对话框 | 浏览器不允许脚本确认；自动化用 OPFS 替代。人工步骤见 README「人工验收」 |
| 真实 HTTPS 证书 | 只用了自签证书 |
| Firefox / Safari 降级 | 无该浏览器；降级分支在 Chromium 上用 `showSaveFilePicker = undefined` 复现验证 |
| Linux 上 `disable_symlinks` 之外的发行版差异 | 只测了 Debian 13 的解包二进制；RHEL / Alpine 未测 |
| 大文件（>1 GiB）与并发用户 | 未压测；不做对外压测 |
| CN2 链路性能 | 完全未测 |

## 10. 复现

```bash
cd preview
export PN_TEST_ROOT=$(mktemp -d "$HOME/pn-test.XXXXXX")
python3 tests/prepare-env.py --root "$PN_TEST_ROOT" --perf-mib 64
nginx -p "$PN_TEST_ROOT/nginx/" -c conf/poolnode.test.conf
python3 tests/test-http.py --base http://127.0.0.1:18080 --data "$PN_TEST_ROOT/data"
python3 tests/fault-server.py --port 18081 --site "$PN_TEST_ROOT/site" &
node tests/test-sha256.mjs
node tests/run-tests.mjs --nginx http://127.0.0.1:18080 --fault http://127.0.0.1:18081 \
     --edge "<Edge 路径>" --report "$PN_TEST_ROOT/report.json"
nginx -p "$PN_TEST_ROOT/nginx/" -c conf/poolnode.test.conf -s stop
```

---

# PN-VNEXT-PREVIEW-003 Remediation & Regression（第四轮）

本轮针对 `KIMI-K3.1-PRO-INDEPENDENT-REVIEW.md` 的 FINDING-001 ~ 006 做修复与回归。
上面的第一至第三轮结果**原样保留**，本节只追加新数据；第 128 行的坏 Manifest 计数已从 11 修正为 7（FINDING-006）。

## R4-1. 修复项与对应测试

| Finding | 处理 | 对应测试 |
|---|---|---|
| 001 取消时序 | 每次 `write()` 之后、哈希前后、`close()` 前都检查信号；新增 `committing` 事件与 UI 提交态 | K1–K10 |
| 002 排除文件直链 | `/files/` 增加 `~` / `Thumbs.db` / `desktop.ini` / `manifest.json` 拒绝规则 | A20–A29 |
| 003 Manifest 竞态 | 同 fd 上 `fstat` 前后比对 + 路径 dev/ino/size/mtime 复核，变化即失败且不写 | `test-manifest-identity.py` |
| 004 测试缺口 | 故障服务器支持按 Range 序号注入；新增 12 个定点/异常/换版用例与 10 个取消用例 | D9–D20、K1–K10、W2 |
| 005 断言强度 | C7 改为"采样峰值"表述；E5 改成页面 DOM 直读；M2 改名 | C7、E5、M2 |
| 006 文档计数 | 11 → 7 | 第 128 行 |

## R4-2. Windows 回归（第四轮）

```
python3 tests/test-http.py --base http://127.0.0.1:18080  → 27/27
python3 tests/test-http.py --base https://127.0.0.1:18443 → 28/28
node tests/run-tests.mjs ... → 80/80
```

新增项结果（节选）：

```
PASS A20 直链拒绝：*~ 备份文件              /files/backup~ -> HTTP 404
PASS A21 直链拒绝：Thumbs.db 缩略图缓存      /files/Thumbs.db -> HTTP 404
PASS A22 直链拒绝：数据目录里的 manifest.json -> HTTP 404
PASS A23~A27 *.tmp / *.crdownload / *.partial / *.part / 隐藏文件 -> HTTP 404
PASS A28 已知边界：--exclude 的文件仍可直链（仅 Manifest 过滤） -> HTTP 200
PASS A29 拒绝规则不影响正常文件 Range -> HTTP 206 bytes=2048

PASS D9  同批第 2 段返回 500       故障段 index=1，回退后 sha256 复核通过
PASS D10 最后一个分段返回 500       故障段 index=4
PASS D11 最后 1 字节分段返回 500    故障段 index=4（range 1048576-1048576）
PASS D12 首批成功后下一批失败       8 段，故障段 index=4
PASS D13 单段 Content-Range 错误    故障段 index=1
PASS D14 兄弟请求仍在发送时失败     slow 只发出 0/262144 字节即被取消
PASS D15~D17、D19 总长度错误 / total=* / Content-Length 不符 / 意外编码
PASS D18 响应体比 Content-Length 长  多余字节被丢弃，最终文件仍通过校验
PASS D20 跨 Range 换版             回退单流后拿到 Manifest 版本，sha 一致

PASS K1  单流读取期间取消           code=aborted close=0 abort=1 原文件未被覆盖
PASS K2  多流请求期间取消           code=aborted close=0 abort=1
PASS K3  批次之间取消               事件里没有 fallback
PASS K4  单流最后一次 write 期间取消（确定性）write=1 close=0 触发点=cancelOnWrite
PASS K5  多流最后一次 write 期间取消（确定性）write=1 close=0 触发点=cancelOnWrite
PASS K6  SHA-256 校验前取消         close=0 触发点=cancelAtTotal
PASS K7  close() 已开始后取消       ok=true committing=1 close=1（提交边界，不再接受取消）
PASS K8  close() 失败               不显示成功，abort=1，原文件未被覆盖
PASS K9  提交阶段 UI                显示「正在提交文件」，单流/取消按钮均禁用
PASS K10 提交结束后完成             提示「校验通过」

PASS E5  页面直读：SHA-256 不符时显示失败  state=失败 提示="完整性校验失败…" 目标文件 0 B
PASS W2  多流写盘失败 → 回退单流一次       最终 16789561 字节，sha256 复核通过
```

## R4-3. WSL Debian 13 回归（第四轮）

环境重新核实：Debian 13.8、kernel 6.18.58.1-microsoft-standard-WSL2、nginx 1.26.3（用户级解包）、Python 3.13.5、OpenSSL 3.5.9、`$HOME` 下 ext4、无 sudo。

```
PN_TEST_ROOT=/home/BlueFatFish/pn-preview-003.ksiu7N
nginx -t → syntax is ok / test is successful（disable_symlinks on; 保留）
python3 tests/test-http.py http  → 27/27
python3 tests/test-http.py https → 28/28
node tests/run-tests.mjs（Edge 在 Windows，访问 127.0.0.1:18080）→ 80/80
python3 tests/test-manifest-identity.py → 6 通过，0 失败，0 跳过
```

WSL 侧取证：

```
# nginx access.log 共 177 条请求
[fault] seg2-500.bin #0 mode=ok        → 206
[fault] seg2-500.bin #1 mode=status500 → 500
[fault] seg2-500.bin #2/#3 mode=ok     → 206
"GET /files/seg2-500.bin HTTP/1.1" 200 -     ← 回退的单流请求
[fault] sibling-fail.bin #0 mode=slow
[fault] sibling-fail.bin #1 mode=status500
（同批第 4 个请求没有到达服务端，说明确实被取消了）
```

`test-manifest-identity.py` 在 Linux 上把 Windows 跳过的两项（读取期间原子替换、读取完成后删除）真正跑通并检测到了变化。

## R4-4. 性能（第四轮，仅本机）

| 环境 | 模式 | 文件 | 连接数 | 引擎耗时 | 平均速度 | SHA-256 |
|---|---|---|---:|---:|---:|---|
| Windows | 单流 | 64 MiB | 1 | 1.83 s | 35.0 MiB/s | 通过 |
| Windows | 多流 | 64 MiB | 4 | 1.70 s | 37.7 MiB/s | 通过 |
| WSL | 单流 | 64 MiB | 1 | 2.53 s | 25.3 MiB/s | 通过 |
| WSL | 多流 | 64 MiB | 4 | 1.17 s | 54.5 MiB/s | 通过 |

Windows 这一轮多流只比单流快 7%，而 WSL 这一轮差了一倍多 —— 同一轮内部、两轮之间波动都很大。
再次说明 localhost 上「多流一定更快」不成立。
页面完整流程（16 MiB）：Windows 单流 0.44 s / 多流 0.31 s；WSL 单流 0.61 s / 多流 0.33 s。
JS 堆采样峰值：Windows 1.3 MiB，WSL 1.9 MiB（150 ms 采样值，不是连续内存轨迹）。
