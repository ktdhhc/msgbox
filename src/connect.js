// connect.js — 管理页「接入」页的资料：各插件在仓库里的位置、最新版本、README 里的装法和局限。
//
// hub 就是从仓库跑的，所以每次现读仓库里的文件：改 README 就是改页面，文档和页面只有一份来源。
// 读不到的字段给 null，页面按“没有资料”显示，不报错。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 「要你做」标记：README 里标了它的步骤要人在宿主界面里操作，agent 做不了。 */
export const HUMAN_MARK = '【要你做】';

/**
 * 各插件：仓库目录、清单（读版本）、桥（bridgeId → 名字、种类）、日志文件名。
 * kind：main＝常驻、领任务的桥；events＝只在有事时连一下的事件上报（不常驻，没连上不算离线）。
 */
export const PLUGINS = Object.freeze([
  Object.freeze({
    host: 'zcode', dir: 'zcode-bridge', pluginName: 'msgbox-bridge',
    manifest: 'zcode-bridge/plugins/msgbox-bridge/.zcode-plugin/plugin.json',
    bridges: Object.freeze({ 'zcode-bridge': { name: 'ZCode 桥', kind: 'main' } }),
    log: null,
    summary: '跑在 ZCode 进程里，一份；安装时 ZCode 会复制一份插件',
    copiesOnInstall: true,
  }),
  Object.freeze({
    host: 'claude', dir: 'claude-bridge', pluginName: 'msgbox-claude-bridge',
    manifest: 'claude-bridge/plugins/msgbox-claude-bridge/.claude-plugin/plugin.json',
    bridges: Object.freeze({
      'claude-bridge': { name: '值班会话', kind: 'main' },
      'claude-events': { name: '事件上报', kind: 'events' },
    }),
    log: null,
    summary: '每个打开的会话各跑一份，由值班会话转交任务',
    copiesOnInstall: true,
  }),
  Object.freeze({
    host: 'dsh', dir: 'dsh-bridge', pluginName: 'dsh-msgbox',
    manifest: 'dsh-bridge/package.json',
    bridges: Object.freeze({ 'dsh-bridge': { name: 'dsh 桥', kind: 'main' } }),
    log: 'dsh-bridge.log',
    summary: '跑在 dsh 桌面端进程里，链接安装（重启 dsh 就是仓库里的最新版）',
    copiesOnInstall: false,
  }),
  Object.freeze({
    host: 'antigravity', dir: 'antigravity-bridge', pluginName: 'Msgbox',
    manifest: 'antigravity-bridge/plugin.json',
    bridges: Object.freeze({ 'antigravity-bridge': { name: 'Antigravity 桥', kind: 'main' } }),
    log: 'antigravity-bridge.log',
    summary: 'App 托管的 sidecar 当桥，App 要一直开着；安装时复制一份插件目录',
    copiesOnInstall: true,
  }),
  Object.freeze({
    host: 'codex', dir: 'codex-bridge', pluginName: 'msgbox（MCP 服务）',
    manifest: 'codex-bridge/package.json',
    bridges: Object.freeze({ 'codex-bridge': { name: 'Codex 桥', kind: 'main' } }),
    log: 'codex-bridge.log',
    summary: '单独运行的桥（像 hub 一样自己开着），经官方 codex app-server 操作会话；Codex 往外发消息走 msgbox MCP 工具，直接用仓库里的文件',
    copiesOnInstall: false,
  }),
]);

/** 还在设计的接入方：页面上先占一格。 */
export const PLANNED = Object.freeze([]);

export function pluginOf(host) {
  return PLUGINS.find((p) => p.host === host) ?? null;
}

function readText(root, rel) {
  try {
    return fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
  } catch {
    return null;
  }
}

const versionCache = new Map(); // root|manifest → { at, value }：管理页每 5 秒刷新一次，不必每次读盘

/** 仓库里这个插件的版本（清单的 version）；读不到给 null。 */
export function repoVersion(plugin, root = REPO_ROOT) {
  const key = `${root}|${plugin.manifest}`;
  const hit = versionCache.get(key);
  if (hit && Date.now() - hit.at < 10_000) return hit.value;
  let value = null;
  const text = readText(root, plugin.manifest);
  if (text) {
    try {
      const v = JSON.parse(text).version;
      value = typeof v === 'string' && v.length <= 32 ? v : null;
    } catch { /* 坏清单当没有 */ }
  }
  versionCache.set(key, { at: Date.now(), value });
  return value;
}

/** README 里某个二级标题下的正文（到下一个二级标题为止）。 */
export function readmeSection(text, heading) {
  if (!text) return null;
  const re = new RegExp(`^## ${heading}\\s*$`, 'm');
  const m = re.exec(text);
  if (!m) return null;
  const rest = text.slice(m.index + m[0].length);
  const end = rest.search(/^## /m);
  return (end < 0 ? rest : rest.slice(0, end)).trim();
}

// 「接入方法」里按段首的字分桶；没有段首字的段落接在上一桶后面（列表里缩进的代码块也是）。
const BUCKETS = [
  ['prereq', /^前提[：:]/],
  ['legend', new RegExp(`^标了${HUMAN_MARK}`)],
  ['update', /^更新[：:]/],
  ['uninstall', /^卸载[：:]/],
  ['notes', /^日志在/],
];

/**
 * 把「接入方法」拆成 { prereq, install, update, uninstall, notes }（各是一段 Markdown，没有给 null）。
 * 「更新：」「卸载：」这样的段首字去掉，页面上由页签说明。
 */
export function splitSetup(section) {
  const out = { prereq: [], install: [], update: [], uninstall: [], notes: [] };
  if (!section) return { prereq: null, install: null, update: null, uninstall: null, notes: null };
  let bucket = 'install';
  let afterBlank = true;
  for (const line of section.split('\n')) {
    if (afterBlank && line && !/^\s/.test(line)) {
      const hit = BUCKETS.find(([, re]) => re.test(line));
      if (hit) bucket = hit[0];
      else if (bucket === 'prereq' || bucket === 'legend') bucket = 'install';
    }
    afterBlank = line.trim() === '';
    if (bucket === 'legend') continue;
    out[bucket].push(bucket === 'update' || bucket === 'uninstall' ? line.replace(/^(更新|卸载)[：:]\s*/, '') : line);
  }
  const join = (xs) => {
    const t = xs.join('\n').trim();
    return t || null;
  };
  return { prereq: join(out.prereq), install: join(out.install), update: join(out.update), uninstall: join(out.uninstall), notes: join(out.notes) };
}

/** 一个插件的文档：装法（分桶）和局限，<仓库目录> 和命令里的 $PWD（README 里约定在仓库根目录运行）换成本机仓库路径。 */
export function pluginDocs(plugin, root = REPO_ROOT) {
  const rel = `${plugin.dir}/README.md`;
  const text = readText(root, rel);
  if (!text) return null;
  const fill = (t) => (t == null ? null : t.split('<仓库目录>').join(root).split('$PWD').join(root));
  const setup = splitSetup(readmeSection(text, '接入方法'));
  const limits = readmeSection(text, '局限');
  return {
    readme: path.join(root, plugin.dir, 'README.md'),
    prereq: fill(setup.prereq),
    install: fill(setup.install),
    update: fill(setup.update),
    uninstall: fill(setup.uninstall),
    notes: fill(setup.notes),
    limits: fill(limits),
  };
}
