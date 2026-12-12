import assert from 'node:assert/strict';
import { createPinia, setActivePinia } from 'pinia';
import { useMessageStore } from '../src/stores/messages';
import { historyBoundary, HistoryWindow } from '../src/utils/historyWindow';
import { parseReplayJsonlText, parseReplayJsonText, replayRowsFromHistory } from '../src/utils/replay';
import { useMqttReplay } from '../src/composables/useMqttReplay';
import { decryptConnections, encryptConnections, publicConnections } from '../src/utils/connectionBackup';
import type { ConnectionsFile, HistoryMessage, PublishPayload } from '../shared/types';

function testRetention(): void {
    setActivePinia(createPinia());
    const store = useMessageStore();
    store.setLimits(1000, 50);
    const input = Array.from({ length: 1000 }, (_, i) => ({
        connectionId: 'A', topic: 'test/' + i % 40, payload: String(i), time: i + 1, seq: i
    }));
    store.ingest('A', input);
    const bucket = store.bucketFor('A');
    const protectedTopics = [...bucket.topics.keys()].slice(0, 20);
    store.setRetainedTopics('A', protectedTopics);
    store.ingest('A', input.slice(20, 40));
    const scan = bucket.timeline.forEachReverse.bind(bucket.timeline);
    let calls = 0;
    bucket.timeline.forEachReverse = (cb) => { calls++; return scan(cb); };
    store.setRetainedTopics('A', []);
    assert.equal(calls, 1, '一批退出保护的主题只能重扫一次');
    for (const topic of protectedTopics) {
        assert.deepEqual(bucket.topics.get(topic)?.buf.snapshot(), bucket.timeline.snapshot().filter((row) => row.topic === topic));
    }
}

async function testHistoryPages(): Promise<void> {
    const rows = Array.from({ length: 7 }, (_, i) => ({ connectionId: 'A', topic: 'x', time: 100, payload: String(i) }));
    const session = new HistoryWindow({
        connectionId: 'A', endTime: 101, order: 'desc', conditions: [{ term: 'x', join: 'and' }]
    }, 'A', 2, async (opts) => {
        assert.equal(opts.connectionId, 'A');
        assert.equal(opts.order, 'desc');
        assert.equal(opts.endTime, 101);
        assert.equal(opts.conditions?.[0]?.term, 'x');
        return rows.slice(opts.offset, opts.offset! + opts.limit!);
    }, 4);
    session.first(rows.slice(0, 3));
    while (session.hasMore) await session.move(false);
    assert.ok(session.rows.length <= 4);
    assert.equal(session.loaded, 7);
    assert.deepEqual(await session.replayRows(), rows);
    await session.move(true);
    assert.ok(session.hasMore);
    assert.deepEqual(await session.replayRows(), rows);
    rows[0] = { ...rows[0], payload: 'changed' };
    await assert.rejects(session.replayRows(), /历史内容已变化/);
    await assert.rejects(session.move(true), /历史内容已变化/);
    const repeated = Array.from({ length: 501 }, () => rows[1]);
    const boundary = historyBoundary(repeated.slice(0, 500));
    assert.equal(boundary.endTime, 100);
    assert.equal(repeated.slice(0, 200).filter(boundary.keep).length, 0);
    assert.equal(repeated.slice(200).filter(boundary.keep).length, 1);
    assert.ok(boundary.keep({ ...rows[1], time: 99 }));
}

async function testBinaryReplay(): Promise<void> {
    const payloadBase64 = '/wCA';
    const row: HistoryMessage = { connectionId: 'A', time: 100, topic: 'x', payload: '{"time":1700000000}', payloadBase64 };
    const messages = replayRowsFromHistory([row], 1, false);
    assert.equal(parseReplayJsonlText(JSON.stringify(row))[0].payloadBase64, payloadBase64);
    assert.equal(parseReplayJsonText(JSON.stringify([{ Topic: 'x', PayloadBase64: payloadBase64 }]))[0].payloadBase64, payloadBase64);
    assert.throws(() => parseReplayJsonText('[{"Topic":"x","PayloadEncoding":"binary"}]'), /缺少完整/);
    assert.throws(() => parseReplayJsonText('[{"Topic":"x","PayloadBase64":"abc!"}]'), /Base64/);
    assert.throws(() => parseReplayJsonText('[{"Topic":"x","PayloadBase64":"ab=="}]'), /Base64/);
    const sent: PublishPayload[] = [];
    const previous = globalThis.window;
    try {
        Object.assign(globalThis, { window: { api: { mqttPublish: async (p: PublishPayload) => {
            sent.push(p);
            return { success: true };
        } } } });
        await useMqttReplay().start('二进制', { connectionId: 'A', rows: messages, speed: 'instant', timestampRewrite: 'on' });
        assert.equal(sent.length, 1);
        assert.equal(sent[0].payload, row.payload);
        assert.equal(Buffer.from(sent[0].payloadBase64!, 'base64').toString('hex'), 'ff0080');
    } finally {
        Object.assign(globalThis, { window: previous });
    }
}

async function testBackup(): Promise<void> {
    const config: ConnectionsFile = { selectedId: 'A', connections: [{
        id: 'A', protocol: 'wss://', host: 'private-user:private-pass@broker', name: '连接 A', port: 443,
        username: 'private-user', password: 'private-pass', path: '/mqtt?token=private-token',
        clientId: 'private-client', subscriptions: [], disabledTopics: [], createdAt: 1, updatedAt: 2
    }] };
    const safe = publicConnections(config);
    assert.ok(!JSON.stringify(safe).includes('private-'));
    assert.equal(safe.connections[0].host, 'broker');
    const encrypted = await encryptConnections(config, '本地测试');
    assert.ok(!JSON.stringify(encrypted).includes('private-'));
    assert.deepEqual(await decryptConnections(encrypted, '本地测试'), config);
    await assert.rejects(decryptConnections(encrypted, '错误密码'));
    const changed = (encrypted.ciphertext[0] === 'A' ? 'B' : 'A') + encrypted.ciphertext.slice(1);
    await assert.rejects(decryptConnections({ ...encrypted, ciphertext: changed }, '本地测试'));
}

export async function testHistorySafety(): Promise<void> {
    testRetention();
    await testHistoryPages();
    await testBinaryReplay();
    await testBackup();
}
