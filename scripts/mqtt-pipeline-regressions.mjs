import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { transformSync, buildSync } from 'esbuild';

const require = createRequire(import.meta.url);
const clients = [];
let pressure;
const stored = [];
const sent = [];
const mocks = {
    './storage': {
        enqueueMessage: (...args) => stored.push(args),
        isStorageBackpressured: () => false,
        setStoragePressureListener: fn => { pressure = fn; },
        flushStorageAsync: async () => {}
    },
    './diagnostics': { writeDiagnosticLog() {} },
    mqtt: {
        connect(_url, options) {
            assert.equal(options.resubscribe, false);
            const c = Object.assign(new EventEmitter(), {
                connected: true,
                end() { this.connected = false; this.emit('close'); },
                publish(_topic, bytes, _options, cb) { sent.push(bytes); cb(null); }
            });
            clients.push(c);
            return c;
        }
    }
};

function evaluate(source) {
    const mod = { exports: {} };
    new Function('require', 'exports', 'module', source)(name => mocks[name] ?? require(name), mod.exports, mod);
    return mod.exports;
}

function load(name) {
    const source = readFileSync('electron/main/' + name + '.ts', 'utf8');
    return evaluate(transformSync(source, { loader: 'ts', format: 'cjs', target: 'node20' }).code);
}

for (const name of ['payload-codec', 'mqtt-ipc-queue']) mocks['./' + name] = load(name);
const { MqttService } = load('mqtt-service');
const { MqttIpcQueue } = mocks['./mqtt-ipc-queue'];
const batches = [];
const states = [];
const win = { isDestroyed: () => false, webContents: { send(ch, data, id) {
    if (ch === 'mqtt:messages') batches.push({ data, id });
    if (ch === 'mqtt:state') states.push(data);
} } };
const service = new MqttService(() => win);
async function connect(id) {
    const result = service.connect({ connectionId: id, protocol: 'mqtt://', host: 'fixture', port: 1883 });
    const client = clients.at(-1);
    client.emit('connect');
    assert.ok((await result).success);
    return client;
}

try {
    const client = await connect('a');
    const raw = Buffer.from([255, 0, 128]);
    const request = { topic: 'fixture', payload: '文本预览', payloadBase64: raw.toString('base64'), qos: 0 };
    assert.ok((await service.publish('a', request)).success);
    assert.deepEqual(sent[0], raw);
    assert.equal((await service.publish('a', { ...request, payloadBase64: '?' })).success, false);
    assert.equal(sent.length, 1);
    for (let i = 0; i < 500; i++) client.emit('message', 'first', Buffer.from(String(i)));
    service.disconnect('a');
    const next = await connect('a');
    pressure(true);
    for (let i = 0; i < 500; i++) next.emit('message', 'second', Buffer.from(String(i)));
    pressure(false);
    next.emit('offline');
    next.emit('connect');
    assert.equal(states.at(-1).reconnected, true);
    await service.shutdown();
    assert.equal(stored.length, 1000);
    assert.equal(stored[499][1], 'first');
    assert.equal(stored[500][1], 'second');
    assert.equal(service.queuedBytes, 0);
    console.log('✓ 断开、短时背压、退出不漏尾批，二进制重放逐字节匹配');
} finally { await service.shutdown(); }

const q = new MqttIpcQueue(() => win);
q.setActiveConnection('a');
q.setPriorityTopic('a', 'important');
for (let i = 0; i < 30000; i++) {
    q.enqueue({ connectionId: 'a', topic: i === 2500 ? 'important' : 'other', payload: 'x', seq: i, time: i });
}
assert.equal(batches.length, 3);
assert.ok(q.stats().skippedDisplay > 0 && q.size() <= 16000);
for (const b of batches) q.acknowledge(b.id);
q.flush();
assert.ok(batches.at(-1).data.some(row => row.seq === 2500));
q.shutdown();
console.log('✓ 展示消费变慢时限制在途批次并保留优先主题');

const renderer = evaluate(buildSync({
    stdin: { contents: [
        "export {createPinia, setActivePinia} from 'pinia'",
        "export { nextTick } from 'vue'",
        "export { useConnectionStore } from './src/stores/connection'",
        "export { useMessageStore } from './src/stores/messages'",
        "export { usePluginStore } from './src/stores/plugins'",
        "export { useMqttBridge } from './src/composables/useMqttBridge'",
        "export { installPluginHostBridge } from './src/composables/usePluginHostBridge'",
        "export { useParamMemory } from './src/composables/useParamMemory'"
    ].join('\n'), resolveDir: process.cwd(), loader: 'ts' },
    platform: 'node', format: 'cjs', bundle: true, write: false, define: { 'import.meta.env.DEV': 'false' }
}).outputFiles[0].text);
const runtime = require('../plugins/MQTTMountain-Shangyun-Plugin/index.js');
let writes = 0;
const subscribers = [];
let onState, onMessages;
const fixture = 'DOCK_SIM_A';
const topic = 'thing/product/' + fixture + '/osd';
const time = Date.now();
const payload = JSON.stringify({ gateway: fixture, timestamp: time, data: {
    mode_code: 0, sub_device: { device_sn: 'AIR_SIM_1' }, home_position_is_valid: 1, latitude: 30, longitude: 110, height: 200
} });
const api = {
    onMqttMessages(cb) { onMessages = cb; },
    onMqttState(cb) { onState = cb; },
    mqttSetActiveConnection() {}, mqttSetDisplayPaused() {}, mqttSetPriorityTopic() {},
    mqttReadRecent: async ({ connectionId }) => ({ success: true, data: { throughTime: time, rows: connectionId === 'a' ? [
        { time, topic, payload, connectionId }
    ] : [] } }),
    pluginDecodeBatch: async items => ({
        success: true, data: items.map(row => runtime.decodeSummary(row.topic, row.payload, { time: row.time }))
    }),
    mqttSubscribe: async ({ topic }) => { subscribers.push(topic); return { success: !topic.includes('denied'), message: '拒绝' }; },
    mqttPublish() { throw Error('禁止发布'); }
};
globalThis.localStorage = { getItem: () => null, setItem: () => { writes++; } };
globalThis.Element = class {};
globalThis.document = { activeElement: null, addEventListener() {}, removeEventListener() {} };
globalThis.window = { api, setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {} };
globalThis.requestAnimationFrame = cb => setTimeout(cb, 0);
globalThis.cancelAnimationFrame = clearTimeout;
renderer.setActivePinia(renderer.createPinia());
const conn = renderer.useConnectionStore();
const messages = renderer.useMessageStore();
const params = renderer.useParamMemory();
conn.list = ['a','b'].map(id => ({ id, name: id, subscriptions: [{topic:'ok', qos:1}, {topic:'denied', qos:0}, {topic:'paused', qos:0, paused:true}] }));
conn.selectedId = 'a';
conn.setState('a','connected');
renderer.usePluginStore().list = [{ enabled:true, loaded:true, hasDecoder:true, manifest:{ topicPatterns:['thing/product/+/osd'] } }];
const detach = renderer.installPluginHostBridge();
const host = window.__MM_PLUGIN_HOST_BRIDGE__;
const bridge = renderer.useMqttBridge();
async function eventually(predicate) {
    for (let i = 0; i < 100; i++) { if (predicate()) return; await sleep(10); }
    assert.fail('等待模拟消息处理超时');
}
try {
    bridge.start();
    await eventually(() => host.getSnapshot().messages[0]?.decoded?.meta);
    const snapshot = host.getSnapshot();
    assert.equal(snapshot.messages[0].decoded.meta.deviceSn, fixture);
    assert.ok(params.suggestionsFor('gateway').includes(fixture));
    assert.equal(writes, 0);
    const [row] = messages.ingest('a', [{ topic, payload, time: time+1 }]);
    const before = host.getSnapshot();
    messages.applyDecodedRows('a',[row],[runtime.decodeSummary(topic,payload,{time})]);
    const update = host.getSnapshot({ messageEpoch: before.messageEpoch, afterMessageSeq: before.latestMessageSeq, afterTimelineVersion: before.timelineVersion });
    assert.equal(update.messages.length, 0);
    assert.equal(update.updatedMessages[0].seq, row.seq);
    onMessages([{ topic, payload, time: time+2, connectionId: 'a' }]);
    await eventually(() => host.getSnapshot().messages[2]?.decoded?.meta);
    console.log('✓ 上云插件联动，历史回补、实时解码、旧行增量更新、遥测不持久化');
    conn.selectedId = 'b';
    assert.equal(params.suggestionsFor('gateway').length, 0);
    conn.selectedId = 'a';
    const stale = await host.publish({ connectionId: 'a', connectionEpoch: snapshot.connectionEpoch, topic, payload });
    assert.equal(stale.success, false);
    onState({connectionId:'a', state:'offline'});
    onState({connectionId:'a', state:'connected', reconnected:true});
    await eventually(() => conn.states.a.error);
    assert.deepEqual(subscribers, ['ok', 'denied']);
    assert.match(conn.states.a.error, /denied/);
    console.log('✓ 连接隔离、旧会话拒发、重连按当前配置重订阅并报告拒绝');
} finally { bridge.stop(); detach(); }
