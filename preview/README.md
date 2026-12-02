# PoolNode vNext Preview

一个单 CN2 节点的浏览器下载程序。Nginx 提供文件，浏览器用原生 JS 下载，支持单流、多流、失败回退和 SHA-256 完整性校验。

**它做的事**：让你在一个节点上，把文件交给用户，并且保证用户拿到的字节和 Manifest 里记录的一致。

**它不做的事**：多节点、Gateway、调度、Session/Lease/Ticket、数据库、Redis、服务端分片、账号体系、监控平台、K8s。这些都不在 Preview 里，也不要提前加。

---

## 目录结构

```text
preview/
├── site/
│   ├── index.html                 下载页面
│   ├── app.js                     页面逻辑（列表、进度、状态）
│   ├── engine.js                  下载引擎（单流/多流/回退/校验）
│   ├── manifest.json              由脚本生成，勿手改
│   └── vendor/sha256.min.js       增量 SHA-256（js-sha256，MIT）
├── data/                          ← 要发布的文件放这里（.gitignore 已排除，除 .gitkeep）
├── scripts/build-manifest.py     生成 manifest.json
├── nginx/
│   ├── poolnode-preview.conf      server 块（HTTP + HTTPS 示例）
│   └── poolnode-locations.inc     两个 server 共用的 location 规则
└── tests/                         本地验收测试（不参与生产部署）
```

`data/` 与 `site/` 分开，是为了让"站点代码"和"下载文件"互不干扰：文件更新不需要碰页面，页面更新不需要动文件。

---

## 它是怎么工作的

1. 页面读 `manifest.json`，拿到每个文件的大小和 SHA-256。
2. 用户点「单流下载」：一个 `GET`，`ReadableStream` 边收边写，边算 SHA-256。
3. 用户点「多流下载」：把文件切成 4 MiB 的连续区间，每批最多 4 个 `Range` 请求；一批到齐后按偏移顺序写同一份文件，再发下一批。
4. 多流任何一步不对（状态不是 206、`Content-Range` 不符、长度不符、中途断线）→ 中止写入流 → 用同一个文件句柄新开写入流 → 从头单流重下。
5. 全部字节到齐且 SHA-256 与 Manifest 一致，才 `close()` 提交；否则 `abort()`，目标文件保持原样。
6. 取消分两个阶段：**下载与校验阶段**随时可以取消（停止请求、丢弃临时流、不提交）；进入**提交阶段**（`close()` 已开始）后取消按钮会被禁用，页面显示「正在提交文件」，此时按提交结果报告，不会假装取消成功。

Nginx 只负责读文件和切 Range，没有任何自定义 Range 实现。

---

## 部署

### 0. 前置

- Linux + Nginx（1.18 以上足够）

普通静态文件的 Range / 206 由 `ngx_http_static_module` 自带宽支持，**不需要** `ngx_http_slice_module`，也不需要任何额外编译参数。`ngx_http_slice_module` 是把大响应拆成子请求来改善缓存命中（配合 `slice` 指令使用），跟 Range 下载无关，默认还不一定编进构建，不要为它折腾。
- Python 3（只在生成 Manifest 时用，不需要常驻）

### 1. 放代码

```bash
sudo mkdir -p /srv/poolnode
sudo cp -r preview /srv/poolnode/preview
sudo chown -R www-data:www-data /srv/poolnode/preview/data
```

如果路径不是 `/srv/poolnode/preview`，改两个地方：`nginx/poolnode-preview.conf` 里的 `root`，`nginx/poolnode-locations.inc` 里的 `alias`。

### 2. 放文件并生成 Manifest

```bash
sudo cp ~/app-1.0.3.zip /srv/poolnode/preview/data/
sudo chown www-data:www-data /srv/poolnode/preview/data/app-1.0.3.zip
cd /srv/poolnode/preview
sudo -u www-data python3 scripts/build-manifest.py
```

输出：

```text
manifest: /srv/poolnode/preview/site/manifest.json
files:    1 (10485760 bytes)
  - app-1.0.3.zip                       10485760  <64 位 hex>
skipped:
  - .gitkeep                             excluded name
```

脚本行为：

- 只扫 `data/` 一层（不递归），跳过目录、符号链接、隐藏文件、`.part/.tmp/.crdownload/.partial` 结尾的文件
- 1 MiB 分块流式读 SHA-256，不把文件读进内存
- 先写 `.manifest-*.json` 临时文件，`os.replace` 原子替换
- 拒绝扫描文件系统根目录；只接受 `--dir`，不接受任意用户输入路径

其他参数：

```bash
python3 scripts/build-manifest.py --dir /path/to/data --out /path/to/manifest.json \
        --public-path /files --exclude secret.txt
```

### 3. Nginx

```bash
sudo mkdir -p /etc/nginx/snippets
sudo cp nginx/poolnode-locations.inc /etc/nginx/snippets/poolnode-locations.inc
sudo cp nginx/poolnode-preview.conf /etc/nginx/conf.d/poolnode-preview.conf
sudo vi /etc/nginx/conf.d/poolnode-preview.conf   # 改 server_name / root
sudo nginx -t && sudo systemctl reload nginx
```

配置文件里已经设置好：

| 项 | 做法 |
|---|---|
| GET / HEAD | 静态文件模块默认支持 |
| Range / 206 / Content-Range / Accept-Ranges | 静态文件模块默认支持，不写自定义实现 |
| 目录列表 | `autoindex off`（返回 403） |
| 隐藏文件、半成品文件 | 正则 `location` 直接 404 |
| 越出下载目录 | `alias` + Nginx 路径归一化 + `disable_symlinks on` |
| 动态压缩 | `gzip off`（保证 Range 偏移与文件字节一一对应） |
| 文件名不可原地覆盖 | 长缓存 `immutable` + 约定用新文件名/新版本路径 |

> `disable_symlinks on;` 只在 Linux / FreeBSD 构建里存在。别的平台（例如 Windows 版 Nginx）删掉这一行再 `nginx -t`。

### 4. HTTPS（必须）

File System Access API 需要安全上下文。**正式对外必须 HTTPS**，否则浏览器只会退回原生下载链接，就没有端上校验了。

```bash
sudo certbot --nginx -d download.example.com
```

或者手工放证书，把 `poolnode-preview.conf` 里注释掉的 443 `server` 块打开，填 `ssl_certificate` / `ssl_certificate_key`。

### 5. 验证部署

```bash
curl -I  https://download.example.com/                 # 200
curl -s  https://download.example.com/manifest.json | head
curl -I  https://download.example.com/files/app-1.0.3.zip                       # 200 + Accept-Ranges: bytes
curl -sI -H 'Range: bytes=0-1023' https://download.example.com/files/app-1.0.3.zip  # 206 + Content-Range
curl -s -o /dev/null -w '%{http_code}\n' https://download.example.com/files/       # 403
```

---

## 添加 / 更新文件

```bash
sudo cp 新文件 /srv/poolnode/preview/data/
sudo -u www-data python3 /srv/poolnode/preview/scripts/build-manifest.py
```

顺序不能反：**先上传文件，再生成 Manifest**。还有两条硬规则：

1. 不要原地覆盖一个已经在提供下载的文件。用新文件名（`app-1.0.4.zip`）或新版本目录。
2. Manifest 生成是原子的，所以页面不会读到半截 JSON；但文件本身如果被原地替换，正在下载的用户可能拿到新旧混合的字节 —— 这种情况会被 SHA-256 校验抓住，表现为"校验失败，文件未提交"。

### 哪些文件不会被对外提供

生成脚本会跳过这些，Nginx 也会直接 404 掉它们（两处规则要一起改，别只改一边）：

| 类别 | 生成脚本 | Nginx |
|---|---|---|
| 隐藏文件（`.` 开头） | 跳过 | 404 |
| `*.part` / `*.tmp` / `*.crdownload` / `*.partial` | 跳过 | 404 |
| 以 `~` 结尾的备份文件 | 跳过 | 404 |
| `Thumbs.db` / `desktop.ini` / 数据目录里的 `manifest.json` | 跳过 | 404 |
| 目录、符号链接 | 跳过 | 目录 403、软链 403 |

### `--exclude` 只是 Manifest 过滤，不是访问控制

```bash
python3 scripts/build-manifest.py --exclude secret.txt
```

这条命令**只**让 `secret.txt` 不出现在清单里，`/files/secret.txt` 仍然能被直链下载（测试 A28 就在验证这个边界）。原因是生成脚本不知道你的 Nginx 长什么样，为任意文件名自动生成拒绝规则会引入不必要的复杂度。

所以：

- **私密文件、内部备份、不该公开的东西，一律放到 `data/` 之外**，不要指望 `--exclude` 保护它。
- 确实需要在 `data/` 里保留但禁止访问的，自己在 `poolnode-locations.inc` 里加一条 `location ~* ^/files/你的文件名$ { return 404; }`，并补一条测试。

---

## 浏览器要求

| 浏览器 | 单流 | 多流 | 端上 SHA-256 |
|---|---|---|---|
| Chromium 内核（Chrome / Edge / 同源浏览器），HTTPS 或 localhost | 流式写入 | 支持 | 有 |
| 不支持 File System Access API | 原生 `<a download>` 回退 | 不可用（按钮禁用） | 无，页面会明示 |
| 非安全上下文（http + 非 localhost） | 原生回退 | 不可用 | 无，页面会明示 |

降级时页面固定显示：**「原生下载模式：未进行浏览器端 SHA-256 校验」**，不会假装校验过。

---

## 可调参数

引擎顶部的常量（`site/engine.js` 开头的 `CHUNK_SIZE` / `MAX_CONCURRENT_RANGES`）：

```js
export const CHUNK_SIZE = 4 * 1024 * 1024;      // 每段 4 MiB
export const MAX_CONCURRENT_RANGES = 4;         // 每批最多 4 个 Range 请求
```

分批并发意味着同一时刻内存里最多 4 个分段（约 16 MiB），不会随文件变大而增长。

---

## 本地测试（复现验收结果）

需要一个真实的 Nginx。Windows 上可以用 [nginx.org 的 Windows 构建](https://nginx.org/en/download.html)（测试里会去掉 Linux 专有的 `disable_symlinks`），Linux / WSL 上直接用系统包。

```bash
cd preview

# 1) 生成测试环境：测试文件 + 站点副本 + 测试版 nginx 配置 + 自签证书 + manifest
export PN_TEST_ROOT=$(mktemp -d "$HOME/pn-test.XXXXXX")
python3 tests/prepare-env.py --root "$PN_TEST_ROOT" --perf-mib 64

# 2) 起 Nginx（只绑 127.0.0.1，HTTP 18080 / HTTPS 18443）
nginx -t -p "$PN_TEST_ROOT/nginx/" -c conf/poolnode.test.conf
nginx    -p "$PN_TEST_ROOT/nginx/" -c conf/poolnode.test.conf

# 3) A 组：Nginx 层验收（GET/HEAD/Range/404/目录/穿越/HTTPS）
python3 tests/test-http.py --base http://127.0.0.1:18080  --data "$PN_TEST_ROOT/data"
python3 tests/test-http.py --base https://127.0.0.1:18443 --data "$PN_TEST_ROOT/data"

# 4) 故障注入服务器（D 组用）
python3 tests/fault-server.py --port 18081 --site "$PN_TEST_ROOT/site" &

# 4.5) Manifest 生成竞态与 SHA-256 库自检（不需要浏览器）
python3 tests/test-manifest-identity.py
node tests/test-sha256.mjs

# 5) B/C/D/E/F + 边界/Manifest/写盘失败 + 取消时序：真的开一个 Chromium 内核浏览器跑页面
node tests/run-tests.mjs \
     --nginx http://127.0.0.1:18080 \
     --fault http://127.0.0.1:18081 \
     --edge "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" \
     --report "$PN_TEST_ROOT/report.json"

# 6) 收工：只关自己这一份，别用 pkill nginx
nginx -p "$PN_TEST_ROOT/nginx/" -c conf/poolnode.test.conf -s stop
kill %1 2>/dev/null   # 故障注入服务器
```

`prepare-env.py` 生成的配置里已经写好独立 PID、独立日志、`listen 127.0.0.1:18080`，不会碰到系统上已经跑着的 Nginx。停止时用上面那条 `-s stop`（带同一个 `-p/-c`），它只会停这份实例。

### WSL 初测

WSL2（Debian 13）里跑同一套流程，已经实测通过。注意几点：

1. **路径**：`$PN_TEST_ROOT` 放 WSL 自己的文件系统（`$HOME` 下），不要放 `/mnt/c`。9p 会明显拉低顺序读写，测出来的速度没有参考价值。
2. **不需要 root**：WSL 里没装 nginx 也不用 `sudo apt install`，直接把包解到 `$HOME` 就能跑：

   ```bash
   mkdir -p "$PN_TEST_ROOT/ngx-deb" && cd "$PN_TEST_ROOT/ngx-deb"
   apt-get download nginx                 # 只要二进制，不要 nginx-core（那是元包）
   dpkg-deb -x nginx_*_amd64.deb ../ngx   # 解到 $PN_TEST_ROOT/ngx
   "$PN_TEST_ROOT/ngx/usr/sbin/nginx" -v  # nginx version: nginx/1.26.3
   ```

   Debian 包的 `--prefix=/usr/share/nginx`，默认临时目录在 `/var/lib/nginx`（由软件包 postinst 创建）。用解包出来的二进制时这些目录不存在，所以测试配置里显式指定了 `client_body_temp_path` 等五项到 `$PN_TEST_ROOT/nginx/temp/`。
3. **浏览器**：WSL 里通常没有浏览器，也不需要装 Node。**Nginx 跑在 WSL，Edge 跑在 Windows**，Windows 的 `127.0.0.1:18080` 通过 WSL2 localhost 转发就能访问到 WSL 里的 Nginx（实测 200）。浏览器测试脚本仍在 Windows 侧执行：

   ```bash
   node tests/run-tests.mjs --nginx http://127.0.0.1:18080 --fault http://127.0.0.1:18081 \
        --edge "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
   ```

4. **`disable_symlinks on;` 只在 Linux 生效**：`prepare-env.py` 会按平台判断，Linux 保留、Windows 删掉。Linux 上可以用 `ln -s /etc/passwd data/evil-link` 验证 —— 应返回 403。
5. **停止**：`nginx -p "$PN_TEST_ROOT/nginx/" -c conf/poolnode.test.conf -s stop`。不要在 WSL 里 `pkill nginx`，容易连带杀掉别的东西。

没有浏览器的环境只能跑 A 组（`test-http.py`）和故障注入的 HTTP 部分，**不能**声称浏览器验收通过。

测试怎么保证结果可信：

- **不是 mock**：文件走真实 Nginx，Range 由 Nginx 切；浏览器是真浏览器（Edge，Chromium 158）。
- **保存位置**：测试注入脚本把 `showSaveFilePicker` 换成 OPFS 句柄，写入、`close()` 提交、`abort()` 丢弃都是浏览器的真实语义。
- **哈希独立复核**：页面把下载好的文件 `POST` 回测试进程，由 Node `crypto` 重新算 SHA-256，不和页面共用同一份实现。
- **并发是真的数出来的**：用 Resource Timing 的 `startTime`/`responseEnd` 计算区间重叠峰值。
- **故障是服务端制造的**：`fault-server.py` 按文件名返回 200/416/500、错误 Content-Range、过短响应体、中途断连。

---

## 真实保存对话框的人工验收（自动化测不到）

自动测试把 `showSaveFilePicker()` 换成了 OPFS 句柄，验证的是"写入流 / close 提交 / abort 丢弃"这套语义。**真实的系统保存对话框必须人来点**，浏览器不允许脚本自动确认。手动走一遍，约两分钟：

1. 用 Chromium 内核浏览器打开 HTTPS（或 `http://localhost`）站点。
2. 点「单流下载」→ 弹出的保存框里**点取消** → 页面应显示「已取消保存，未开始任何下载。」，且 DevTools Network 里**没有**对 `/files/` 的请求。
3. 再点「单流下载」→ 选一个路径保存 → 进度条走完 → 提示「下载成功，SHA-256 校验通过」。核对磁盘上文件大小与页面显示一致。
4. 点「多流下载」→ 保存到另一个路径 → DevTools Network 里应看到多个 `206`，`Range` 各不相同；完成后同样提示校验通过。
5. 人为制造失败：把 `manifest.json` 里某文件的 `sha256` 改掉（改完记得改回来）→ 点下载 → 应提示「完整性校验失败」，并且**目标路径上不出现**新文件（或保持原文件不变）。
6. 只读目录 / 空间不足时点保存 → 应报错而不是显示成功。

第 3、4 步成功、第 5 步不落盘，才算真实磁盘路径通过。

---

## 已知限制

1. **Manifest 是静态的**：每次加文件都要重跑脚本。没有上传接口，没有管理后台 —— Preview 不做这些。
2. **文件被原地替换时无法保证版本一致**：Nginx 每个请求独立打开文件，两个 Range 之间文件被换掉就会串版本。SHA-256 会拦住，但用户看到的是"校验失败"，不是自动修复。约定：更新用新文件名。
3. **端上校验只在 Chromium + 安全上下文里有**：Safari / Firefox 没有 File System Access API，只能原生下载，页面会明示"未校验"。
4. **没有断点续传**：失败就是回退单流或重下，不保存中间状态（Preview 不做 OPFS 续传）。
5. **单流没有并发**：单流就是一个 GET，速度取决于单条 TCP 连接。多流对高延迟/丢包链路才有明显意义。
6. **`disable_symlinks` 依赖平台**：Windows 版 Nginx 不支持，需删掉该行。Linux 生产配置保留。
7. **没有限速/配额**：Nginx 默认按带宽跑满。需要限速自行加 `limit_rate`，但会同时影响所有用户。
8. **测试覆盖的是 Chromium**：Firefox/Safari 的降级分支只验证了逻辑（按钮禁用 + 原生链接），没在真机上跑。
9. **Manifest 生成能发现文件变化，但不是补丁锁**：脚本会在同一 fd 上前后 `fstat`，并比对路径的 `dev/ino/size/mtime`，读取期间被同尺寸替换或删除都会失败且不写 Manifest。但**恶意**在"校验完成"与"Manifest 落盘"之间换文件这种极窄窗口无法彻底消除，属于残余风险；正常操作约定（先传完再生成）下不会触发。
10. **`--exclude` 不提供访问控制**：只影响 Manifest 列表，直链仍可下载。私密文件必须放在 `data/` 之外，见上面「哪些文件不会被对外提供」。
11. **提交阶段不可取消**：`close()` 一旦开始，取消按钮就被禁用。这不是缺陷，是 File System Access 的提交语义决定的 —— 硬要在提交后报"已取消"只会制造假象。
9. **真实的系统保存对话框只能人工验收**：自动化测试用 OPFS 句柄替代，见上面「人工验收」一节。不要把它当成已经验收过。
10. **Manifest 坏条目的处理是"跳过 + 提示"**：`size` / `sha256` / `url` 不合法的条目会被忽略并在页面顶部列出，不会尝试容错下载。这是有意为之 —— 参数不可信就不发请求。
11. **Content-Range 必须带完整长度**：`total` 为 `*` 的响应会被判为不可信并回退单流。Nginx 总是给数字，兼容其他服务端时可能需要放宽。
