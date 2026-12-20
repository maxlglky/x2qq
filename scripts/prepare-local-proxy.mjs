import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * 从 Clash 订阅生成一份「只监听本机」的独立代理配置，并同步节点选择。
 *
 * 用法：
 *   node scripts/prepare-local-proxy.mjs [订阅/配置文件路径] [httpPort] [controllerPort]
 *   node scripts/prepare-local-proxy.mjs --apply-selected [controllerPort]
 *
 * 留空订阅路径时会自动读取 ~/.config/clash/profiles/list.yml 中当前激活的订阅。
 * 生成到 .proxy/config.yaml，只改端口、局域网开关与本机 controller，不动订阅节点和规则。
 */

function stripYamlScalar(raw) {
  const s = String(raw || '').trim();
  if (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
  ) {
    return s.slice(1, -1);
  }
  return s;
}

/**
 * 解析 Clash For Windows 的 profiles/list.yml（不依赖第三方 YAML 库）。
 * 返回 { index, files: [{ time, name, selected: [{ name, now }] }] }。
 */
export function parseClashListYaml(text) {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const indexMatch = clean.match(/^index:\s*(\d+)\s*$/m);
  const index = indexMatch ? Number(indexMatch[1]) : -1;

  const lines = clean.split(/\r?\n/);
  const files = [];
  let inFiles = false;
  let current = null;
  let inSelected = false;
  let currentSel = null;

  for (const line of lines) {
    if (/^files:\s*$/.test(line)) {
      inFiles = true;
      continue;
    }
    if (inFiles && /^\S/.test(line)) {
      inFiles = false;
      inSelected = false;
      continue;
    }
    if (!inFiles) continue;

    if (/^  - /.test(line)) {
      current = { time: '', name: '', selected: [] };
      files.push(current);
      inSelected = false;
      currentSel = null;
      const rest = line.slice(4);
      const kv = rest.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
      if (kv && (kv[1] === 'time' || kv[1] === 'name')) {
        current[kv[1]] = stripYamlScalar(kv[2]);
      }
      continue;
    }
    if (!current) continue;

    if (/^    selected:\s*\[\s*\]\s*$/.test(line)) {
      inSelected = false;
      currentSel = null;
      continue;
    }
    if (/^    selected:\s*$/.test(line)) {
      inSelected = true;
      currentSel = null;
      continue;
    }

    if (inSelected) {
      if (/^      - /.test(line)) {
        currentSel = { name: '', now: '' };
        current.selected.push(currentSel);
        const kv = line.slice(8).match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
        if (kv && (kv[1] === 'name' || kv[1] === 'now')) {
          currentSel[kv[1]] = stripYamlScalar(kv[2]);
        }
        continue;
      }
      if (/^        /.test(line) && currentSel) {
        const kv = line.trim().match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
        if (kv && (kv[1] === 'name' || kv[1] === 'now')) {
          currentSel[kv[1]] = stripYamlScalar(kv[2]);
        }
        continue;
      }
      if (/^    \S/.test(line)) {
        inSelected = false;
        currentSel = null;
      } else {
        continue;
      }
    }

    const kv = line.match(/^    ([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (kv && (kv[1] === 'time' || kv[1] === 'name')) {
      current[kv[1]] = stripYamlScalar(kv[2]);
    }
  }

  for (const f of files) {
    f.selected = f.selected.filter((s) => s.name && s.now);
  }
  return { index, files };
}

/**
 * 无论源订阅使用 mixed-port 还是 port/socks-port，也不管是否自带 external-controller，
 * 统一改写为仅监听本机 mixed-port + 本机 external-controller 的安全配置。
 */
export function rewriteClashConfig(yaml, { httpPort = 17899, controllerPort = 17898 } = {}) {
  const clean = String(yaml || '').replace(/^\uFEFF/, '');
  const stripped = clean.replace(
    /^(?:mixed-port|port|socks-port|redir-port|tproxy-port|allow-lan|external-controller|secret):[^\n]*(?:\r?\n|$)/gm,
    '',
  );
  const header = [
    `mixed-port: ${httpPort}`,
    'allow-lan: false',
    `external-controller: '127.0.0.1:${controllerPort}'`,
  ].join('\n');
  // 去掉前导空行与 YAML 文档起始符 `---`，避免把 header 和后面的 proxies/rules 拆成两个文档
  const body = stripped.replace(/^\r?\n+/, '').replace(/^---\s*(?:\r?\n|$)/, '');
  return `${header}\n${body}`;
}

function detectActiveClashProfile(profilesDir = join(homedir(), '.config', 'clash', 'profiles')) {
  const listPath = join(profilesDir, 'list.yml');
  if (existsSync(listPath)) {
    const parsed = parseClashListYaml(readFileSync(listPath, 'utf8'));
    const entry = parsed.files[parsed.index];
    if (entry?.time) {
      const candidate = join(profilesDir, entry.time);
      if (existsSync(candidate)) {
        return { profile: candidate, name: entry.name || entry.time, selected: entry.selected };
      }
    }
  }
  if (existsSync(profilesDir)) {
    const ymls = readdirSync(profilesDir)
      .filter((f) => f.endsWith('.yml') && f !== 'list.yml')
      .map((f) => ({ path: join(profilesDir, f), mtime: statSync(join(profilesDir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    if (ymls.length > 0) {
      return { profile: ymls[0].path, name: basename(ymls[0].path), selected: [] };
    }
  }
  return null;
}

function lookupSelectedForProfile(profilePath) {
  const listPath = join(dirname(profilePath), 'list.yml');
  if (!existsSync(listPath)) return [];
  try {
    const parsed = parseClashListYaml(readFileSync(listPath, 'utf8'));
    const fileName = basename(profilePath);
    const entry = parsed.files.find((f) => f.time === fileName);
    return entry?.selected || [];
  } catch {
    return [];
  }
}

function controllerRequest(controllerPort, method, path, body = null, timeoutMs = 1500) {
  return new Promise((resolveReq, rejectReq) => {
    const payload = body != null ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: controllerPort,
        path,
        method,
        timeout: timeoutMs,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': payload.length }
          : undefined,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolveReq({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', rejectReq);
    if (payload) req.write(payload);
    req.end();
  });
}

async function isControllerReady(controllerPort, waitMs = 0) {
  const deadline = Date.now() + waitMs;
  while (true) {
    try {
      const res = await controllerRequest(controllerPort, 'GET', '/version', null, 800);
      if (res.status >= 200 && res.status < 300) return true;
    } catch {
      // ignore while starting up
    }
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function applySelectedProxies(controllerPort, selected) {
  if (!Array.isArray(selected) || selected.length === 0) return 0;
  let applied = 0;
  for (const item of selected) {
    if (!item?.name || !item?.now) continue;
    try {
      const res = await controllerRequest(
        controllerPort,
        'PUT',
        `/proxies/${encodeURIComponent(item.name)}`,
        { name: item.now },
        1500,
      );
      if (res.status >= 200 && res.status < 300) applied += 1;
    } catch {
      // 忽略目标策略组不存在或节点已下线的情况
    }
  }
  return applied;
}

async function main() {
  const root = resolve(import.meta.dirname, '..');
  const dir = join(root, '.proxy');
  const configPath = join(dir, 'config.yaml');
  const selectedPath = join(dir, 'selected.json');

  const args = process.argv.slice(2);
  const applyOnly = args.includes('--apply-selected');
  const positional = args.filter((a) => !a.startsWith('--'));

  if (applyOnly) {
    const controllerPort = Number(positional[0] || process.env.PROXY_CONTROLLER_PORT || 17898);
    if (!existsSync(selectedPath)) return;
    let selected = [];
    try {
      selected = JSON.parse(readFileSync(selectedPath, 'utf8'));
    } catch {
      return;
    }
    if (!selected.length) return;
    if (!(await isControllerReady(controllerPort, 5000))) return;
    const count = await applySelectedProxies(controllerPort, selected);
    if (count > 0) {
      console.log(`已同步 ${count} 个代理组节点选择 (controller=${controllerPort})`);
    }
    return;
  }

  let profile = positional[0] || process.env.CLASH_PROFILE || '';
  let profileLabel = '';
  let selected = [];
  const httpPort = Number(positional[1] || process.env.PROXY_PORT || 17899);
  const controllerPort = Number(positional[2] || process.env.PROXY_CONTROLLER_PORT || 17898);

  if (!profile) {
    const detected = detectActiveClashProfile();
    if (detected) {
      profile = detected.profile;
      profileLabel = detected.name;
      selected = detected.selected;
    }
  } else {
    profileLabel = basename(profile);
    selected = lookupSelectedForProfile(profile);
  }

  if (!profile) {
    console.error('用法: node scripts/prepare-local-proxy.mjs [clash配置文件] [httpPort] [controllerPort]');
    console.error('留空时自动读取 ~/.config/clash/profiles/list.yml 中当前激活的订阅，也可设置 CLASH_PROFILE');
    process.exit(1);
  }

  if (!existsSync(profile)) {
    console.error(`找不到订阅文件: ${profile}`);
    process.exit(1);
  }

  mkdirSync(dir, { recursive: true });

  const nextYaml = rewriteClashConfig(readFileSync(profile, 'utf8'), { httpPort, controllerPort });
  const prevYaml = existsSync(configPath) ? readFileSync(configPath, 'utf8') : null;
  const changed = prevYaml !== nextYaml;
  if (changed) {
    writeFileSync(configPath, nextYaml, 'utf8');
  }

  if (selected.length > 0) {
    writeFileSync(selectedPath, JSON.stringify(selected, null, 2), 'utf8');
  } else if (existsSync(selectedPath)) {
    unlinkSync(selectedPath);
  }

  // Country.mmdb 可能在订阅同目录或其上级（如 ~/.config/clash/Country.mmdb）
  // 注意：Windows 下 clash-win64 运行时会把 Country.mmdb 内存映射锁定，目标已存在时忽略覆盖失败即可
  const mmdbCandidates = [
    join(dirname(profile), 'Country.mmdb'),
    join(dirname(profile), '..', 'Country.mmdb'),
  ];
  const mmdbSrc = mmdbCandidates.find((p) => existsSync(p));
  if (mmdbSrc) {
    const mmdbDst = join(dir, 'Country.mmdb');
    const dstExists = existsSync(mmdbDst);
    const needCopy = !dstExists || statSync(mmdbSrc).mtimeMs > statSync(mmdbDst).mtimeMs;
    if (needCopy) {
      try {
        copyFileSync(mmdbSrc, mmdbDst);
      } catch (err) {
        if (!dstExists) throw err;
      }
    }
  }

  const label = profileLabel ? `（来源: ${profileLabel}）` : '';
  console.log(
    `${changed ? '已更新' : '配置无变化'} ${configPath}${label} (mixed-port=${httpPort}, controller=${controllerPort})`,
  );

  // 如果独立 Clash 已经在运行且带 controller，热重载配置并同步节点选择
  if (await isControllerReady(controllerPort, 0)) {
    if (changed) {
      try {
        const res = await controllerRequest(
          controllerPort,
          'PUT',
          '/configs?force=true',
          { path: configPath },
          3000,
        );
        if (res.status >= 200 && res.status < 300) {
          console.log(`已热重载本地 Clash 代理 (controller=${controllerPort})`);
        } else {
          console.warn(
            `热重载本地 Clash 代理返回 HTTP ${res.status}${res.body ? `：${res.body.slice(0, 120)}` : ''}`,
          );
        }
      } catch (err) {
        console.warn(`热重载本地 Clash 代理失败（配置已写入磁盘）：${err.message}`);
      }
    }
    const count = await applySelectedProxies(controllerPort, selected);
    if (count > 0) {
      console.log(`已同步 ${count} 个代理组节点选择 (controller=${controllerPort})`);
    }
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    console.error(`生成本地代理配置失败: ${err.message}`);
    process.exit(1);
  });
}
