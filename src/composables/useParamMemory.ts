import { ref, shallowReactive } from 'vue';
import { recordRendererPerf } from '@/utils/rendererPerf';

const MAX_KEYS = 300;
const MAX_PER_KEY = 100;
const MAX_VALUE_LENGTH = 4096;
const MAX_BYTES = 512 * 1024;
const SKIP = /^(tid|bid|ts|timestamp|now|password|access_key_secret|security_token|token|__proto__|constructor|prototype)$/i;
const TELEMETRY = /^(airportPosition|airportProp|airportProps|liveVideoIds|payloadIndexes|cameraPayloadIndexes):/;
type Values = Record<string, string[]>;
const empty = (): Values => Object.create(null);
const state = shallowReactive({ data: empty() });
const revision = ref(0);
let manual = empty();
let scope = '';
let dirty = false;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
const order = new Set<string>();
const times = new Map<string, number>();

function keyOf(key: string): string {
    return typeof key === 'string' && key.length <= 200 && !SKIP.test(key.trim()) ? key.trim() : '';
}

function clean(values: unknown[]): string[] {
    const result = new Set<string>();
    for (const value of values) {
        if (value == null) continue;
        const text = String(value).trim();
        if (text && text.length <= MAX_VALUE_LENGTH) result.add(text);
        if (result.size >= MAX_PER_KEY) break;
    }
    return [...result];
}

// 高频遥测只在当前连接的内存中保留，手工参数独立保存。旧全局记录没有来源，不能自动带入任一连接。
function setConnection(id: string | null, reset = false): void {
    const next = id ? 'mm_param_memory.v2:' + id : '';
    if (!reset && next === scope) return;
    flush();
    scope = next;
    order.clear();
    times.clear();
    manual = empty();
    if (scope) {
        try {
            const stored = JSON.parse(localStorage.getItem(scope) || '{}');
            for (const raw of Object.keys(stored).slice(-MAX_KEYS)) {
                const key = keyOf(raw);
                if (!key || TELEMETRY.test(key) || !Array.isArray(stored[raw])) continue;
                manual[key] = clean(stored[raw]);
                order.add(key);
            }
        } catch { /* 旧记录损坏不阻塞连接 */ }
    }
    state.data = Object.assign(empty(), manual);
    revision.value++;
}

function flush(): void {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = undefined;
    if (!dirty || !scope) return;
    const started = performance.now();
    dirty = false;
    try {
        const bounded = empty();
        let bytes = 0;
        for (const key of Object.keys(manual).reverse()) {
            bytes += (key.length + manual[key].reduce((sum, value) => sum + value.length + 3, 0)) * 2;
            if (bytes > MAX_BYTES) break;
            bounded[key] = manual[key];
        }
        localStorage.setItem(scope, JSON.stringify(bounded));
    } catch { console.warn('[params] 参数历史保存失败'); }
    recordRendererPerf('param-memory.persist', performance.now() - started, Object.keys(manual).length);
}

function scheduleSave(): void {
    dirty = true;
    if (!saveTimer) saveTimer = setTimeout(flush, 350);
}
if (typeof window !== 'undefined') window.addEventListener?.('pagehide', flush);

function update(key: string, values: string[]): void {
    const previous = state.data[key] ?? [];
    if (previous.length === values.length && previous.every((v, i) => v === values[i])) return;
    order.delete(key);
    order.add(key);
    state.data[key] = values;
    while (order.size > MAX_KEYS) {
        const oldest = order.values().next().value!;
        order.delete(oldest);
        times.delete(oldest);
        delete state.data[oldest];
    }
    revision.value++;
}

function remember(key: string, value: unknown): void {
    key = keyOf(key);
    if (!key || TELEMETRY.test(key)) return;
    const [v] = clean([value]);
    if (!v || /^\d{12,}$/.test(v) || /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v)) return;
    if (manual[key]?.[0] !== v) {
        const values = clean([v, ...(manual[key] || [])]);
        delete manual[key];
        manual[key] = values;
        const keys = Object.keys(manual);
        if (keys.length > MAX_KEYS) delete manual[keys[0]];
        scheduleSave();
    }
    update(key, clean([v, ...(state.data[key] || [])]));
}

function rememberLive(key: string, value: string | string[], time: number): void {
    key = keyOf(key);
    if (!key) return;
    const values = clean(Array.isArray(value) ? value : [value]);
    if (!values.length) return;
    if (TELEMETRY.test(key)) {
        if ((times.get(key) ?? 0) > time) return;
        times.set(key, time);
        update(key, values);
    } else {
        const existing = state.data[key] ?? [];
        if (values.every(v => existing.includes(v))) return;
        update(key, clean([...values, ...existing]));
    }
}

function suggestionsFor(key: string): string[] {
    void revision.value;
    return state.data[keyOf(key)] ?? [];
}
function replaceKey(key: string, values: unknown[]): void {
    key = keyOf(key);
    if (key) update(key, clean(values));
}
function forgetKey(key: string): void {
    delete manual[key];
    delete state.data[key];
    times.delete(key);
    order.delete(key);
    revision.value++;
    scheduleSave();
}
function forgetValue(key: string, value: string): void {
    if (manual[key]) manual[key] = manual[key].filter(x => x !== value);
    update(key, suggestionsFor(key).filter(x => x !== value));
    scheduleSave();
}

export function useParamMemory() {
    return { remember, rememberLive, suggestionsFor, forgetKey, forgetValue, replaceKey, setConnection, state,
        get version() { return revision.value; } };
}
