import { readFile, writeFile, rename, mkdir, unlink } from 'node:fs/promises';
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const LOG_MAX_BYTES = 5 * 1024 * 1024;

function localTimestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 启动时轮转过大日志。 */
function prepareLogFile(file) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    if (statSync(file).size > LOG_MAX_BYTES) {
      renameSync(file, file.replace(/\.log$/i, '.old.log'));
    }
  } catch {
    /* 文件不存在或没权限都忽略 */
  }
}

/**
 * 同时输出到控制台和文件。
 * @param {string} level
 * @param {{file?: string | (() => string)}} [options] file 可以是函数，
 *        常驻进程跨天时会自动写到新的日期文件里
 */
export function createLogger(level = 'info', options = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const fileRef = options.file;
  let resolvedFile = typeof fileRef === 'function' ? null : fileRef;
  let resolvedDay = null;
  const filePath = () => {
    if (typeof fileRef !== 'function') return resolvedFile;
    // 每秒最多解析一次，避免每行都拼路径
    const day = localTimestamp().slice(0, 10);
    if (day !== resolvedDay) {
      resolvedDay = day;
      resolvedFile = fileRef();
      if (resolvedFile) prepareLogFile(resolvedFile);
    }
    return resolvedFile;
  };
  if (resolvedFile) prepareLogFile(resolvedFile);

  const emit = (name, sink) => (...args) => {
    if ((LEVELS[name] ?? 0) < threshold) return;
    const text = args
      .map((a) => (typeof a === 'string' ? a : safeStringify(a)))
      .join(' ');
    const line = `${localTimestamp()} ${name.toUpperCase().padEnd(5)} ${text}`;
    sink(line);
    const file = filePath();
    if (file) {
      try {
        appendFileSync(file, line + '\n', 'utf8');
      } catch {
        /* 写盘失败不影响运行 */
      }
    }
  };
  return {
    debug: emit('debug', console.log),
    info: emit('info', console.log),
    warn: emit('warn', console.warn),
    error: emit('error', console.error),
  };
}

function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function readJson(file, fallback) {
  try {
    const text = (await readFile(file, 'utf8')).replace(/^\uFEFF/, '');
    return JSON.parse(text);
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw new Error(`读取 ${file} 失败: ${err.message}`);
  }
}

let atomicSeq = 0;
const atomicQueues = new Map();

export async function writeJsonAtomic(file, value) {
  const prev = atomicQueues.get(file) || Promise.resolve();
  const task = prev
    .catch(() => {})
    .then(async () => {
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${++atomicSeq}.tmp`;
      try {
        await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
        await rename(tmp, file);
      } catch (err) {
        await unlink(tmp).catch(() => {});
        throw err;
      }
    });
  atomicQueues.set(file, task);
  try {
    return await task;
  } finally {
    if (atomicQueues.get(file) === task) atomicQueues.delete(file);
  }
}

/**
 * 去掉末尾孤立的代理项。`slice` / `substring` 是按 UTF-16 码元切的，
 * 切在 emoji（代理对）中间会留下半个字符，QQ 那边显示成 `�`。
 */
export function dropLoneSurrogate(text) {
  const str = String(text ?? '');
  if (!str) return str;
  const last = str.charCodeAt(str.length - 1);
  // 末尾是高代理项：后面没有低代理项跟它配对，一定是半个字符
  if (last >= 0xd800 && last <= 0xdbff) return str.slice(0, -1);
  // 末尾是低代理项：要看前一位是不是它的高代理项，配成对就是正常 emoji，不能删
  if (last >= 0xdc00 && last <= 0xdfff) {
    const prev = str.charCodeAt(str.length - 2);
    if (!(prev >= 0xd800 && prev <= 0xdbff)) return str.slice(0, -1);
  }
  return str;
}

export function truncate(text, max) {
  if (typeof text !== 'string') return '';
  if (text.length <= max) return text;
  // 末尾是 emoji 时少切一个，别把它砍成半个
  return dropLoneSurrogate(text.slice(0, max - 1)) + '…';
}

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
};

export function decodeEntities(input) {
  if (!input) return '';
  return input
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeFromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeFromCodePoint(parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (m, name) => NAMED_ENTITIES[name.toLowerCase()] ?? m);
}

function safeFromCodePoint(code) {
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

/** 去掉 HTML 标签，保留换行与可读文本。 */
export function htmlToText(html) {
  if (!html) return '';
  let text = String(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>\s*<p[^>]*>/gi, '\n\n')
    .replace(/<[^>]+>/g, '');
  text = decodeEntities(text);
  text = text.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n');
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

export function pickFirst(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null && String(v).trim() !== '') return v;
  }
  return undefined;
}

export function formatLocalTime(date, timeZone) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  const opts = {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  };
  if (timeZone) opts.timeZone = timeZone;
  const parts = new Intl.DateTimeFormat('zh-CN', opts).formatToParts(d);
  const get = (type) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

/** 卡片页脚时间：`2026-11-06，19:48`（日期与时间之间用全角逗号）。 */
export function formatFooterTime(date, timeZone) {
  const full = formatLocalTime(date, timeZone);
  return full ? full.replace(' ', '，') : '';
}

/**
 * 视频文件的显示名：`昵称 2026-11-19 22-15.mp4`。
 * 时间里的冒号换成 `-`（Windows 文件名不允许 `:`）；昵称里的非法字符换成下划线。
 */
export function videoFileName(author, date, timeZone, fallback = '视频') {
  const name = String(author || '')
    .replace(/\s+/g, ' ')
    .trim();
  // 2026-11-19 22:15 → 2026-11-19 22-15
  const stamp = date ? formatLocalTime(date, timeZone).replace(/:/g, '-') : '';
  const base = [name || fallback, stamp].filter(Boolean).join(' ').trim();
  const safe = dropLoneSurrogate(
    base
      .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
      .replace(/\s+/g, ' ')
      .replace(/^\.+/, '')
      .trim()
      .slice(0, 80),
  ).trim();
  return `${safe || fallback}.mp4`;
}

/** 短时间：10-27 09:03（跨年时带年份）。 */
export function formatShortTime(date, timeZone) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  const full = formatLocalTime(d, timeZone);
  const now = new Date();
  const sameYear =
    full.slice(0, 4) === String(now.getFullYear()) ||
    (timeZone &&
      new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric' }).format(now) === full.slice(0, 4));
  return sameYear ? full.slice(5) : full.slice(0, 10);
}

/** 读取图片宽高（支持 JPEG / PNG / GIF / WebP）。 */
export function imageDimensions(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null;
  try {
    // PNG
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
      return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    }
    // GIF
    if (buffer.toString('ascii', 0, 3) === 'GIF') {
      return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
    }
    // WebP (RIFF....WEBP)
    if (
      buffer.toString('ascii', 0, 4) === 'RIFF' &&
      buffer.toString('ascii', 8, 12) === 'WEBP' &&
      buffer.length >= 30
    ) {
      const chunk = buffer.toString('ascii', 12, 16);
      if (chunk === 'VP8X') {
        const width = 1 + buffer.readUIntLE(24, 3);
        const height = 1 + buffer.readUIntLE(27, 3);
        if (width && height) return { width, height };
      } else if (chunk === 'VP8L' && buffer[20] === 0x2f) {
        const bits = buffer.readUInt32LE(21);
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >> 14) & 0x3fff) + 1;
        if (width && height) return { width, height };
      } else if (chunk === 'VP8 ' && buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) {
        const width = buffer.readUInt16LE(26) & 0x3fff;
        const height = buffer.readUInt16LE(28) & 0x3fff;
        if (width && height) return { width, height };
      }
    }
    // JPEG
    if (buffer[0] === 0xff && buffer[1] === 0xd8) {
      let i = 2;
      while (i < buffer.length - 8) {
        if (buffer[i] !== 0xff) {
          i += 1;
          continue;
        }
        const marker = buffer[i + 1];
        // 0xFF 是填充字节（段与段之间允许出现任意多个）：跳过继续找真正的标记
        if (marker === 0xff) {
          i += 1;
          continue;
        }
        // 0xD8/0xD9（SOI/EOI）和 0x01 没有长度字段，直接往后走
        if (marker === 0xd8 || marker === 0xd9 || marker === 0x01) {
          i += 2;
          continue;
        }
        const isSof =
          marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
        if (isSof) {
          const height = buffer.readUInt16BE(i + 5);
          const width = buffer.readUInt16BE(i + 7);
          if (width && height) return { width, height };
          break;
        }
        const len = buffer.readUInt16BE(i + 2);
        if (len < 2) break;
        i += 2 + len;
      }
    }
  } catch {
    /* 解析失败交给调用方兜底 */
  }
  return null;
}

/**
 * 把 X 图床的图片 URL 改成指定尺寸。
 * 支持两种写法：`...jpg?name=small`（新）和 `...jpg:small`（老），非 pbs 图床原样返回。
 */
export function imageVariantUrl(url, name = 'orig') {
  const src = String(url || '');
  if (!/^https?:\/\/pbs\.twimg\.com\//i.test(src)) return src;

  // 老式 :small / :orig 后缀
  const legacy = src.match(/^(.*\.(?:jpg|jpeg|png|gif|webp)):(\w+)$/i);
  if (legacy) return `${legacy[1]}:${name}`;

  const [base, ...rest] = src.split('?');
  const params = new URLSearchParams(rest.join('?'));
  params.set('name', name);
  return `${base}?${params.toString()}`;
}

/** 原图（X 上能拿到的最高画质）。 */
export function originalImageUrl(url) {
  return imageVariantUrl(url, 'orig');
}

/** 图床 URL 的备选尺寸，原图太大（>10MB）时依次退让。 */
export function imageFallbackUrls(url) {
  const src = String(url || '');
  if (!/^https?:\/\/pbs\.twimg\.com\//i.test(src)) return [];
  return ['4096x4096', 'large', 'medium'].map((n) => imageVariantUrl(src, n));
}

/**
 * 提取视频的稳定去重键：同一个 X 视频的不同码率档位 / query 参数映射到同一个键，
 * 避免换清晰度或编辑推文后识别不出是同一个视频。
 */
export function videoDedupeKey(video) {
  const candidates = [
    video?.url,
    ...(Array.isArray(video?.variants) ? video.variants.map((v) => v?.url) : []),
  ].filter(Boolean);
  for (const raw of candidates) {
    const str = String(raw).trim();
    const xMatch = str.match(
      /video\.twimg\.com\/((?:ext_tw_video|amplify_video)\/\d+|tweet_video\/[^/?#]+)/i,
    );
    if (xMatch) return `xvid:${xMatch[1]}`;
  }
  const first = candidates[0];
  if (!first) return '';
  try {
    const u = new URL(String(first).trim());
    return `url:${u.origin}${u.pathname}`;
  } catch {
    return `raw:${String(first).trim()}`;
  }
}

/** 日志里统一展示目标会话：私聊标「私聊 c2c:xxx」，群聊标「群 xxx」。 */
export function targetLabel(openid) {
  const id = String(openid || '').trim();
  if (!id) return '未知会话';
  return id.startsWith('c2c:') ? `私聊 ${id}` : `群 ${id}`;
}

/** 解析 "1.5m" / "30s" / "2h" 这类时长；纯数字按秒处理。 */
export function parseDuration(value, fallbackMs) {
  if (value === undefined || value === null) return fallbackMs;
  if (typeof value === 'number') return value * 1000;
  const m = String(value).trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i);
  if (!m) return fallbackMs;
  const n = Number(m[1]);
  const unit = (m[2] || 's').toLowerCase();
  const factor = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60000 : 3600000;
  return Math.round(n * factor);
}
