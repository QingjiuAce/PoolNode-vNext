# PN-VNEXT-PREVIEW-003 修复与回归报告

- 任务编号：PN-VNEXT-PREVIEW-003
- 项目：QingjiuAce/PoolNode-vNext
- 执行日期：2026-12-02
- 依据：`preview/KIMI-K3.1-PRO-INDEPENDENT-REVIEW.md`（未修改，原样保留）
- 范围：代码修复 + 回归测试 + 预生产准入评估。**不含生产部署**。

---

## 1. FINDING 逐项处理状态

| Finding | 严重度 | 状态 | 处理结果 |
|---|---|---|---|
| FINDING-001 取消时序 | P2 | **已修复** | 写入后 / 哈希前后 / `close()` 前均检查信号；新增 `committing` 事件与 UI 提交态；K1–K10 覆盖 |
| FINDING-002 排除文件直链 | P2 | **已修复（默认类别）** | Nginx 拒绝 `*~`、`Thumbs.db`、`desktop.ini`、数据目录 `manifest.json`；`--exclude` 边界写进文档并测试固化 |
| FINDING-003 Manifest 竞态 | P3 | **已加固** | 同一 fd 前后 `fstat` + 路径 dev/ino/size/mtime 复核；变化即失败、不写 Manifest；Linux 上两项竞态实测通过 |
| FINDING-004 测试缺口 | P2 | **已补齐** | 故障服务器支持按 Range 序号注入；新增 D9–D20、K1–K10、W2 共 23 个断言 |
| FINDING-005 断言强度 | P3 | **已修正** | C7 改为"采样峰值"表述；E5 改页面 DOM 直读；M2 改名 |
| FINDING-006 文档计数 | P3 | **已修正** | TEST-REPORT 第 128 行 11 → 7 |

无遗留 P0/P1/P2。

---

## 2. 修改文件与具体位置

| 文件 | 修改内容 |
|---|---|
| `site/engine.js` | 新增 `assertNotAborted()`；`downloadSingle()` 每次写盘后、哈希前后检查；`downloadMulti()` 同；`runDownload()` 在 `close()` 前检查并发出 `committing` 事件 |
| `site/app.js` | 新增 `setCommitting()`；处理 `committing` 事件：状态显示「正在提交文件」、禁用单流与取消按钮、文字改「提交中」 |
| `nginx/poolnode-locations.inc` | 新增 `location ~* ^/files/.*(~|thumbs\.db|desktop\.ini|manifest\.json)$ { return 404; }` |
| `scripts/build-manifest.py` | `file_sha256()` → `file_digest()`：`os.open` + `O_NOFOLLOW`、读取前后 `fstat`、读后复核路径身份；新增 `ManifestError` 包装读失败；新增测试钩子 `TEST_HOOK_AFTER_READ` |
| `tests/fault-server.py` | 重写：`per_index` 定点注障、`flip_after` 换版、新增 `totalwrong/totalstar/clmismatch/bodylong/fkencoding/slow` 模式、`/stats` 与 `/stats/reset`、`/manifest-wrong-sha/` 变体 |
| `tests/harness.html` | 写入流包装：统计 write/close/abort/stream 次数；支持 `cancelOnWrite`、`cancelAtTotal`、`abortOnCommitting`、`failCloseAt`、`closeDelayMs`、`failFirstStreamOnly` |
| `tests/run-tests.mjs` | `slowclose` stub；`faultStats()/resetFaultStats()`；新增 `runCancelSuite`、`runWrongShaUiSuite`、`runCommittingUiSuite`、`runWriteFallbackSuite`；D 组定点故障；C7/E5/M2 修正 |
| `tests/test-http.py` | 新增 A20–A29：默认排除文件直链、`--exclude` 边界、拒绝规则不影响正常 Range |
| `tests/make-test-data.py` | 新增 `backup~`、`Thumbs.db`、数据目录 `manifest.json`、`notes.tmp/crdownload/partial`、`secret.txt` |
| `tests/test-manifest-identity.py` | **新增**：基于钩子的确定性竞态测试（6 项） |
| `README.md` | 新增「哪些文件不会被对外提供」「`--exclude` 只是 Manifest 过滤」；取消/提交两阶段说明；已知限制补 3 条；测试命令补 2 个脚本 |
| `TEST-REPORT.md` | 追加第四轮（Windows + WSL）结果；修正坏 Manifest 计数 |
| `PN-VNEXT-PREVIEW-003-REMEDIATION-REPORT.md` | **新增**：本文件 |

`KIMI-K3.1-PRO-INDEPENDENT-REVIEW.md` 未改动。

---

## 3. 核心代码修改说明

### 3.1 取消与提交边界（FINDING-001）

信号检查点（全部抛出统一的 `DownloadError('aborted')`）：

```
downloadSingle:  fetch 后逐个 chunk → write() → assertNotAborted → 哈希前 → 哈希后
downloadMulti:   每个 part 的 write() 后 → 哈希前 → 哈希后
runDownload:     进入提交前 assertNotAborted → onEvent('committing') → close()
```

- 已取消不会被当成"多流失败"，因此**不会触发回退**（`catch` 里 `error.code === 'aborted'` 直接上抛）。
- `close()` 是唯一的提交点；`committing` 事件之后不再检查信号 —— 这是**有意的边界**，UI 在同一时刻禁用取消按钮，避免"提交后假装取消成功"。
- 失败路径仍然 `abort()` 丢弃临时写入流；`committed` 标志保证不会重复 close/abort。

### 3.2 直链拒绝（FINDING-002）

正则 location 的优先级高于前缀 `location /files/`，所以新规则先命中：

```nginx
location ~* ^/files/.*(~|thumbs\.db|desktop\.ini|manifest\.json)$ { return 404; }
```

`/manifest.json`（站点根，Manifest 本体）是精确匹配 `location = /manifest.json`，不受影响（测试 A2 仍 200）。

`--exclude` 自定义项**没有**做自动拒绝 —— 那需要按清单生成 Nginx 规则，属于架构外的复杂度。文档写明边界，测试 A28 直接把这个边界钉死为"预期 200"。

### 3.3 Manifest 版本一致性（FINDING-003）

```
fd = os.open(path, O_RDONLY|O_BINARY|O_NOFOLLOW)
before = fstat(fd) → 流式读 + 哈希 → [测试钩子] → after = fstat(fd)
比较 before/after 的 dev, ino, size, mtime_ns（POSIX 另加 ctime_ns）
再 stat(path) 与 after 比较 → 不同即"读取完成后被替换"
任何不一致 → ManifestError → 退出码 1，旧 manifest 原样保留
```

- Windows 上 `st_ctime_ns` 在 fd-stat 与 path-stat 之间会出现精度差异（同一文件也不同），所以只在 POSIX 参与比较。
- 残余风险：校验完成到 `os.replace` 之间的极窄窗口无法消除，已在 README「已知限制 9」写明。

---

## 4. 新增测试场景

| 编号 | 场景 | 断言要点 |
|---|---|---|
| A20–A27 | 8 种默认排除文件直链 | 全部 403/404 |
| A28 | `--exclude` 文件直链 | 200（边界，非缺陷） |
| A29 | 新规则不影响正常 Range | 206 + 2048 字节 |
| D9 | 同批第 2 段 500 | 故障段 index=1，回退成功，独立 sha 通过 |
| D10 | 最后一段 500 | index=4 |
| D11 | 最后 1 字节段 500 | index=4，range=1048576-1048576 |
| D12 | 首批写入后下一批失败 | 8 段，index=4 |
| D13 | 单段 Content-Range 错误 | index=1 |
| D14 | 兄弟请求仍在发送时失败 | slow 请求未发完即被取消 |
| D15–D17、D19 | 总长度错 / `total=*` / Content-Length 不符 / 意外编码 | 全部回退并成功 |
| D18 | 响应体比 Content-Length 长 | 多余字节被丢弃，最终文件仍通过校验 |
| D20 | 跨 Range 换版 | 回退后拿到 Manifest 版本，sha 一致 |
| K1–K3 | 单流读取中 / 多流请求中 / 批次之间取消 | aborted、close=0、无回退 |
| K4、K5 | 最后一次 write 期间取消（确定性） | write=1、close=0、触发点=cancelOnWrite |
| K6 | 哈希前取消 | close=0 |
| K7 | close 已开始后取消 | 提交边界：ok=true、close=1 |
| K8 | close 失败 | 不显示成功、原文件未被覆盖 |
| K9、K10 | 提交阶段 UI | 显示「正在提交文件」、按钮禁用、最终完成 |
| E5 | 页面 DOM 直读完整性失败 | state=失败、提示含「完整性校验失败」、目标 0 字节 |
| W2 | 多流写盘失败 → 回退单流 | 回退一次，最终文件 sha 复核通过 |

确定性说明：K4/K5 用写入流包装在**唯一一次 `write()` 内部**触发 `AbortController.abort()`，然后让 write 正常返回 —— 完全复刻审查报告里的复现路径，不依赖 `setTimeout` 猜时机。K6 用"progress 到达 total"这一确定事件。

---

## 5. Windows 测试结果

| 测试项 | 结果 | 说明 |
|---|---|---|
| Python 静态检查 | PASS | `py_compile` 全部脚本 |
| JavaScript 语法检查 | PASS | engine / app / run-tests / harness 内联模块 |
| SHA-256 测试 | PASS 15/15 | 已知向量 + 9 种分块 + Node crypto 交叉 |
| Manifest 测试 | PASS 4，SKIP 2 | 跳过项为 Windows 不允许替换/删除打开中的文件 |
| Nginx HTTP | PASS 27/27 | 含 A20–A29 |
| Nginx HTTPS | PASS 28/28 | 自签证书 |
| Range 边界 | PASS 8/8 | 0 B ~ 64 MiB 规划 |
| 默认排除文件直链 | PASS 8/8 | 全部 403/404 |
| 符号链接 | NOT RUN（Windows） | Windows 无符号链接权限，已在 WSL 验证 |
| 浏览器单流 / 多流 | PASS | B/C 组 |
| 多流失败回退 | PASS | D1–D8 |
| 定点 Range 失败 | PASS 12/12 | D9–D20 |
| 多流写入失败 | PASS | W1、W2 |
| 取消时序 | PASS 10/10 | K1–K10 |
| 文件版本变化 | PASS | D20 + `test-manifest-identity.py` |
| 最终 SHA-256 | PASS | 所有成功下载均由 Node `crypto` 独立复核 |
| 浏览器总计 | **80/80** | `%TEMP%\pn-test\win3.log`、`rep-003-win.json` |

---

## 6. WSL 测试结果

环境：Debian 13.8 / kernel 6.18.58.1-microsoft-standard-WSL2 / nginx 1.26.3（用户级解包，无 sudo）/ Python 3.13.5 / OpenSSL 3.5.9 / ext4。
测试根：`/home/BlueFatFish/pn-preview-003.ksiu7N`（新建，未覆盖旧证据目录）。

| 测试项 | 结果 | 说明 |
|---|---|---|
| Python 静态检查 | PASS | 同上 |
| JavaScript 语法检查 | PASS（在 Windows 侧执行） | WSL 无 Node |
| SHA-256 测试 | NOT RUN（WSL） | WSL 无 Node；同一份库已在 Windows 侧 15/15 |
| Manifest 测试 | **PASS 6/6** | 含 Windows 跳过的"原子替换""读取后删除"两项 |
| Nginx HTTP | PASS 27/27 | `disable_symlinks on;` 生效 |
| Nginx HTTPS | PASS 28/28 | |
| Range 边界 | PASS 8/8 | |
| 默认排除文件直链 | PASS 8/8 | |
| 符号链接 | PASS | 外部/内部软链均 403 |
| 浏览器单流 / 多流 | PASS | Edge 在 Windows，访问 WSL nginx |
| 多流失败回退 | PASS | |
| 定点 Range 失败 | PASS 12/12 | 故障日志可见 `#1 mode=status500`、其余 `ok` |
| 多流写入失败 | PASS | W1、W2 |
| 取消时序 | PASS 10/10 | |
| 文件版本变化 | PASS | 同 Windows |
| 最终 SHA-256 | PASS | Node 独立复核 |
| 浏览器总计 | **80/80** | `%TEMP%\pn-test\wsl3.log`、`rep-003-wsl.json` |

WSL 侧证据：`test/nginx/logs/access.log` 共 177 条请求；`fault.log` 记录了每段的序号与故障模式（`seg2-500.bin #1 mode=status500`，同批其余 `ok`），回退后的整文件请求为 `200`。

---

## 7. 性能对比（仅本机，不代表 CN2）

| 环境 | 模式 | 文件 | 连接数 | 引擎耗时 | 平均速度 | SHA-256 |
|---|---|---|---:|---:|---:|---|
| Windows | 单流 | 64 MiB | 1 | 1.83 s | 35.0 MiB/s | 通过 |
| Windows | 多流 | 64 MiB | 4 | 1.70 s | 37.7 MiB/s | 通过 |
| WSL | 单流 | 64 MiB | 1 | 2.53 s | 25.3 MiB/s | 通过 |
| WSL | 多流 | 64 MiB | 4 | 1.17 s | 54.5 MiB/s | 通过 |

页面完整流程（16 MiB）：Windows 单流 0.44 s / 多流 0.31 s；WSL 单流 0.61 s / 多流 0.33 s。

口径说明：引擎耗时从 `freshHandle()` 之前开始计时，包含 OPFS 句柄初始化、网络、写盘与 `close()`；页面耗时还包含 stub picker 与最多 150 ms 的完成轮询。二者不可直接比较，都不是纯网络时间。

两轮结论相反（Windows 多流仅快 7%，WSL 快一倍多），印证了"多流不一定更快"。JS 堆采样峰值：Windows 1.3 MiB、WSL 1.9 MiB。

---

## 8. 测试日志与 JSON 位置

| 内容 | 路径 |
|---|---|
| Windows 浏览器日志 / JSON | `%TEMP%\pn-test\win3.log`、`%TEMP%\pn-test\rep-003-win.json` |
| WSL 浏览器日志 / JSON | `%TEMP%\pn-test\wsl3.log`、`%TEMP%\pn-test\rep-003-wsl.json` |
| WSL nginx 访问日志 | `/home/BlueFatFish/pn-preview-003.ksiu7N/test/nginx/logs/access.log` |
| WSL 故障注入日志 | `/home/BlueFatFish/pn-preview-003.ksiu7N/fault.log` |
| WSL 环境生成日志 | `/home/BlueFatFish/pn-preview-003.ksiu7N/prepare.log` |
| 历史轮次证据 | `%TEMP%\pn-test\browser*.log`、`/home/BlueFatFish/pn-preview-wsl.WBHHPn`（均未覆盖） |

---

## 9. 残留问题

| 项 | 性质 |
|---|---|
| 真实系统保存对话框 | 未人工验收。自动化用 OPFS 句柄，**不等于**真实 NTFS 保存路径 |
| `--exclude` 文件仍可直链 | **设计边界**，已文档化并用 A28 固化 |
| 校验完成到 Manifest 落盘之间的极窄换版窗口 | 残余风险，无法在 Preview 内彻底消除 |
| Windows 上 Manifest 的"原子替换/删除中文件"两项 | 平台限制，无法模拟；已在 Linux 实测通过 |
| Firefox / Safari 降级 | 仅逻辑验证 |
| 真实 CA 证书 | 仅自签 |
| >1 GiB 文件、并发用户、CN2 链路 | 未测 |

---

## 10. 预生产准入结论

**READY WITH CONDITIONS**

满足任务书第 14 节的 12 条：FINDING-001/002 已修，004 已补齐且通过，005/006 已处理，003 已最小加固；Windows 与 WSL 回归均无新增 P0/P1/P2；所有成功下载均通过独立 SHA-256；默认排除文件直链拒绝测试通过；无残留测试进程；Git 状态已如实报告。

条件（部署任务里必须执行，不是代码缺陷）：

1. **部署前完成 README「人工验收」6 步**（真实保存对话框、取消、只读目录、篡改 `sha256` 不落盘）。这是唯一还没做过的端到端路径。
2. **部署时启用 HTTPS**，并确认 `data/` 目录里没有希望保密或排除的文件（`--exclude` 不提供访问控制）。

达到这两条即可进入独立的部署任务。本结论**不代表**已部署、也不代表 CN2 实测通过。

---

## 11. Git 状态

```
branch: main
HEAD:   6d490cecaf7a34f12330a182b5860c2777cec9f5
tracked modifications: none
staged: none
untracked: preview/（24 个文件）
```

执行前后两次 `git status --short --branch` 与 `git rev-parse HEAD` 一致：没有提交、没有推送、没有切换分支、没有 reset，也**没有改动** `KIMI-K3.1-PRO-INDEPENDENT-REVIEW.md`。

---

## 12. 临时目录与进程清理

| 项 | 结果 |
|---|---|
| Windows nginx | `-s stop`（master pid 1324，worker 27832），端口 18080/18443 已释放 |
| Windows 故障注入 | 任务 `pDcQAe` 终止（监听 pid 60256），18081 已释放 |
| WSL nginx | `-s stop`（master pid 279，worker 280） |
| WSL 故障注入 | `kill 307`（按 PID，未使用 `pkill -f`） |
| 端口检查 | 两端 18080 / 18081 / 18443 均无 LISTENING，无残留 nginx / python3 测试进程 |
| 临时目录 | Windows `%TEMP%\pn-test`；WSL `/home/BlueFatFish/pn-preview-003.ksiu7N`（保留供复现） |
| 旧证据目录 | `/home/BlueFatFish/pn-preview-wsl.WBHHPn` 未改动 |
