import fs from 'node:fs';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { app } = require('electron');
const Database = require('better-sqlite3');
const JSZip = require('jszip');
const workerPath = path.resolve('dist-electron/main/history-export-worker.js');

function shardKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}`;
}

function bucket(payload, offsetMs) {
  const bytes = Buffer.from(payload);
  const value = Buffer.alloc(10 + bytes.length);
  value.writeUInt32LE(1, 0);
  value.writeUInt16LE(offsetMs, 4);
  value.writeUInt32LE(bytes.length, 6);
  bytes.copy(value, 10);
  return value;
}

function runExport(logRoot, targetPath, format = 'zip', query = {}, conditions = [], progress = []) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerPath, {
      workerData: {
        req: { format, query, conditions },
        targetPath,
        logRoot
      }
    });
    let settled = false;
    worker.on('message', (message) => {
      if (message?.type === 'progress') progress.push(message.progress);
      if (message?.type === 'done') {
        settled = true;
        resolve(message.result);
      } else if (message?.type === 'error') {
        settled = true;
        reject(new Error(message.error || 'export failed'));
      }
    });
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (!settled) reject(new Error(`export worker exited without result (${code})`));
    });
  });
}

async function verifyGlobalOrder(root, base) {
  const logRoot = path.join(root, 'order-test');
  const binary = Buffer.from([0xff, 0, 0x80]);
  for (const [id, rows] of [
    ['conn-a', [['z/keep', 3, 'first'], ['a/keep', 990, 'last'], ['drop', 50, 'other']]],
    ['conn-b', [['z/keep', 400, binary], ['a/keep', 300, 'skip this'], ['include', 250, 'extra']]]
  ]) {
    const dir = path.join(logRoot, id);
    fs.mkdirSync(dir, { recursive: true });
    const db = new Database(path.join(dir, shardKey(base) + '.db'));
    try {
      db.exec('CREATE TABLE buckets(bucket_ts INTEGER, topic TEXT, blob BLOB, count INTEGER, bytes INTEGER, PRIMARY KEY(bucket_ts, topic))');
      const insert = db.prepare('INSERT INTO buckets VALUES(?,?,?,1,?)');
      for (const [topic, offset, payload] of rows) {
        const bytes = bucket(payload, offset);
        insert.run(Math.floor(base / 1000), topic, bytes, bytes.length);
      }
    } finally { db.close(); }
  }
  const conditions = [
    { join: 'and', term: 'K eep' }, { join: 'or', term: 'extra' }, { join: 'not', term: 'skip' }
  ];
  for (const order of ['asc', 'desc']) {
    const jsonPath = path.join(root, order + '.json');
    const zipPath = path.join(root, order + '.zip');
    const progress = [];
    const query = { order, startTime: base + 3, endTime: base + 990 };
    await runExport(logRoot, jsonPath, 'json', query, conditions, progress);
    const rows = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    assert.deepEqual(rows.map((row) => row.createAt - base), order === 'asc' ? [3, 250, 400, 990] : [990, 400, 250, 3]);
    assert.equal(rows.find((row) => row.createAt === base + 400).PayloadBase64, binary.toString('base64'));
    assert.ok(progress.some((tick) => tick.stage === 'writing' && tick.processed === 6 && tick.written === 4));
    await runExport(logRoot, zipPath, 'zip', { ...query, conditions });
    const zip = await JSZip.loadAsync(fs.readFileSync(zipPath));
    const bodies = await Promise.all(Object.values(zip.files).map((entry) => entry.async('string')));
    const zipRows = bodies.flatMap((body) => body.trim().split('\n').map((line) => JSON.parse(line)));
    assert.equal(zipRows.length, 4);
    const z = zipRows.filter((row) => row.topic === 'z/keep');
    assert.deepEqual(z.map((row) => row.time - base), order === 'asc' ? [3, 400] : [400, 3]);
    assert.equal(z.find((row) => row.time === base + 400).payloadBase64, binary.toString('base64'));
  }
  console.log('✓ JSON 与 ZIP 跨连接毫秒排序、组合筛选、原始字节和进度统计');
}

async function main() {
  if (!fs.existsSync(workerPath)) throw new Error('run `npx vite build` before this regression');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mqttmountain-export-regression-'));
  try {
    const connectionDir = path.join(root, 'fixture');
    fs.mkdirSync(connectionDir);
    const base = Math.floor(Date.now() / 1000) * 1000;
    const db = new Database(path.join(connectionDir, `${shardKey(base)}.db`));
    db.exec('CREATE TABLE buckets(bucket_ts INTEGER NOT NULL, topic TEXT NOT NULL, blob BLOB NOT NULL, count INTEGER NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(bucket_ts, topic)) WITHOUT ROWID');
    const insert = db.prepare('INSERT INTO buckets(bucket_ts, topic, blob, count, bytes) VALUES(?,?,?,?,?)');
    const topics = ['A', 'a', 'CON', `${'very-long-topic-'.repeat(30)}`, ...Array.from({ length: 76 }, (_, index) => `group/${index}`)];
    for (let index = 0; index < topics.length; index++) {
      const value = bucket(`payload-${index}`, index % 1000);
      insert.run(Math.floor(base / 1000), topics[index], value, 1, value.length);
    }
    db.close();

    const targetPath = path.join(root, 'result.zip');
    const previous = path.join(root, '.result.zip.parts');
    fs.mkdirSync(previous);
    const sentinel = path.join(previous, 'do-not-delete');
    fs.writeFileSync(sentinel, 'preserve');
    const [result, jsonResult] = await Promise.all([
      runExport(root, targetPath),
      runExport(root, path.join(root, 'result.json'), 'json')
    ]);
    if (jsonResult.totalRows !== topics.length || fs.readFileSync(sentinel, 'utf8') !== 'preserve') {
      throw new Error('同名 JSON 与 ZIP 导出影响了其他目录');
    }
    console.log('✓ 同名并发导出保留原有目录');
    if (result.totalRows !== topics.length) throw new Error(`expected ${topics.length} rows, got ${result.totalRows}`);
    const zip = await JSZip.loadAsync(fs.readFileSync(targetPath));
    const entries = Object.values(zip.files).filter((entry) => !entry.dir);
    if (entries.length !== topics.length) throw new Error(`expected ${topics.length} topic files, got ${entries.length}`);
    const bodies = await Promise.all(entries.map((entry) => entry.async('string')));
    for (let index = 0; index < topics.length; index++) {
      if (!bodies.some((body) => body.includes(`payload-${index}`))) throw new Error(`missing exported payload-${index}`);
    }
    if (entries.some((entry) => path.basename(entry.name).length > 140)) throw new Error('export filename was not bounded');
    console.log('✓ ZIP export bounds open streams and preserves case-distinct/reserved/long topics');
    await verifyGlobalOrder(root, base);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => app?.exit(process.exitCode || 0));
