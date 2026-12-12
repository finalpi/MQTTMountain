import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import type { HistoryIndexProgress, HistoryIndexRequest, HistoryIndexResult } from '../../shared/types';
import { isCompressedBucketBlob, iterateBucketEntries, packBucketBlob, unpackBucketBlob } from './history-bucket-codec';
import { collectDayFiles as collectHistoryFiles, dayEndTsFromKey, normalizeSearchText } from './history-query-common';
import { ensureHistoryIndexSchema, getHistoryFtsLayout, getIndexMeta, rebuildHistoryTopicStats, setIndexMeta } from './history-index-schema';

const port = parentPort;

interface IndexWorkerData {
    req: HistoryIndexRequest;
    logRoot: string;
    closedBefore?: number;
}

const { req, logRoot, closedBefore } = workerData as IndexWorkerData;

function collectDayFiles(): { path: string; san: string; dk: string }[] {
    // 在线任务避免改动活动分片。离线维护直接启动 Worker 时可包含所有文件。
    return collectHistoryFiles(logRoot, { connectionId: req.connectionId, order: 'asc' })
        .filter((file) => closedBefore == null || dayEndTsFromKey(file.dk) < closedBefore);
}

function sendProgress(progress: HistoryIndexProgress): void {
    port?.postMessage({ type: 'progress', progress });
}

function calcPercent(processedFiles: number, totalFiles: number): number {
    if (totalFiles <= 0) return 100;
    return Math.max(0, Math.min(99, Math.round((processedFiles / totalFiles) * 100)));
}

function buildFileIndex(file: { path: string; san: string }, progress: HistoryIndexProgress): { buckets: number; messages: number; fts5Enabled: boolean } {
    const db = new Database(file.path, { fileMustExist: true });
    let processedBuckets = 0;
    let processedMessages = 0;
    let fts5Enabled = false;
    try {
        db.pragma('busy_timeout = 5000');
        db.pragma('journal_mode = WAL');
        db.pragma('synchronous = NORMAL');
        db.pragma('temp_store = MEMORY');
        const ftsTokenizer = db.transaction(() => {
            const tokenizer = ensureHistoryIndexSchema(db, { rebuild: true });
            setIndexMeta(db, 'index_complete', '0');
            setIndexMeta(db, 'fts_index_complete', '0');
            return tokenizer;
        })();
        fts5Enabled = ftsTokenizer !== 'none';
        const ftsLayout = getHistoryFtsLayout(db);
        let compressedBuckets = 0;
        let rawBucketBytes = 0;
        let storedBucketBytes = 0;

        for (let attempt = 0; attempt < 2; attempt++) {
            processedBuckets = 0;
            processedMessages = 0;
            setIndexMeta(db, 'index_complete', '0');
            setIndexMeta(db, 'index_dirty_at', '0');
            db.exec(fts5Enabled
                ? "DELETE FROM history_messages; INSERT INTO history_messages_fts(history_messages_fts) VALUES('delete-all'); DELETE FROM history_fts_pending;"
                : 'DELETE FROM history_messages; DELETE FROM history_fts_pending;');

            const totalRow = db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(count), 0) AS messages FROM buckets').get() as { count: number; messages: number };
            const totalBuckets = totalRow.count;
            const insertStmt = db.prepare(
                `INSERT INTO history_messages (bucket_ts, topic, msg_index, time_ms, payload_offset, payload_len, entry_offset, entry_len)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            );
            const insertFtsStmt = fts5Enabled
                ? ftsLayout === 'contentless'
                    ? db.prepare('INSERT INTO history_messages_fts (rowid, search_text) VALUES (?, ?)')
                    : db.prepare(
                        `INSERT INTO history_messages_fts (search_text, bucket_ts, topic, msg_index, time_ms)
                         VALUES (?, ?, ?, ?, ?)`
                    )
                : null;
            const selectStmt = db.prepare(
                `SELECT bucket_ts, topic, blob FROM buckets
                 WHERE bucket_ts > ? OR (bucket_ts = ? AND topic > ?)
                 ORDER BY bucket_ts ASC, topic ASC
                 LIMIT ?`
            );
            const updateBucketStmt = db.prepare('UPDATE buckets SET blob = ?, bytes = ? WHERE bucket_ts = ? AND topic = ? AND blob = ?');
            const writeRows = db.transaction((rows: { bucket_ts: number; topic: string; blob: Buffer }[]) => {
                for (const row of rows) {
                    const entries = iterateBucketEntries(row.blob, row.bucket_ts);
                    if (!isCompressedBucketBlob(row.blob)) {
                        const raw = unpackBucketBlob(row.blob);
                        const packed = packBucketBlob(raw);
                        rawBucketBytes += raw.length;
                        storedBucketBytes += packed.length;
                        if (isCompressedBucketBlob(packed)) {
                            // 延迟到达的消息可能刚刚追加到旧桶，禁止用读取时的旧快照覆盖。
                            const updated = updateBucketStmt.run(packed, packed.length, row.bucket_ts, row.topic, row.blob);
                            if (!updated.changes) throw new Error('重建期间原始桶发生变化，请重试');
                            compressedBuckets++;
                        }
                    }
                    for (const entry of entries) {
                        const searchText = normalizeSearchText(row.topic, entry.payload);
                        const inserted = insertStmt.run(row.bucket_ts, row.topic, entry.msgIndex, entry.time, entry.payloadOffset, entry.payloadLen, entry.entryOffset, entry.entryLen);
                        if (ftsLayout === 'contentless') insertFtsStmt?.run(Number(inserted.lastInsertRowid), searchText);
                        else insertFtsStmt?.run(searchText, row.bucket_ts, row.topic, entry.msgIndex, entry.time);
                    }
                    processedBuckets++;
                    processedMessages += entries.length;
                }
            });
            let lastReport = 0;
            let lastBucketTs = -8640000000;
            let lastTopic = '';
            while (processedBuckets < totalBuckets) {
                const rows = selectStmt.all(lastBucketTs, lastBucketTs, lastTopic, 256) as { bucket_ts: number; topic: string; blob: Buffer }[];
                if (rows.length === 0) break;
                writeRows(rows);
                const tail = rows[rows.length - 1];
                lastBucketTs = tail.bucket_ts;
                lastTopic = tail.topic;
                const now = Date.now();
                if (now - lastReport > 300) {
                    lastReport = now;
                    sendProgress({
                        ...progress,
                        filePath: file.path,
                        processedBuckets: progress.processedBuckets + processedBuckets,
                        processedMessages: progress.processedMessages + processedMessages,
                        totalBuckets,
                        percent: calcPercent(progress.processedFiles, progress.totalFiles),
                        fts5Enabled,
                        message: `正在建立索引：${path.basename(file.path)}`
                    });
                }
            }
            setIndexMeta(db, 'indexed_bucket_count', processedBuckets);
            setIndexMeta(db, 'indexed_message_count', processedMessages);
            const maxId = ftsLayout === 'contentless'
                ? Number((db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM history_messages').get() as { id: number }).id)
                : 0;
            setIndexMeta(db, 'fts_indexed_id', maxId);
            setIndexMeta(db, 'fts_index_complete', '1');
            setIndexMeta(db, 'last_indexed_at', Date.now());
            setIndexMeta(db, 'bucket_compression', 'deflate-raw-level-1');
            setIndexMeta(db, 'compressed_bucket_count', compressedBuckets);
            setIndexMeta(db, 'compression_raw_bytes', rawBucketBytes);
            setIndexMeta(db, 'compression_stored_bytes', storedBucketBytes);
            const completed = db.transaction(() => {
                if (getIndexMeta(db, 'index_dirty_at') !== '0') return false;
                rebuildHistoryTopicStats(db);
                setIndexMeta(db, 'index_complete', '1');
                return true;
            }).immediate();
            if (completed) return { buckets: processedBuckets, messages: processedMessages, fts5Enabled };
        }

        throw new Error('分片仍在写入，索引保持未完成状态');
    } finally {
        db.close();
    }
}

function buildIndex(): HistoryIndexResult {
    const files = collectDayFiles();
    const result: HistoryIndexResult = {
        totalFiles: files.length,
        indexedFiles: 0,
        incompleteFiles: 0,
        totalMessages: 0,
        fts5Enabled: false,
        processedFiles: 0,
        processedBuckets: 0,
        processedMessages: 0
    };
    sendProgress({
        stage: 'checking',
        connectionId: req.connectionId ?? undefined,
        processedFiles: 0,
        totalFiles: files.length,
        processedBuckets: 0,
        processedMessages: 0,
        percent: 0,
        message: '正在统计历史日志文件...'
    });

    for (const file of files) {
        try {
            const built = buildFileIndex(file, {
                stage: 'indexing',
                connectionId: req.connectionId ?? undefined,
                processedFiles: result.processedFiles,
                totalFiles: files.length,
                processedBuckets: result.processedBuckets,
                processedMessages: result.processedMessages
            });
            result.processedFiles++;
            result.indexedFiles++;
            result.processedBuckets += built.buckets;
            result.processedMessages += built.messages;
            result.totalMessages += built.messages;
            result.fts5Enabled = result.fts5Enabled || built.fts5Enabled;
            sendProgress({
                stage: 'indexing',
                connectionId: req.connectionId ?? undefined,
                filePath: file.path,
                processedFiles: result.processedFiles,
                totalFiles: files.length,
                processedBuckets: result.processedBuckets,
                processedMessages: result.processedMessages,
                percent: calcPercent(result.processedFiles, files.length),
                fts5Enabled: result.fts5Enabled,
                message: `已完成 ${result.processedFiles}/${files.length} 个历史文件`
            });
        } catch (error) {
            result.processedFiles++;
            result.incompleteFiles++;
            sendProgress({
                stage: 'error',
                connectionId: req.connectionId ?? undefined,
                filePath: file.path,
                processedFiles: result.processedFiles,
                totalFiles: files.length,
                processedBuckets: result.processedBuckets,
                processedMessages: result.processedMessages,
                percent: calcPercent(result.processedFiles, files.length),
                message: (error as Error).message || '索引建立失败'
            });
        }
    }
    sendProgress({
        stage: 'done',
        connectionId: req.connectionId ?? undefined,
        processedFiles: result.processedFiles,
        totalFiles: files.length,
        processedBuckets: result.processedBuckets,
        processedMessages: result.processedMessages,
        percent: 100,
        fts5Enabled: result.fts5Enabled,
        message: `索引完成：${result.processedMessages.toLocaleString()} 条消息`
    });
    return result;
}

try {
    port?.postMessage({ type: 'done', result: buildIndex() });
} catch (error) {
    sendProgress({
        stage: 'error',
        connectionId: req.connectionId ?? undefined,
        processedFiles: 0,
        totalFiles: 0,
        processedBuckets: 0,
        processedMessages: 0,
        percent: 100,
        message: (error as Error).message || '索引建立失败'
    });
    port?.postMessage({ type: 'error', error: (error as Error).message || '索引建立失败' });
}
