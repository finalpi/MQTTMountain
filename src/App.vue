<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import AppHeader from './components/AppHeader.vue';
import ConnectionPanel from './components/ConnectionPanel.vue';
import SubscriptionPanel from './components/SubscriptionPanel.vue';
import PublishPanel from './components/PublishPanel.vue';
import MessageViewer from './components/MessageViewer.vue';
import HistoryPanel from './components/HistoryPanel.vue';
import PluginPanel from './components/PluginPanel.vue';
import PluginWebView from './components/PluginWebView.vue';
import SettingsPanel from './components/SettingsPanel.vue';
import ToastHost from './components/ToastHost.vue';
import FormatViewerModal from './components/FormatViewerModal.vue';
import UpdateNotice from './components/UpdateNotice.vue';
import { useConnectionStore } from './stores/connection';
import { useMessageStore } from './stores/messages';
import { useSettingsStore } from './stores/settings';
import { usePluginStore } from './stores/plugins';
import { useMqttBridge } from './composables/useMqttBridge';
import { installPluginHostBridge } from './composables/usePluginHostBridge';
import { useToast } from './composables/useToast';
import { useFocusFix } from './composables/useFocusFix';
import { useUpdater } from './composables/useUpdater';
import { useStorageDiskPressure } from './composables/useStorageDiskPressure';
import { formatBytes } from './utils/format';

const conn = useConnectionStore();
const msg = useMessageStore();
const settings = useSettingsStore();
const plugins = usePluginStore();
const { start, stop } = useMqttBridge();
const toast = useToast();
const updater = useUpdater();
const storagePressure = useStorageDiskPressure();
useFocusFix();
let teardownPluginHostBridge: (() => void) | null = null;
let teardownAutoDeleteDone: (() => void) | null = null;
let rendererDiagnosticsTimer: number | null = null;
let teardownStorageDiskPressure: (() => void) | null = null;

type StaticMainTab = 'messages' | 'history' | 'plugins';
type MainTab = StaticMainTab | `plugin:${string}`;

const mainTab = ref<MainTab>('messages');
const leftCollapsed = ref(false);
const rightCollapsed = ref(false);

const pluginCenterViews = computed(() => plugins.centerViews);
function pluginTab(view: { pluginId: string; id: string }): `plugin:${string}` {
    return `plugin:${encodeURIComponent(view.pluginId)}:${encodeURIComponent(view.id)}`;
}
const activePluginView = computed(() => {
    if (!mainTab.value.startsWith('plugin:')) return null;
    return pluginCenterViews.value.find((view) => pluginTab(view) === mainTab.value) ?? null;
});
watch(pluginCenterViews, () => {
    if (mainTab.value.startsWith('plugin:') && !activePluginView.value) mainTab.value = 'messages';
});

function logRendererDiagnostics(): void {
    const selectedId = conn.selectedId;
    const bucket = msg.bucketFor(selectedId);
    const memory = (performance as Performance & {
        memory?: { usedJSHeapSize?: number; totalJSHeapSize?: number; jsHeapSizeLimit?: number };
    }).memory;
    let topicBufferedMessages = 0;
    let decodedMessages = 0;
    let retainedPayloadChars = 0;
    for (const topic of bucket.topics.values()) topicBufferedMessages += topic.buf.length;
    const selectedTopicView = bucket.selectedTopic ? bucket.topics.get(bucket.selectedTopic) : null;
    bucket.timeline.forEachReverse((row) => {
        retainedPayloadChars += row.payload.length;
        if (row.decoded) decodedMessages++;
    });
    console.info(`[renderer-diagnostics] ${JSON.stringify({
        activeMainTab: mainTab.value.startsWith('plugin:') ? 'plugin' : mainTab.value,
        hasSelectedConnection: Boolean(selectedId),
        timelineMessages: bucket.timeline.length,
        topicBufferedMessages,
        selectedTopicLength: bucket.selectedTopic?.length ?? 0,
        selectedTopicBufferedMessages: selectedTopicView?.buf.length ?? 0,
        selectedTopicLastTime: selectedTopicView?.lastTime ?? 0,
        selectedTopicLastSeq: selectedTopicView?.lastSeq ?? 0,
        topicsVersion: bucket.topicsVersion,
        decodedMessages,
        retainedPayloadMbApprox: Math.round(retainedPayloadChars * 2 / 1024 / 1024),
        topics: bucket.topics.size,
        publishHistory: bucket.publishHistory.length,
        pluginCenterViews: pluginCenterViews.value.length,
        usedHeapMb: memory?.usedJSHeapSize ? Math.round(memory.usedJSHeapSize / 1024 / 1024) : undefined,
        totalHeapMb: memory?.totalJSHeapSize ? Math.round(memory.totalJSHeapSize / 1024 / 1024) : undefined,
        heapLimitMb: memory?.jsHeapSizeLimit ? Math.round(memory.jsHeapSizeLimit / 1024 / 1024) : undefined
    })}`);
}

onMounted(async () => {
    teardownStorageDiskPressure = window.api.onStorageDiskPressure((next) => {
        const previousLevel = storagePressure.state.current?.level ?? null;
        storagePressure.update(next);
        if (previousLevel === next.level) return;
        const free = `${formatBytes(next.freeBytes)}（${(next.freeRatio * 100).toFixed(1)}%）`;
        if (next.level === 'critical') {
            toast.error(`日志磁盘空间严重不足：剩余 ${free}。历史写入已暂停，实时消息仍继续显示。`);
        } else if (next.level === 'warning') {
            toast.warning(`日志磁盘空间不足：剩余 ${free}，请尽快清理或更换日志目录。`);
        } else if (previousLevel === 'warning' || previousLevel === 'critical') {
            toast.success(`日志磁盘空间已恢复：剩余 ${free}，历史写入已恢复。`);
        }
    });
    teardownPluginHostBridge = installPluginHostBridge();
    await Promise.all([
        conn.load().catch(error => toast.error(error instanceof Error ? error.message : '连接配置读取失败')),
        settings.load(), plugins.refresh()
    ]);
    msg.setLimits(settings.state.maxMemoryMessages, settings.state.maxPerTopic);
    await Promise.all(
        conn.list.map(async (item) => {
            const r = await window.api.publishHistoryRead({ connectionId: item.id, limit: 50 });
            if (r.success && r.data) {
                msg.replacePublishHistory(item.id, r.data.map((row) => ({
                    topic: row.topic,
                    payload: row.payload,
                    qos: row.qos,
                    retain: row.retain,
                    time: row.time
                })));
            }
        })
    );
    start();
    logRendererDiagnostics();
    rendererDiagnosticsTimer = window.setInterval(logRendererDiagnostics, 60_000);
    void updater.check({ silent: true });
    void plugins.checkUpdates().then((result) => {
        if (result.ok && plugins.availableUpdates.length) {
            toast.warning(`发现 ${plugins.availableUpdates.length} 个插件可更新`);
        }
    });

    teardownAutoDeleteDone = window.api.onAutoDeleteDone((files) => {
        if (files > 0) toast.info(`已自动清理 ${files} 个过期日志文件`);
    });
});

onBeforeUnmount(() => {
    stop();
    teardownPluginHostBridge?.();
    teardownPluginHostBridge = null;
    teardownAutoDeleteDone?.();
    teardownAutoDeleteDone = null;
    teardownStorageDiskPressure?.();
    teardownStorageDiskPressure = null;
    if (rendererDiagnosticsTimer != null) {
        window.clearInterval(rendererDiagnosticsTimer);
        rendererDiagnosticsTimer = null;
    }
});
</script>

<template>
    <div class="app-root">
        <AppHeader />
        <main class="grid" :class="{ 'left-collapsed': leftCollapsed, 'right-collapsed': rightCollapsed }">
            <aside class="left">
                <ConnectionPanel />
            </aside>

            <section class="center">
                <div class="tabs">
                    <button
                        class="col-toggle"
                        :class="{ flipped: leftCollapsed }"
                        :title="leftCollapsed ? '展开左栏' : '收起左栏'"
                        @click="leftCollapsed = !leftCollapsed"
                    >‹</button>
                    <button class="tab" :class="{ active: mainTab === 'messages' }" @click="mainTab = 'messages'">实时消息</button>
                    <button class="tab" :class="{ active: mainTab === 'history' }" @click="mainTab = 'history'">历史查询</button>
                    <button
                        v-for="view in pluginCenterViews"
                        :key="view.pluginId + ':' + view.id"
                        class="tab"
                        :class="{ active: mainTab === pluginTab(view) }"
                        :title="view.description || view.pluginName"
                        @click="mainTab = pluginTab(view)"
                    >{{ view.name }}</button>
                    <button class="tab" :class="{ active: mainTab === 'plugins' }" @click="mainTab = 'plugins'">插件</button>
                    <span class="tab-spacer"></span>
                    <button
                        class="col-toggle"
                        :class="{ flipped: rightCollapsed }"
                        :title="rightCollapsed ? '展开右栏' : '收起右栏'"
                        @click="rightCollapsed = !rightCollapsed"
                    >›</button>
                </div>
                <div class="tab-body">
                    <MessageViewer v-show="mainTab === 'messages'" />
                    <HistoryPanel v-show="mainTab === 'history'" />
                    <PluginWebView
                        v-if="activePluginView?.type === 'web'"
                        v-show="mainTab === pluginTab(activePluginView)"
                        :view="activePluginView"
                    />
                    <section v-else-if="activePluginView" class="panel plugin-view-unsupported">
                        暂不支持该插件视图类型：{{ activePluginView.type }}
                    </section>
                    <PluginPanel v-show="mainTab === 'plugins'" />
                </div>
            </section>

            <aside class="right">
                <SubscriptionPanel />
                <PublishPanel />
                <SettingsPanel />
            </aside>
        </main>
        <ToastHost />
        <FormatViewerModal />
        <UpdateNotice />
    </div>
</template>

<style lang="scss" scoped>
.app-root {
    height: 100%;
    display: flex;
    flex-direction: column;
    overflow: hidden;
}

.grid {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: 320px minmax(0, 1fr) 360px;
    gap: 12px;
    padding: 12px;
    transition: grid-template-columns 0.22s ease;
}

.grid.left-collapsed {
    grid-template-columns: 0 minmax(0, 1fr) 360px;
    gap: 0 12px;

    .left {
        display: none;
    }
}

.grid.right-collapsed {
    grid-template-columns: 320px minmax(0, 1fr) 0;
    gap: 0 12px;

    .right {
        display: none;
    }
}

.grid.left-collapsed.right-collapsed {
    grid-template-columns: 0 minmax(0, 1fr) 0;
    gap: 0;
}

.left,
.right,
.center {
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.left {
    grid-column: 1;
}

.center {
    grid-column: 2;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    overflow: hidden;
    gap: 0;
}

.right {
    grid-column: 3;
    overflow: hidden;
    padding-right: 2px;
}

.left {
    :deep(> .panel) {
        flex: 1;
        min-height: 0;
    }
}

.tabs {
    display: flex;
    align-items: center;
    padding: 8px 8px 0;
    gap: 4px;
    border-bottom: 1px solid var(--border);
    background: var(--head-bg);

    .tab {
        background: transparent;
        border: 1px solid transparent;
        border-bottom: none;
        padding: 8px 14px;
        color: var(--text-2);
        font-size: 13px;
        border-radius: 8px 8px 0 0;
        cursor: pointer;
        transition: color 0.15s, background 0.15s;

        &:hover {
            color: var(--text-0);
        }

        &.active {
            color: var(--text-0);
            background: var(--surface);
            border-color: var(--border);
            border-bottom: 1px solid var(--surface);
            margin-bottom: -1px;
            font-weight: 600;
        }
    }

    .tab-spacer {
        flex: 1;
    }

    .col-toggle {
        width: 26px;
        height: 26px;
        display: grid;
        place-items: center;
        border: 1px solid var(--border);
        background: var(--input-bg);
        color: var(--text-1);
        border-radius: 6px;
        font-size: 14px;
        cursor: pointer;
        transition: background 0.15s, transform 0.2s, color 0.15s;
        font-family: inherit;
        line-height: 1;

        &:hover {
            background: var(--card-hover-bg);
            color: var(--text-0);
        }

        &.flipped {
            transform: rotate(180deg);
        }
    }
}

.tab-body {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;

    :deep(> section.panel) {
        flex: 1;
        min-height: 0;
        border: none;
        border-radius: 0;
        background: transparent;
        backdrop-filter: none;
    }

    :deep(> section.panel > .panel-head) {
        padding: 10px 16px;
    }
}

.right {
    :deep(> .panel) {
        flex: 0 0 auto;
    }

    :deep(> .panel.open) {
        flex: 1 1 0;
        min-height: 0;
    }

    :deep(> .panel.open > .panel-body) {
        overflow-y: auto;
    }
}

.right::-webkit-scrollbar,
.left::-webkit-scrollbar {
    width: 6px;
}
</style>
