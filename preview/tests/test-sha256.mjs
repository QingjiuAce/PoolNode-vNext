// js-sha256 增量实现的独立校验：已知向量、空文件、不同分块大小、与 Node crypto 比对。
// 用法：node tests/test-sha256.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const lib = require(path.join(here, '..', 'site', 'vendor', 'sha256.min.js'));
const sha256 = lib.sha256 || lib;

const results = [];
const record = (name, pass, detail) => {
    results.push({ name, pass, detail });
    console.log((pass ? '  PASS  ' : '  FAIL  ') + name + '  | ' + detail);
};

const nodeHex = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

// 1. 已知测试向量
const vectors = [
    ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    ['The quick brown fox jumps over the lazy dog', 'd7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592'],
    ['a'.repeat(1000), nodeHex(Buffer.from('a'.repeat(1000)))],
];
for (const [text, expected] of vectors) {
    const actual = sha256(Buffer.from(text, 'utf8'));
    record('向量 SHA-256("' + text.slice(0, 24) + (text.length > 24 ? '…' : '') + '")',
        actual === expected, actual.slice(0, 32) + '…');
}

// 2. 空文件用增量接口（不调用 update）
{
    const hasher = sha256.create();
    record('增量接口空文件', hasher.hex() === vectors[0][1], hasher.hex().slice(0, 32) + '…');
}

// 3. 不同分块大小结果一致，且等于 Node crypto
const payload = crypto.randomBytes(1024 * 1024 + 17);
const expected = nodeHex(payload);
for (const chunkSize of [1, 7, 63, 64, 65, 1024, 65536, 1024 * 1024, payload.length]) {
    const hasher = sha256.create();
    for (let offset = 0; offset < payload.length; offset += chunkSize) {
        hasher.update(payload.subarray(offset, Math.min(offset + chunkSize, payload.length)));
    }
    record('分块 ' + chunkSize + ' B', hasher.hex() === expected, hasher.hex().slice(0, 32) + '…');
}

// 4. 一次性接口与增量接口一致
{
    const hasher = sha256.create();
    hasher.update(payload);
    record('一次性 vs Node crypto', hasher.hex() === expected && sha256(payload) === expected,
        hasher.hex().slice(0, 32) + '…');
}

const failed = results.filter((item) => !item.pass);
console.log('\nSHA-256 校验: ' + (results.length - failed.length) + '/' + results.length + ' 通过');
process.exit(failed.length === 0 ? 0 : 1);
