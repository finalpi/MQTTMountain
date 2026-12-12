import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { app } = require('electron');
const Database = require('better-sqlite3');

function loadBuiltStorage() {
  const distDir = path.resolve('dist-electron/main');
  const file = fs.readdirSync(distDir)
    .filter((name) => /^storage-.+\.js$/.test(name) && name !== 'storage-worker.js')
    .sort((left, right) => fs.statSync(path.join(distDir, right)).mtimeMs - fs.statSync(path.join(distDir, left)).mtimeMs)[0];
  if (!file) throw new Error('built storage module not found; run vite build first');
  return require(path.join(distDir, file));
}

async function run() {
  const storage = loadBuiltStorage();
  const logRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mqttmountain-maintenance-race-'));
  const connectionId = 'fixture';
  const tsMs = new Date(2026, 6, 15, 9, 34, 0).getTime();

  storage.initStorage(logRoot);
  try {
    for (let i = 0; i < 100; i++) {
      storage.enqueueMessage(connectionId, 'fixture/before', `before-${i}`, tsMs + i);
    }

    // 只删除明确指定的连接。其他未加载到配置列表的历史不能被顺带清除。
    storage.enqueueMessage('deleted', 'fixture/remove', 'discard', tsMs);
    storage.enqueueMessage('preserved', 'fixture/keep', 'keep', tsMs);
    await storage.flushStorageAsync();
    const maintenance = storage.clearLogsAsync('deleted', true);
    for (let i = 0; i < 50; i++) {
      storage.enqueueMessage(connectionId, 'fixture/during', `during-${i}`, tsMs + 1_000 + i);
    }

    await Promise.race([
      maintenance,
      new Promise((_, reject) => setTimeout(() => reject(new Error(
        `maintenance timed out: ${JSON.stringify(storage.getStorageDiagnostics())}`
      )), 15_000))
    ]);
    await storage.flushStorageAsync();

    if (fs.existsSync(path.join(logRoot, 'deleted', '2026-07-15-09.db'))) throw new Error('指定历史未清除');
    if (!fs.existsSync(path.join(logRoot, 'preserved', '2026-07-15-09.db'))) throw new Error('其他历史被误删');
    const dbPath = path.join(logRoot, connectionId, '2026-07-15-09.db');
    const db = new Database(dbPath, { readonly: true });
    try {
      const row = db.prepare('SELECT COALESCE(SUM(count), 0) AS count FROM buckets').get();
      if (Number(row.count) !== 150) {
        throw new Error(`expected 150 durable messages after maintenance, got ${row.count}`);
      }
    } finally {
      db.close();
    }
    console.log('✓ maintenance drains existing writes and durably resumes deferred writes');
  } finally {
    await storage.shutdownStorageAsync().catch(() => undefined);
    fs.rmSync(logRoot, { recursive: true, force: true });
  }
}

run()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    app?.exit(process.exitCode || 0);
  });
