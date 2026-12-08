// install.mjs — 把 msgbox 接进本机 Codex：
//   1. 在 Codex 的 config.toml 里登记 MCP 服务 msgbox（经官方 app-server 的 config/value/write 写，
//      不手改 TOML），工具默认免审批；
//   2. 把 msgbox 技能复制到 CODEX_HOME\skills\msgbox。
// 卸载：node codex-bridge/install.mjs --uninstall
// 桥本身（bridge/main.mjs）不用安装，直接运行。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAppServer } from './bridge/appserver.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const server = path.join(here, 'mcp', 'server.mjs');
const skillSrc = path.join(here, 'skills', 'msgbox', 'SKILL.md');
const uninstall = process.argv.includes('--uninstall');

const client = await openAppServer();
try {
  const init = await client.call('config/read', {});
  void init;
  if (uninstall) {
    await client.call('config/value/write', { keyPath: 'mcp_servers.msgbox', value: null, mergeStrategy: 'replace' });
  } else {
    await client.call('config/value/write', {
      keyPath: 'mcp_servers.msgbox',
      value: {
        command: process.execPath,
        args: [server],
        // 工具只经本机 hub 收发消息；每次都弹审批的话，桥派进来的轮次（不能审批）就用不了。
        default_tools_approval_mode: 'approve',
        startup_timeout_sec: 20,
      },
      mergeStrategy: 'replace',
    });
  }
} finally {
  client.close();
}

const codexHome = process.env.CODEX_HOME || path.join(process.env.USERPROFILE || process.env.HOME, '.codex');
const skillDir = path.join(codexHome, 'skills', 'msgbox');
if (uninstall) {
  fs.rmSync(skillDir, { recursive: true, force: true });
} else {
  fs.mkdirSync(skillDir, { recursive: true });
  fs.copyFileSync(skillSrc, path.join(skillDir, 'SKILL.md'));
}
console.log(JSON.stringify({ ok: true, action: uninstall ? 'uninstalled' : 'installed', mcpServer: 'msgbox', skill: skillDir }));
