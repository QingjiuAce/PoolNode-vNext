// PoolNode vNext Preview — 浏览器端下载引擎
//
// 只做四件事：
//   1. 单流：一个 GET，边收边写，边算 SHA-256
//   2. 多流：分批 Range（默认 4 并发 × 4 MiB），按偏移顺序写入并累加哈希
//   3. 回退：多流任何异常 → 中止写入流 → 换新写入流 → 从头单流
//   4. 校验：真实字节数 + SHA-256 都与 Manifest 一致才 close() 提交
//
// 依赖：全局 sha256（vendor/sha256.min.js，js-sha256 MIT），提供增量 create().update().hex()

export const CHUNK_SIZE = 4 * 1024 * 1024;
export const MAX_CONCURRENT_RANGES = 4;

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export class DownloadError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'DownloadError';
        this.code = code;
    }
}

// Manifest 里的字段直接决定请求参数，进来先挡一次，避免用 NaN / 负数 / 残缺哈希去发请求。
export function validateRequest({ url, size, sha256 }) {
    if (typeof url !== 'string' || url.length === 0) {
        throw new DownloadError('manifest-invalid', 'Manifest 缺少文件地址');
    }
    if (!Number.isInteger(size) || size < 0) {
        throw new DownloadError('manifest-invalid', 'Manifest 的文件大小不是非负整数：' + String(size));
    }
    if (typeof sha256 !== 'string' || !SHA256_PATTERN.test(sha256.toLowerCase())) {
        throw new DownloadError('manifest-invalid', 'Manifest 的 SHA-256 不是 64 位十六进制');
    }
}

function createHasher() {
    const lib = globalThis.sha256;
    if (!lib || typeof lib.create !== 'function') {
        throw new DownloadError('sha256-unavailable', '未加载 SHA-256 库，无法校验');
    }
    return lib.create();
}

export function parseContentRange(header) {
    const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec((header || '').trim());
    if (!match) {
        return null;
    }
    return {
        start: Number(match[1]),
        end: Number(match[2]),
        total: match[3] === '*' ? null : Number(match[3]),
    };
}

export function planRanges(size, chunkSize = CHUNK_SIZE) {
    // chunkSize 为 0 会让下面的循环原地打转，先挡掉
    if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
        throw new DownloadError('invalid-chunk-size', '分段大小必须是正整数：' + String(chunkSize));
    }
    const ranges = [];
    for (let start = 0; start < size; start += chunkSize) {
        ranges.push({ start, end: Math.min(start + chunkSize, size) - 1 });
    }
    return ranges;
}

// 提前失败时把响应体丢掉，别让连接一直挂着等垃圾回收
async function discard(response) {
    try {
        await response.body?.cancel();
    } catch (ignored) { /* 连接已经断了 */ }
}

// 取消只在“下载 + 校验”阶段生效；提交阶段（close 已开始）不在这里检查。
function assertNotAborted(signal) {
    if (signal && signal.aborted) {
        throw new DownloadError('aborted', '下载已取消');
    }
}

function abortError(signal, code, cause) {
    if (signal && signal.aborted) {
        return new DownloadError('aborted', '下载已取消');
    }
    const detail = cause && cause.message ? '：' + cause.message : '';
    const messages = {
        'range-network': 'Range 请求失败',
        'range-incomplete': 'Range 响应中途断开',
        'single-network': '文件请求失败',
        'single-incomplete': '文件响应中途断开',
    };
    return new DownloadError(code, (messages[code] || '请求已中止') + detail);
}

async function fetchRange(url, range, totalSize, controller, outerSignal) {
    const expectedLength = range.end - range.start + 1;
    let response;
    try {
        response = await fetch(url, {
            headers: { 'Range': 'bytes=' + range.start + '-' + range.end },
            signal: controller.signal,
            cache: 'no-store',
        });
    } catch (error) {
        throw abortError(outerSignal, 'range-network', error);
    }

    if (response.status !== 206) {
        await discard(response);
        throw new DownloadError('range-status', 'Range 请求返回 HTTP ' + response.status);
    }

    const contentRange = parseContentRange(response.headers.get('content-range'));
    if (!contentRange) {
        await discard(response);
        throw new DownloadError('range-header', '响应缺少合法的 Content-Range');
    }
    if (contentRange.start !== range.start || contentRange.end !== range.end) {
        await discard(response);
        throw new DownloadError('range-header',
            'Content-Range ' + contentRange.start + '-' + contentRange.end +
            ' 与请求的 ' + range.start + '-' + range.end + ' 不一致');
    }
    // total 缺失说明服务端没给出完整长度，无法确认是不是同一个文件版本
    if (contentRange.total === null) {
        await discard(response);
        throw new DownloadError('range-header', 'Content-Range 缺少完整文件长度');
    }
    if (contentRange.total !== totalSize) {
        await discard(response);
        throw new DownloadError('range-total',
            'Content-Range 总长度 ' + contentRange.total + ' 与 Manifest 的 ' + totalSize + ' 不一致');
    }

    const declaredLength = response.headers.get('content-length');
    if (declaredLength !== null && Number(declaredLength) !== expectedLength) {
        await discard(response);
        throw new DownloadError('range-length',
            'Content-Length ' + declaredLength + ' 与请求片段长度 ' + expectedLength + ' 不一致');
    }

    if (!response.body) {
        throw new DownloadError('range-length', '响应没有可读取的 body');
    }

    const buffer = new Uint8Array(expectedLength);
    const reader = response.body.getReader();
    let offset = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) {
                break;
            }
            if (offset + value.byteLength > expectedLength) {
                await reader.cancel();
                throw new DownloadError('range-length', '片段实际字节数超出请求范围');
            }
            buffer.set(value, offset);
            offset += value.byteLength;
        }
    } catch (error) {
        if (error instanceof DownloadError) {
            throw error;
        }
        throw abortError(outerSignal, 'range-incomplete', error);
    }

    if (offset !== expectedLength) {
        throw new DownloadError('range-length',
            '片段实际收到 ' + offset + ' 字节，预期 ' + expectedLength + ' 字节');
    }

    return buffer;
}

export async function downloadSingle(options) {
    const { url, size, sha256, writable, signal, onProgress } = options;
    validateRequest({ url, size, sha256 });

    let response;
    try {
        response = await fetch(url, { signal, cache: 'no-store' });
    } catch (error) {
        throw abortError(signal, 'single-network', error);
    }

    if (response.status !== 200) {
        await discard(response);
        throw new DownloadError('single-status', '单流请求返回 HTTP ' + response.status);
    }

    const declaredLength = response.headers.get('content-length');
    if (declaredLength !== null && Number(declaredLength) !== size) {
        await discard(response);
        throw new DownloadError('size-mismatch',
            'Content-Length ' + declaredLength + ' 与 Manifest 的 ' + size + ' 不一致');
    }

    if (!response.body) {
        throw new DownloadError('single-network', '响应没有可读取的 body');
    }

    const hasher = createHasher();
    const reader = response.body.getReader();
    let received = 0;

    for (;;) {
        let chunk;
        try {
            const result = await reader.read();
            if (result.done) {
                break;
            }
            chunk = result.value;
        } catch (error) {
            throw abortError(signal, 'single-incomplete', error);
        }

        received += chunk.byteLength;
        if (received > size) {
            await reader.cancel().catch(() => { });
            throw new DownloadError('size-mismatch', '实际数据超过 Manifest 记录的大小，已中止');
        }

        hasher.update(chunk);
        try {
            await writable.write(chunk);
        } catch (error) {
            // 写盘失败要主动断开响应流，否则后台请求会继续收数据
            await reader.cancel().catch(() => { });
            throw new DownloadError('write-failed', '写入本地文件失败：' + error.message);
        }
        // 写盘是异步的：等待期间用户可能已经取消，必须在返回后立刻判定
        assertNotAborted(signal);
        onProgress?.({ bytes: received, total: size });
    }

    if (received !== size) {
        throw new DownloadError('size-mismatch', '实际收到 ' + received + ' 字节，预期 ' + size + ' 字节');
    }

    assertNotAborted(signal);
    const actualHash = hasher.hex();
    if (actualHash !== String(sha256).toLowerCase()) {
        throw new DownloadError('hash-mismatch', 'SHA-256 与 Manifest 不一致');
    }
    assertNotAborted(signal);

    return { bytes: received, sha256: actualHash };
}

export async function downloadMulti(options) {
    const {
        url, size, sha256, writable, signal, onProgress,
        chunkSize = CHUNK_SIZE, maxConcurrent = MAX_CONCURRENT_RANGES,
    } = options;

    validateRequest({ url, size, sha256 });
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
        throw new DownloadError('invalid-concurrency', '并发数必须是正整数：' + String(maxConcurrent));
    }

    const ranges = planRanges(size, chunkSize);
    const hasher = createHasher();
    const controller = new AbortController();
    const onOuterAbort = () => controller.abort();
    if (signal) {
        if (signal.aborted) {
            controller.abort();
        } else {
            signal.addEventListener('abort', onOuterAbort, { once: true });
        }
    }

    let received = 0;
    let failure = null;

    try {
        // 分批并发：同一时刻最多 maxConcurrent 个 Range 请求，
        // 一批全部到齐后按偏移顺序写入，再开下一批。
        for (let index = 0; index < ranges.length; index += maxConcurrent) {
            const batch = ranges.slice(index, index + maxConcurrent);
            const results = await Promise.allSettled(batch.map((range) =>
                fetchRange(url, range, size, controller, signal).catch((error) => {
                    if (!failure) {
                        failure = error;
                    }
                    controller.abort();
                    throw error;
                })));

            const failed = results.find((item) => item.status === 'rejected');
            if (failed) {
                throw failure || failed.reason;
            }

            for (const item of results) {
                const part = item.value;
                hasher.update(part);
                try {
                    await writable.write(part);
                } catch (error) {
                    controller.abort();
                    throw new DownloadError('write-failed', '写入本地文件失败：' + error.message);
                }
                assertNotAborted(signal);
                received += part.byteLength;
                onProgress?.({ bytes: received, total: size });
            }
        }
    } finally {
        signal?.removeEventListener('abort', onOuterAbort);
    }

    if (received !== size) {
        throw new DownloadError('size-mismatch', '多流合计 ' + received + ' 字节，预期 ' + size + ' 字节');
    }

    assertNotAborted(signal);
    const actualHash = hasher.hex();
    if (actualHash !== String(sha256).toLowerCase()) {
        throw new DownloadError('hash-mismatch', 'SHA-256 与 Manifest 不一致');
    }
    assertNotAborted(signal);

    return { bytes: received, sha256: actualHash };
}

// 一次完整下载：拿写入流 → 多流或单流 → 失败回退单流 → 校验通过才提交。
export async function runDownload(options) {
    const {
        url, fileHandle, size, sha256, mode,
        signal, onEvent = () => { },
        chunkSize = CHUNK_SIZE, maxConcurrent = MAX_CONCURRENT_RANGES,
    } = options;

    let writable = null;
    let committed = false;
    let fallback = false;
    let usedMode = mode;
    let result = null;
    const startedAt = performance.now();

    validateRequest({ url, size, sha256 });
    if (signal && signal.aborted) {
        throw new DownloadError('aborted', '下载已取消');
    }

    const progress = (payload) => onEvent({ type: 'progress', mode: usedMode, ...payload });

    try {
        writable = await fileHandle.createWritable();

        if (mode === 'multi') {
            try {
                result = await downloadMulti({
                    url, size, sha256, writable, signal, onProgress: progress, chunkSize, maxConcurrent,
                });
            } catch (error) {
                if (error.code === 'aborted') {
                    throw error;
                }
                // 回退：中止当前写入流 → 同一个文件句柄重新开写入流 → 从头单流
                fallback = true;
                usedMode = 'single';
                onEvent({ type: 'fallback', reason: error });
                try {
                    await writable.abort();
                } catch (ignored) { /* 写入流已经不可用，忽略 */ }
                writable = await fileHandle.createWritable();
                onEvent({ type: 'progress', mode: usedMode, bytes: 0, total: size, reset: true });
                result = await downloadSingle({
                    url, size, sha256, writable, signal, onProgress: progress,
                });
            }
        } else {
            result = await downloadSingle({ url, size, sha256, writable, signal, onProgress: progress });
        }

        // 进入提交阶段：数据与哈希都已通过，再检查一次取消信号。
        // close() 一旦开始就不再接受取消 —— 这里就是“可取消”与“不可取消”的边界。
        assertNotAborted(signal);
        onEvent({ type: 'committing' });
        await writable.close();
        committed = true;
    } finally {
        if (!committed && writable) {
            try {
                await writable.abort();
            } catch (ignored) { /* 已经失败，不再掩盖原始错误 */ }
        }
    }

    return {
        bytes: result.bytes,
        sha256: result.sha256,
        mode: usedMode,
        fallback,
        elapsedMs: performance.now() - startedAt,
    };
}
