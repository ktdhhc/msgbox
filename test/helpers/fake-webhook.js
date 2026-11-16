// helpers/fake-webhook.js — 本地假 webhook：随机端口，记录 Bearer 头与正文，
// 不外发、不落盘。respond 可注入成功/失败/延迟行为。
import http from 'node:http';

/**
 * 启动假 webhook。respond: (req, body) => ({ status, body? }) | Promise；
 * 缺省 200。resolve 后返回 ctx：
 *  - ctx.url（http://127.0.0.1:<port>/hook）、ctx.port
 *  - ctx.requests: [{ headers, body, raw, at }]
 *  - ctx.callCount / ctx.authorization 头列表
 *  - ctx.setRespond(fn)  动态切换响应行为（如先失败后成功）
 *  - ctx.waitFor(count, { timeoutMs })  轮询等待收到第 count 次 POST
 *  - ctx.stop() 关闭服务
 */
export function startFakeWebhook({ respond } = {}) {
  const requests = [];
  let respondFn = respond ?? (() => ({ status: 200 }));
  let closed = false;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
      const record = {
        headers: { ...req.headers },
        authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : null,
        body,
        raw,
        path: req.url,
        at: Date.now(),
      };
      requests.push(record);
      let status = 200;
      try {
        const out = await respondFn(record, body);
        if (out && typeof out === 'object' && Number.isInteger(out.status)) status = out.status;
      } catch {
        status = 500;
      }
      const payload = JSON.stringify({ ok: true });
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      });
      res.end(payload);
    });
  });

  const ctx = {
    requests,
    get callCount() {
      return requests.length;
    },
    get authorization() {
      return requests.map((r) => r.authorization);
    },
    setRespond(fn) {
      respondFn = fn ?? (() => ({ status: 200 }));
    },
    waitFor(count, { timeoutMs = 3000 } = {}) {
      const deadline = Date.now() + timeoutMs;
      return new Promise((resolve, reject) => {
        const tick = () => {
          if (requests.length >= count) return resolve(true);
          if (Date.now() >= deadline) {
            return reject(new Error(`fake-webhook: only ${requests.length}/${count} requests`));
          }
          setTimeout(tick, 15);
        };
        tick();
      });
    },
    async stop() {
      if (closed) return;
      closed = true;
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      ctx.port = server.address().port;
      ctx.url = `http://127.0.0.1:${ctx.port}/hook`;
      resolve(ctx);
    });
  });
}

export default startFakeWebhook;
