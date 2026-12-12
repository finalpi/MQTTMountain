import assert from 'node:assert/strict';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { historyCursor } from '../bin/history-cursor.js';

function createFixture(version) {
  const db = new Database(':memory:');
  db.exec("CREATE TABLE buckets(bucket_ts INTEGER, topic TEXT, blob BLOB, PRIMARY KEY(bucket_ts,topic));"
    + "CREATE TABLE history_messages(id INTEGER PRIMARY KEY, bucket_ts INTEGER, time_ms INTEGER, topic TEXT, msg_index INTEGER, payload_offset INTEGER, payload_len INTEGER"
    + (version === '5' ? ", search_text TEXT" : "") + ");"
    + "CREATE INDEX idx_history_messages_time_topic_msg ON history_messages(time_ms,topic,msg_index);"
    + "CREATE VIRTUAL TABLE history_messages_fts USING fts5(search_text, tokenize='trigram', content=''"
    + (version === '5' ? ", contentless_delete=1" : ", detail=none, columnsize=0") + ");");
  const put = db.prepare('INSERT INTO history_messages(id,bucket_ts,time_ms,topic,msg_index,payload_offset,payload_len) VALUES (?,1,?,?,?,?,?)');
  const fts = db.prepare('INSERT INTO history_messages_fts(rowid, search_text) VALUES (?,?)');
  const head = Buffer.alloc(4);
  const parts = [head];
  let cursor = 4;
  head.writeUInt32LE(1000);
  db.transaction(() => {
    for (let i = 0; i < 1000; i++) {
      const body = Buffer.from(i === 999 ? 'abcdef' : i === 998 ? 'abc bcd cde def' : 'ordinary');
      const header = Buffer.alloc(6);
      header.writeUInt16LE(i);
      header.writeUInt32LE(body.length, 2);
      parts.push(header, body);
      put.run(i + 1, 1000 + i, 'topic-end', i, cursor + 6, body.length);
      fts.run(i + 1, body.toString());
      cursor += 6 + body.length;
    }
    db.prepare('INSERT INTO buckets VALUES(1,?,?)').run('topic-end', deflateRawSync(Buffer.concat(parts)));
  })();
  return db;
}

function query(version, keyword, offset = 0, limit = 1000, complete = true) {
  const stats = {};
  const metadata = { fts5_tokenizer: 'trigram', fts_layout: 'contentless', fts_index_complete: complete ? '1' : '0' };
  const db = createFixture(version);
  let verifications = 0;
  const rows = [];
  const cursor = historyCursor([{ path: 'single', connectionId: 'x', start: 1000, end: 1999 }], {
    open: () => db, version: () => version, meta: (_, key) => metadata[key], normalize: (s) => s,
    unpack: inflateRawSync, order: 'desc', startTime: 1000, endTime: 1999, offset,
    positiveTerms: keyword ? [keyword] : [],
    matches: keyword ? (topic, text) => { verifications++; return (topic + text).includes(keyword); } : undefined
  }, stats);
  for (const row of cursor) {
    rows.push(row.read().toString());
    if (rows.length === limit) break;
  }
  assert.equal(db.open, false);
  return { rows, stats, verifications };
}

for (const version of ['5', '6']) {
  const found = query(version, 'abcdef');
  assert.deepEqual(found.rows, ['abcdef']);
  assert.equal(found.stats.ftsFiles, 1);
  assert.equal(found.stats.bucketReads, 1);
  assert.equal(query(version, 'topic').rows.length, 1000);
  assert.deepEqual(query(version, 'endabcdef').rows, ['abcdef']);
  assert.equal(query(version, 'a', 0, 1).verifications, 1);
  assert.equal(query(version, 'abcdef', 0, 1, false).stats.ftsFiles, 0);
  console.log('✓ v' + version + ' 全文候选复核、主题与跨字段匹配、短词回退及取满停止');
}
const dense = query('6', '');
assert.equal(dense.stats.bucketReads, 1);
assert.equal(dense.rows.length, 1000);
assert.equal(dense.stats.peakCandidateRows, 1);
assert.equal(query('6', '', 1000, 1).stats.bucketReads, 0);
console.log('✓ 同秒 1000 条共读取 1 次桶，纯跳过 1000 条不读桶');
