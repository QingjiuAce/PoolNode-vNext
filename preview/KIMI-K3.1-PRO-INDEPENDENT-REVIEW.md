# PoolNode vNext Preview — Kimi K3.1 Pro 独立代码审查报告

- 任务编号：PN-VNEXT-REVIEW-001
- 审查日期：2026-12-02
- 审查对象：QingjiuAce/PoolNode-vNext，`preview/`
- 审查方式：独立源代码审查、只读 Git/日志核验、独立数据计算、隔离最小复现
- 实现代码改动：无
- 远程连接 / SSH / 真实站点请求：无

## A. Executive Summary

**最终结论：APPROVED WITH CONDITIONS**

当前实现具备进入**受控真实环境测试**的基本工程条件，但不能把现有 57/57 测试结果解释为所有关键并发、取消和真实保存路径均已验收，也不应把本报告视为对外正式发布批准。

本次未发现 P0 或 P1。独立审查确认了以下主结论：

1. **Range 主逻辑正确**：分段连续、无重叠、无遗漏，空文件不会构造 Range；严格要求 206，检查 Content-Range 起止和总大小，并校验实际片段长度。
2. **最终文件完整性保护有效**：单流和多流都按原始字节顺序计算增量 SHA-256；字节数或哈希不匹配时不会调用 `close()`。多流按批次和偏移顺序写入，回退会丢弃旧写入流、创建新写入流并使用新的哈希器。
3. **回退主流程正确**：多流失败只自动回退一次，单流再次失败会直接结束，没有无限重试；已审代码中未发现旧批次继续写入或哈希状态未清零的路径。
4. **发现一个已确认的取消时序缺陷（P2）**：用户在最后一次 `write()` 等待期间取消时，引擎可能仍调用 `close()` 并报告成功。提交的是校验正确的文件，不是损坏文件，但取消语义不成立。
5. **发现一个已确认的 Nginx / 发布边界问题（P2）**：Manifest 排除不等于 HTTP 拒绝。`*~`、`Thumbs.db`、数据目录中的 `manifest.json` 以及 `--exclude` 排除的文件仍可通过直链读取。
6. **测试证据总体真实，但覆盖不完整**：测试直接执行真实引擎和页面，成功文件由 Node `crypto` 独立复核；没有 mock 下载算法。现有故障注入会让同一文件的所有 Range 使用同一故障，未覆盖“仅一个 Range 失败”“仅最后一个 Range 失败”等重要分支。
7. **性能数字计算正确，但计时口径不同**：引擎数据包含 OPFS 句柄初始化、网络、写入和关闭；页面数据还包括 stub picker 与轮询等待。它们都不是纯网络传输时间，也不能用于推断 CN2 表现。

进入首轮 CN2 功能与链路测试前，至少应完成真实 Windows 保存对话框人工验收，并确保下载目录不含任何希望排除或保密的文件。公开验收或正式发布前，应修复 FINDING-001、FINDING-002，并补齐 FINDING-004 所列回归测试。

## B. Finding Summary

| ID | 严重程度 | 置信度 | 状态 | 标题 |
|---|---|---|---|---|
| FINDING-001 | P2 | High | CONFIRMED | 最后写入或提交阶段取消，仍可能关闭并提交文件 |
| FINDING-002 | P2 | High | CONFIRMED | Manifest 排除项仍可通过 Nginx 直链下载 |
| FINDING-003 | P3 | High | LIKELY | Manifest 生成仍存在同尺寸文件变化竞态 |
| FINDING-004 | P2 | High | NEEDS_TEST | 部分关键并发、末段失败和取消分支没有测试证据 |
| FINDING-005 | P3 | High | CONFIRMED | 个别测试项的结论强于实际断言 |
| FINDING-006 | P3 | High | CONFIRMED | TEST-REPORT 将坏 Manifest 的 7 条误写为 11 条 |

未发现需要列为 P0 / P1 的缺陷。FINDING-004 是测试覆盖缺口，不代表对应实现已经确认失效。

## C. Detailed Findings

### FINDING-001

**标题：** 最后写入或提交阶段取消，仍可能关闭并提交文件

**严重程度：** P2

**置信度：** High

**状态：** CONFIRMED

**文件位置：**

- `preview/site/engine.js`
- `downloadSingle()`：203–241 行，尤其是 221–229 行
- `downloadMulti()`：289–315 行，尤其是 292–313 行
- `runDownload()`：369–371 行
- `preview/site/app.js`：217–220 行，取消仅调用 `controller.abort()`

**问题说明：**

网络读取期间，AbortSignal 可以使 fetch / reader 失败；但引擎没有在每次 `await writable.write(...)` 完成后以及最终 `writable.close()` 前检查 `signal.aborted`。

当最后一个 Range 已完整读取、最后一次写盘仍在等待时，用户点击“取消”只会设置 AbortSignal。该信号不会自动取消正在进行的 File System Access 写入，也不会阻止后续哈希计算和 `close()`。进入 `close()` 后，当前 UI 也没有“正在提交、取消已不可用”的状态边界。

**触发条件：**

1. 单流最后一个响应块或第一批多流数据已经全部读到。
2. 最后一次 `writable.write()` 尚未完成。
3. 用户在写盘等待期间点击“取消”。
4. 写入随后成功，字节数和 SHA-256 均正确。

多流只有一个分段时可用确定性最小用例稳定复现该代码路径；较大文件的最后一次写盘存在同类时序。

**影响：**

- 用户已经取消，但目标文件仍被提交，页面可能显示下载成功。
- 不会影响字节正确性：提交的文件仍通过大小与 SHA-256 校验。
- 属于取消语义和用户预期问题，不是损坏文件提交问题。

**证据：**

代码路径确认之外，本次使用 Node.js 22 直接导入当前 `engine.js`，仅替换 fetch 与写入流为内存测试替身。测试在 `write()` 内触发外部 AbortController，然后成功返回写入。

实际输出要点：

```json
{
  "returnedSuccess": true,
  "signalAborted": true,
  "closeCalls": 1,
  "abortCalls": 0,
  "result": {
    "bytes": 3,
    "mode": "multi",
    "fallback": false
  }
}
```

该复现证明引擎在信号已取消时仍返回成功并调用 `close()`；没有修改项目文件。

**复现方法：**

1. 对单段文件执行 `runDownload({ mode: "multi" })`。
2. 让测试写入流在 `write()` 中调用外部 `controller.abort()`，再正常完成写入。
3. 返回合法 206、正确 Content-Range 和正确片段。
4. 观察 `runDownload()` 的返回值、写入流 `close()` 与 `abort()` 调用次数。

真实浏览器回归应分别覆盖单流与多流的最后写盘阶段，以及 `close()` 已开始后的 UI 状态。

**建议处理方式：**

- 在每次写入完成后、哈希完成后以及 `close()` 前检查取消信号；已取消时抛出统一的 `DownloadError("aborted")`。
- 明确提交边界：开始 `close()` 后将 UI 设为“正在提交”，禁用取消按钮，避免承诺提交开始后仍可取消。
- 增加最后写入期间取消的确定性回归测试，不只测试批次之间取消。

---

### FINDING-002

**标题：** Manifest 排除项仍可通过 Nginx 直链下载

**严重程度：** P2

**置信度：** High

**状态：** CONFIRMED

**文件位置：**

- `preview/scripts/build-manifest.py`
- `EXCLUDE_NAMES / EXCLUDE_SUFFIXES`：25–28 行
- `is_publishable()`：40–58 行
- `--exclude`：151–152 行
- `preview/nginx/poolnode-locations.inc`
- `location /files/`：46–65 行
- 临时文件拒绝规则：74–77 行
- `preview/README.md`：90–95 行

**问题说明：**

生成脚本将以下对象视为“不发布”或排除项：

- `Thumbs.db`、`manifest.json`
- `*.part`、`*.tmp`、`*.crdownload`、`*.partial`、`*~`
- 用户通过 `--exclude` 指定的文件

但 Nginx 的 `/files/` 直接映射整个数据目录，正则只拒绝 `.part/.tmp/.crdownload/.partial`。因此：

- `*~` 不匹配现有拒绝正则。
- `Thumbs.db` 和数据目录下的 `manifest.json` 可直链读取。
- `--exclude secret.txt` 只影响 Manifest 列表，不会阻止 `/files/secret.txt`。

“不会出现在 Manifest”不能等价于“不可通过 HTTP 获取”。

**触发条件：**

发布目录中存在上述文件，访问者知道或猜到文件名并直接请求对应 URL。

**影响：**

可能暴露备份文件、缩略图数据、数据目录清单或操作者明确希望排除的文件。影响取决于发布者是否把敏感内容放进 `data/`；不影响已列入 Manifest 的正常文件下载。

**证据：**

本次在独立目录 `/home/BlueFatFish/pn-nginx-audit-kimi` 使用 WSL Debian 13、Nginx 1.26.3 和相同的 `/files/` 匹配及临时文件正则，在 `127.0.0.1:18180` 做了最小复现：

```text
backup~      -> HTTP 200，返回 audit-backup-tilde-marker
Thumbs.db    -> HTTP 200，返回 audit-thumbs-marker
manifest.json -> HTTP 200，返回数据目录中的测试 JSON
secret.txt   -> HTTP 200，返回 audit-user-excluded-marker
notes.part   -> HTTP 404
```

独立 access log 同样记录了上述状态。复现实例已停止，18180 及原测试端口均无监听。未改动原 Nginx 配置、原测试目录或系统进程。

**复现方法：**

1. 在隔离数据目录放置 `backup~`、`Thumbs.db`、`manifest.json`、`secret.txt` 和 `notes.part`。
2. 使用当前 `/files/` 与临时文件拒绝规则启动独立 Nginx。
3. 分别请求 `/files/<文件名>`。
4. 对比生成脚本中的排除规则与 HTTP 结果。

**建议处理方式：**

- 最小配置修复：如设计目标确实是“不对外提供”，让 Nginx 拒绝规则覆盖 `~$` 及其余明确排除项。
- 明确文档：`--exclude` 只表示“不列入 Manifest”，不是访问控制；敏感文件必须移出 `data/`。
- 为每一种排除类别增加直链拒绝测试，而不仅测试 `.hidden-file` 和 `.part`。

---

### FINDING-003

**标题：** Manifest 生成仍存在同尺寸文件变化竞态

**严重程度：** P3

**置信度：** High

**状态：** LIKELY

**文件位置：**

- `preview/scripts/build-manifest.py`
- `file_sha256()`：61–72 行
- `build()`：100–107 行

**问题说明：**

当前顺序为：

1. `os.stat(path, follow_symlinks=False)` 获取初始大小。
2. 另行 `open(path)` 并流式计算哈希与实际读取字节数。
3. 只比较初始 `stat.st_size` 与读取字节数。

这可以识别“读取到的长度与初始大小不同”，但不能识别：

- 文件在读取期间被同尺寸内容替换。
- 文件在 EOF 后、Manifest 写出前被替换。
- 原子替换发生在 `stat` 与 `open` 之间，且新旧文件大小相同。

`os.replace` 只保证 Manifest JSON 本身原子更新，不会冻结数据文件版本。

**触发条件：**

发布文件在 Manifest 生成过程中被同尺寸修改或替换。正常遵守“上传完成后再生成、已发布文件不原地覆盖”的操作约定时不会触发。

**影响：**

Manifest 可能记录旧内容或混合读取内容的哈希，而 URL 后续提供新内容。结果通常是下载校验失败或反复回退，而不是错误文件通过 SHA-256 后提交。

**证据：**

来自代码与文件系统语义分析；本次未对竞态做定时复现，因此状态为 LIKELY，而非声称已发生故障。

**复现方法：**

在隔离目录中使用较大文件，在哈希读取期间执行同尺寸原子替换；随后比较 Manifest 哈希、被读取旧 inode 的哈希和当前路径新文件哈希。可增加测试钩子控制替换时机，不应在生产目录实验。

**建议处理方式：**

- 在同一打开文件描述符上计算哈希，并在读取前后 `fstat`；读取后再检查当前路径的 `dev/ino/size/mtime_ns`，发现变化则失败且不替换旧 Manifest。
- 保留“发布期间冻结文件、更新使用新文件名”的操作约束。
- 不需要为 Preview 引入版本数据库或分布式锁。

---

### FINDING-004

**标题：** 部分关键并发、末段失败和取消分支没有测试证据

**严重程度：** P2

**置信度：** High

**状态：** NEEDS_TEST

**文件位置：**

- `preview/tests/fault-server.py`：`SCENARIOS` 27–35 行，`_serve_fault()` 132–202 行
- `preview/tests/run-tests.mjs`：D 组 474–522 行，F5 534–552 行，W1 792–810 行
- `preview/tests/harness.html`：97–100 行

**问题说明：**

故障服务器按文件名选择一种行为，对该文件的所有 Range 都应用同一行为。WSL 故障日志也显示每种故障的四个 Range 全部进入相同模式。因此，当前测试没有证明以下场景：

- 同批一个 Range 成功、另一个 Range 失败。
- 前几批成功写入后，后续批次失败并回退。
- 仅最后一个分段失败，包括 1 字节尾段失败。
- 多流写入失败后回退，以及回退后的最终文件由独立 Node crypto 复核。
- 单流读取中、多流 Range 读取中、最后写入中、close 阶段分别取消。
- 206 但 Content-Length 错误、总大小错误、`total=*`、响应体过长、异常 Content-Encoding。
- 多个 Range 之间文件被同尺寸替换，最终混合内容是否绝不提交。

现有 F5 在第一批写入后的 progress 回调中取消，主要覆盖批次之间取消；它没有覆盖 FINDING-001 的最后写入时序。

**触发条件：**

这是证据缺口，不是已确认运行故障。对应异常发生时，代码按静态审查应当失败并回退，但需要实际测试支撑。

**影响：**

当前测试报告不足以单独支撑“并发失败与取消路径均已验收”的更强结论。核心逻辑看似合理，但异步回归仍可能未被发现。

**证据：**

- 故障实现没有按 Range 序号或偏移选择故障。
- WSL `fault.log` 中每种故障的所有 Range 均为同一 mode。
- 测试脚本没有上述专项断言。

**复现方法：**

建立按 `start/end` 或请求计数触发的独立故障场景，至少完成：

1. 第 2 段失败，其余段成功。
2. 最后 1 字节段失败。
3. 成功写入一批后，下一批失败并回退。
4. 多流写盘失败，验证后续请求停止、回退一次及最终文件。
5. 四种取消时序分别验证。
6. 文件跨 Range 换版，确认最终只有“校验失败不提交”或“重新单流得到 Manifest 版本”两种可接受结果。

**建议处理方式：**

在现有故障服务器和测试框架中增加针对性场景即可，不需要重写测试系统。每个用例应断言最终文件、独立 SHA-256、回退次数、网络停止和写入流调用，而不只检查返回错误码。

---

### FINDING-005

**标题：** 个别测试项的结论强于实际断言

**严重程度：** P3

**置信度：** High

**状态：** CONFIRMED

**文件位置：**

- `preview/tests/run-tests.mjs`
- C7：309–353 行
- E5：425–437 行
- M2：848–854 行
- `preview/tests/harness.html`：114–126 行

**问题说明：**

57/57 是真实脚本输出，但其中个别项目是间接或弱断言：

1. **E5** 仅根据此前引擎用例的 `ok` 值记录“页面状态一律为失败”，没有读取这些完整性失败场景的页面 DOM。F4 直接测试了页面写盘失败，代码审查也确认通用 catch 会设置失败，但 E5 自身不是直接页面证据。
2. **M2** 标题为“合法条目仍能下载并校验”，实际只检查 summary；真正的下载和哈希验证在 M3。因此 M2 不是独立下载证据。
3. **C7** 以 150 ms 间隔采样 JS 堆，并检查采样峰值小于文件大小的一半。它支持“采样期间未见整文件进入 JS 堆”，不能从采样本身绝对证明任何时刻都未发生整文件驻留。源代码的流式结构提供了额外依据。

**触发条件：**

阅读测试数量或报告标题时，把 57 个断言理解为 57 个完全独立、强度相同的端到端场景。

**影响：**

测试覆盖表述偏强，不表示对应功能必然错误。正常下载、最终 OPFS 文件和 Node 独立哈希仍由其他测试直接验证。

**证据：**

直接来自测试脚本断言语句和原始 JSON detail。

**复现方法：**

对照 E5、M2、C7 的测试名称、实际断言语句和输出 detail，即可确认，无需运行浏览器。

**建议处理方式：**

- E5 直接读取对应页面状态，或将标题改为“完整性错误均以 reject 返回”。
- M2 改为“坏 Manifest 页面汇总正确”，保留 M3 作为下载验证。
- C7 将结论改为“采样堆峰值受控”，并结合代码结构说明内存结论。
- 不必追求测试数量，优先提高断言与结论的一致性。

---

### FINDING-006

**标题：** TEST-REPORT 将坏 Manifest 的 7 条误写为 11 条

**严重程度：** P3

**置信度：** High

**状态：** CONFIRMED

**文件位置：**

- `preview/TEST-REPORT.md`：128 行
- `preview/tests/fault-server.py`：`BAD_MANIFEST` 48–65 行
- `%TEMP%/pn-test/report-wsl.json`：M1 / M2

**问题说明：**

报告写有“11 条里 1 条合法”，同时又称 6 个条目无效。实际 `BAD_MANIFEST.files` 是 7 条：1 个合法、6 个非法。原始 JSON 也明确显示“6 个条目无效”和 1 行合法文件。11 是另一份正常测试数据 Manifest 的文件数，不是坏 Manifest 的条目数。

**触发条件：**

阅读 TEST-REPORT 第 5.3 节。

**影响：**

文档计数错误，不影响实现与测试执行结果。

**证据：**

源代码、原始 JSON 和测试日志三者一致，仅 TEST-REPORT 文本不一致。

**复现方法：**

统计 `BAD_MANIFEST.files` 长度，并与 TEST-REPORT 第 128 行对比。

**建议处理方式：**

将“11 条”改为“7 条”。本审查按任务要求未修改原 TEST-REPORT。

## D. Test Evidence Review

### D1. 独立核验过、可信度较高的证据

| 证据 | 独立审查结果 |
|---|---|
| 当前代码与测试代码是否一致 | 当前仓库、Windows 测试副本、WSL 源副本和 WSL 测试副本的 `engine.js` / `app.js` SHA-256 完全一致，报告适用于当前文件 |
| 测试是否 mock 下载算法 | 没有。`harness.html` 直接 import `/engine.js`，页面测试加载真实 `app.js`；mock 仅用于 picker、写入故障和故障服务 |
| 成功下载是否验证最终文件 | 是。读取 OPFS 最终 File，并 POST 到独立 Node 服务，由 Node `crypto` 重算大小和 SHA-256 |
| 并发数是否只读配置 | 不是。C6 使用 Resource Timing 的请求时间区间计算重叠峰值；C4 同时验证 Range 数量与响应长度 |
| Windows 57/57 | `browser-final.log` 与 `report-final.json` 均含 57 个唯一 ID 且全部 pass；本次未完整重跑浏览器套件 |
| WSL 57/57 | `browser-wsl.log` 与 `report-wsl.json` 均含 57 个唯一 ID 且全部 pass，测量值与 Windows 轮次不同 |
| WSL 请求是否打到 Linux Nginx | access/error log 与测试时序、Range、文件大小和故障行为一致；主测试 133 条，之后另有 2 条符号链接请求，所以当前 access.log 共 135 行 |
| Windows / WSL 是否共享同一结果 | 未见共享或重复计数证据。两份 JSON、日志、测量值不同，WSL 另有 Linux Nginx 请求日志 |
| Manifest 跨平台一致 | 本次独立比较两份 JSON 的 `name/size/sha256`，均为 11 条且完全一致 |
| SHA-256 库 | 本次独立复跑 `tests/test-sha256.mjs`，15/15 通过；覆盖空输入、已知向量、9 种分块和 Node crypto 交叉校验 |
| 符号链接防护 | 生成配置保留 `disable_symlinks on;`，日志中外部与内部软链均为 403；Manifest 重新生成结果排除了软链 |
| 测试进程是否仍运行 | 只读检查 18080、18443、18081、18090 及独立复现端口 18180，当前均无监听 |

### D2. 可信但证明范围有限的证据

1. **OPFS 不是 Windows 真实保存路径。** 浏览器确实执行了 OPFS 写入、close 和 abort，但原生系统保存对话框、真实 NTFS 目标、用户拒绝权限和磁盘空间不足仍需人工验收。
2. **57 是断言数，不是 57 个完全独立下载。** 例如 B1/B2/B3 共享一次下载，这是合理的测试拆分，但报告阅读时不应夸大场景数量。
3. **故障确实到达目标分支。** D1–D6 的错误码和服务端日志一致；但所有 Range 同时故障，不等同于单段失败。
4. **失败不提交有多项证据。** sentinel 保持不变、失败后文件为空、成功回退后的最终文件独立哈希正确；但 D8 自身的大小断言较弱，不能单独覆盖全部残留情况。
5. **堆采样是间接证据。** 代码结构与采样共同支持内存受控，但不应把采样值写成形式化证明。
6. **Windows/WSL HTTP 结果有日志支持，但本次未完整重跑。** WSL access log 能看到两组共 35 个 A 组请求；独立审查未重新执行完整 A 组和浏览器组。

### D3. 本次独立执行的项目

- 重新读取真实 Git 状态。
- 计算当前与测试副本的代码哈希。
- 复跑 SHA-256 交叉校验：15/15。
- 比较 Windows / WSL Manifest：11 条完全一致。
- 根据原始 JSON 重算性能。
- 用当前引擎做最终写入取消的确定性最小复现。
- 用独立 WSL Nginx 做排除文件直链最小复现。
- 检查原测试与复现端口均已停止。

本次没有重跑完整浏览器测试，没有操作真实保存对话框，没有测试真实 CA 证书、Firefox、Safari、真实 CN2、超过 1 GiB 文件或并发用户。

## E. Performance Review

### E1. WSL 原始数据重算

计算方式：`MiB/s = bytes / 1048576 / (elapsedMs / 1000)`。

| 模式 | 原始字节数 | 原始耗时 | 独立重算 | TEST-REPORT |
|---|---:|---:|---:|---:|
| 引擎单流 | 67,108,864（64 MiB） | 2128.3 ms | 30.071 MiB/s | 30.1 MiB/s |
| 引擎多流 | 67,108,864（64 MiB） | 1427.9 ms | 44.821 MiB/s | 44.8 MiB/s |
| 页面单流 | 16,789,561（约 16.012 MiB） | 445 ms | 35.982 MiB/s | 36.0 MiB/s |
| 页面多流 | 16,789,561（约 16.012 MiB） | 290 ms | 55.213 MiB/s | 55.2 MiB/s |

数值与报告一致，MiB 与 MB 没有混用。峰值并发 4 来自请求时间区间计算，不是只读取配置。

### E2. Windows 第二轮复核

| 模式 | 原始耗时 | 独立重算 | TEST-REPORT |
|---|---:|---:|---:|
| 引擎单流 | 1904.3 ms | 33.608 MiB/s | 33.6 MiB/s |
| 引擎多流 | 1376.1 ms | 46.508 MiB/s | 46.5 MiB/s |
| 页面单流 | 464 ms | 34.508 MiB/s | 34.5 MiB/s |
| 页面多流 | 341 ms | 46.955 MiB/s | 47.0 MiB/s |

第一轮 `browser.log` 保留了 2.29 s / 1.55 s 和 27.9 / 41.2 MiB/s 的输出；同名 `report.json` 后续被另一轮覆盖，因此第一轮精确毫秒级原始 JSON 未保留，不能从现有 JSON 独立重算第一轮的全部小数。

### E3. 计时口径

- **引擎层**：`harness.html` 在 `freshHandle()` 前开始计时，包含 OPFS 句柄初始化、`createWritable()`、网络读取、SHA-256、写盘和 `close()`；不包含真实用户选择文件，也不包含之后的最终 File 读取、独立哈希与 POST 复核。
- **页面层**：在点击按钮前开始计时，包含 stub picker、页面执行和最多约 150 ms 的完成轮询；与引擎层口径不同。WSL 页面单流的页面提示为 311 ms，而 measurement 为 445 ms，正是口径差异的实例。
- **不是纯网络耗时**：报告中的平均速度包含本地写入和初始化等成本。
- **JS 堆峰值**：WSL 原始值 1,693,804 B，约 1.615 MiB；报告写 1.6 MiB 正确。它是 150 ms 采样峰值，不是连续内存轨迹。

这些数字只代表本机或 WSL localhost 转发环境，不支持“多流一定优于单流”或任何 CN2 带宽结论。

## F. Known Limitations

以下是项目已声明或任务书明确的限制，不重复计为新缺陷：

1. 静态 Manifest，需要发布后重新生成。
2. 已发布文件原地替换可能导致跨 Range 混合版本；SHA-256 能发现并不提交，但不保证自动修复。应使用新文件名或新版本路径。
3. 端上 SHA-256 依赖 Chromium、File System Access API 和安全上下文；原生下载明确不校验。
4. 没有断点续传，失败回退或从头重下是 Preview 的有意设计。
5. Firefox / Safari 未做真机测试。
6. 真实 Windows 保存对话框、权限与磁盘不足尚未人工验收。
7. 真实 CA 证书未验证，仅测试自签证书。
8. 超过 1 GiB 文件、并发用户和真实 CN2 尚未测试。
9. `disable_symlinks` 存在平台差异；Windows 测试配置删除它，Linux 生产配置应保留。
10. 单节点 Preview 不包含 Gateway、数据库、Lease、调度等，这些不是缺陷。

### 本次审查判定为非问题的主要点

- 普通静态 Range 不需要 `http_slice`。
- 多流没有使用随机偏移写入，而是按每批结果顺序调用 `write()`；这与连续文件写入语义一致。
- `Promise.allSettled()` 保留批次顺序，任一失败时不进入写入循环；controller 会中止同批其他请求。
- 空文件多流生成 0 段，增量哈希为正确空串 SHA-256。
- 回退创建新的写入流和新的哈希器，且仅一次，不存在无限重试。
- 页面 picker 在点击调用栈中直接执行，没有先经过其他异步步骤而主动丢失用户激活。
- 不支持的浏览器会禁用多流、提供原生链接并明确提示未做端上校验。

## G. Release Readiness

### G1. 任务书要求的九个结论

1. **是否发现 P0？** 否。
2. **是否发现 P1？** 否。
3. **是否存在文件完整性风险？** 未发现错误字节通过大小与 SHA-256 后提交的路径。跨请求换版只能保证“发现并不提交”，不能保证版本一致或自动修复；另有 FINDING-003 的 Manifest 生成竞态。
4. **是否存在多流 Range 处理错误？** 未确认存在。区间、状态、Content-Range、总大小和响应长度检查正确；部分单段失败场景仍需测试。
5. **是否存在回退流程缺陷？** 未确认存在残留写入、哈希未清零或无限重试。FINDING-001 是取消时序缺陷，不是回退数据污染。
6. **是否存在 Nginx 安全配置问题？** 是，FINDING-002：部分 Manifest 排除项仍可直链读取。核心 Range、目录关闭、路径穿越、压缩关闭和 Linux 符号链接配置未发现其他 P0/P1。
7. **测试报告是否与实际证据一致？** 主要一致，代码哈希、JSON、日志和性能计算相互支持；存在 FINDING-005 的断言表述偏强和 FINDING-006 的文档计数错误，完整浏览器套件本次未独立重跑。
8. **还需要补充哪些测试？** FINDING-004 所列部分失败、末段失败、多流写失败、细分取消时序、异常响应头、跨 Range 换版，以及真实 Windows 保存与磁盘错误。
9. **当前是否具备进入真实 CN2 测试的条件？** 有条件具备受控测试条件，不具备直接对外正式发布的充分验收条件。

### G2. 分项准入结论

| 目标 | 结论 | 条件 |
|---|---|---|
| 真实 Windows 文件保存人工验收 | **可以立即进入** | 覆盖 picker 取消、单流、多流、哈希失败保持原文件、只读目录/磁盘不足、最后阶段取消 |
| 受控 CN2 节点部署 | **APPROVED WITH CONDITIONS** | 使用 HTTPS；确认 `data/` 没有希望排除或保密的文件，或先修复 FINDING-002；仅使用不可变测试文件 |
| CN2 单流 / 多流实际网络对比 | **可以进入** | 同一文件、多轮测试，区分冷/热缓存，分别记录网络、写盘和总耗时；不得预设多流一定更快 |
| 公开验收或正式发布 | **暂不建议** | 先修复 FINDING-001、002，补齐 FINDING-004 核心回归，并完成真实保存人工验收 |

## H. Git State

审查开始时实际执行 `git status --short --branch`、`rev-parse HEAD` 和完整 untracked 列表，结果：

```text
branch: main
HEAD: 6d490cecaf7a34f12330a182b5860c2777cec9f5
commit: Initial commit
tracked modifications: none
staged changes: none
untracked: preview/，共 21 个文件
```

与任务书基线一致。Preview 未提交，也未包含在当前 HEAD 中。

本次只新增：

```text
preview/KIMI-K3.1-PRO-INDEPENDENT-REVIEW.md
```

报告写入后已再次核实：`preview/` 下共 22 个未跟踪文件，仍无已跟踪文件改动或暂存内容。没有提交、推送、格式化或修改其他项目文件。

独立复现材料位于项目外的 `/home/BlueFatFish/pn-nginx-audit-kimi`，未修改原 `%TEMP%/pn-test` 或 `/home/BlueFatFish/pn-preview-wsl.WBHHPn` 中的保留证据。
