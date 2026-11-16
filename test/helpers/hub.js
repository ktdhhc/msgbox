// helpers/hub.js — 测试脚手架：每个用例独立临时目录 + port 0 随机端口 + 可控时钟。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHub } from '../../src/hub.js';

export function createClock(start = 1_000_000) {
  let current = start;
  return {
    now: () => current,
    advance(ms) {
      current += ms;
    },
    set(ms) {
      current = ms;
    },
  };
}

function makePost(getCtx) {
  return function post(route, body, opts = {}) {
    const ctx = getCtx();
    return new Promise((resolve, reject) => {
      const payload = opts.raw !== undefined ? opts.raw : JSON.stringify(body ?? {});
      const headers = {
        'Content-Type': 'application/json',
        // 显式 Content-Length：GET 带体时避免 chunked 编码被服务器解析器拒绝。
        'Content-Length': Buffer.byteLength(payload),
        Host: opts.host ?? `127.0.0.1:${ctx.port}`,
      };
      if (opts.token !== null) {
        headers.Authorization = `Bearer ${opts.token ?? ctx.token}`;
      }
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: ctx.port,
          method: opts.method ?? 'POST',
          path: route,
          headers,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json;
            try {
              json = JSON.parse(text);
            } catch {
              json = text;
            }
            resolve({ status: res.statusCode, body: json, headers: res.headers });
          });
        },
      );
      req.on('error', reject);
      req.write(payload);
      req.end();
    });
  };
}

/**
 * 启动一个测试 hub。返回 ctx：
 *  - ctx.hub / ctx.dir / ctx.port / ctx.token / ctx.clock
 *  - ctx.post(route, body, opts) 以假桥身份发请求（可覆盖 host/token 测拒绝路径）
 *  - ctx.stop() 关闭「当前」hub（重启后指向新实例）并清理目录
 */
export async function startHub(overrides = {}) {
  // 支持外部指定数据目录（CLI 子进程测试经 hub.json 发现连接）；
  // 未指定时自建独立临时目录，ctx.stop() 一并清理。
  const dir = overrides.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'msgbox-hub-'));
  const clock = overrides.clock || createClock(overrides.clockStart);

  const config = {
    dataDir: dir,
    port: 0,
    secureToken: false, // 测试不触碰 ACL（ACL 失败路径不强制自动测试）
    fileLog: overrides.fileLog ?? false,
    now: clock.now,
    claimTimeoutMs: 1000,
    taskLifetimeMs: 10_000,
    coldStartRetryDelayMs: 100,
    maxRetries: 3,
    onlineTimeoutMs: 1000,
    pollIntervalMs: 10,
    longPollMaxMs: 2000,
    ...overrides.config,
  };
  if (overrides.token) config.token = overrides.token;
  // 票02：webhook 管线开关与注入（假 URL/假读取器），缺省关闭。
  if (overrides.webhook !== undefined) config.webhook = overrides.webhook;
  if (overrides.callWaitDefaultMs !== undefined) {
    config.callWaitDefaultMs = overrides.callWaitDefaultMs;
  }
  if (overrides.callWaitMaxMs !== undefined) {
    config.callWaitMaxMs = overrides.callWaitMaxMs;
  }

  const ctx = { dir, clock };
  ctx.hub = createHub(config);
  await ctx.hub.start();
  ctx.token = ctx.hub.token;
  ctx.port = ctx.hub.port;
  ctx.post = makePost(() => ctx);
  ctx.stop = async () => {
    await ctx.hub.stop();
    // Windows 上 SQLite WAL 句柄释放后 rmSync 才能成功。
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };
  return ctx;
}

/** 用同一目录重启 hub，模拟进程重启但保留 SQLite（ctx 原地更新）。 */
export async function restartHub(ctx, overrides = {}) {
  await ctx.hub.stop();
  const config = {
    dataDir: ctx.dir,
    port: 0,
    secureToken: false,
    fileLog: false,
    now: ctx.clock.now,
    claimTimeoutMs: 1000,
    taskLifetimeMs: 10_000,
    coldStartRetryDelayMs: 100,
    maxRetries: 3,
    onlineTimeoutMs: 1000,
    pollIntervalMs: 10,
    longPollMaxMs: 2000,
    ...overrides.config,
  };
  if (overrides.token) config.token = overrides.token;
  if (overrides.webhook !== undefined) config.webhook = overrides.webhook;
  ctx.hub = createHub(config);
  await ctx.hub.start();
  ctx.token = ctx.hub.token;
  ctx.port = ctx.hub.port;
  return ctx;
}
