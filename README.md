# MQTTMountain

一款高性能的跨平台 MQTT 桌面客户端，基于 **Electron + Vue 3 + TypeScript**。支持持续采集、跨连接历史查询和插件扩展。

![platform](https://img.shields.io/badge/platform-win%20%7C%20mac%20%7C%20linux-blue)
![stack](https://img.shields.io/badge/vue-3.5-green?logo=vue.js)
![electron](https://img.shields.io/badge/electron-32-9feaf9?logo=electron)
![license](https://img.shields.io/badge/license-MIT-yellow)

## 特性

### 连接与协议
- 支持 **mqtt / mqtts / ws / wss** 四种协议
- **多连接配置** CRUD，一键切换，导入 / 导出 JSON
- 自动重连并核对订阅确认。部分订阅被拒绝时，可在订阅管理中查看失败主题并重试

### 订阅与发布
- QoS 0 / 1 / 2，保留消息、通配符 `+` `#`
- **订阅暂停 / 恢复**（broker 侧 UNSUBSCRIBE，本地保留记录）
- 发布历史记录、一键重放、JSON 格式化

### 消息查看
- **时间线 / 主题分组** 双视图
- 主题列表支持**多种排序**：主题名 / 最近活跃 / 消息量 / 首次出现
- 全局过滤（忽略空格）+ 命中高亮
- 右键任意消息 → **格式化查看器**（自动识别 JSON，语法高亮，内置搜索 / 上下跳转 / Ctrl+F）
- 新消息自动跟随、一键置顶
- 消息禁用（指定主题不记录不推送）

### 历史查询
- 按时间范围 + 关键字 + 连接范围筛选
- 时间**快速选择**：5 分钟 / 1 小时 / 今天 / 本次启动 / 全部...
- 按主题分组，支持二次查看
- 导出：MQTTX 兼容 JSON / 按主题分组 ZIP

### 性能
- **B 方案存储**：秒级合批 + 长度前缀二进制 BLOB，写入减少 100×、磁盘占用降 30%
- 入站队列同时限制消息数和字节数。主进程批量 IPC 默认 33 ms、每批最多 800 条，等待渲染端确认，积压时优先保留回执和选中的主题
- 渲染侧环形缓冲 + `content-visibility: auto` 原生虚拟化
- SQLite WAL + 按连接 / 按小时分片 + LRU 连接缓存
- 自动清理 Worker，过期日志按天文件整删

### 个性化
- **深色 / 浅色主题**一键切换
- **消息字号**实时调节（10–22 px）
- **面板折叠**，左右栏可收起扩大主区
- 自定义消息日志目录，过期自动清理

## 截图

> 请在 Release 页面查看

## 快速开始

### 开发环境

```bash
# Node 18+ / 20 LTS
npm install
npm run dev
```

第一次启动前若 `better-sqlite3` 报 `NODE_MODULE_VERSION` 错误：

```bash
npx electron-builder install-app-deps
```

### 打包

```bash
# Windows（输出 release/*.exe）
npm run build

# 仅生成目录版（免 NSIS，调试更快）
npm run build:dir
```

产物在 `release/` 目录下：
- `MQTTMountain-<version>-win-x64.exe` — NSIS 安装包
- `win-unpacked/` — 免安装版

### CI / CD

打 tag 推送即自动构建并发布到 GitHub Release：

```bash
git tag v1.0.0
git push origin v1.0.0
```

## 技术栈

| 层 | 技术 |
|---|---|
| 桌面壳 | Electron 32 |
| 渲染 | Vue 3.5 + Pinia 2 + TypeScript 5 |
| 构建 | Vite 5 + vite-plugin-electron |
| MQTT | mqtt.js 5 |
| 持久化 | better-sqlite3 11 (WAL + 分片) |
| 打包 | electron-builder 25 |

## 目录结构

```
MQTTMountain/
├── electron/
│   ├── main/                   # 主进程
│   │   ├── index.ts            # 入口 / 窗口
│   │   ├── mqtt-service.ts     # 多连接 MQTT + 批量 IPC
│   │   ├── storage.ts          # 秒级合批 + 分片 SQLite
│   │   ├── settings.ts         # 配置 & 设置
│   │   └── ipc.ts              # IPC 路由
│   └── preload/index.ts        # contextBridge 安全 API
├── shared/types.ts             # 主 / 渲染共享类型
└── src/                        # 渲染进程（Vue 3）
    ├── components/             # UI 组件
    ├── composables/            # 组合式 API
    ├── stores/                 # Pinia store
    ├── utils/                  # 工具（RingBuffer / 过滤 / 导出...）
    └── assets/styles.scss      # 主题 / 全局样式
```

## 数据目录

- Windows: `%APPDATA%\MQTTMountain\`
- macOS: `~/Library/Application Support/MQTTMountain/`
- Linux: `~/.config/MQTTMountain/`

下分：
- `mqtt_mountain.db` — 连接配置 & 应用设置
- `message_logs/<connectionId>/<YYYY-MM-DD-HH>.db` — 按小时分片的消息库，兼容历史日库

### 使用和升级注意事项

- 连接密码在下一次保存时使用系统凭据服务加密，旧版本无法解密新格式。跨电脑迁移或回退版本前，请先用“加密备份”导出并保存备份密码。普通导出默认脱敏。Linux 需要可用的系统密钥服务才能保存带密码的连接。
- 配置丢失或临时为空时保留历史，删除连接时仅清理明确指定的连接。手动建索引只处理已关闭的分片，当前小时仍可查询。
- 历史查询会固定首查连接、时间、条件和排序。翻页缓存按 2 万条和约 64 MiB 控制，单个超大页会完整保留。重放前复核窗口外已加载的页，内容变化需重新查询。重放会实际发送消息，请确认目标连接。
- 入站上限为 10 万条或估算 64 MiB。持续超出处理能力会告警，实时展示跳过和未保存分别统计。正常退出先排空入站，再等待存储提交。
- 宿主与上云插件应配套更新。设备候选按连接隔离，机场及飞机需手动确认，切换连接或目标将中止原操作。批量解码只返回摘要，完整详情按需生成。

## 贡献

欢迎 Issue 与 PR。建议提交前执行：

```bash
npm run typecheck
```

## License

MIT
