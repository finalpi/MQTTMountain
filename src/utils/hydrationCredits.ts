export interface HydrationIdentity {
    topic: string;
    payload: string;
    payloadBase64?: string;
    time: number;
}

// 无效 UTF-8 可能得到相同替代字符，二进制消息必须按实际字节区分。
export function hydrationPayloadKey(row: Pick<HydrationIdentity, 'payload' | 'payloadBase64'>): string {
    if (row.payloadBase64 != null) return '\0b' + row.payloadBase64;
    return row.payload.startsWith('\0') ? '\0t' + row.payload : row.payload;
}

type PayloadCounts = Map<string, number>;
type TopicCounts = Map<string, PayloadCounts>;

export interface HydrationCreditLedger {
    cutoff: number;
    counts: Map<number, TopicCounts>;
}

export function createHydrationCredits(cutoff: number, rows: readonly HydrationIdentity[]): HydrationCreditLedger {
    const ledger: HydrationCreditLedger = { cutoff, counts: new Map() };
    for (const row of rows) {
        let byTopic = ledger.counts.get(row.time);
        if (!byTopic) ledger.counts.set(row.time, byTopic = new Map());
        let byPayload = byTopic.get(row.topic);
        if (!byPayload) byTopic.set(row.topic, byPayload = new Map());
        const key = hydrationPayloadKey(row);
        byPayload.set(key, (byPayload.get(key) ?? 0) + 1);
    }
    return ledger;
}

/** 仅消费 snapshot 实际新增过的同一 occurrence；没有 credit 的迟到实时消息必须保留。 */
export function consumeHydrationCredit(ledger: HydrationCreditLedger | undefined, row: HydrationIdentity): boolean {
    if (!ledger || row.time > ledger.cutoff) return false;
    const byTopic = ledger.counts.get(row.time);
    const byPayload = byTopic?.get(row.topic);
    const key = hydrationPayloadKey(row);
    const remaining = byPayload?.get(key) ?? 0;
    if (remaining <= 0) return false;
    if (remaining === 1) {
        byPayload!.delete(key);
        if (byPayload!.size === 0) byTopic!.delete(row.topic);
        if (byTopic!.size === 0) ledger.counts.delete(row.time);
    } else {
        byPayload!.set(key, remaining - 1);
    }
    return true;
}
