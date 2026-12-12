// 桌面查询与独立 MCP 包使用同一个只读游标。数据库和编码由调用方注入，避免加载不同运行时的原生模块。
const MAX_BUCKETS = 256;
const MAX_BYTES = 16 * 1024 * 1024;

function bucketCache(stats) {
  const entries = new Map();
  let bytes = 0;
  return (key, read) => {
    const cached = entries.get(key);
    if (cached) return cached;
    stats.bucketReads++;
    const raw = read();
    if (!raw || raw.length > MAX_BYTES) return raw;
    while (entries.size >= MAX_BUCKETS || bytes + raw.length > MAX_BYTES) {
      const oldest = entries.keys().next().value;
      bytes -= entries.get(oldest).length;
      entries.delete(oldest);
    }
    entries.set(key, raw);
    bytes += raw.length;
    return raw;
  };
}

function* entries(raw) {
  if (!raw || raw.length < 4) return;
  const count = raw.readUInt32LE(0);
  let offset = 4;
  for (let i = 0; i < count && offset + 6 <= raw.length; i++) {
    const ms = raw.readUInt16LE(offset);
    const length = raw.readUInt32LE(offset + 2);
    offset += 6;
    if (offset + length > raw.length) return;
    yield { ms, msgIndex: i, bytes: raw.subarray(offset, offset + length) };
    offset += length;
  }
}

function payload(raw, row) {
  if (!raw) return null;
  const { payload_offset: start, payload_len: length } = row;
  if (Number.isSafeInteger(start) && Number.isSafeInteger(length) && start >= 4 && length >= 0 && start + length <= raw.length) {
    return raw.subarray(start, start + length);
  }
  // 无偏移的旧分片仍返回原字节，不用替换无效字符后的文本逆向编码。
  for (const item of entries(raw)) if (item.msgIndex === row.msg_index) return item.bytes;
  return null;
}

function matchesTopic(topic, opts) {
  return !opts.topicKeyword || opts.normalize(topic).includes(opts.topicKeyword);
}

function trigramCandidates(db, version, opts) {
  const terms = opts.positiveTerms;
  if (!terms.length || !['5', '6'].includes(version) || terms.length > 8) return null;
  if (terms.some((value) => value.length > 128 || Array.from(value).length < 3 || value.includes('\0'))) return null;
  if (opts.meta(db, 'fts5_tokenizer') !== 'trigram' || opts.meta(db, 'fts_index_complete') !== '1'
    || opts.meta(db, 'fts_layout') !== 'contentless'
    || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_messages_fts'").get()) return null;
  const groups = [];
  const prefixes = new Set();
  for (const term of terms) {
    const chars = Array.from(term);
    const grams = new Set();
    for (let i = 0; i + 2 < chars.length; i++) {
      grams.add('"' + chars.slice(i, i + 3).join('').replace(/"/gu, '""') + '"');
    }
    groups.push('(' + [...grams].join(' AND ') + ')');
    for (let i = 1; i < chars.length; i++) prefixes.add(chars.slice(0, i).join(''));
  }
  // 全文表只索引载荷。保留主题内命中及横跨主题尾部与载荷开头的候选，最终按原语义复核。
  const topicCandidate = (topic) => {
    const value = opts.normalize(topic);
    if (terms.some((term) => value.includes(term))) return true;
    for (const prefix of prefixes) if (value.endsWith(prefix)) return true;
    return false;
  };
  const topics = [];
  if (opts.topic) {
    if (topicCandidate(opts.topic)) return null;
  } else {
    for (const { topic } of db.prepare('SELECT DISTINCT topic FROM history_messages ORDER BY topic').iterate()) {
      if (matchesTopic(topic, opts) && topicCandidate(topic)) topics.push(topic);
      if (topics.length > 256) return null;
    }
  }
  // contentless 表只有 rowid 可用于关联，v6 的 detail=none 仅接受三元组。
  let sql = 'SELECT rowid FROM history_messages_fts WHERE history_messages_fts MATCH ?';
  if (topics.length) sql += ' UNION ALL SELECT id FROM history_messages WHERE topic IN (' + topics.map(() => '?').join(',') + ')';
  return { sql: ' AND id IN (' + sql + ')', params: [groups.join(' OR '), ...topics] };
}

function* indexed(db, file, version, opts, cached, stats) {
  const offsets = version !== '2';
  let sql = 'SELECT bucket_ts, time_ms, topic, msg_index' + (offsets ? ', payload_offset, payload_len' : '')
    + ' FROM history_messages WHERE time_ms BETWEEN ? AND ?';
  const params = [opts.startTime, opts.endTime];
  if (opts.topic) {
    sql += ' AND topic = ?';
    params.push(opts.topic);
  }
  const filter = trigramCandidates(db, version, opts);
  if (filter) {
    sql += filter.sql;
    params.push(...filter.params);
    stats.ftsFiles++;
  }
  sql += opts.order === 'asc'
    ? ' ORDER BY time_ms ASC, topic ASC, msg_index ASC'
    : ' ORDER BY time_ms DESC, topic DESC, msg_index DESC';
  let bucket;
  const read = (row) => {
    const raw = cached(file.path + '\0' + row.bucket_ts + '\0' + row.topic, () => {
      bucket ??= db.prepare('SELECT blob FROM buckets WHERE bucket_ts = ? AND topic = ?');
      const stored = bucket.get(row.bucket_ts, row.topic);
      return stored ? opts.unpack(stored.blob) : null;
    });
    return payload(raw, row);
  };
  for (const row of db.prepare(sql).iterate(...params)) {
    if (!matchesTopic(row.topic, opts)) continue;
    const bytes = opts.matches ? read(row) : null;
    if (opts.matches && (!bytes || !opts.matches(row.topic, bytes.toString('utf8')))) continue;
    // 无关键词时只推进索引，跨分片归并和跳过 offset 均不必先取整桶。
    yield {
      connectionId: file.connectionId, topic: row.topic, time: row.time_ms, msgIndex: row.msg_index,
      size: row.payload_len, read: () => bytes ?? read(row)
    };
  }
}

function compare(a, b, order) {
  let delta = a.time - b.time;
  if (!delta && a.connectionId !== b.connectionId) delta = a.connectionId < b.connectionId ? -1 : 1;
  // 顺序和 SQLite BINARY 排序一致，同毫秒下用桶内序号稳定翻页。
  if (!delta && a.topic !== b.topic) delta = Buffer.compare(Buffer.from(a.topic), Buffer.from(b.topic));
  if (!delta) delta = a.msgIndex - b.msgIndex;
  return order === 'asc' ? delta : -delta;
}

function* rawRows(db, file, opts, stats) {
  let sql = 'SELECT bucket_ts, topic, blob FROM buckets WHERE bucket_ts BETWEEN ? AND ?';
  const params = [Math.floor(opts.startTime / 1000), Math.floor(opts.endTime / 1000)];
  if (opts.topic) {
    sql += ' AND topic = ?';
    params.push(opts.topic);
  }
  sql += opts.order === 'asc' ? ' ORDER BY bucket_ts ASC, topic ASC' : ' ORDER BY bucket_ts DESC, topic DESC';
  let second;
  let rows = [];
  const sort = (a, b) => compare(a, b, opts.order);
  for (const row of db.prepare(sql).iterate(...params)) {
    if (second !== row.bucket_ts) {
      yield* rows.sort(sort);
      rows = [];
      second = row.bucket_ts;
    }
    if (!matchesTopic(row.topic, opts)) continue;
    stats.bucketReads++;
    for (const { ms, bytes, msgIndex } of entries(opts.unpack(row.blob))) {
      const time = second * 1000 + ms;
      if (time < opts.startTime || time > opts.endTime) continue;
      if (opts.matches && !opts.matches(row.topic, bytes.toString('utf8'))) continue;
      rows.push({ connectionId: file.connectionId, topic: row.topic, time, msgIndex, size: bytes.length, read: () => bytes });
    }
    stats.peakCandidateRows = Math.max(stats.peakCandidateRows, rows.length);
  }
  yield* rows.sort(sort);
}

function* openFile(file, opts, cached, stats) {
  const db = opts.open(file.path);
  stats.filesRead++;
  try {
    const version = opts.version(db);
    if (version) yield* indexed(db, file, version, opts, cached, stats);
    else {
      opts.onFallback?.(file.path);
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='buckets'").get()) yield* rawRows(db, file, opts, stats);
    }
  } finally {
    db.close();
  }
}

function groupFiles(files, order) {
  const groups = [];
  let last;
  for (const file of files.slice().sort((a, b) => a.start - b.start || a.end - b.end)) {
    if (!last || file.start > last.end) {
      last = { end: file.end, files: [] };
      groups.push(last);
    }
    last.end = Math.max(last.end, file.end);
    last.files.push(file);
  }
  return order === 'asc' ? groups : groups.reverse();
}

export function* historyCursor(files, opts, stats = {}) {
  Object.assign(stats, { filesRead: 0, bucketReads: 0, peakCandidateRows: 0, ftsFiles: 0 });
  const cached = bucketCache(stats);
  let skip = opts.offset;
  for (const group of groupFiles(files, opts.order)) {
    const sources = [];
    try {
      // 同一时间段的各个文件仅保留当前游标。流式消费者取满即停止，不预读下一条命中。
      for (const file of group.files) {
        const iterator = openFile(file, opts, cached, stats);
        const head = iterator.next();
        if (!head.done) sources.push({ iterator, row: head.value });
      }
      stats.peakCandidateRows = Math.max(stats.peakCandidateRows, sources.length);
      while (sources.length) {
        let selected = 0;
        for (let i = 1; i < sources.length; i++) {
          if (compare(sources[i].row, sources[selected].row, opts.order) < 0) selected = i;
        }
        const source = sources[selected];
        if (skip > 0) skip--;
        else yield source.row;
        const next = source.iterator.next();
        if (next.done) sources.splice(selected, 1);
        else source.row = next.value;
      }
    } finally {
      for (const source of sources) source.iterator.return();
    }
  }
}
