// hub.js — 读 hub.json、调 hub 的 HTTP 接口、写插件自己的日志文件。桥和给模型的工具共用。
//
// 日志只记动作、受控错误码与耗时；不记 prompt、会话正文、令牌、宿主异常原文。

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CODE_RE = /^[a-z][a-z0-9-]{0,63}$/;

export class ControlledError extends Error {
  constructor(code) {
    super(code);
    this.name = 'ControlledError';
    this.code = code;
  }
}
export const controlled = (code) => new ControlledError(code);

export const msgboxDir = () => path.join(os.homedir(), '.msgbox');
export const defaultConfigPath = () => path.join(msgboxDir(), 'hub.json');

export function readHubConfig(configPath = defaultConfigPath()) {
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch {
    throw controlled('hub-config-missing');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw controlled('hub-config-bad-json');
  }
  if (!Number.isInteger(parsed?.port) || parsed.port < 1 || parsed.port > 65535
    || typeof parsed?.token !== 'string' || parsed.token.length === 0) {
    throw controlled('hub-config-invalid');
  }
  return { port: parsed.port, token: parsed.token };
}

const httpAgent = new http.Agent({ keepAlive: false });

/** 调 hub：method GET 时不带正文。返回解析后的 JSON；非 2xx 或 ok:false 抛受控码。 */
export function hubRequest(cfg, method, route, body, timeoutMs, aborts) {
  return new Promise((resolve, reject) => {
    const ac = new AbortController();
    aborts?.add(ac);
    const timer = setTimeout(() => ac.abort(), Math.max(1, timeoutMs));
    let settled = false;
    const done = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      aborts?.delete(ac);
      fn(arg);
    };
    const payload = method === 'GET' ? null : Buffer.from(JSON.stringify(body ?? {}), 'utf8');
    const headers = { Host: `127.0.0.1:${cfg.port}`, Authorization: `Bearer ${cfg.token}` };
    if (payload) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = payload.length;
    }
    const req = http.request({
      hostname: '127.0.0.1', port: cfg.port, method, path: route, agent: httpAgent, signal: ac.signal, headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', () => done(reject, controlled('hub-unreachable')));
      res.on('end', () => {
        let parsed;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          done(reject, controlled(res.statusCode === 404 ? 'hub-route-missing' : 'hub-bad-response'));
          return;
        }
        if (res.statusCode < 200 || res.statusCode >= 300 || parsed?.ok === false) {
          const code = typeof parsed?.error === 'string' ? parsed.error : parsed?.error?.code;
          done(reject, controlled(typeof code === 'string' && CODE_RE.test(code) ? code : 'hub-error'));
          return;
        }
        done(resolve, parsed);
      });
    });
    req.on('error', () => done(reject, controlled(ac.signal.aborted ? 'request-timeout' : 'hub-unreachable')));
    req.end(payload ?? undefined);
  });
}

export const postJson = (cfg, route, body, timeoutMs, aborts) => hubRequest(cfg, 'POST', route, body, timeoutMs, aborts);

/**
 * 插件自己的日志文件（dsh 的 Cordis logger 不进文件，桌面端里看不到）。
 * 默认 %USERPROFILE%\.msgbox\logs\dsh-bridge.log，超过 maxBytes 轮转成 .1（只留一份旧的）。
 * 写失败一律忽略。
 */
export function fileLogger(file = path.join(msgboxDir(), 'logs', 'dsh-bridge.log'), { maxBytes = 1_000_000, mirror } = {}) {
  let ready = false;
  const write = (level, msg) => {
    try { mirror?.[level]?.(msg); } catch { /* ignore */ }
    try {
      if (!ready) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        ready = true;
      }
      try {
        if (fs.statSync(file).size > maxBytes) fs.renameSync(file, `${file}.1`);
      } catch { /* 还没有文件 */ }
      fs.appendFileSync(file, `${new Date().toISOString()} ${level} ${msg}\n`);
    } catch { /* ignore */ }
  };
  return { info: (m) => write('info', m), warn: (m) => write('warn', m), file };
}
