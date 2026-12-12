import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import type { HistoryMessage, HistoryQueryOptions } from '../../shared/types';
import { unpackBucketBlob } from './history-bucket-codec';
import {
    collectDayFiles, historyFileTimeRangeFromKey, matchesText,
    normalizeConditions, normalizeKeyword, parseKeywordTerms
} from './history-query-common';
import { getHistoryIndexSchemaVersion, getIndexMeta } from './history-index-schema';
import { historyCursor } from '../../packages/mqttmountain-mcp/bin/history-cursor.js';
import { decodePayloadView } from './payload-codec';

interface QueryWorkerData {
    opts: HistoryQueryOptions;
    logRoot: string;
    stream?: boolean;
    requestId?: string;
    chunkSize?: number;
}

interface QueryOutput {
    length: number;
    push(row: HistoryMessage): void;
}

class ArrayQueryOutput implements QueryOutput {
    readonly rows: HistoryMessage[] = [];
    get length(): number { return this.rows.length; }
    push(row: HistoryMessage): void { this.rows.push(row); }
}

class StreamQueryOutput implements QueryOutput {
    private readonly rows: HistoryMessage[] = [];
    length = 0;

    constructor(private readonly requestId: string, private readonly chunkSize: number) {}

    push(row: HistoryMessage): void {
        this.rows.push(row);
        this.length++;
        if (this.rows.length >= this.chunkSize) this.flush();
    }

    flush(): void {
        if (!this.rows.length) return;
        parentPort?.postMessage({ type: 'chunk', requestId: this.requestId, rows: this.rows.splice(0) });
    }
}

const { opts, logRoot, stream, requestId, chunkSize } = workerData as QueryWorkerData;
const queryStartedAt = Date.now();
const stats: Record<string, number> = {};

function sendDiagnostic(label: string, data: Record<string, unknown>): void {
    parentPort?.postMessage({ type: 'diagnostic', label, data });
}

function queryHistory(out: QueryOutput): void {
    const startTime = opts.startTime != null && opts.startTime > 0 ? opts.startTime : -8640000000000000;
    const endTime = opts.endTime != null && opts.endTime > 0 ? opts.endTime : 8640000000000000;
    const limit = Math.min(500_000, Math.max(1, Math.floor(opts.limit ?? 500)));
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    const order = opts.order === 'asc' ? 'asc' : 'desc';
    const conditions = normalizeConditions(opts.conditions);
    const terms = conditions.length ? [] : parseKeywordTerms(opts.keywords?.length ? opts.keywords : (opts.keyword ? [opts.keyword] : []));
    const keywordLogic = opts.keywordLogic === 'or' ? 'or' : 'and';
    const topic = opts.topic?.trim() || null;
    const files = collectDayFiles(logRoot, { connectionId: opts.connectionId, startTime, endTime, order })
        .map((file) => ({ path: file.path, connectionId: file.san, ...historyFileTimeRangeFromKey(file.dk)! }));
    // 短时间范围优先走时间索引，否定条件保留逐条复核，避免全文候选遗漏。
    const positiveTerms = endTime - startTime <= 86_400_000 || conditions.some((item) => item.join === 'not')
        ? [] : conditions.length ? conditions.map((item) => item.term) : terms;
    const cursor = historyCursor(files, {
        open: (filePath) => new Database(filePath, { readonly: true, fileMustExist: true }),
        version: (db) => getIndexMeta(db, 'index_complete') === '1' && db.prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_messages'"
        ).get() ? getHistoryIndexSchemaVersion(db) : null,
        meta: getIndexMeta,
        normalize: normalizeKeyword,
        unpack: unpackBucketBlob,
        startTime, endTime, topic, order, offset, positiveTerms,
        matches: conditions.length || terms.length
            ? (name, text) => matchesText(name, text, conditions, terms, keywordLogic)
            : undefined,
        onFallback: (filePath) => sendDiagnostic('[history-query] raw bucket fallback', { filePath })
    }, stats);
    for (const row of cursor) {
        const bytes = row.read();
        if (!bytes) continue;
        const view = decodePayloadView(bytes);
        out.push({
            connectionId: row.connectionId,
            topic: row.topic,
            time: row.time,
            payload: view.text,
            payloadSize: view.size,
            payloadEncoding: view.encoding,
            ...(view.base64 ? { payloadBase64: view.base64 } : {})
        });
        if (out.length >= limit) break;
    }
}

try {
    if (stream) {
        if (!requestId) throw new Error('缺少流式查询 requestId');
        const streamOut = new StreamQueryOutput(requestId, Math.min(5000, Math.max(100, chunkSize ?? 1000)));
        queryHistory(streamOut);
        streamOut.flush();
        sendDiagnostic('[history-query] completed', {
            elapsedMs: Date.now() - queryStartedAt,
            ...stats,
            resultRows: streamOut.length,
            stream: true
        });
        parentPort?.postMessage({ type: 'done', requestId, total: streamOut.length, truncated: streamOut.length >= Math.min(500_000, Math.max(1, opts.limit ?? 500)) });
    } else {
        const arrayOut = new ArrayQueryOutput();
        queryHistory(arrayOut);
        sendDiagnostic('[history-query] completed', {
            elapsedMs: Date.now() - queryStartedAt,
            ...stats,
            resultRows: arrayOut.rows.length,
            stream: false
        });
        parentPort?.postMessage({ type: 'done', data: arrayOut.rows });
    }
} catch (error) {
    parentPort?.postMessage({ type: 'error', requestId, error: (error as Error).message || '查询失败' });
}
