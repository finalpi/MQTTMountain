import type { BrowserWindow } from 'electron';
import type { MqttMessage } from '../../shared/types';

function cost(item: MqttMessage): number {
    return 128 + 2 * (item.topic.length + item.payload.length + (item.payloadBase64?.length ?? 0));
}

const QUEUE_BYTES = 24 * 1024 * 1024;
const BATCH_BYTES = 1024 * 1024;
const MAX_IN_FLIGHT = 3;
const IPC_FLUSH_MS = 33;
const IPC_BATCH_HARD = 800;
const IPC_QUEUE_HARD = 16000;
const IPC_BACKLOG_FLUSH_MS = 0;

export class MqttIpcQueue {
    private queue: MqttMessage[] = [];
    private bytes = 0;
    private nextBatch = 0;
    private inFlight = new Map<number, number>();
    private skipped = 0;
    private lastReport = 0;
    private timer: NodeJS.Timeout | null = null;
    private activeConnectionId: string | null = null;
    private pausedConnections = new Set<string>();
    private priorityTopics = new Map<string, string | null>();

    constructor(private readonly getWin: () => BrowserWindow | null) {}

    enqueue(msg: MqttMessage): void {
        if (!this.shouldSend(msg.connectionId)) return;
        this.queue.push(msg);
        this.bytes += cost(msg);
        if (this.queue.length > IPC_QUEUE_HARD || this.bytes > QUEUE_BYTES) this.trimQueue();
        if (this.inFlight.size >= MAX_IN_FLIGHT) return;
        if (this.queue.length >= IPC_BATCH_HARD || this.bytes >= BATCH_BYTES) this.flush();
        else this.scheduleFlush(IPC_FLUSH_MS);
    }

    setActiveConnection(connectionId: string | null): void {
        this.activeConnectionId = connectionId || null;
        this.trimInactiveQueuedMessages();
    }

    setDisplayPaused(connectionId: string, paused: boolean): void {
        if (!connectionId) return;
        if (paused) this.pausedConnections.add(connectionId);
        else this.pausedConnections.delete(connectionId);
        this.trimInactiveQueuedMessages();
    }

    setPriorityTopic(connectionId: string, topic: string | null): void {
        if (!connectionId) return;
        this.priorityTopics.set(connectionId, topic);
    }

    dropConnection(connectionId: string): void {
        if (!connectionId) return;
        this.pausedConnections.delete(connectionId);
        this.priorityTopics.delete(connectionId);
        this.queue = this.queue.filter((item) => item.connectionId !== connectionId);
        this.recount();
    }

    resetConsumer(): void {
        this.inFlight.clear();
        this.setActiveConnection(null);
    }

    acknowledge(id: number): void {
        if (this.inFlight.delete(id)) this.scheduleFlush(0);
    }

    stats() {
        return { queuedBytes: this.bytes, inFlight: this.inFlight.size,
            inFlightBytes: [...this.inFlight.values()].reduce((n, v) => n + v, 0), skippedDisplay: this.skipped };
    }

    size(): number {
        return this.queue.length;
    }

    flush(): void {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        if (!this.queue.length || this.inFlight.size >= MAX_IN_FLIGHT) return;
        const win = this.getWin();
        if (!win || win.isDestroyed()) {
            this.resetConsumer();
            return;
        }

        let bytes = 0;
        let count = 0;
        while (count < this.queue.length && count < IPC_BATCH_HARD) {
            const next = cost(this.queue[count]);
            if (count && bytes + next > BATCH_BYTES) break;
            bytes += next;
            count++;
        }
        const batch = this.queue.splice(0, count);
        this.bytes -= bytes;
        const id = ++this.nextBatch;
        this.inFlight.set(id, bytes);
        try {
            win.webContents.send('mqtt:messages', batch, id);
        } catch (e) {
            this.inFlight.delete(id);
            this.skipped += batch.length;
            console.error('[mqtt] send batch:', e);
        }

        if (this.queue.length > 0) this.scheduleFlush(IPC_BACKLOG_FLUSH_MS);
    }

    shutdown(): void {
        this.flush();
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        this.resetConsumer();
        this.pausedConnections.clear();
        this.priorityTopics.clear();
        this.activeConnectionId = null;
    }

    private shouldSend(connectionId: string): boolean {
        return !!this.activeConnectionId
            && connectionId === this.activeConnectionId
            && !this.pausedConnections.has(connectionId);
    }

    private recount(): void {
        this.bytes = this.queue.reduce((n, msg) => n + cost(msg), 0);
    }

    private trimInactiveQueuedMessages(): void {
        this.queue = this.queue.filter(item => this.shouldSend(item.connectionId));
        this.recount();
    }

    private trimQueue(): void {
        // 只淘汰展示副本，优先保留回执和正在查看的主题，分段释放避免逐条扫描。
        const removed = new Uint8Array(this.queue.length);
        let dropped = 0;
        for (let tier = 0; tier <= 2; tier++) {
            for (let i = 0; i < this.queue.length; i++) {
                if (this.queue.length - dropped <= IPC_QUEUE_HARD * 0.85 && this.bytes <= QUEUE_BYTES * 0.85) break;
                const item = this.queue[i];
                const rank = item.topic.endsWith('_reply') ? 2 : item.topic === this.priorityTopics.get(item.connectionId) ? 1 : 0;
                if (rank !== tier) continue;
                removed[i] = 1;
                dropped++;
                this.bytes -= cost(item);
            }
        }
        this.queue = this.queue.filter((_, i) => !removed[i]);
        this.skipped += dropped;
        if (Date.now() - this.lastReport > 10000) {
            this.lastReport = Date.now();
            console.warn('[mqtt] 展示队列积压，累计跳过', this.skipped);
        }
    }

    private scheduleFlush(delayMs: number): void {
        if (this.timer || !this.queue.length || this.inFlight.size >= MAX_IN_FLIGHT) return;
        this.timer = setTimeout(() => {
            this.timer = null;
            this.flush();
        }, delayMs);
    }
}
