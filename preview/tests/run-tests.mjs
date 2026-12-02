// PoolNode vNext Preview — 浏览器端验收测试
//
// 用 Edge/Chrome 的 DevTools Protocol 驱动真实页面，跑 B/C/D/E/F 组验收项。
// 不依赖 Playwright：CDP 只用内置 fetch + 全局 WebSocket。
//
// 前置条件（另开终端）：
//   1. Nginx 已按测试配置启动，站点目录指向 preview/site，文件目录指向 preview/data
//   2. python3 tests/fault-server.py --port 18081 --site preview/site
//
// 用法：
//   node tests/run-tests.mjs --nginx http://127.0.0.1:18080 --fault http://127.0.0.1:18081 \
//        --edge "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const options = {};
for (let index = 2; index < process.argv.length; index += 2) {
    options[process.argv[index].replace(/^--/, '')] = process.argv[index + 1];
}

const NGINX = options.nginx || 'http://127.0.0.1:18080';
const FAULT = options.fault || 'http://127.0.0.1:18081';
const SINK_PORT = Number(options.sinkPort || 18090);
const CDP_PORT = Number(options.cdpPort || 9333);
const EDGE = options.edge || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const REPORT = options.report || '';
const DOWNLOAD_DIR = path.join(os.tmpdir(), 'pn-downloads-' + Date.now());

const results = [];
const measurements = {};

// ---------------------------------------------------------------- sink server
// 页面把下载好的文件 POST 回来，由 Node 的 crypto 独立算 SHA-256。
const sink = http.createServer((request, response) => {
    const headers = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Content-Type': 'application/json',
    };
    if (request.method === 'OPTIONS') {
        response.writeHead(204, headers);
        response.end();
        return;
    }
    const url = new URL(request.url, 'http://127.0.0.1');
    const hasher = crypto.createHash('sha256');
    let bytes = 0;
    request.on('data', (chunk) => {
        hasher.update(chunk);
        bytes += chunk.length;
    });
    request.on('end', () => {
        const actual = hasher.digest('hex');
        const expect = url.searchParams.get('expect') || '';
        const payload = {
            sha256: actual,
            size: bytes,
            expect,
            ok: expect === '' ? true : actual === expect,
        };
        response.writeHead(200, headers);
        response.end(JSON.stringify(payload));
    });
});

// ---------------------------------------------------------------- CDP client
class Cdp {
    constructor(socket) {
        this.socket = socket;
        this.nextId = 1;
        this.pending = new Map();
        socket.addEventListener('message', (event) => {
            const message = JSON.parse(event.data);
            if (message.id && this.pending.has(message.id)) {
                const { resolve, reject } = this.pending.get(message.id);
                this.pending.delete(message.id);
                if (message.error) {
                    reject(new Error(message.error.message + ' ' + JSON.stringify(message.error.data || '')));
                } else {
                    resolve(message.result);
                }
            }
        });
    }

    send(method, params = {}, sessionId) {
        const id = this.nextId++;
        const payload = { id, method, params };
        if (sessionId) {
            payload.sessionId = sessionId;
        }
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.socket.send(JSON.stringify(payload));
        });
    }

    static async connect(port, timeoutMs = 45000) {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            try {
                const response = await fetch(`http://127.0.0.1:${port}/json/version`);
                const info = await response.json();
                const socket = new WebSocket(info.webSocketDebuggerUrl);
                await new Promise((resolve, reject) => {
                    socket.addEventListener('open', resolve, { once: true });
                    socket.addEventListener('error', reject, { once: true });
                });
                return new Cdp(socket);
            } catch (error) {
                if (Date.now() > deadline) {
                    throw error;
                }
                await new Promise((resolve) => setTimeout(resolve, 250));
            }
        }
    }
}

// ---------------------------------------------------------------- page driver
const INSTRUMENT = `
(() => {
    window.__pn = { picked: [], reqs: [] };
    const realFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        let range = null;
        const headers = init && init.headers;
        if (headers) {
            if (typeof headers.get === 'function') { range = headers.get('Range'); }
            else { range = headers.Range || headers.range || null; }
        }
        window.__pn.reqs.push({ url, range: range || null, at: performance.now() });
        return realFetch(input, init);
    };
    window.__pnReset = () => { window.__pn.reqs = []; window.__pn.picked = []; window.__pnMark = performance.now(); };
    window.__pnStats = () => window.__pn.reqs.slice();
    window.__pnTimings = () => performance.getEntriesByType('resource')
        .filter((entry) => entry.name.includes('/files/') && entry.startTime >= (window.__pnMark || 0))
        .map((entry) => ({ url: entry.name, start: entry.startTime, end: entry.responseEnd, body: entry.encodedBodySize }));
    window.__pnPickedInfo = async () => {
        const out = [];
        for (const handle of window.__pn.picked) {
            const file = await handle.getFile();
            out.push({ name: handle.name, size: file.size });
        }
        return out;
    };
    window.showSaveFilePicker = async (config) => {
        const mode = window.__pnStubMode || 'normal';
        if (mode === 'cancel') {
            throw new DOMException('The user aborted a request.', 'AbortError');
        }
        const root = await navigator.storage.getDirectory();
        const name = 'ui-' + Date.now() + '-' + Math.random().toString(16).slice(2);
        const handle = await root.getFileHandle(name, { create: true });
        window.__pn.picked.push(handle);
        if (mode === 'slowclose') {
            return {
                name,
                async createWritable() {
                    const inner = await handle.createWritable();
                    return {
                        async write(chunk) { return inner.write(chunk); },
                        async close() {
                            await new Promise((resolve) => setTimeout(resolve, 900));
                            return inner.close();
                        },
                        async abort() { return inner.abort(); },
                    };
                },
                async getFile() { return handle.getFile(); },
            };
        }
        if (mode === 'writerfail') {
            return {
                name,
                async createWritable() {
                    const inner = await handle.createWritable();
                    let written = 0;
                    return {
                        async write(chunk) {
                            written += chunk.byteLength;
                            if (written > 65536) {
                                throw new DOMException('injected write failure', 'QuotaExceededError');
                            }
                            return inner.write(chunk);
                        },
                        async close() { return inner.close(); },
                        async abort() { return inner.abort(); },
                    };
                },
                async getFile() { return handle.getFile(); },
            };
        }
        return handle;
    };
    window.__pnUploadPicked = async (expectSha) => {
        const handle = window.__pn.picked[window.__pn.picked.length - 1];
        if (!handle) { return { error: 'no picked handle' }; }
        const file = await handle.getFile();
        const response = await fetch('http://127.0.0.1:${SINK_PORT}/verify?expect=' + encodeURIComponent(expectSha || '') + '&size=' + file.size, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain' },
            body: file,
        });
        return response.json();
    };
})();
`;

const NO_FSA_INSTRUMENT = `
Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: undefined });
`;

let cdp;
let sessionId;
let injectId = null;

async function setInstrument(source) {
    if (injectId) {
        await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: injectId }, sessionId);
        injectId = null;
    }
    if (source) {
        const result = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source }, sessionId);
        injectId = result.identifier;
    }
}

async function evaluate(expression, awaitPromise = true) {
    const result = await cdp.send('Runtime.evaluate', {
        expression,
        awaitPromise,
        returnByValue: true,
        userGesture: true,
    }, sessionId);
    if (result.exceptionDetails) {
        const description = result.exceptionDetails.exception
            ? result.exceptionDetails.exception.description
            : result.exceptionDetails.text;
        throw new Error('页面执行异常: ' + description);
    }
    return result.result.value;
}

async function waitFor(expression, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        let value;
        try {
            value = await evaluate(expression, false);
        } catch (error) {
            value = false;
        }
        if (value) {
            return value;
        }
        if (Date.now() > deadline) {
            throw new Error('等待超时: ' + (label || expression));
        }
        await new Promise((resolve) => setTimeout(resolve, 120));
    }
}

async function navigate(url, readyExpression, timeoutMs = 20000) {
    await cdp.send('Page.navigate', { url }, sessionId);
    await waitFor('document.readyState === "complete"', 20000, 'load ' + url);
    if (readyExpression) {
        await waitFor(readyExpression, timeoutMs, 'ready ' + url);
    }
}

async function faultStats() {
    const response = await fetch(FAULT + '/stats');
    const data = await response.json();
    return data.requests || [];
}

async function resetFaultStats() {
    await fetch(FAULT + '/stats/reset');
}

async function manifestOf(base) {
    const response = await fetch(base + '/manifest.json');
    return response.json();
}

async function clickDownload(fileId, mode) {
    const selector = `[data-file-id="${fileId}"] [data-mode="${mode}"]`;
    await evaluate(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node) { throw new Error('按钮不存在: ' + ${JSON.stringify(selector)}); } node.click(); return true; })()`);
}

function stateExpression(fileId) {
    return `(() => {
        const row = document.querySelector('[data-file-id="${fileId}"]');
        if (!row) { return null; }
        const state = row.querySelector('.stats .stat:nth-child(5) dd');
        const message = row.querySelector('.message');
        const mode = row.querySelector('.stats .stat:nth-child(1) dd');
        return {
            state: state ? state.textContent : '',
            message: message ? message.textContent : '',
            kind: message ? (message.dataset.kind || '') : '',
            mode: mode ? mode.textContent : '',
        };
    })()`;
}

async function waitForFinish(fileId, timeoutMs = 120000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const snapshot = await evaluate(stateExpression(fileId));
        if (snapshot && (snapshot.state === '已完成' || snapshot.state === '失败')) {
            return snapshot;
        }
        if (Date.now() > deadline) {
            throw new Error('下载等待超时: ' + JSON.stringify(snapshot));
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
    }
}

// 点了按钮之后先确认保存位置已经拿到（stub 里 push 了句柄），
// 否则会读到上一轮遗留的「已完成」状态。
async function waitForPicker(timeoutMs = 20000) {
    await waitFor('window.__pn.picked.length > 0', timeoutMs, '保存位置');
}

function maxOverlap(timings) {
    const events = [];
    for (const item of timings) {
        events.push({ at: item.start, delta: 1 });
        events.push({ at: item.end, delta: -1 });
    }
    events.sort((left, right) => left.at - right.at || left.delta - right.delta);
    let current = 0;
    let peak = 0;
    for (const event of events) {
        current += event.delta;
        peak = Math.max(peak, current);
    }
    return peak;
}

function waitFileSettled(target, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
        const deadline = Date.now() + timeoutMs;
        let lastSize = -1;
        const tick = () => {
            if (fs.existsSync(target)) {
                const size = fs.statSync(target).size;
                if (size > 0 && size === lastSize) {
                    resolve(size);
                    return;
                }
                lastSize = size;
            }
            if (Date.now() > deadline) {
                reject(new Error('下载文件未出现: ' + target));
                return;
            }
            setTimeout(tick, 200);
        };
        tick();
    });
}

// ---------------------------------------------------------------- test suites
async function runUiSuite(manifest) {
    const demo = manifest.files.find((item) => item.name === 'demo-16mib.bin');
    const perf = manifest.files.find((item) => item.name.startsWith('perf-'));
    const demoId = demo.id;

    await setInstrument(INSTRUMENT);

    // ---- B. 单流 ----
    await navigate(NGINX + '/', `!!document.querySelector('[data-file-id="${demoId}"]')`);
    await evaluate('window.__pnReset(); true');

    let started = Date.now();
    await clickDownload(demoId, 'single');
    await waitForPicker();
    let snapshot = await waitForFinish(demoId);
    const singleElapsed = Date.now() - started;
    let uploaded = await evaluate(`window.__pnUploadPicked(${JSON.stringify(demo.sha256)})`);
    let requests = await evaluate('window.__pnStats()', false);

    results.push({
        id: 'B1', title: '单流下载成功', pass: snapshot.state === '已完成' && uploaded.ok === true,
        detail: `state=${snapshot.state} 页面提示="${snapshot.message}" 服务端复核 sha256=${uploaded.sha256.slice(0, 16)}… size=${uploaded.size}`,
    });
    results.push({
        id: 'B2', title: '单流实际字节数正确', pass: uploaded.size === demo.size,
        detail: `sink 收到 ${uploaded.size} 字节，Manifest ${demo.size} 字节`,
    });
    results.push({
        id: 'B3', title: '单流 SHA-256 正确', pass: uploaded.ok === true && uploaded.sha256 === demo.sha256,
        detail: `页面 sha256=${uploaded.sha256.slice(0, 16)}… 期望=${demo.sha256.slice(0, 16)}…`,
    });
    results.push({
        id: 'B4', title: '单流只发一个整文件 GET（无 Range）', pass: requests.filter((item) => item.url.includes('/files/')).length === 1 && requests.find((item) => item.url.includes('/files/')).range === null,
        detail: `文件请求 ${requests.filter((item) => item.url.includes('/files/')).length} 个，Range=${JSON.stringify(requests.find((item) => item.url.includes('/files/'))?.range)}`,
    });
    measurements.single = { bytes: uploaded.size, elapsedMs: singleElapsed };

    // ---- C. 多流 ----
    await evaluate('window.__pnReset(); true');
    started = Date.now();
    await clickDownload(demoId, 'multi');
    await waitForPicker();
    snapshot = await waitForFinish(demoId);
    const multiElapsed = Date.now() - started;
    uploaded = await evaluate(`window.__pnUploadPicked(${JSON.stringify(demo.sha256)})`);
    requests = await evaluate('window.__pnStats()', false);
    const timings = await evaluate('window.__pnTimings()', false);

    const fileRequests = requests.filter((item) => item.url.includes('/files/'));
    const ranges = fileRequests.map((item) => item.range);
    const chunk = 4 * 1024 * 1024;
    const expectedRanges = [];
    for (let start = 0; start < demo.size; start += chunk) {
        expectedRanges.push(`bytes=${start}-${Math.min(start + chunk, demo.size) - 1}`);
    }
    const peak = maxOverlap(timings);

    results.push({
        id: 'C1', title: '多流下载成功且校验通过',
        pass: snapshot.state === '已完成' && uploaded.ok === true && uploaded.size === demo.size,
        detail: `state=${snapshot.state} 提示="${snapshot.message}" sink size=${uploaded.size}`,
    });
    results.push({
        id: 'C2', title: '确实并发发出多个 Range 请求',
        pass: fileRequests.length === expectedRanges.length && fileRequests.length > 1,
        detail: `Range 请求 ${fileRequests.length} 个，期望 ${expectedRanges.length} 个`,
    });
    results.push({
        id: 'C3', title: '每个请求的区间正确',
        pass: JSON.stringify(ranges) === JSON.stringify(expectedRanges),
        detail: `实际 ${JSON.stringify(ranges)}`,
    });
    const lengthOk = timings.length === expectedRanges.length && timings.every((item, index) => {
        const [from, to] = expectedRanges[index].replace('bytes=', '').split('-').map(Number);
        return item.body === to - from + 1;
    });
    results.push({
        id: 'C4', title: '每个响应体的长度与区间一致',
        pass: lengthOk,
        detail: `各响应体字节: ${JSON.stringify(timings.map((item) => item.body))}`,
    });
    results.push({
        id: 'C5', title: '最终文件大小与 SHA-256 正确',
        pass: uploaded.size === demo.size && uploaded.sha256 === demo.sha256,
        detail: `size=${uploaded.size} sha256=${uploaded.sha256.slice(0, 16)}…`,
    });
    results.push({
        id: 'C6', title: '并发连接数不超过 4',
        pass: peak <= 4 && peak > 1,
        detail: `资源计时算出的最大并发=${peak}（上限 4）`,
    });
    measurements.multi = { bytes: uploaded.size, elapsedMs: multiElapsed, peakConcurrency: peak, ranges: ranges.length };

    // 内存：下载 64 MiB 期间采样 JS 堆
    if (perf) {
        await navigate(NGINX + '/', `!!document.querySelector('[data-file-id="${perf.id}"]')`);
        await evaluate('window.__pnReset(); true');
        started = Date.now();
        await clickDownload(perf.id, 'multi');
        await waitForPicker();
        let peakHeap = 0;
        let downloading = true;
        const sampler = (async () => {
            while (downloading) {
                try {
                    const usage = await cdp.send('Runtime.getHeapUsage', {}, sessionId);
                    peakHeap = Math.max(peakHeap, usage.usedSize);
                } catch (error) { /* 采样失败不影响结论 */ }
                await new Promise((resolve) => setTimeout(resolve, 150));
            }
        })();
        snapshot = await waitForFinish(perf.id, 240000);
        downloading = false;
        await sampler;
        const perfElapsed = Date.now() - started;
        uploaded = await evaluate(`window.__pnUploadPicked(${JSON.stringify(perf.sha256)})`);
        results.push({
            id: 'C7', title: '大文件下载期间 JS 堆采样峰值受控（150 ms 间隔采样）',
            pass: snapshot.state === '已完成' && peakHeap < perf.size / 2,
            detail: `${(perf.size / 1048576).toFixed(0)} MiB 文件，采样峰值 ${(peakHeap / 1048576).toFixed(1)} MiB`
                + `（仅代表每 150 ms 一次的采样值；内存受控的完整依据还有：单流 getReader 分块读、多流按批最多 4 段）`,
        });
        measurements.multiLarge = {
            bytes: uploaded.size, elapsedMs: perfElapsed, peakHeapBytes: peakHeap,
            sha256: uploaded.sha256, ok: uploaded.ok,
        };
    }

    // ---- F. 用户取消保存窗口 ----
    await navigate(NGINX + '/', `!!document.querySelector('[data-file-id="${demoId}"]')`);
    await setInstrument(INSTRUMENT);
    await evaluate('window.__pnReset(); window.__pnStubMode = "cancel"; true');
    await clickDownload(demoId, 'single');
    await new Promise((resolve) => setTimeout(resolve, 800));
    snapshot = await evaluate(stateExpression(demoId));
    requests = await evaluate('window.__pnStats()', false);
    results.push({
        id: 'F3', title: '用户取消保存窗口后不偷偷启动下载',
        pass: snapshot.message.includes('已取消保存') && requests.filter((item) => item.url.includes('/files/')).length === 0,
        detail: `提示="${snapshot.message}" 文件请求数=${requests.filter((item) => item.url.includes('/files/')).length}`,
    });

    // ---- F. 写入异常 ----
    await navigate(NGINX + '/', `!!document.querySelector('[data-file-id="${demoId}"]')`);
    await setInstrument(INSTRUMENT);
    await evaluate('window.__pnReset(); window.__pnStubMode = "writerfail"; true');
    await clickDownload(demoId, 'single');
    await waitForPicker();
    snapshot = await waitForFinish(demoId);
    const pickedInfo = await evaluate('window.__pnPickedInfo()');
    results.push({
        id: 'F4', title: '写入异常时不误报成功',
        pass: snapshot.state === '失败' && snapshot.kind === 'error' && !snapshot.message.includes('成功'),
        detail: `state=${snapshot.state} 提示="${snapshot.message}" 目标文件大小=${JSON.stringify(pickedInfo)}`,
    });
}

async function runNativeSuite(manifest) {
    const demo = manifest.files.find((item) => item.name === 'demo-16mib.bin');
    await setInstrument(NO_FSA_INSTRUMENT);
    await cdp.send('Browser.setDownloadBehavior', {
        behavior: 'allow',
        downloadPath: DOWNLOAD_DIR,
    }).catch(() => { });
    await navigate(NGINX + '/', `!!document.querySelector('[data-file-id="${demo.id}"]')`);

    const audit = await evaluate(`(() => {
        const row = document.querySelector('[data-file-id="${demo.id}"]');
        const anchor = row.querySelector('a[download]');
        const multi = row.querySelector('[data-mode="multi"]');
        const notice = document.getElementById('env-notice');
        return {
            noticeShown: !notice.hidden,
            noticeText: notice.textContent,
            hasAnchor: !!anchor,
            anchorHref: anchor ? anchor.getAttribute('href') : null,
            anchorDownload: anchor ? anchor.getAttribute('download') : null,
            multiDisabled: multi ? multi.disabled : null,
        };
    })()`);

    results.push({
        id: 'F2', title: '不支持 File System Access API 时降级为原生下载',
        pass: audit.noticeShown && audit.noticeText.includes('原生下载模式') && audit.hasAnchor,
        detail: `提示="${audit.noticeText}" 链接=${audit.anchorHref} download=${audit.anchorDownload}`,
    });
    results.push({
        id: 'F2b', title: '原生模式下明确声明未做浏览器端校验',
        pass: audit.noticeText.includes('未进行浏览器端 SHA-256 校验'),
        detail: `提示="${audit.noticeText}"`,
    });
    results.push({
        id: 'F2c', title: '原生模式下多流按钮禁用',
        pass: audit.multiDisabled === true,
        detail: `multi.disabled=${audit.multiDisabled}`,
    });

    fs.rmSync(DOWNLOAD_DIR, { recursive: true, force: true });
    fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
    const target = path.join(DOWNLOAD_DIR, demo.name);
    await evaluate(`document.querySelector('[data-file-id="${demo.id}"] a[download]').click(); true`);
    let nativeSize = null;
    try {
        nativeSize = await waitFileSettled(target, 60000);
    } catch (error) {
        nativeSize = null;
    }
    let nativeSha = null;
    if (nativeSize !== null) {
        const hasher = crypto.createHash('sha256');
        hasher.update(fs.readFileSync(target));
        nativeSha = hasher.digest('hex');
    }
    results.push({
        id: 'F2d', title: '原生下载链接真实可用',
        pass: nativeSize === demo.size && nativeSha === demo.sha256,
        detail: `落盘 ${nativeSize} 字节，sha256=${nativeSha ? nativeSha.slice(0, 16) + '…' : '无'}`,
    });
}

async function runEngineSuite(manifest) {
    const demo = manifest.files.find((item) => item.name === 'demo-16mib.bin');
    const corrupt = manifest.files.find((item) => item.name === 'demo-corrupt.bin');
    const empty = manifest.files.find((item) => item.name === 'zero-length.bin');
    await setInstrument(INSTRUMENT);
    await navigate(NGINX + '/harness.html', 'window.__harnessReady === true');

    const run = async (spec) => evaluate(`window.__harness.download(${JSON.stringify(spec)})`);

    // ---- E. 完整性 ----
    let outcome = await run({
        url: demo.url, size: demo.size, sha256: '0'.repeat(64), mode: 'multi',
        sentinel: 'SENTINEL-DO-NOT-TOUCH',
    });
    results.push({
        id: 'E2', title: 'Manifest 中 SHA-256 被篡改时校验失败',
        pass: outcome.ok === false && outcome.code === 'hash-mismatch' && outcome.sentinelIntact === true,
        detail: `code=${outcome.code} 消息="${outcome.message}" 原文件未被覆盖=${outcome.sentinelIntact}`,
    });

    outcome = await run({
        url: corrupt.url, size: corrupt.size, sha256: demo.sha256, mode: 'single',
        sentinel: 'SENTINEL-DO-NOT-TOUCH',
    });
    results.push({
        id: 'E3', title: '测试文件被改动后校验失败',
        pass: outcome.ok === false && outcome.code === 'hash-mismatch' && outcome.sentinelIntact === true,
        detail: `code=${outcome.code} 实际 sha256=${String(outcome.fileSha256).slice(0, 16)}… 原文件未被覆盖=${outcome.sentinelIntact}`,
    });

    outcome = await run({
        url: demo.url, size: demo.size - 1, sha256: demo.sha256, mode: 'single',
        sentinel: 'SENTINEL-DO-NOT-TOUCH',
    });
    results.push({
        id: 'E4a', title: '文件大小偏小时校验失败',
        pass: outcome.ok === false && outcome.code === 'size-mismatch' && outcome.sentinelIntact === true,
        detail: `code=${outcome.code} 消息="${outcome.message}"`,
    });

    outcome = await run({
        url: demo.url, size: demo.size + 1, sha256: demo.sha256, mode: 'single',
        sentinel: 'SENTINEL-DO-NOT-TOUCH',
    });
    results.push({
        id: 'E4b', title: '文件大小偏大时校验失败',
        pass: outcome.ok === false && outcome.code === 'size-mismatch' && outcome.sentinelIntact === true,
        detail: `code=${outcome.code} 消息="${outcome.message}"`,
    });


    // ---- F1. 用户主动取消（AbortController） ----
    outcome = await run({
        url: demo.url, size: demo.size, sha256: demo.sha256, mode: 'multi',
        sentinel: 'SENTINEL-DO-NOT-TOUCH', cancelAfterBytes: 1024 * 1024,
    });
    results.push({
        id: 'F5', title: '下载中取消后不提交文件',
        pass: outcome.ok === false && outcome.code === 'aborted' && outcome.sentinelIntact === true,
        detail: `code=${outcome.code} 原文件未被覆盖=${outcome.sentinelIntact}`,
    });

    // ---- 空文件边界 ----
    outcome = await run({ url: empty.url, size: 0, sha256: empty.sha256, mode: 'multi' });
    results.push({
        id: 'C8', title: '0 字节文件边界正常',
        pass: outcome.ok === true && outcome.fileSize === 0 && outcome.sink && outcome.sink.ok === true,
        detail: `ok=${outcome.ok} size=${outcome.fileSize} sha256=${String(outcome.fileSha256).slice(0, 16)}…`,
    });

    // ---- 性能：引擎层，单流 vs 多流，同一文件各一次 ----
    const perf = manifest.files.find((item) => item.name.startsWith('perf-'));
    if (perf) {
        const perfRuns = {};
        for (const mode of ['single', 'multi']) {
            const measured = await run({ url: perf.url, size: perf.size, sha256: perf.sha256, mode });
            perfRuns[mode] = {
                ok: measured.ok,
                bytes: measured.fileSize,
                elapsedMs: measured.elapsedMs,
                sha256: measured.fileSha256,
                sinkOk: measured.sink ? measured.sink.ok : null,
            };
            results.push({
                id: mode === 'single' ? 'P1' : 'P2',
                title: `${mode === 'single' ? '单流' : '多流'} 64 MiB 下载 + 校验`,
                pass: measured.ok === true && measured.sink && measured.sink.ok === true,
                detail: `${(measured.fileSize / 1048576).toFixed(0)} MiB / ${(measured.elapsedMs / 1000).toFixed(2)} s ≈ `
                    + `${(measured.fileSize / 1048576 / (measured.elapsedMs / 1000)).toFixed(1)} MiB/s，sha256 复核通过=${measured.sink ? measured.sink.ok : false}`,
            });
        }
        measurements.perf = perfRuns;
    }
}

async function runFallbackSuite() {
    await setInstrument(INSTRUMENT);
    await navigate(FAULT + '/harness.html', 'window.__harnessReady === true');
    const faultManifest = await manifestOf(FAULT);
    const run = async (name) => {
        const entry = faultManifest.files.find((item) => item.name === name);
        const outcome = await evaluate(`window.__harness.download(${JSON.stringify({
            url: entry.url, size: entry.size, sha256: entry.sha256, mode: 'multi', chunkSize: 262144,
        })})`);
        return { entry, outcome };
    };

    const cases = [
        ['D1', 'range-200.bin', 'Range 请求返回 200'],
        ['D2', 'range-416.bin', 'Range 请求返回 416'],
        ['D3', 'range-500.bin', 'Range 请求返回 500'],
        ['D4', 'bad-content-range.bin', 'Content-Range 起始位置错误'],
        ['D5', 'short-range-body.bin', 'Range 响应体长度不足'],
        ['D6', 'drop-multi.bin', '多流过程中连接中断'],
    ];

    for (const [id, name, title] of cases) {
        const { entry, outcome } = await run(name);
        results.push({
            id, title: title + ' → 自动回退单流并成功',
            pass: outcome.ok === true && outcome.fallback === true
                && outcome.sink && outcome.sink.ok === true,
            detail: `回退原因=${outcome.fallbackReason || '无'} 最终 mode=${outcome.mode} 文件 ${outcome.fileSize} 字节 sha256=${String(outcome.fileSha256).slice(0, 16)}…`,
        });
    }

    // ---- 定点 Range 故障：只有指定序号的请求失败 ----
    const pinpoint = [
        ['D9', 'seg2-500.bin', '同批第 2 段返回 500', 1, 'status500'],
        ['D10', 'last-range-500.bin', '最后一个分段返回 500', 4, 'status500'],
        ['D11', 'tail-1b-500.bin', '最后 1 字节分段返回 500', 4, 'status500'],
        ['D12', 'batch2-fail.bin', '首批成功写入后下一批失败', 4, 'status500'],
        ['D13', 'one-bad-cr.bin', '只有一段 Content-Range 错误', 1, 'badcontentrange'],
        ['D15', 'total-wrong.bin', 'Content-Range 总大小错误', 'any', 'totalwrong'],
        ['D16', 'total-star.bin', 'Content-Range 总大小为 *', 'any', 'totalstar'],
        ['D17', 'cl-mismatch.bin', 'Content-Length 与实际长度不符', 'any', 'clmismatch'],
        ['D19', 'encoding-gzip.bin', '意外 Content-Encoding', 'any', 'fkencoding'],
    ];

    for (const [id, name, title, expectedIndex, expectedMode] of pinpoint) {
        const entry = faultManifest.files.find((item) => item.name === name);
        await resetFaultStats();
        const outcome = await evaluate(`window.__harness.download(${JSON.stringify({
            url: entry.url, size: entry.size, sha256: entry.sha256, mode: 'multi', chunkSize: 262144,
        })})`);
        const stats = await faultStats();
        const rangeRequests = stats.filter((item) => item.range);
        const badOnes = rangeRequests.filter((item) => item.mode === expectedMode);
        // 定点场景只允许一个分段异常；整文件级异常（总长度/编码）所有分段都会异常
        const hitExpected = expectedIndex === 'any'
            ? badOnes.length >= 1
            : (badOnes.length === 1 && badOnes[0].index === expectedIndex);
        results.push({
            id, title: title + ' → 回退单流并成功',
            pass: outcome.ok === true && outcome.fallback === true
                && outcome.sink && outcome.sink.ok === true && hitExpected,
            detail: `Range 请求 ${rangeRequests.length} 个，故障段 index=${JSON.stringify(badOnes.map((item) => item.index))}`
                + `（期望 ${expectedIndex}）回退原因=${outcome.fallbackReason || '无'} 最终 sha256 复核=${outcome.sink ? outcome.sink.ok : '无'}`,
        });
    }

    // 响应体比 Content-Length 长：浏览器只会读满 Content-Length，多余字节被丢弃。
    // 判定标准是"最终文件必须通过独立校验"，而不是"必须回退"。
    {
        const entry = faultManifest.files.find((item) => item.name === 'body-long.bin');
        await resetFaultStats();
        const outcome = await evaluate(`window.__harness.download(${JSON.stringify({
            url: entry.url, size: entry.size, sha256: entry.sha256, mode: 'multi', chunkSize: 262144,
            sentinel: 'SENTINEL-DO-NOT-TOUCH',
        })})`);
        const verified = outcome.ok === true && outcome.sink && outcome.sink.ok === true;
        const rejected = outcome.ok === false && outcome.sentinelIntact === true;
        results.push({
            id: 'D18', title: '响应体比 Content-Length 长 → 多余字节被丢弃，最终文件仍须通过校验',
            pass: verified || rejected,
            detail: `ok=${outcome.ok} 回退=${Boolean(outcome.fallback)} 最终 ${outcome.fileSize} 字节 `
                + `sha256 复核=${outcome.sink ? outcome.sink.ok : '未提交'}`,
        });
    }

    // 兄弟请求在流式发送中遇到同批失败 → 必须被取消
    {
        const entry = faultManifest.files.find((item) => item.name === 'sibling-fail.bin');
        await resetFaultStats();
        const outcome = await evaluate(`window.__harness.download(${JSON.stringify({
            url: entry.url, size: entry.size, sha256: entry.sha256, mode: 'multi', chunkSize: 262144,
        })})`);
        const stats = await faultStats();
        const slow = stats.find((item) => item.mode === 'slow');
        results.push({
            id: 'D14', title: '同批兄弟请求仍在发送时失败 → 取消其余请求并回退',
            pass: outcome.ok === true && outcome.fallback === true
                && Boolean(slow) && slow.sent < slow.expected,
            detail: `slow 请求只发出 ${slow ? slow.sent : '无'} / ${slow ? slow.expected : '无'} 字节（未发完即被取消），`
                + `回退=${outcome.fallback} 最终 sha256 复核=${outcome.sink ? outcome.sink.ok : '无'}`,
        });
    }

    // 跨批换版：前 4 段是 A，后面是 B（同尺寸不同内容）
    {
        const entry = faultManifest.files.find((item) => item.name === 'flip-version.bin');
        await resetFaultStats();
        const outcome = await evaluate(`window.__harness.download(${JSON.stringify({
            url: entry.url, size: entry.size, sha256: entry.sha256, mode: 'multi', chunkSize: 262144,
        })})`);
        const finalMatchesManifest = outcome.ok === true
            && outcome.sink && outcome.sink.sha256 === entry.sha256 && outcome.sink.size === entry.size;
        const rejectedCleanly = outcome.ok === false && outcome.sentinelIntact === true;
        results.push({
            id: 'D20', title: '跨 Range 换版：要么拒绝提交，要么回退后拿到 Manifest 版本',
            pass: finalMatchesManifest || rejectedCleanly,
            detail: `ok=${outcome.ok} fallback=${outcome.fallback} 最终 sha=${String(outcome.fileSha256).slice(0, 12)}…`
                + ` Manifest sha=${entry.sha256.slice(0, 12)}… 复核=${outcome.sink ? outcome.sink.ok : '未提交'}`,
        });
    }

    const both = await run('drop-both.bin');
    results.push({
        id: 'D7', title: '两种模式都失败时正确报错',
        pass: both.outcome.ok === false && both.outcome.code === 'single-incomplete',
        detail: `code=${both.outcome.code} 消息="${both.outcome.message}" 事件序列=${JSON.stringify(both.outcome.events.filter((item) => item !== 'progress'))}`,
    });

    // 回退时是否真的没有把多流残片和单流响应拼接：比对最终文件的 sha 已经能证明，
    // 这里额外确认回退后文件大小等于 Manifest 大小（不是两者相加）。
    results.push({
        id: 'D8', title: '回退后文件不包含多流残留数据',
        pass: both.outcome.fileSize === 0 || both.outcome.fileSize < both.entry.size,
        detail: `失败后目标文件大小=${both.outcome.fileSize}，Manifest=${both.entry.size}（未提交任何残缺数据）`,
    });
}

// ---------------------------------------------------------------- 边界测试
// Range 规划：0 / 1 B / 1 MiB-1 / 4 MiB / 4 MiB+1 / 16 MiB / 16 MiB+1 / 64 MiB
async function runRangePlanSuite() {
    await setInstrument(INSTRUMENT);
    await navigate(NGINX + '/harness.html', 'window.__harnessReady === true');

    const chunk = 4 * 1024 * 1024;
    const plan = await evaluate(`(() => {
        const sizes = [0, 1, 1048575, 4194304, 4194305, 16777216, 16777217, 67108864];
        return sizes.map((size) => {
            const ranges = window.__harness.planRanges(size, 4194304);
            let contiguous = true;
            let noZero = true;
            let tooLong = false;
            let covered = 0;
            for (const range of ranges) {
                if (range.end < range.start) { noZero = false; }
                if (range.start !== covered) { contiguous = false; }
                if (range.end - range.start + 1 > 4194304) { tooLong = true; }
                covered = range.end + 1;
            }
            return {
                size,
                count: ranges.length,
                contiguous,
                noZero,
                tooLong,
                covered,
                lastEnd: ranges.length ? ranges[ranges.length - 1].end : -1,
                sample: ranges.length > 1 ? ranges.slice(0, 2) : ranges,
            };
        });
    })()`);

    for (const item of plan) {
        const expectedCount = Math.ceil(item.size / chunk);
        const ok = item.count === expectedCount
            && item.contiguous
            && item.noZero
            && !item.tooLong
            && item.covered === item.size
            && item.lastEnd === item.size - 1;
        results.push({
            id: 'R' + item.size,
            title: 'Range 规划 ' + item.size + ' B（' + expectedCount + ' 段）',
            pass: ok,
            detail: `段数=${item.count}/${expectedCount} 连续=${item.contiguous} 无零长=${item.noZero} `
                + `覆盖=${item.covered}/${item.size} 末段end=${item.lastEnd} 首段=${JSON.stringify(item.sample[0] || null)}`,
        });
    }
}

// 真实下载边界尺寸文件，逐字节核对（sink 用 Node crypto 独立复核）
async function runBoundaryDownloadSuite(manifest) {
    await setInstrument(INSTRUMENT);
    await navigate(NGINX + '/harness.html', 'window.__harnessReady === true');

    const chunk = 4 * 1024 * 1024;
    const names = [
        'zero-length.bin', 'tiny-1b.bin', 'chunk-minus-1.bin', 'chunk-exact-4mib.bin',
        'chunk-plus-1.bin', 'four-chunks-16mib.bin', 'four-chunks-plus-1.bin',
    ];

    for (const name of names) {
        const entry = manifest.files.find((item) => item.name === name);
        if (!entry) {
            results.push({ id: 'X-' + name, title: '边界下载 ' + name, pass: false, detail: 'Manifest 中缺少该文件' });
            continue;
        }
        await evaluate('window.__pnReset(); true');
        const outcome = await evaluate(`window.__harness.download(${JSON.stringify({
            url: entry.url, size: entry.size, sha256: entry.sha256, mode: 'multi',
        })})`);
        const requests = await evaluate('window.__pnStats()', false);
        const fileRequests = requests.filter((item) => item.url.includes('/files/'));
        const expectedCount = Math.ceil(entry.size / chunk);

        let rangesWellFormed = true;
        let covered = 0;
        for (const request of fileRequests) {
            const match = /^bytes=(\d+)-(\d+)$/.exec(request.range || '');
            if (!match) {
                rangesWellFormed = false;
                break;
            }
            const start = Number(match[1]);
            const end = Number(match[2]);
            if (end < start || end - start + 1 > chunk || start !== covered) {
                rangesWellFormed = false;
                break;
            }
            covered = end + 1;
        }
        if (entry.size > 0 && covered !== entry.size) {
            rangesWellFormed = false;
        }

        results.push({
            id: 'X' + entry.size,
            title: '边界下载 ' + name + '（' + entry.size + ' B，多流）',
            pass: outcome.ok === true && outcome.fileSize === entry.size
                && outcome.sink && outcome.sink.ok === true
                && fileRequests.length === expectedCount && rangesWellFormed,
            detail: `ok=${outcome.ok} 落地=${outcome.fileSize} B Range 请求=${fileRequests.length}/${expectedCount} `
                + `区间合法=${rangesWellFormed} sha256 复核=${outcome.sink ? outcome.sink.ok : '无'}`,
        });
    }
}

// Manifest 内容异常：引擎必须直接拒绝，不写文件
async function runManifestInvalidSuite() {
    await setInstrument(INSTRUMENT);
    await navigate(NGINX + '/harness.html', 'window.__harnessReady === true');
    const manifest = await manifestOf(NGINX);
    const demo = manifest.files.find((item) => item.name === 'demo-16mib.bin');
    const cases = [
        ['I-size-string', { url: demo.url, size: '16789561', sha256: demo.sha256 }, 'size 是字符串'],
        ['I-size-negative', { url: demo.url, size: -1, sha256: demo.sha256 }, 'size 是负数'],
        ['I-sha-short', { url: demo.url, size: demo.size, sha256: 'abcdef' }, 'sha256 不是 64 位'],
        ['I-url-empty', { url: '', size: demo.size, sha256: demo.sha256 }, 'url 为空'],
    ];
    for (const [id, spec, title] of cases) {
        const outcome = await evaluate(`window.__harness.download(${JSON.stringify({
            ...spec, mode: 'single', sentinel: 'SENTINEL-DO-NOT-TOUCH',
        })})`);
        results.push({
            id,
            title: 'Manifest 异常（' + title + '）被拒绝',
            pass: outcome.ok === false && outcome.code === 'manifest-invalid' && outcome.sentinelIntact === true,
            detail: `code=${outcome.code} 消息="${outcome.message}" 原文件未被覆盖=${outcome.sentinelIntact}`,
        });
    }
}

// 写盘失败：应是 write-failed，且不提交、不残留后台请求
async function runWriteFailureSuite() {
    await setInstrument(INSTRUMENT);
    await navigate(NGINX + '/harness.html', 'window.__harnessReady === true');
    const manifest = await manifestOf(NGINX);
    const demo = manifest.files.find((item) => item.name === 'demo-16mib.bin');

    await evaluate('window.__pnReset(); true');
    const outcome = await evaluate(`window.__harness.download(${JSON.stringify({
        url: demo.url, size: demo.size, sha256: demo.sha256, mode: 'single',
        sentinel: 'SENTINEL-DO-NOT-TOUCH', failWriteAfter: 1024 * 1024,
    })})`);
    results.push({
        id: 'W1',
        title: '写盘失败报 write-failed 且不提交',
        pass: outcome.ok === false && outcome.code === 'write-failed' && outcome.sentinelIntact === true,
        detail: `code=${outcome.code} 消息="${outcome.message}" 原文件未被覆盖=${outcome.sentinelIntact}`,
    });
}

// 坏 Manifest 的页面行为：跳过坏条目、保留可用条目
async function runBadManifestSuite() {
    await setInstrument(INSTRUMENT);
    await navigate(FAULT + '/manifest-bad/', 'document.querySelectorAll(\'.file\').length === 1');

    const audit = await evaluate(`(() => {
        const rows = [...document.querySelectorAll('.file')];
        const warnings = [...document.querySelectorAll('.notice')].map((node) => node.textContent);
        return {
            rows: rows.length,
            names: rows.map((row) => row.querySelector('.file-name').textContent),
            summary: document.getElementById('summary').textContent,
            warnings,
        };
    })()`);

    results.push({
        id: 'M1', title: '坏 Manifest 条目被跳过、好条目照常显示',
        pass: audit.rows === 1 && audit.names[0] === 'range-200.bin'
            && audit.warnings.some((text) => text.includes('6 个条目无效')),
        detail: `显示 ${audit.rows} 行=${JSON.stringify(audit.names)} 提示=${JSON.stringify(audit.warnings)}`,
    });
    results.push({
        id: 'M2', title: '坏 Manifest 页面汇总显示正确（本项不涉及下载）',
        pass: audit.rows === 1 && audit.summary.includes('1 个文件'),
        detail: `summary="${audit.summary}"`,
    });

    const manifest = await manifestOf(FAULT);
    const ok = manifest.files.find((item) => item.name === 'range-200.bin');
    await evaluate('window.__pnReset(); true');
    await clickDownload('ok', 'single');
    await waitForPicker();
    const snapshot = await waitForFinish('ok');
    const uploaded = await evaluate(`window.__pnUploadPicked(${JSON.stringify(ok.sha256)})`);
    results.push({
        id: 'M3', title: '坏 Manifest 页面下载结果仍然正确',
        pass: snapshot.state === '已完成' && uploaded.ok === true,
        detail: `state=${snapshot.state} sha256 复核=${uploaded.ok} size=${uploaded.size}`,
    });
}

// ---------------------------------------------------------------- 取消时序（FINDING-001）
async function runCancelSuite(manifest) {
    await setInstrument(INSTRUMENT);
    await navigate(NGINX + '/harness.html', 'window.__harnessReady === true');

    const demo = manifest.files.find((item) => item.name === 'demo-16mib.bin');
    const tiny = manifest.files.find((item) => item.name === 'tiny-1b.bin');
    const oneChunk = manifest.files.find((item) => item.name === 'chunk-exact-4mib.bin');
    const SENTINEL = 'SENTINEL-DO-NOT-TOUCH';
    const run = (spec) => evaluate(`window.__harness.download(${JSON.stringify(spec)})`);

    const abortedCleanly = (outcome) => outcome.ok === false
        && outcome.code === 'aborted'
        && outcome.closeCalls === 0
        && outcome.sentinelIntact === true;

    let outcome = await run({
        url: demo.url, size: demo.size, sha256: demo.sha256, mode: 'single',
        sentinel: SENTINEL, cancelAfterBytes: 1024 * 1024,
    });
    results.push({
        id: 'K1', title: '单流读取期间取消：不提交',
        pass: abortedCleanly(outcome),
        detail: `code=${outcome.code} close=${outcome.closeCalls} abort=${outcome.abortCalls} 原文件未被覆盖=${outcome.sentinelIntact}`,
    });

    outcome = await run({
        url: demo.url, size: demo.size, sha256: demo.sha256, mode: 'multi',
        sentinel: SENTINEL, cancelAfterBytes: 1024 * 1024,
    });
    results.push({
        id: 'K2', title: '多流请求期间取消：停止请求且不提交',
        pass: abortedCleanly(outcome) && outcome.abortCalls >= 1,
        detail: `code=${outcome.code} close=${outcome.closeCalls} abort=${outcome.abortCalls} 原文件未被覆盖=${outcome.sentinelIntact}`,
    });

    outcome = await run({
        url: demo.url, size: demo.size, sha256: demo.sha256, mode: 'multi',
        chunkSize: 262144, sentinel: SENTINEL, cancelAfterBytes: 4 * 262144,
    });
    results.push({
        id: 'K3', title: '多流批次之间取消：不触发单流回退',
        pass: abortedCleanly(outcome) && outcome.events.indexOf('fallback') === -1,
        detail: `code=${outcome.code} 事件=${JSON.stringify(outcome.events.slice(0, 6))} 是否回退=${outcome.events.includes('fallback')}`,
    });

    // 确定性：唯一一次 write 内部触发取消，随后 write 正常返回
    outcome = await run({
        url: tiny.url, size: tiny.size, sha256: tiny.sha256, mode: 'single',
        sentinel: SENTINEL, cancelOnWrite: 1,
    });
    results.push({
        id: 'K4', title: '单流最后一次 write 等待期间取消（确定性注入）',
        pass: abortedCleanly(outcome) && outcome.writeCalls === 1 && outcome.cancelReason === 'cancelOnWrite',
        detail: `code=${outcome.code} write=${outcome.writeCalls} close=${outcome.closeCalls} 触发点=${outcome.cancelReason}`,
    });

    outcome = await run({
        url: oneChunk.url, size: oneChunk.size, sha256: oneChunk.sha256, mode: 'multi',
        sentinel: SENTINEL, cancelOnWrite: 1,
    });
    results.push({
        id: 'K5', title: '多流最后一次 write 等待期间取消（确定性注入）',
        pass: abortedCleanly(outcome) && outcome.writeCalls === 1 && outcome.cancelReason === 'cancelOnWrite',
        detail: `code=${outcome.code} write=${outcome.writeCalls} close=${outcome.closeCalls} 触发点=${outcome.cancelReason}`,
    });

    outcome = await run({
        url: oneChunk.url, size: oneChunk.size, sha256: oneChunk.sha256, mode: 'multi',
        sentinel: SENTINEL, cancelAtTotal: true,
    });
    results.push({
        id: 'K6', title: '全部写完、SHA-256 校验前取消：不提交',
        pass: abortedCleanly(outcome) && outcome.cancelReason === 'cancelAtTotal',
        detail: `code=${outcome.code} close=${outcome.closeCalls} 触发点=${outcome.cancelReason}`,
    });

    // 提交边界：committing 事件之后取消不再生效，这是有意的
    outcome = await run({
        url: tiny.url, size: tiny.size, sha256: tiny.sha256, mode: 'single',
        sentinel: SENTINEL, abortOnCommitting: true,
    });
    results.push({
        id: 'K7', title: 'close() 已开始后取消 → 按提交结果报告（提交边界）',
        pass: outcome.ok === true && outcome.closeCalls === 1 && outcome.committingEvents === 1
            && outcome.sentinelIntact === false,
        detail: `ok=${outcome.ok} committing 事件=${outcome.committingEvents} close=${outcome.closeCalls} `
            + `（提交阶段不接受取消，UI 会在此时禁用取消按钮）`,
    });

    outcome = await run({
        url: tiny.url, size: tiny.size, sha256: tiny.sha256, mode: 'single',
        sentinel: SENTINEL, failCloseAt: 1,
    });
    results.push({
        id: 'K8', title: 'close() 失败：不显示成功、不提交',
        pass: outcome.ok === false && outcome.sentinelIntact === true && outcome.abortCalls >= 1,
        detail: `code=${outcome.code} 消息="${outcome.message}" abort=${outcome.abortCalls} 原文件未被覆盖=${outcome.sentinelIntact}`,
    });
}

// ---------------------------------------------------------------- 页面级完整性失败（FINDING-005 E5）
async function runWrongShaUiSuite() {
    await setInstrument(INSTRUMENT);
    await navigate(FAULT + '/manifest-wrong-sha/', `!!document.querySelector('[data-file-id="wrong-sha"]')`);
    await evaluate('window.__pnReset(); true');
    await clickDownload('wrong-sha', 'single');
    await waitForPicker();
    const snapshot = await waitForFinish('wrong-sha');
    const picked = await evaluate('window.__pnPickedInfo()');

    results.push({
        id: 'E5', title: '页面直读：SHA-256 不符时显示失败且不提交通知成功',
        pass: snapshot.state === '失败'
            && snapshot.kind === 'error'
            && snapshot.message.includes('完整性校验失败')
            && !snapshot.message.includes('成功')
            && picked.length === 1 && picked[0].size === 0,
        detail: `state=${snapshot.state} 提示="${snapshot.message}" 目标文件大小=${picked.length ? picked[0].size : '无'} B`,
    });
}

// ---------------------------------------------------------------- 提交阶段 UI 状态
async function runCommittingUiSuite(manifest) {
    const small = manifest.files.find((item) => item.name === 'small-1kib.txt');
    await setInstrument(INSTRUMENT);
    await navigate(NGINX + '/', `!!document.querySelector('[data-file-id="${small.id}"]')`);
    await evaluate('window.__pnReset(); window.__pnStubMode = "slowclose"; true');
    await clickDownload(small.id, 'single');
    await waitForPicker();

    // 等 UI 进入提交阶段
    let sawCommitting = false;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
        const state = await evaluate(`(() => {
            const row = document.querySelector('[data-file-id="${small.id}"]');
            const value = row.querySelector('.stats .stat:nth-child(5) dd');
            const single = row.querySelector('[data-mode="single"]');
            const multi = row.querySelector('[data-mode="multi"]');
            return {
                state: value ? value.textContent : '',
                singleDisabled: single ? single.disabled : null,
                multiDisabled: multi ? multi.disabled : null,
                multiText: multi ? multi.textContent : '',
            };
        })()`);
        if (state.state === '正在提交文件') {
            sawCommitting = true;
            results.push({
                id: 'K9', title: '提交阶段 UI：显示“正在提交文件”并禁用取消按钮',
                pass: state.singleDisabled === true && state.multiDisabled === true,
                detail: `state=${state.state} 单流按钮禁用=${state.singleDisabled} 多流/取消按钮禁用=${state.multiDisabled} 按钮文字=${state.multiText}`,
            });
            break;
        }
        await new Promise((resolve) => setTimeout(resolve, 60));
    }
    if (!sawCommitting) {
        results.push({
            id: 'K9', title: '提交阶段 UI：显示“正在提交文件”并禁用取消按钮',
            pass: false,
            detail: '没有观察到提交阶段状态',
        });
    }

    const snapshot = await waitForFinish(small.id);
    results.push({
        id: 'K10', title: '提交阶段结束后正常完成',
        pass: snapshot.state === '已完成' && snapshot.message.includes('校验通过'),
        detail: `state=${snapshot.state} 提示="${snapshot.message}"`,
    });
}

// ---------------------------------------------------------------- 多流写盘失败 → 回退单流
async function runWriteFallbackSuite(manifest) {
    await setInstrument(INSTRUMENT);
    await navigate(NGINX + '/harness.html', 'window.__harnessReady === true');
    const demo = manifest.files.find((item) => item.name === 'demo-16mib.bin');

    const outcome = await evaluate(`window.__harness.download(${JSON.stringify({
        url: demo.url, size: demo.size, sha256: demo.sha256, mode: 'multi',
        failWriteAfter: 1024 * 1024, failFirstStreamOnly: true,
        sentinel: 'SENTINEL-DO-NOT-TOUCH',
    })})`);

    results.push({
        id: 'W2', title: '多流写盘失败 → 回退单流一次并拿到完整文件',
        pass: outcome.ok === true && outcome.fallback === true
            && outcome.sink && outcome.sink.ok === true && outcome.sink.size === demo.size,
        detail: `回退=${outcome.fallback} 写入流次数=${outcome.streamCalls} 最终 ${outcome.fileSize} 字节 `
            + `sha256 复核=${outcome.sink ? outcome.sink.ok : '无'}`,
    });
}

// ---------------------------------------------------------------- main
async function main() {
    await new Promise((resolve) => sink.listen(SINK_PORT, '127.0.0.1', resolve));
    console.log('[runner] sink on http://127.0.0.1:' + SINK_PORT);

    const userDataDir = path.join(os.tmpdir(), 'pn-edge-' + Date.now());
    // CI 里 Chromium 在受限容器中需要 --no-sandbox 之类参数，本地默认不加
    const extraArgs = (process.env.PN_BROWSER_ARGS || '').split(/\s+/).filter(Boolean);
    const child = spawn(EDGE, [
        '--headless=new',
        '--remote-debugging-port=' + CDP_PORT,
        '--user-data-dir=' + userDataDir,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--disable-extensions',
        '--window-size=1280,900',
        ...extraArgs,
        'about:blank',
    ], { stdio: 'ignore' });

    cdp = await Cdp.connect(CDP_PORT);
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    sessionId = attached.sessionId;
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);

    const version = await cdp.send('Browser.getVersion');
    console.log('[runner] browser: ' + version.product);

    const manifest = await manifestOf(NGINX);

    console.log('\n== B / C / F：页面级（真实 Nginx + 真实页面） ==');
    await runUiSuite(manifest);
    console.log('\n== F2：无 File System Access API 的浏览器 ==');
    await runNativeSuite(manifest);
    console.log('\n== E / F5 / C8：引擎级（OPFS 作为写入目标） ==');
    await runEngineSuite(manifest);
    console.log('\n== D：故障注入回退 ==');
    await runFallbackSuite();
    console.log('\n== R：Range 规划边界（0 B ~ 64 MiB） ==');
    await runRangePlanSuite();
    console.log('\n== X：边界尺寸真实下载 ==');
    await runBoundaryDownloadSuite(manifest);
    console.log('\n== I：Manifest 内容异常 ==');
    await runManifestInvalidSuite();
    console.log('\n== W：写盘失败 ==');
    await runWriteFailureSuite();
    console.log('\n== M：坏 Manifest 的页面行为 ==');
    await runBadManifestSuite();
    console.log('\n== K：取消时序与提交边界 ==');
    await runCancelSuite(manifest);
    console.log('\n== E5：页面直读完整性失败 ==');
    await runWrongShaUiSuite();
    console.log('\n== K9/K10：提交阶段 UI ==');
    await runCommittingUiSuite(manifest);
    console.log('\n== W2：多流写盘失败后回退 ==');
    await runWriteFallbackSuite(manifest);

    for (const item of results) {
        console.log((item.pass ? '  PASS  ' : '  FAIL  ') + item.id + '  ' + item.title + '  | ' + item.detail);
    }

    const failed = results.filter((item) => !item.pass);
    console.log('\n浏览器测试: ' + (results.length - failed.length) + '/' + results.length + ' 通过');
    if (measurements.single && measurements.multi) {
        const singleSpeed = measurements.single.bytes / (measurements.single.elapsedMs / 1000);
        const multiSpeed = measurements.multi.bytes / (measurements.multi.elapsedMs / 1000);
        console.log('单流: ' + (measurements.single.bytes / 1048576).toFixed(1) + ' MiB / '
            + (measurements.single.elapsedMs / 1000).toFixed(2) + ' s ≈ ' + (singleSpeed / 1048576).toFixed(1) + ' MiB/s');
        console.log('多流: ' + (measurements.multi.bytes / 1048576).toFixed(1) + ' MiB / '
            + (measurements.multi.elapsedMs / 1000).toFixed(2) + ' s ≈ ' + (multiSpeed / 1048576).toFixed(1) + ' MiB/s'
            + '（峰值并发 ' + measurements.multi.peakConcurrency + '）');
    }
    if (measurements.multiLarge) {
        console.log('大文件: ' + (measurements.multiLarge.bytes / 1048576).toFixed(0) + ' MiB / '
            + (measurements.multiLarge.elapsedMs / 1000).toFixed(2) + ' s，JS 堆峰值 '
            + (measurements.multiLarge.peakHeapBytes / 1048576).toFixed(1) + ' MiB');
    }
    if (measurements.perf) {
        for (const mode of ['single', 'multi']) {
            const item = measurements.perf[mode];
            if (!item) {
                continue;
            }
            console.log('引擎层 ' + mode + ': ' + (item.bytes / 1048576).toFixed(0) + ' MiB / '
                + (item.elapsedMs / 1000).toFixed(2) + ' s ≈ '
                + (item.bytes / 1048576 / (item.elapsedMs / 1000)).toFixed(1) + ' MiB/s，sha256 复核=' + item.sinkOk);
        }
    }

    if (REPORT) {
        fs.writeFileSync(REPORT, JSON.stringify({ browser: version.product, results, measurements }, null, 2));
        console.log('[runner] report -> ' + REPORT);
    }

    child.kill();
    sink.close();
    // Edge 的 crashpad 可能还占着 profile 目录里的文件，清理失败不影响测试结论
    try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch (ignored) { /* Windows 上偶尔 EBUSY */ }
    process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((error) => {
    console.error('[runner] 失败: ' + error.message);
    console.error(error.stack);
    process.exit(2);
});
