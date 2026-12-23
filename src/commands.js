/** 群指令解析：去掉 @ 占位与零宽字符后做关键词匹配。 */

export const DEFAULT_COMMANDS = {
  enable: ['订阅', '订阅推文', '开推', '开启推送', '/订阅', '/rss on', 'rss on', 'x2qq on', '/x2qq on'],
  disable: ['退订', '取消订阅', '关推', '关闭推送', '/退订', '/rss off', 'rss off', 'x2qq off', '/x2qq off'],
  latest: ['最新', '最新推文', '看看推文', '推文', '拉取', 'latest', '/最新'],
  retweet: ['转推', '立即转推', '/转推'],
  pullCount: 3,
  reply: true,
};

/**
 * 从「推文 id / 推文链接 / 带 id 的一句话」里取出推文 id。
 * 支持 `2115790539924918461`、`https://x.com/a/status/2115790539924918461?s=20` 这些写法。
 */
export function parseTweetId(input) {
  const text = String(input || '');
  const fromUrl = text.match(/(?:status|statuses)\/(\d{6,25})/i);
  if (fromUrl) return fromUrl[1];
  const bare = text.match(/(?<!\d)(\d{6,25})(?!\d)/);
  return bare ? bare[1] : '';
}

export function normalizeCommand(text) {
  return String(text || '')
    .replace(/<@!?[^>]*>/g, ' ')
    // 只去掉开头的 @提及（QQ 可能把它和后面的文字粘在一起，如「@x2qq/订阅」）
    .replace(/^(\s*@[^\s/@]+)+/, ' ')
    .replace(/[\u200b-\u200f\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function matchKeyword(text, keywords = []) {
  const norm = normalizeCommand(text);
  if (!norm) return false;
  return keywords.some((word) => {
    const key = String(word).toLowerCase().trim();
    if (!key) return false;
    if (norm === key) return true;
    // 允许「订阅 @账号」「/rss on 这个群」这类带参数的写法
    return norm.startsWith(`${key} `);
  });
}

/** 取出指令后面的参数（已归一化）；没有参数返回空串，不是该指令返回 null。 */
export function extractCommandArg(text, keywords = []) {
  const norm = normalizeCommand(text);
  if (!norm) return null;
  for (const word of keywords) {
    const key = String(word).toLowerCase().trim();
    if (!key) continue;
    if (norm === key) return '';
    if (norm.startsWith(`${key} `)) return norm.slice(key.length).trim();
  }
  return null;
}

/** 用 key / handle / 显示名匹配账号。 */
export function resolveAccount(accounts = [], arg) {
  const q = String(arg || '')
    .trim()
    .toLowerCase()
    .replace(/^@/, '');
  if (!q) return null;
  const key = (a) => String(a.key || '').toLowerCase();
  const handle = (a) => String(a.handle || '').toLowerCase();
  const name = (a) => String(a.displayName || '').toLowerCase();
  return (
    accounts.find((a) => key(a) === q) ||
    accounts.find((a) => handle(a) === q) ||
    accounts.find((a) => name(a) === q) ||
    accounts.find((a) => name(a).includes(q)) ||
    null
  );
}

/** 开关类关键词。 */
export const SWITCH_ON = ['开', '开启', '启用', 'on'];
export const SWITCH_OFF = ['关', '关闭', '停用', 'off'];

/**
 * 解析「/回复 <账号> 开|关」「/转贴 <账号> 开|关」，
 * 以及不带账号的批量形式「/回复 开|关」「/转贴 开|关」（作用于全部已订阅账号）。
 * @returns {null | {kind:'replies'|'retweets', kindName:string, account:string, toggle:string, bulk:boolean, wantOn:boolean}}
 */
export function parseItemToggle(norm) {
  const m = String(norm || '').match(
    /^\/?(回复|转贴|转帖)(?:\s+([^\s]+))?(?:\s*(开|开启|启用|on|关|关闭|停用|off))?$/,
  );
  if (!m) return null;
  const kind = m[1] === '回复' ? 'replies' : 'retweets';
  const first = m[2] || '';
  const second = m[3] || '';
  const isSwitch = (v) => SWITCH_ON.includes(v) || SWITCH_OFF.includes(v);
  const bulkWord = !second && isSwitch(first) ? first : '';
  const toggle = second || bulkWord;
  return {
    kind,
    kindName: kind === 'replies' ? '回复' : '转贴',
    account: bulkWord ? '' : first,
    toggle,
    bulk: Boolean(bulkWord),
    wantOn: SWITCH_ON.includes(toggle),
  };
}

/**
 * 「/转贴」「/回复」的状态列表：只列本会话已订阅的账号。
 * @param {{kindName:string, verb:string, subs:string[], names?:Record<string,string>, flags?:Record<string,boolean>}} opts
 */
export function formatItemStatus({ kindName, verb, subs = [], names = {}, flags = {} }) {
  const lines = subs.length
    ? [`ℹ️ 当前已订阅的「${kindName}」转发状态：`]
    : ['ℹ️ 本会话还没订阅任何账号，请先发「/订阅 <账号>」'];
  for (const key of subs) {
    lines.push(`  ${flags[key] ? '✅' : '🔕'} ${key} · ${names[key] || key}`);
  }
  lines.push(`\n用法：/${verb} <账号> 开|关\n      /${verb} 开|关（批量）`);
  return lines.join('\n');
}
