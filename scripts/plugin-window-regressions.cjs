// 使用临时资料目录运行真实 Electron 预加载和内嵌面板，不连接 Broker。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

if (!process.versions.electron) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mqttmountain-ui-'));
    try {
        const result = spawnSync(require('electron'), ['--user-data-dir=' + dir, __filename], {
            windowsHide: true, timeout: 60000, stdio: 'inherit', env: { ...process.env, MM_WINDOW_TEST: dir }
        });
        if (result.error) throw result.error;
        process.exitCode = result.status ?? 1;
    } finally {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
} else {
    const { app, BrowserWindow, ipcMain, session, safeStorage } = require('electron');
    const root = process.env.MM_WINDOW_TEST;
    assert.ok(root && path.dirname(root) === os.tmpdir() && path.basename(root).startsWith('mqttmountain-ui-'));
    app.setPath('userData', root);
    const ts = require('typescript');
    function load(file) {
        const source = fs.readFileSync(path.resolve('electron/main', file + '.ts'), 'utf8');
        const code = ts.transpileModule(source, { compilerOptions: {
            esModuleInterop: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS
        }}).outputText;
        const mod = { exports: {} };
        new Function('require','module','exports',code)(name => name.startsWith('./') ? load(name.slice(2)) : require(name), mod, mod.exports);
        return mod.exports;
    }
    app.whenReady().then(async () => {
        session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_req, done) => done({ cancel: true }));
        const pluginDir = path.resolve('plugins/MQTTMountain-Shangyun-Plugin');
        const target = path.join(root, 'plugins', 'fixture');
        fs.mkdirSync(target, { recursive: true });
        for (const name of ['index.js', 'mqttmountain-plugin.json', 'panel']) {
            fs.cpSync(path.join(pluginDir, name), path.join(target, name), { recursive: true });
        }
        const { pluginManager: manager } = load('plugin-manager');
        await manager.init();
        await manager.setEnabled('com.finalpi.dji-shangyun', true);
        const settings = load('settings');
        const connections = { selectedId: 'test', connections: [{id:'test', name:'本地模拟', password:'fixture-only'}] };
        if (safeStorage.isEncryptionAvailable() && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')) {
            settings.writeConnections(connections);
            assert.deepEqual(settings.readConnectionsStrict(), connections);
            const db = new (require('better-sqlite3'))(path.join(root, 'mqtt_mountain.db'), { readonly: true });
            const raw = db.prepare("SELECT value FROM app_config WHERE key='connections'").get().value;
            db.close();
            assert.ok(!raw.includes('fixture-only') && raw.includes('protectedPassword'));
            console.log('✓ 系统凭据加密和配置回读');
        }
        const testWin = new BrowserWindow({ show:false, width:1480, height:960,
            webPreferences:{ preload:path.resolve('dist-electron/preload/index.js'), sandbox:false, contextIsolation:true, backgroundThrottling:false }
        });
        const unexpected = [];
        const handlers = {
            'app:getVersion': () => require('../package.json').version,
            'app:getStartTime': () => Date.now(),
            'app:checkForUpdates': () => ({ available:false }),
            'config:read': () => connections,
            'settings:get': () => ({}),
            'plugin:list': () => manager.list(),
            'plugin:checkUpdates': () => [],
            'plugin:readViewHtml': p => manager.readViewHtml(p.pluginId, p.viewId),
            'plugin:topicLabels': topics => manager.topicLabels(topics),
            'plugin:decodeBatch': items => manager.decodeBatch(items),
            'plugin:decode': item => manager.decode(item.topic, item.payload),
            'publishHistory:read': () => [],
            'mqtt:readRecent': () => ({ rows:[], throughTime:0 }),
            'history:indexStatus': () => ({ totalFiles:0, indexedFiles:0, totalMessages:0 })
        };
        const preload = fs.readFileSync('electron/preload/index.ts', 'utf8');
        const channels = new Set([...preload.matchAll(/'([a-zA-Z]+:[a-zA-Z]+)'/g)].map(match => match[1]));
        for (const channel of channels) {
            ipcMain.handle(channel, async (_e, data) => {
                if (channel === 'mqtt:publish' || channel === 'mqtt:connect') unexpected.push(channel);
                return {success:true, data:await handlers[channel]?.(data)};
            });
        }
        const wc = testWin.webContents;
        wc.on('console-message', (_e, level, message) => { if (level >= 3) console.error(message.slice(0,300)); });
        await testWin.loadFile(path.resolve('dist/index.html'));
        const run = code => wc.executeJavaScript(code);
        async function until(code) {
            for (let i=0; i<120; i++) {
                if (await run(code)) return;
                await new Promise(resolve=>setTimeout(resolve,80));
            }
            throw Error('等待界面超时 ' + code + ' ' + await run("document.querySelector('iframe')?.contentDocument?.body.innerText.slice(0,250)"));
        }
        await until("!!window.__MM_PLUGIN_HOST_BRIDGE__ && [...document.querySelectorAll('.tab')].some(t=>t.textContent==='上云 MQTT')");
        await run("[...document.querySelectorAll('.tab')].find(t=>t.textContent==='上云 MQTT').click()");
        const panel = "document.querySelector('iframe')?.contentDocument";
        await until(panel + "?.querySelectorAll('.sn-select input').length === 2");
        const now = Date.now();
        const dock = 'SIM_DOCK_007', drone = 'SIM_AIRCRAFT_007';
        wc.send('mqtt:messages', [dock,drone].map((sn,i)=>({
            connectionId:'test', topic:'thing/product/'+sn+'/osd', time:now+i, seq:i+1,
            payload:JSON.stringify({timestamp:now, gateway:dock, data:i ? {mode_code:2} : {mode_code:0,sub_device:{device_sn:drone}}})
        })),1);
        await until(panel + "?.querySelector('select[aria-label=\"机场 SN\"]')?.innerText.includes('SIM_DOCK_007')");
        await run(`(()=>{const frame = ${panel};const el=frame.querySelector('.sn-select input');el.value='dock_007';el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));})()`);
        await until(panel + "?.querySelector('select[aria-label=\"机场 SN\"]')?.value === 'SIM_DOCK_007'");
        await until(panel + "?.querySelector('select[aria-label=\"无人机 SN\"]')?.innerText.includes('SIM_AIRCRAFT_007')");
        await run("window.oldPanel = document.querySelector('iframe').contentWindow.MqttMountainHost.bridge; document.querySelector('.tabs .tab').click()");
        await until("!document.querySelector('iframe')");
        const denied = await run("window.oldPanel.publish({ topic:'fixture', payload:'test' })");
        assert.equal(denied.success, false);
        assert.deepEqual(unexpected, []);
        console.log('✓ 真实 Electron 窗口加载构建面板，模拟器 SN 搜索、回车和配对联动通过');
        testWin.destroy();
        manager.shutdown();
        settings.closeSettingsDb();
        app.exit(0);
    }).catch(error => { console.error(error); app.exit(1); });
}
