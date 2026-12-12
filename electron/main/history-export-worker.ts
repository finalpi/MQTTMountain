import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import JSZip from 'jszip';
import { Readable } from 'node:stream';
import type {
    HistoryExportProgress,
    HistoryExportRequest,
    HistoryExportResult,
    HistoryMessage
} from '../../shared/types';
import { historyCursor } from '../../packages/mqttmountain-mcp/bin/history-cursor.js';
import { unpackBucketBlob } from './history-bucket-codec';
import { decodePayloadView } from './payload-codec';
import { getHistoryIndexSchemaVersion, getIndexMeta } from './history-index-schema';
import {
    collectDayFiles as collectHistoryDayFiles, historyFileTimeRangeFromKey,
    matchesText, normalizeConditions, normalizeKeyword
} from './history-query-common';

const port = parentPort;

interface ExportWorkerData {
    req: HistoryExportRequest;
    targetPath: string;
    logRoot: string;
    stagingDir?: string;
}

const { req, targetPath, logRoot, stagingDir: parentStagingDir } = workerData as ExportWorkerData;

const order = req.query.order === 'asc' ? 'asc' : 'desc';
const startTime = req.query.startTime && req.query.startTime > 0 ? req.query.startTime : -8640000000000000;
const endTime = req.query.endTime && req.query.endTime > 0 ? req.query.endTime : 8640000000000000;
const topic = req.query.topic?.trim() || null;
// 每个导出任务独占一个 Worker，错误与正常进度共用本次任务的计数。
let processed = 0;
let written = 0;
let total = 0;

function sendProgress(progress: HistoryExportProgress): void {
    port?.postMessage({ type: 'progress', progress });
}

function sendDone(result: HistoryExportResult): void {
    port?.postMessage({ type: 'done', result });
}

function sendError(error: unknown, processed: number, written: number, total = 0): void {
    sendProgress({
        stage: 'error',
        processed,
        written,
        total,
        percent: 100,
        message: (error as Error).message || '导出失败',
        format: req.format
    });
    port?.postMessage({ type: 'error', error: (error as Error).message || '导出失败' });
}

function collectDayFiles() {
    return collectHistoryDayFiles(logRoot, { connectionId: req.query.connectionId, startTime, endTime, order })
        .map((file) => ({ path: file.path, connectionId: file.san, ...historyFileTimeRangeFromKey(file.dk)! }));
}

type ExportFiles = ReturnType<typeof collectDayFiles>;

function* exportMessages(files: ExportFiles, startedAt: number): Generator<HistoryMessage> {
    const filter = normalizeConditions(req.conditions);
    const conditions = filter.length ? filter : normalizeConditions(req.query.conditions);
    // 与历史查询共用跨连接、跨分片游标。导出需报告实际扫描量，按原始条件逐行复核且不套用页面上限。
    const rows = historyCursor(files, {
        open: (filePath) => new Database(filePath, { readonly: true, fileMustExist: true }),
        version: (db) => getIndexMeta(db, 'index_complete') === '1' && db.prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_messages'"
        ).get() ? getHistoryIndexSchemaVersion(db) : null,
        meta: getIndexMeta,
        normalize: normalizeKeyword,
        unpack: unpackBucketBlob,
        startTime, endTime, topic, order, offset: 0, positiveTerms: []
    });
    for (const row of rows) {
        const bytes = row.read();
        if (!bytes) throw new Error('历史索引指向的消息不存在，请重建索引后重试');
        const view = decodePayloadView(bytes);
        processed++;
        if (!conditions.length || matchesText(row.topic, view.text, conditions, [], 'and')) {
            yield {
                connectionId: row.connectionId, topic: row.topic, time: row.time,
                payload: view.text, payloadEncoding: view.encoding, payloadBase64: view.base64
            };
            written++;
        }
        if (processed % 2000 === 0) {
            emitTick('writing', processed, written, total, startedAt, '正在导出历史消息');
        }
    }
    emitTick('writing', processed, written, total, startedAt, '已扫描导出范围');
}

function estimateTotal(files: { path: string }[]): number {
    const secMin = Math.floor(startTime / 1000);
    const secMax = Math.floor(endTime / 1000);
    let total = 0;

    for (const file of files) {
        const db = new Database(file.path, { readonly: true });
        try {
            let sql = 'SELECT SUM(count) as total FROM buckets WHERE bucket_ts BETWEEN ? AND ?';
            const params: Array<number | string> = [secMin, secMax];
            if (topic) {
                sql += ' AND topic = ?';
                params.push(topic);
            }
            const row = db.prepare(sql).get(...params) as { total?: number | null } | undefined;
            total += row?.total ?? 0;
        } finally {
            db.close();
        }
    }
    return total;
}

function calcPercent(processed: number, total: number, stage: HistoryExportProgress['stage']): number {
    if (stage === 'packaging') return 98;
    if (stage === 'done') return 100;
    if (total <= 0) return 0;
    return Math.max(0, Math.min(97, Math.round((processed / total) * 97)));
}

async function waitForDrain(stream: fs.WriteStream): Promise<void> {
    await new Promise<void>((resolve) => stream.once('drain', resolve));
}

async function finalizeWriteStream(stream: fs.WriteStream): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        stream.end(() => resolve());
        stream.once('error', reject);
    });
}

function sanitizeTopicFilename(topic: string): string {
    let safe = topic.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().replace(/[. ]+$/u, '');
    if (!safe) safe = 'root';
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(safe)) safe = `_${safe}`;
    const hash = crypto.createHash('sha256').update(topic).digest('hex').slice(0, 24);
    return `${Array.from(safe).slice(0, 96).join('')}-${hash}`;
}

function emitTick(stage: HistoryExportProgress['stage'], processed: number, written: number, total: number, startedAt: number, message: string): void {
    const elapsedSec = Math.max(0.001, (Date.now() - startedAt) / 1000);
    sendProgress({
        stage,
        processed,
        written,
        total,
        percent: calcPercent(processed, total, stage),
        rate: processed / elapsedSec,
        format: req.format,
        message
    });
}

async function exportJson(files: ExportFiles, startedAt: number): Promise<HistoryExportResult> {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const stream = fs.createWriteStream(targetPath, { encoding: 'utf8' });
    try {
        stream.write('[', 'utf8');
        for (const item of exportMessages(files, startedAt)) {
            const chunk = `${written ? ',' : ''}${JSON.stringify({
                createAt: item.time,
                Topic: item.topic,
                Payload: item.payload,
                QoS: 0,
                Retain: false,
                ...(item.payloadBase64 ? { PayloadBase64: item.payloadBase64, PayloadEncoding: item.payloadEncoding } : {})
            })}`;
            if (!stream.write(chunk, 'utf8')) await waitForDrain(stream);
        }
        stream.write(']', 'utf8');
        await finalizeWriteStream(stream);
    } finally {
        if (!stream.writableFinished) stream.destroy();
    }
    return { filePath: targetPath, dirPath: path.dirname(targetPath), format: 'json', totalRows: written };
}

async function exportZip(files: ExportFiles, stagingDir: string, startedAt: number): Promise<HistoryExportResult> {
    const tempDataDir = stagingDir;
    fs.mkdirSync(tempDataDir, { recursive: true });

    const topicStreams = new Map<string, fs.WriteStream>();
    const topicFiles = new Map<string, string>();
    const initializedTopics = new Set<string>();
    const MAX_OPEN_TOPIC_STREAMS = 32;
    const getTopicStream = async (topic: string): Promise<fs.WriteStream> => {
        let stream = topicStreams.get(topic);
        if (stream) {
            topicStreams.delete(topic);
            topicStreams.set(topic, stream);
            return stream;
        }
        if (topicStreams.size >= MAX_OPEN_TOPIC_STREAMS) {
            const oldest = topicStreams.entries().next().value as [string, fs.WriteStream] | undefined;
            if (oldest) {
                topicStreams.delete(oldest[0]);
                await finalizeWriteStream(oldest[1]);
            }
        }
        const candidate = sanitizeTopicFilename(topic);
        const topicPath = path.join(tempDataDir, `${candidate}.jsonl`);
        stream = fs.createWriteStream(topicPath, {
            encoding: 'utf8',
            flags: initializedTopics.has(topic) ? 'a' : 'w'
        });
        initializedTopics.add(topic);
        topicStreams.set(topic, stream);
        topicFiles.set(candidate, topicPath);
        return stream;
    };

    try {
        for (const item of exportMessages(files, startedAt)) {
            const stream = await getTopicStream(item.topic);
            const line = JSON.stringify({
                time: item.time,
                topic: item.topic,
                payload: item.payload,
                ...(item.payloadBase64 ? { payloadBase64: item.payloadBase64, payloadEncoding: item.payloadEncoding } : {})
            }) + '\n';
            if (!stream.write(line, 'utf8')) await waitForDrain(stream);
        }
    } finally {
        const openStreams = [...topicStreams.values()];
        topicStreams.clear();
        for (const stream of openStreams) {
            try { await finalizeWriteStream(stream); } catch { stream.destroy(); }
        }
    }

    emitTick('packaging', processed, written, total, startedAt, '正在打包 ZIP...');

    // JSZip 会预先登记所有主题，用生成器按压缩顺序打开文件，避免同时耗尽文件句柄。
    async function* readPart(filePath: string) {
        yield* fs.createReadStream(filePath);
    }
    const zip = new JSZip();
    for (const [name, filePath] of topicFiles) {
        zip.file(`${name}.jsonl`, Readable.from(readPart(filePath)));
    }
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    await new Promise<void>((resolve, reject) => {
        const out = fs.createWriteStream(targetPath);
        out.once('finish', resolve);
        out.once('error', reject);
        zip.generateNodeStream({ type: 'nodebuffer', streamFiles: true, compression: 'DEFLATE', compressionOptions: { level: 4 } })
            .once('error', reject)
            .pipe(out);
    });

    return {
        filePath: targetPath,
        dirPath: path.dirname(targetPath),
        format: 'zip',
        totalRows: written
    };
}

async function main(): Promise<void> {
    const startedAt = Date.now();
    const targetDir = path.dirname(targetPath);
    let ownedStagingDir: string | undefined;

    try {
        sendProgress({
            stage: 'preparing',
            processed,
            written,
            percent: 0,
            total: 0,
            format: req.format,
            message: '正在统计导出范围...'
        });

        const files = collectDayFiles();
        total = estimateTotal(files);
        sendProgress({
            stage: 'preparing',
            processed,
            written,
            total,
            percent: total > 0 ? 1 : 0,
            format: req.format,
            message: total > 0 ? `待扫描 ${total.toLocaleString()} 条候选消息` : '未找到可导出的候选消息'
        });

        let result: HistoryExportResult;
        if (req.format === 'zip') {
            fs.mkdirSync(targetDir, { recursive: true });
            // 独立运行时也只清理本次创建的目录，父进程分配的目录由父进程清理。
            if (!parentStagingDir) ownedStagingDir = fs.mkdtempSync(path.join(targetDir, '.mqtt-export-'));
            result = await exportZip(files, parentStagingDir ?? ownedStagingDir!, startedAt);
        } else {
            result = await exportJson(files, startedAt);
        }

        sendDone(result);
    } catch (error) {
        sendError(error, processed, written, total);
    } finally {
        if (ownedStagingDir) fs.rmSync(ownedStagingDir, { recursive: true, force: true, maxRetries: 3 });
    }
}

void main();
