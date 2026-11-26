// userenv.js — 管理页「接入」保存 webhook 地址和密钥：写进当前用户的环境变量（HKCU\Environment）。
//
// 安全约束（0.4.2，沿用 webhook.js 的规矩）：
//  - 值只经子进程的标准输入传给 PowerShell，不进命令行、不进子进程环境，别的进程看不到；
//  - 子进程的输出和报错一律丢弃，不记日志；失败只返回受控码；
//  - 变量名白名单，只能写 msgbox 自己的几个变量。
// 只支持 Windows（hub 只在 Windows 上运行）；其他平台返回 unsupported，测试注入假写入器。

import { spawn as nodeSpawn } from 'node:child_process';
import { WEBHOOK_ENV_NAMES, LEGACY_WEBHOOK_ENV_NAMES } from './webhook.js';

export const WRITABLE_ENV_NAMES = Object.freeze([
  WEBHOOK_ENV_NAMES.url,
  WEBHOOK_ENV_NAMES.key,
  LEGACY_WEBHOOK_ENV_NAMES.url,
  LEGACY_WEBHOOK_ENV_NAMES.key,
]);

/** PowerShell 脚本：从内嵌的 base64 JSON 读 {名字: 值|null}，逐个写进用户环境变量（null 即删除）。 */
export function buildScript(values) {
  const b64 = Buffer.from(JSON.stringify(values), 'utf8').toString('base64');
  // 写成一行：-Command - 按交互方式逐行读，多行的 try 块要额外空行才会执行。
  return "$ErrorActionPreference = 'Stop'; try { "
    + `$j = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')) | ConvertFrom-Json; `
    + "foreach ($p in $j.PSObject.Properties) { [Environment]::SetEnvironmentVariable($p.Name, $p.Value, 'User') }; "
    + 'exit 0 } catch { exit 1 }\n';
}

/**
 * 返回 set(values) → Promise<{ ok:true } | { ok:false, code:'unsupported'|'invalid-input'|'write-failed' }>。
 * values: { 变量名: 字符串 | null }。
 */
export function createUserEnvWriter({ platform = process.platform, spawn = nodeSpawn, timeoutMs = 20_000 } = {}) {
  return async function set(values) {
    if (platform !== 'win32') return { ok: false, code: 'unsupported' };
    const names = Object.keys(values || {});
    if (!names.length || !names.every((n) => WRITABLE_ENV_NAMES.includes(n))) return { ok: false, code: 'invalid-input' };
    for (const n of names) {
      const v = values[n];
      if (v !== null && (typeof v !== 'string' || !v || /[\u0000-\u001f]/.test(v))) return { ok: false, code: 'invalid-input' };
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = (r) => { if (!done) { done = true; resolve(r); } };
      let child;
      try {
        child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'], {
          stdio: ['pipe', 'ignore', 'ignore'],
          windowsHide: true,
        });
      } catch {
        finish({ ok: false, code: 'write-failed' });
        return;
      }
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* 忽略 */ }
        finish({ ok: false, code: 'write-failed' });
      }, timeoutMs);
      child.on('error', () => { clearTimeout(timer); finish({ ok: false, code: 'write-failed' }); });
      child.on('exit', (code) => { clearTimeout(timer); finish(code === 0 ? { ok: true } : { ok: false, code: 'write-failed' }); });
      try {
        child.stdin.on('error', () => { /* 子进程提前退出时忽略 EPIPE */ });
        child.stdin.end(buildScript(values), 'utf8');
      } catch {
        clearTimeout(timer);
        finish({ ok: false, code: 'write-failed' });
      }
    });
  };
}
