// PoolNode vNext Preview — 页面逻辑
// 只负责：读 manifest、拿保存位置、把引擎事件画到界面上。

import { runDownload } from './engine.js';

const SUPPORTS_FSA = typeof window.showSaveFilePicker === 'function';
const IS_SECURE = window.isSecureContext;

const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) {
        node.className = className;
    }
    if (text !== undefined) {
        node.textContent = text;
    }
    return node;
};

function formatBytes(bytes) {
    if (bytes < 1024) {
        return bytes + ' B';
    }
    const units = ['KiB', 'MiB', 'GiB', 'TiB'];
    let value = bytes / 1024;
    let index = 0;
    while (value >= 1024 && index < units.length - 1) {
        value /= 1024;
        index += 1;
    }
    return value.toFixed(value >= 100 ? 0 : 1) + ' ' + units[index];
}

function formatSpeed(bytesPerSecond) {
    if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) {
        return '—';
    }
    return formatBytes(bytesPerSecond) + '/s';
}

function formatDuration(ms) {
    if (ms < 1000) {
        return Math.round(ms) + ' ms';
    }
    return (ms / 1000).toFixed(1) + ' s';
}

function setNotice(text, kind) {
    const node = document.getElementById('env-notice');
    node.textContent = text;
    node.dataset.kind = kind;
    node.hidden = !text;
}

function createRow(fileConfig) {
    const row = el('article', 'file');
    row.dataset.fileId = fileConfig.id;
    const head = el('div', 'file-head');
    head.append(el('h2', 'file-name', fileConfig.name));
    head.append(el('p', 'file-meta',
        formatBytes(fileConfig.size) + ' · ' + fileConfig.size.toLocaleString('en-US') + ' 字节 · SHA-256 ' + fileConfig.sha256.slice(0, 16) + '…'));
    row.append(head);

    const actions = el('div', 'actions');
    const singleButton = el('button', 'btn', '单流下载');
    const multiButton = el('button', 'btn btn-primary', '多流下载');
    singleButton.type = 'button';
    multiButton.type = 'button';
    singleButton.dataset.mode = 'single';
    multiButton.dataset.mode = 'multi';
    actions.append(singleButton, multiButton);
    row.append(actions);

    const panel = el('div', 'panel');
    panel.hidden = true;
    const bar = el('div', 'bar');
    const barFill = el('div', 'bar-fill');
    bar.append(barFill);
    const stats = el('dl', 'stats');
    const fields = {};
    for (const [key, label] of [['mode', '模式'], ['percent', '进度'], ['bytes', '已下载'], ['speed', '速度'], ['state', '状态']]) {
        const group = el('div', 'stat');
        group.append(el('dt', null, label));
        const value = el('dd', null, '—');
        fields[key] = value;
        group.append(value);
        stats.append(group);
    }
    panel.append(bar, stats);
    row.append(panel);

    const message = el('p', 'message');
    message.setAttribute('role', 'status');
    row.append(message);

    if (!SUPPORTS_FSA) {
        singleButton.remove();
        const link = el('a', 'btn btn-primary', '原生下载');
        link.href = fileConfig.url;
        link.download = fileConfig.name;
        actions.insertBefore(link, multiButton);
        multiButton.disabled = true;
        multiButton.title = '当前浏览器不支持 File System Access API，无法分片写入本地文件';
    }

    let controller = null;
    let lastSample = { time: 0, bytes: 0 };
    let lastPaint = 0;

    const paint = (bytes, total, force) => {
        const now = performance.now();
        if (!force && now - lastPaint < 100) {
            return;
        }
        lastPaint = now;
        const span = now - lastSample.time;
        if (span >= 250) {
            const speed = (bytes - lastSample.bytes) / (span / 1000);
            fields.speed.textContent = formatSpeed(speed);
            lastSample = { time: now, bytes };
        }
        const percent = total > 0 ? Math.min(100, (bytes / total) * 100) : 0;
        barFill.style.width = percent.toFixed(1) + '%';
        fields.percent.textContent = percent.toFixed(1) + '%';
        fields.bytes.textContent = formatBytes(bytes) + ' / ' + formatBytes(total);
    };

    // 提交阶段没有取消按钮：close() 一旦开始就无法回退，UI 不能承诺可取消
    const setCommitting = () => {
        singleButton.disabled = true;
        multiButton.disabled = true;
        multiButton.textContent = '提交中';
        multiButton.classList.remove('btn-danger');
    };

    const setBusy = (busy) => {
        singleButton.disabled = busy;
        multiButton.disabled = busy || !SUPPORTS_FSA;
        if (busy) {
            multiButton.textContent = '取消';
            multiButton.disabled = false;
            multiButton.classList.add('btn-danger');
        } else {
            multiButton.textContent = '多流下载';
            multiButton.classList.remove('btn-danger');
        }
    };

    async function start(mode) {
        if (!SUPPORTS_FSA) {
            return;
        }
        let handle;
        try {
            handle = await window.showSaveFilePicker({ suggestedName: fileConfig.name });
        } catch (error) {
            if (error.name === 'AbortError') {
                message.dataset.kind = 'muted';
                message.textContent = '已取消保存，未开始任何下载。';
                return;
            }
            message.dataset.kind = 'error';
            message.textContent = '无法获取保存位置：' + error.message;
            return;
        }

        controller = new AbortController();
        setBusy(true);
        panel.hidden = false;
        message.textContent = '';
        message.dataset.kind = '';
        fields.mode.textContent = mode === 'multi' ? '多流' : '单流';
        fields.state.textContent = '准备中';
        lastSample = { time: performance.now(), bytes: 0 };
        paint(0, fileConfig.size, true);

        try {
            const result = await runDownload({
                url: fileConfig.url,
                fileHandle: handle,
                size: fileConfig.size,
                sha256: fileConfig.sha256,
                mode,
                signal: controller.signal,
                onEvent: (event) => {
                    if (event.type === 'progress') {
                        if (event.reset) {
                            lastSample = { time: performance.now(), bytes: 0 };
                            fields.mode.textContent = '单流（回退）';
                        }
                        fields.state.textContent = event.reset ? '已回退单流，重新下载' : '下载中';
                        paint(event.bytes, event.total);
                    } else if (event.type === 'fallback') {
                        fields.mode.textContent = '单流（回退）';
                        fields.state.textContent = '多流失败，回退单流';
                        message.dataset.kind = 'warn';
                        message.textContent = '多流下载失败：' + event.reason.message + '，已自动回退单流。';
                    } else if (event.type === 'committing') {
                        // 数据与 SHA-256 都已通过，进入不可取消的提交阶段
                        fields.state.textContent = '正在提交文件';
                        message.dataset.kind = 'muted';
                        message.textContent = '数据与 SHA-256 校验通过，正在提交文件（此阶段不可取消）。';
                        setCommitting();
                    }
                },
            });

            paint(result.bytes, fileConfig.size, true);
            fields.state.textContent = '已完成';
            message.dataset.kind = 'ok';
            message.textContent = '下载成功，SHA-256 校验通过（' + result.elapsedMs.toFixed(0) + ' ms，' +
                (result.fallback ? '回退单流' : result.mode === 'multi' ? '多流' : '单流') + '）。';
        } catch (error) {
            barFill.style.width = '0%';
            fields.state.textContent = '失败';
            message.dataset.kind = 'error';
            if (error.code === 'aborted') {
                message.textContent = '已取消，未提交文件。';
            } else if (error.code === 'hash-mismatch' || error.code === 'size-mismatch') {
                message.textContent = '完整性校验失败：' + error.message + '。文件未提交，请重试。';
            } else {
                message.textContent = '下载失败：' + error.message + '。可重试。';
            }
        } finally {
            setBusy(false);
            controller = null;
        }
    }

    singleButton.addEventListener('click', () => start('single'));
    multiButton.addEventListener('click', () => {
        if (controller) {
            controller.abort();
            return;
        }
        start('multi');
    });

    return row;
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/i;

// Manifest 是外部数据，坏掉的条目不能让整页崩掉，也不能拿坏参数去发请求。
function normalizeEntry(entry) {
    if (!entry || typeof entry !== 'object') {
        return { error: '不是对象' };
    }
    const name = entry.name;
    if (typeof name !== 'string' || name.length === 0) {
        return { error: '缺少文件名' };
    }
    if (typeof entry.url !== 'string' || !entry.url.startsWith('/')) {
        return { name, error: 'url 必须是站内绝对路径' };
    }
    if (!Number.isInteger(entry.size) || entry.size < 0) {
        return { name, error: 'size 不是非负整数' };
    }
    if (typeof entry.sha256 !== 'string' || !SHA256_PATTERN.test(entry.sha256)) {
        return { name, error: 'sha256 不是 64 位十六进制' };
    }
    return {
        file: {
            id: typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : name,
            name,
            url: entry.url,
            size: entry.size,
            sha256: entry.sha256.toLowerCase(),
        },
    };
}

async function init() {
    if (!IS_SECURE) {
        setNotice('当前页面不是安全上下文（HTTPS 或 localhost）。浏览器会拒绝 File System Access API，下载将退回原生模式，无法做浏览器端 SHA-256 校验。', 'warn');
    } else if (!SUPPORTS_FSA) {
        setNotice('原生下载模式：未进行浏览器端 SHA-256 校验。当前浏览器不支持 File System Access API，多流下载不可用。', 'warn');
    }

    const list = document.getElementById('files');
    const summary = document.getElementById('summary');

    let manifest;
    try {
        const response = await fetch('manifest.json', { cache: 'no-store' });
        if (!response.ok) {
            throw new Error('HTTP ' + response.status);
        }
        manifest = await response.json();
    } catch (error) {
        summary.textContent = '';
        list.append(el('p', 'empty', '读取 manifest.json 失败：' + error.message));
        return;
    }

    const entries = Array.isArray(manifest.files) ? manifest.files : [];
    const files = [];
    const invalid = [];
    for (const entry of entries) {
        const normalized = normalizeEntry(entry);
        if (normalized.file) {
            files.push(normalized.file);
        } else {
            invalid.push((normalized.name || '（无名称条目）') + '：' + normalized.error);
        }
    }

    if (invalid.length > 0) {
        const warning = el('p', 'notice', 'Manifest 有 ' + invalid.length + ' 个条目无效，已跳过：' + invalid.join('；'));
        warning.dataset.kind = 'warn';
        list.before(warning);
    }

    summary.textContent = files.length === 0
        ? '当前没有可下载的文件。'
        : '共 ' + files.length + ' 个文件，合计 ' + formatBytes(files.reduce((sum, item) => sum + item.size, 0)) + '。';

    if (files.length === 0) {
        list.append(el('p', 'empty', '把文件放进 preview/data，然后运行 scripts/build-manifest.py 生成清单。'));
        return;
    }

    for (const file of files) {
        list.append(createRow(file));
    }
}

init();
