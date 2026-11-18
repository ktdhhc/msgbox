// helpers/fake-bridge.js — 测试假桥：连接真 hub，领取任务并按 handlers 回结果。
// 只与本机测试 hub 通信（随机端口），不实现任何真实宿主 API。
import http from 'node:http';

function post(port, token, route, body, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body ?? {});
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method: 'POST',
        path: route,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          Host: `127.0.0.1:${port}`,
          Authorization: `Bearer ${token}`,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, body: json });
        });
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('fake-bridge-timeout')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

/**
 * 启动假桥。handlers: { [action]: async (task) => ({ ok, result }) }；
 * handler 返回 { ok, result }（缺 ok 视为 true），无 handler 时回
 * ok:false、result:{error:'no-handler'}。pull 用短轮询（不阻塞测试收尾）。
 *
 * 返回 ctx：
 *  - ctx.host / ctx.bridgeId / ctx.version
 *  - ctx.received: 领取过的任务（{taskId, requestId, action, input} 原样）
 *  - ctx.results: 已回的结果（{taskId, ok, result}）
 *  - ctx.postEvent(events) / ctx.postResult(body) / ctx.helloAgain()
 *  - ctx.stop() 停止轮询（销毁在途请求）
 */
export function startFakeBridge({
  hub: { port, token },
  host = 'zcode',
  bridgeId = 'bridge-fake',
  version = '1.0',
  capabilities = ['sessions.read', 'sessions.write'],
  sessions = null,
  handlers = {},
  pullWaitMs = 100,
  pullIntervalMs = 20,
  helloDelayMs = 0,
} = {}) {
  const ctx = {
    host,
    bridgeId,
    version,
    received: [],
    results: [],
    stopped: false,
    started: false,
  };
  let inFlight = null;

  async function helloOnce() {
    const res = await post(port, token, '/bridge/hello', {
      host,
      bridgeId,
      version,
      capabilities,
      ...(sessions ? { sessions } : {}),
    });
    if (res.status !== 200) {
      throw new Error(`fake-bridge hello failed: ${res.status}`);
    }
    ctx.started = true;
  }

  async function loop() {
    try {
      if (helloDelayMs > 0) await new Promise((r) => setTimeout(r, helloDelayMs));
      if (ctx.stopped) return;
      await helloOnce();
      while (!ctx.stopped) {
        const pullPromise = post(port, token, '/bridge/pull', {
          bridgeId,
          waitMs: pullWaitMs,
        });
        inFlight = pullPromise;
        const res = await pullPromise;
        inFlight = null;
        if (ctx.stopped) return;
        const tasks = res.status === 200 && res.body && Array.isArray(res.body.tasks)
          ? res.body.tasks
          : [];
        for (const task of tasks) {
          ctx.received.push(task);
          const handler = handlers[task.action];
          let ok = false;
          let result = { error: 'no-handler' };
          let errorCode = null;
          if (handler) {
            try {
              const out = await handler(task);
              if (out && typeof out === 'object' && 'ok' in out) {
                ok = Boolean(out.ok);
                result = out.result ?? null;
                // 票04：桥失败可携带受控 error.code（如 not-granted/forbidden），
                // 与正式桥 /bridge/result 的 { error: { code } } 形状一致。
                if (!ok && out.error && typeof out.error === 'object' && typeof out.error.code === 'string') {
                  errorCode = out.error.code;
                } else if (!ok && typeof out.error === 'string') {
                  errorCode = out.error;
                }
              } else {
                ok = true;
                result = out ?? null;
              }
            } catch {
              ok = false;
              result = { error: 'handler-threw' };
            }
          }
          const report = { bridgeId, taskId: task.taskId, ok, result };
          if (!ok && errorCode) report.error = { code: errorCode };
          const r = await post(port, token, '/bridge/result', report);
          ctx.results.push({ taskId: task.taskId, ok, result, response: r });
        }
        await new Promise((r) => setTimeout(r, pullIntervalMs));
      }
    } catch {
      // 测试关闭或 hub 已停：静默退出；测试自行断言业务结果。
    }
  }

  ctx.postEvent = (events) =>
    post(port, token, '/bridge/event', { bridgeId, events });
  ctx.postResult = (body) => post(port, token, '/bridge/result', { bridgeId, ...body });
  ctx.helloAgain = () => helloOnce();
  ctx.stop = () => {
    ctx.stopped = true;
    if (inFlight) {
      try {
        inFlight.destroy?.();
      } catch {
        /* 忽略 */
      }
    }
  };
  ctx.loopPromise = loop();
  return ctx;
}

export default startFakeBridge;
