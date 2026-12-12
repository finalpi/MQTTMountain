/**
 * MQTT 服务：
 *  - 单进程内支持多连接（按 connectionId 复用 / 互不影响）
 *  - 入站消息批量推送到渲染进程（有界队列 / 分批 flush / 优先主题保留）
 */

import mqtt, { MqttClient, IClientOptions, IPublishPacket } from 'mqtt';
import type { BrowserWindow } from 'electron';
import type { ApiResult, ConnectPayload, MqttMessage, PublishPayload } from '../../shared/types';
import { MqttIpcQueue } from './mqtt-ipc-queue';
import { writeDiagnosticLog } from './diagnostics';
import { decodePayloadView } from './payload-codec';
import {
    enqueueMessage,
    flushStorageAsync,
    getStorageDiagnosticsAsync,
    isStorageBackpressured,
    setStoragePressureListener
} from './storage';

interface QueuedMqttMessage {
    ctx: ConnectionCtx;
    connectionId: string;
    topic: string;
    payload: Buffer;
    receivedAt: number;
}

interface ConnectionCtx {
    id: string;
    client: MqttClient;
    disabledTopics: Set<string>;
    closing: boolean;
    pendingBytes: number;
    pendingCount: number;
    msgCount: number;
    droppedMessages: number;
}

const MESSAGE_PROCESS_INTERVAL_MS = 8;
const MESSAGE_PROCESS_BATCH = 1000;
const MESSAGE_PROCESS_QUEUE_HARD = 100_000;
const MESSAGE_QUEUE_BYTES = 64 * 1024 * 1024;
const MESSAGE_BATCH_BYTES = 4 * 1024 * 1024;

function incomingCost(topic: string, payload: Buffer): number {
    return payload.length + 2 * topic.length + 128;
}
const MQTT_OPERATION_TIMEOUT_MS = Math.max(50, Number(process.env.MQTTMOUNTAIN_OPERATION_TIMEOUT_MS) || 10_000);
// 部分现场 Broker/四层代理约 20 秒未收到客户端上行包就会断链。
// MQTT.js 默认 60 秒保活会导致连接周期性进入 reconnecting，缩短后提前发送 PINGREQ。
const MQTT_KEEPALIVE_SECONDS = 10;

export class MqttService {
    private conns = new Map<string, ConnectionCtx>();
    private ipcQueue: MqttIpcQueue;
    private seq = 0;
    private getWin: () => BrowserWindow | null;
    private shuttingDown = false;
    private messageQueue: Array<QueuedMqttMessage | undefined> = [];
    private queuedBytes = 0;
    private lastLossNotice = 0;
    private messageQueueHead = 0;
    private messageQueueTimer: NodeJS.Timeout | null = null;
    private diagnosticsTimer: NodeJS.Timeout | null = null;
    private storageBackpressured = false;
    private storageDiagnosticsInFlight = false;

    constructor(getWin: () => BrowserWindow | null) {
        this.getWin = getWin;
        this.ipcQueue = new MqttIpcQueue(getWin);
        setStoragePressureListener((pressured) => this.setStorageBackpressure(pressured));
        this.startDiagnostics();
    }

    /**
     * 建立 MQTT 连接。返回 Promise，在 MQTT `connect` 事件真正触发后才 resolve
     * —— 否则调用方紧跟着发 subscribe 会因 `client.connected=false` 全部失败。
     */
    connect(p: ConnectPayload): Promise<ApiResult> {
        if (this.shuttingDown) return Promise.resolve({ success: false, message: '程序正在关闭' });
        return new Promise((resolve) => {
            let settled = false;
            const settle = (r: ApiResult) => {
                if (settled) return;
                settled = true;
                resolve(r);
            };

            try {
                this.disconnect(p.connectionId);
                const url = (p.protocol === 'mqtt://' || p.protocol === 'mqtts://')
                    ? `${p.protocol}${p.host}:${p.port}`
                    : `${p.protocol}${p.host}:${p.port}${p.path || ''}`;
                const opts: IClientOptions = {
                    clientId: p.clientId,
                    clean: true,
                    // 应用按当前配置重新订阅并核验 SUBACK，避免客户端又恢复旧的订阅。
                    resubscribe: false,
                    keepalive: MQTT_KEEPALIVE_SECONDS,
                    connectTimeout: 5000,
                    reconnectPeriod: 4000,
                    protocolVersion: 4
                };
                if (p.username) opts.username = p.username;
                if (p.password) opts.password = p.password;

                writeDiagnosticLog('[mqtt] connect request', {
                    connectionId: p.connectionId,
                    url,
                    clientId: p.clientId,
                    existingConnections: this.conns.size
                });
                const client = mqtt.connect(url, opts);
                const ctx: ConnectionCtx = {
                    id: p.connectionId,
                    client,
                    disabledTopics: new Set(p.disabledTopics || []),
                    closing: false,
                    pendingBytes: 0,
                    pendingCount: 0,
                    msgCount: 0,
                    droppedMessages: 0
                };
                this.conns.set(p.connectionId, ctx);

                // 硬超时：8 秒内没触发 connect 事件就视作失败，清理现场
                const hardTimeout = setTimeout(() => {
                    if (!settled) {
                        ctx.closing = true;
                        try { client.end(true); } catch {}
                        if (this.conns.get(p.connectionId) === ctx) this.conns.delete(p.connectionId);
                        this.ipcQueue.dropConnection(p.connectionId);
                        settle({ success: false, message: '连接超时' });
                    }
                }, 8000);

                let initialConnect = true;
                client.on('connect', () => {
                    if (ctx.closing || this.conns.get(p.connectionId) !== ctx) return;
                    this.sendState(p.connectionId, 'connected', undefined, !initialConnect);
                    if (initialConnect) {
                        initialConnect = false;
                        clearTimeout(hardTimeout);
                        console.log(`[mqtt][${p.connectionId}] CONNECT OK ${url}`);
                        writeDiagnosticLog('[mqtt] connect ok', {
                            connectionId: p.connectionId,
                            url,
                            activeConnections: this.conns.size
                        });
                        settle({ success: true });
                    } else {
                        console.log(`[mqtt][${p.connectionId}] RECONNECTED ${url}`);
                        writeDiagnosticLog('[mqtt] reconnected', {
                            connectionId: p.connectionId,
                            url,
                            activeConnections: this.conns.size
                        });
                    }
                });
                client.on('reconnect', () => {
                    if (!ctx.closing && this.conns.get(p.connectionId) === ctx) this.sendState(p.connectionId, 'reconnecting');
                });
                client.on('offline', () => {
                    if (!ctx.closing && this.conns.get(p.connectionId) === ctx) this.sendState(p.connectionId, 'offline');
                });
                client.on('close', () => {
                    if (ctx.closing) {
                        clearTimeout(hardTimeout);
                        if (initialConnect && !settled) settle({ success: false, message: '连接已取消' });
                        writeDiagnosticLog('[mqtt] closed', { connectionId: p.connectionId, activeConnections: this.conns.size });
                        if (this.conns.get(p.connectionId) === ctx) {
                            this.conns.delete(p.connectionId);
                            this.sendState(p.connectionId, 'closed');
                        }
                        return;
                    }
                    if (this.conns.get(p.connectionId) !== ctx) return;
                    if (initialConnect && !settled) {
                        // 首次还没连上就关闭（broker 拒绝 / 网络直接断）
                        clearTimeout(hardTimeout);
                        try { client.end(true); } catch {}
                        this.conns.delete(p.connectionId);
                        this.ipcQueue.dropConnection(p.connectionId);
                        settle({ success: false, message: '连接被关闭' });
                        return;
                    }
                    this.sendState(p.connectionId, 'reconnecting');
                });
                client.on('error', (err) => {
                    if (ctx.closing || this.conns.get(p.connectionId) !== ctx) return;
                    this.sendState(p.connectionId, 'error', err.message);
                    if (initialConnect && !settled) {
                        clearTimeout(hardTimeout);
                        try { client.end(true); } catch {}
                        this.conns.delete(p.connectionId);
                        this.ipcQueue.dropConnection(p.connectionId);
                        settle({ success: false, message: err.message });
                    }
                });

                client.on('message', (topic, payload, _packet?: IPublishPacket) => {
                    this.enqueueIncomingMessage(ctx, p.connectionId, topic, payload);
                });
            } catch (e) {
                settle({ success: false, message: (e as Error).message });
            }
        });
    }

    disconnect(connectionId: string): ApiResult {
        const ctx = this.conns.get(connectionId);
        if (ctx) {
            writeDiagnosticLog('[mqtt] disconnect request', {
                connectionId,
                connected: ctx.client.connected,
                queuedMessages: this.queuedMessageCount(),
                activeConnections: this.conns.size
            });
            ctx.closing = true;
            try { ctx.client.end(true); } catch {}
            this.conns.delete(connectionId);
        }
        this.ipcQueue.dropConnection(connectionId);
        return { success: true };
    }

    subscribe(connectionId: string, topic: string, qos: 0 | 1 | 2): Promise<ApiResult> {
        const ctx = this.conns.get(connectionId);
        if (!ctx || !ctx.client.connected) return Promise.resolve({ success: false, message: '未连接' });
        const normalized = topic.trim().replace(/＋/g, '+');
        return new Promise((resolve) => {
            let settled = false;
            const finish = (result: ApiResult) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(result);
            };
            const timer = setTimeout(() => {
                writeDiagnosticLog('[mqtt] subscribe timeout', { connectionId, topic: normalized, timeoutMs: MQTT_OPERATION_TIMEOUT_MS });
                finish({ success: false, message: '订阅超时' });
            }, MQTT_OPERATION_TIMEOUT_MS);
            ctx.client.subscribe(normalized, { qos }, (err, granted) => {
                if (err) {
                    console.log(`[mqtt][${connectionId}] sub FAIL:`, normalized, err.message);
                    finish({ success: false, message: err.message });
                } else if (granted?.some((item) => item.qos === 128)) {
                    console.log(`[mqtt][${connectionId}] sub REJECTED:`, normalized);
                    finish({ success: false, message: 'Broker 拒绝订阅' });
                } else {
                    console.log(`[mqtt][${connectionId}] sub OK:`, granted?.map((g) => `${g.topic}@qos${g.qos}`).join(','));
                    finish({ success: true });
                }
            });
        });
    }

    unsubscribe(connectionId: string, topic: string): Promise<ApiResult> {
        const ctx = this.conns.get(connectionId);
        if (!ctx || !ctx.client.connected) return Promise.resolve({ success: false, message: '未连接' });
        const normalized = topic.trim().replace(/＋/g, '+');
        return new Promise((resolve) => {
            let settled = false;
            const finish = (result: ApiResult) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(result);
            };
            const timer = setTimeout(() => {
                writeDiagnosticLog('[mqtt] unsubscribe timeout', { connectionId, topic: normalized, timeoutMs: MQTT_OPERATION_TIMEOUT_MS });
                finish({ success: false, message: '取消订阅超时' });
            }, MQTT_OPERATION_TIMEOUT_MS);
            ctx.client.unsubscribe(normalized, (err) => {
                if (err) finish({ success: false, message: err.message });
                else finish({ success: true });
            });
        });
    }

    publish(connectionId: string, p: PublishPayload): Promise<ApiResult> {
        const ctx = this.conns.get(connectionId);
        if (!ctx || !ctx.client.connected) return Promise.resolve({ success: false, message: '未连接' });
        return new Promise((resolve) => {
            let settled = false;
            const finish = (result: ApiResult) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(result);
            };
            const timer = setTimeout(() => {
                writeDiagnosticLog('[mqtt] publish timeout', {
                    connectionId,
                    topic: p.topic,
                    qos: p.qos,
                    timeoutMs: MQTT_OPERATION_TIMEOUT_MS
                });
                finish({ success: false, message: '发布超时，Broker 是否收到消息未知' });
            }, MQTT_OPERATION_TIMEOUT_MS);
            const body = p.payloadBase64 == null ? p.payload : Buffer.from(p.payloadBase64, 'base64');
            if (typeof body !== 'string' && body.toString('base64') !== p.payloadBase64) {
                finish({ success: false, message: '原始二进制载荷无效' });
                return;
            }
            ctx.client.publish(p.topic, body, { qos: p.qos, retain: p.retain }, (err) => {
                if (err) finish({ success: false, message: err.message });
                else finish({ success: true });
            });
        });
    }

    disableTopic(connectionId: string, topic: string): void {
        this.conns.get(connectionId)?.disabledTopics.add(topic);
    }
    enableTopic(connectionId: string, topic: string): void {
        this.conns.get(connectionId)?.disabledTopics.delete(topic);
    }
    setPriorityTopic(connectionId: string, topic: string | null): void {
        this.ipcQueue.setPriorityTopic(connectionId, topic);
    }

    setActiveConnection(connectionId: string | null): void {
        this.ipcQueue.setActiveConnection(connectionId || null);
    }

    setDisplayPaused(connectionId: string, paused: boolean): void {
        this.ipcQueue.setDisplayPaused(connectionId, paused);
    }

    private enqueueIncomingMessage(ctx: ConnectionCtx, connectionId: string, topic: string, payload: Buffer): void {
        const receivedAt = Date.now();
        if (this.shuttingDown || ctx.closing || ctx.disabledTopics.has(topic)) return;
        // 短时存储背压先在有界入站队列缓冲，不挤掉其他连接已接收的数据。
        const bytes = incomingCost(topic, payload);
        const count = this.queuedMessageCount();
        const overShare = this.conns.size > 1 && (
            (this.queuedBytes >= MESSAGE_QUEUE_BYTES * 0.75 && ctx.pendingBytes > MESSAGE_QUEUE_BYTES / 2) ||
            (count >= MESSAGE_PROCESS_QUEUE_HARD * 0.75 && ctx.pendingCount > MESSAGE_PROCESS_QUEUE_HARD / 2)
        );
        if (overShare || this.queuedBytes + bytes > MESSAGE_QUEUE_BYTES || count >= MESSAGE_PROCESS_QUEUE_HARD) {
            ctx.droppedMessages++;
            if (ctx.droppedMessages === 1 || receivedAt - this.lastLossNotice > 10_000) {
                this.lastLossNotice = receivedAt;
                writeDiagnosticLog('[mqtt] message queue overflow', { connectionId, bytes, ...this.diagnosticsSnapshot() });
                const win = this.getWin();
                if (win && !win.isDestroyed()) {
                    win.webContents.send('mqtt:loss', { connectionId, dropped: ctx.droppedMessages });
                }
            }
            return;
        }
        this.queuedBytes += bytes;
        ctx.pendingBytes += bytes;
        ctx.pendingCount++;
        this.messageQueue.push({ ctx, connectionId, topic, payload: Buffer.from(payload), receivedAt });
        this.scheduleMessageProcessing();
    }

    private queuedMessageCount(): number {
        return this.messageQueue.length - this.messageQueueHead;
    }

    /**
     * 返回可由持久化快照安全接管的接收时间边界。
     * 尚在主进程队列中的消息必须留在边界之后，之后仍由实时 IPC 投递。
     */
    hydrationBoundaryTime(): number {
        const beforeFutureMessages = Date.now() - 1;
        const oldestQueued = this.messageQueue[this.messageQueueHead]?.receivedAt;
        return oldestQueued == null
            ? beforeFutureMessages
            : Math.min(beforeFutureMessages, oldestQueued - 1);
    }

    private compactMessageQueueIfNeeded(): void {
        if (this.messageQueueHead === 0) return;
        if (this.messageQueueHead >= this.messageQueue.length) {
            this.messageQueue.length = 0;
            this.messageQueueHead = 0;
            return;
        }
        if (this.messageQueueHead >= 4096 && this.messageQueueHead * 2 >= this.messageQueue.length) {
            this.messageQueue = this.messageQueue.slice(this.messageQueueHead);
            this.messageQueueHead = 0;
        }
    }

    private scheduleMessageProcessing(): void {
        if (this.messageQueueTimer || this.shuttingDown || this.storageBackpressured) return;
        this.messageQueueTimer = setTimeout(() => {
            this.messageQueueTimer = null;
            this.processMessageQueue();
        }, MESSAGE_PROCESS_INTERVAL_MS);
    }

    private processMessageQueue(): void {
        if (isStorageBackpressured()) return;
        let processedBytes = 0;
        const batchSize = Math.min(MESSAGE_PROCESS_BATCH, this.queuedMessageCount());
        for (let i = 0; i < batchSize; i++) {
            if (isStorageBackpressured()) break;
            if (processedBytes >= MESSAGE_BATCH_BYTES) break;
            const index = this.messageQueueHead++;
            const item = this.messageQueue[index];
            this.messageQueue[index] = undefined;
            if (!item) continue;
            const { ctx, connectionId, topic, payload, receivedAt } = item;
            const bytes = incomingCost(topic, payload);
            processedBytes += bytes;
            this.queuedBytes -= bytes;
            ctx.pendingBytes -= bytes;
            ctx.pendingCount--;
            // 以接收时的开关为准，断开不应作废已接收但还未写入的消息。
            const payloadView = decodePayloadView(payload);
            const text = payloadView.text;
            const now = receivedAt;

            enqueueMessage(connectionId, topic, text, now, {
                payloadSize: payloadView.size,
                payloadEncoding: payloadView.encoding,
                // Valid UTF-8 can be reconstructed byte-for-byte from `text`; sending
                // both the string and Buffer through worker structured-clone doubled
                // the dominant payload traffic. Preserve raw bytes only when needed.
                ...(payloadView.base64 ? { payloadBytes: payload } : {})
            });
            const msg: MqttMessage = {
                connectionId,
                topic,
                payload: text,
                payloadSize: payloadView.size,
                payloadEncoding: payloadView.encoding,
                payloadBase64: payloadView.base64,
                time: now,
                seq: ++this.seq
            };
            if (!ctx.closing && !this.shuttingDown && this.conns.get(connectionId) === ctx) this.ipcQueue.enqueue(msg);
            ctx.msgCount++;
            if (ctx.msgCount <= 3 || ctx.msgCount % 5000 === 0) {
                const dropped = ctx.droppedMessages ? `, dropped=${ctx.droppedMessages}` : '';
                console.log(`[mqtt][${connectionId}] msg #${ctx.msgCount} ${topic} (${text.length}B${dropped})`);
            }
        }
        this.compactMessageQueueIfNeeded();
        if (this.queuedMessageCount() > 0 && !isStorageBackpressured()) this.scheduleMessageProcessing();
    }

    private setStorageBackpressure(pressured: boolean): void {
        if (this.storageBackpressured === pressured) return;
        this.storageBackpressured = pressured;
        writeDiagnosticLog(pressured ? '[storage] backpressure on' : '[storage] backpressure off', this.diagnosticsSnapshot());
        if (!pressured && this.queuedMessageCount() > 0) this.scheduleMessageProcessing();
    }

    private diagnosticsSnapshot(): Record<string, unknown> {
        const mem = process.memoryUsage();
        return {
            activeConnections: this.conns.size,
            messageQueue: this.queuedMessageCount(),
            queuedBytes: this.queuedBytes,
            ipcQueue: this.ipcQueue.size(),
            ipc: this.ipcQueue.stats(),
            rssMb: Math.round(mem.rss / 1024 / 1024),
            heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
            externalMb: Math.round(mem.external / 1024 / 1024),
            storageBackpressured: this.storageBackpressured,
            connections: [...this.conns.values()].map((ctx) => ({
                id: ctx.id,
                connected: ctx.client.connected,
                msgCount: ctx.msgCount,
                droppedMessages: ctx.droppedMessages,
                disabledTopics: ctx.disabledTopics.size
            }))
        };
    }

    private startDiagnostics(): void {
        if (this.diagnosticsTimer) return;
        this.diagnosticsTimer = setInterval(() => {
            const snapshot = this.diagnosticsSnapshot();
            if (snapshot.activeConnections || snapshot.messageQueue || snapshot.ipcQueue) {
                writeDiagnosticLog('[mqtt] runtime snapshot', snapshot);
                if (!this.storageDiagnosticsInFlight) {
                    this.storageDiagnosticsInFlight = true;
                    void getStorageDiagnosticsAsync().then((storage) => {
                        writeDiagnosticLog('[storage] runtime snapshot', storage);
                    }).finally(() => {
                        this.storageDiagnosticsInFlight = false;
                    });
                }
            }
        }, 60_000);
    }

    private sendState(connectionId: string, state: string, message?: string, reconnected = false): void {
        const win = this.getWin();
        if (!win || win.isDestroyed()) return;
        win.webContents.send('mqtt:state', { connectionId, state, message, reconnected });
    }

    flush(): void {
        this.ipcQueue.flush();
    }

    acknowledgeDisplay(id: number): void { this.ipcQueue.acknowledge(id); }
    resetConsumer(): void { this.ipcQueue.resetConsumer(); }

    async drainIncoming(): Promise<void> {
        // 冻结本次要等待的边界。其他连接仍在收包时不无限等待新消息。
        const target = this.seq + this.queuedMessageCount();
        while (this.seq < target && this.queuedMessageCount()) {
            if (isStorageBackpressured()) {
                await flushStorageAsync();
                if (isStorageBackpressured()) await new Promise(resolve => setTimeout(resolve, 25));
            } else {
                this.processMessageQueue();
                if (this.queuedMessageCount()) await new Promise<void>(resolve => setImmediate(resolve));
            }
        }
    }

    async shutdown(): Promise<void> {
        this.shuttingDown = true;
        setStoragePressureListener(null);
        writeDiagnosticLog('[mqtt] shutdown', this.diagnosticsSnapshot());
        if (this.diagnosticsTimer) {
            clearInterval(this.diagnosticsTimer);
            this.diagnosticsTimer = null;
        }
        if (this.messageQueueTimer) {
            clearTimeout(this.messageQueueTimer);
            this.messageQueueTimer = null;
        }
        for (const id of [...this.conns.keys()]) this.disconnect(id);
        await this.drainIncoming();
        this.ipcQueue.shutdown();
    }
}
