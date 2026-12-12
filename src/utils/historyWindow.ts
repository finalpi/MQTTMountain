import type { HistoryKeywordCondition, HistoryMessage, HistoryQueryOptions } from '@shared/types';

interface HistorySnapshot {
    connectionId: string | null;
    startTime?: number;
    endTime: number;
    conditions: HistoryKeywordCondition[];
    order: 'asc' | 'desc';
}

interface HistoryPage {
    offset: number;
    rows: HistoryMessage[];
    bytes: number;
}

type ReadPage = (options: HistoryQueryOptions) => Promise<HistoryMessage[]>;

/** 淘汰前按顺序记录内容摘要，回读时连同重复次数、连接和原始字节一起核对。 */
async function pageDigest(rows: HistoryMessage[]): Promise<string> {
    const encoder = new TextEncoder();
    let block = '';
    let digest = '';
    async function flush(): Promise<void> {
        const hash = await crypto.subtle.digest('SHA-256', encoder.encode(block));
        digest += Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
        block = '';
    }
    for (const row of rows) {
        block += JSON.stringify([row.connectionId, row.topic, row.time, row.payload, row.payloadBase64,
            row.payloadEncoding, row.payloadTruncated]) + '\n';
        if (block.length >= 512 * 1024) await flush();
    }
    if (block.length) await flush();
    return digest;
}

/** 历史窗口只持有相邻页。首查时固定检索条件，窗口外的页按原查询回读。 */
export class HistoryWindow {
    private pages: HistoryPage[] = [];
    private readonly evicted = new Map<number, string>();
    private reachedEnd = false;
    loaded = 0;

    constructor(
        readonly snapshot: HistorySnapshot,
        readonly label: string,
        readonly pageSize: number,
        private readonly read: ReadPage,
        private readonly maxRows = 20_000,
        private readonly maxBytes = 64 * 1024 * 1024
    ) {}

    get offset(): number { return this.pages[0]?.offset ?? 0; }
    get end(): number {
        const last = this.pages.at(-1);
        return last ? last.offset + last.rows.length : 0;
    }
    get hasMore(): boolean { return this.end < this.loaded || !this.reachedEnd; }
    get rows(): HistoryMessage[] { return this.pages.flatMap((page) => page.rows); }
    query(offset: number): HistoryQueryOptions {
        return { ...this.snapshot, offset, limit: this.pageSize + 1 };
    }

    private page(offset: number, rows: HistoryMessage[]): HistoryPage {
        let bytes = 0;
        for (const row of rows) {
            bytes += 128 + 2 * (row.topic.length + row.payload.length + (row.payloadBase64?.length ?? 0));
        }
        return { offset, rows, bytes };
    }

    first(result: HistoryMessage[]): void {
        this.reachedEnd = result.length <= this.pageSize;
        const rows = result.slice(0, this.pageSize);
        this.pages = [this.page(0, rows)];
        this.loaded = rows.length;
    }

    private async readChecked(offset: number): Promise<HistoryMessage[]> {
        const result = await this.read(this.query(offset));
        if (offset < this.loaded) {
            const digest = this.evicted.get(offset);
            if (!digest || await pageDigest(result.slice(0, this.pageSize)) !== digest) {
                throw new Error('历史内容已变化，请重新查询后再操作');
            }
        }
        return result;
    }

    async move(previous: boolean): Promise<void> {
        if (previous ? !this.offset : !this.hasMore) return;
        const offset = previous ? this.offset - this.pageSize : this.end;
        const result = await this.readChecked(offset);
        const added = this.page(offset, result.slice(0, this.pageSize));
        if (!added.rows.length) {
            this.reachedEnd = true;
            return;
        }
        const next = previous ? [added, ...this.pages] : [...this.pages, added];
        let count = next.reduce((sum, page) => sum + page.rows.length, 0);
        let bytes = next.reduce((sum, page) => sum + page.bytes, 0);
        // 当前页即使单页超预算也保留，避免大消息令翻页无法前进。
        while (next.length > 1 && (count > this.maxRows || bytes > this.maxBytes)) {
            const removed = previous ? next.pop()! : next.shift()!;
            if (!this.evicted.has(removed.offset)) this.evicted.set(removed.offset, await pageDigest(removed.rows));
            count -= removed.rows.length;
            bytes -= removed.bytes;
        }
        if (offset === this.loaded) {
            this.reachedEnd = result.length <= this.pageSize;
            this.loaded += added.rows.length;
        }
        this.pages = next;
    }

    /** 重放与展示窗口解耦，所有已加载的页核对完成之后才允许发送第一条。 */
    async replayRows(): Promise<HistoryMessage[]> {
        const result: HistoryMessage[] = [];
        for (let offset = 0; offset < this.loaded; offset += this.pageSize) {
            const page = this.pages.find((item) => item.offset === offset);
            const rows = page ? page.rows : (await this.readChecked(offset)).slice(0, this.pageSize);
            result.push(...rows);
        }
        if (result.length !== this.loaded) throw new Error('历史条数已变化，请重新查询');
        return result;
    }
}

/** 同一主题、同一毫秒的重复报文逐条抵扣，不能按一条消息丢弃整个毫秒。 */
export function historyBoundary(rows: { time: number; payload: string; payloadBase64?: string }[]) {
    const endTime = rows.at(-1)?.time;
    const counts = new Map<string, number>();
    const key = (row: { payload: string; payloadBase64?: string }) => row.payloadBase64 != null
        ? 'b' + row.payloadBase64 : 't' + row.payload;
    for (let i = rows.length - 1; i >= 0 && rows[i].time === endTime; i--) {
        const id = key(rows[i]);
        counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return {
        endTime,
        keep(row: HistoryMessage): boolean {
            if (row.time !== endTime || counts.size === 0) return true;
            const id = key(row);
            const count = counts.get(id);
            if (!count) return true;
            if (count === 1) counts.delete(id);
            else counts.set(id, count - 1);
            return false;
        }
    };
}
