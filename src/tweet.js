/**
 * 推文对象的规范化与去重键。
 *
 * 数据源现在只有 X（cookie / GraphQL），这里保留少量与来源无关的工具函数：
 * 各 provider 把原始数据整理成 { id, text, link, published, images... }，
 * 再经 toTweet() 统一成内部结构。
 */
import { truncate } from './util.js';

/**
 * 「是不是转推」的文本特征：只认「RT @用户: …」「RT by @用户: …」这种带冒号的写法。
 *
 * 不能写成 `RT\b` —— `\b` 只认 ASCII，「RTお願いします」「RT＆フォロー」后面紧跟
 * 日文 / 全角字符也算边界，本人写的推文会被误判成转推：
 * 卡片上多出「已转帖」横幅，关了转贴的会话还会被整条过滤掉。
 */
const RETWEET_TEXT_RE = /^RT\s+(?:by\s+)?@[A-Za-z0-9_]{1,15}\s*[:：]/i;
const RETWEET_TITLE_RE = /^(?:转推|Retweeted|Reposted)\b/i;
const RETWEET_RAW_RE = /<twitter:retweet/i;

/**
 * 「是不是回复」的文本特征：只认行首的「Replying to @…」「回复 @…」。
 * 不锚定行首的话，正文中间出现「谢谢回复 @某人」也会中，结果是卡片多出「↩ 回复」、
 * 正文开头的 @ 被删掉。标题放宽一点，允许「作者: Replying to @…」这种 RSS 老格式。
 */
const REPLY_TEXT_RE = /^(?:Replying to|回复)\s*@[A-Za-z0-9_]{1,15}/i;
const REPLY_TITLE_RE = /^(?:[^:\n：]{1,40}[:：]\s*)?(?:Replying to|回复)\s*@[A-Za-z0-9_]{1,15}/i;

export function toTweet(item, cfg = {}) {
  const raw = item.raw || '';
  const titleText = (item.title || '').trim();
  const bodyText = (item.text || '').trim();
  // provider 明说了就以它为准（X 的 GraphQL 有 retweeted_status_result / in_reply_to_* 字段，
  // 比看正文猜准得多）；没说才退回文本特征（本地 file 源 / 老的 RSS 格式）
  const decide = (explicit, fallback) => (typeof explicit === 'boolean' ? explicit : fallback);

  const isRetweet = decide(
    item.isRetweet,
    RETWEET_TEXT_RE.test(bodyText) ||
      RETWEET_TEXT_RE.test(titleText) ||
      RETWEET_TITLE_RE.test(titleText) ||
      RETWEET_RAW_RE.test(raw),
  );

  const isReply = decide(
    item.isReply,
    REPLY_TEXT_RE.test(bodyText) ||
      REPLY_TITLE_RE.test(titleText) ||
      /in-reply-to|thr:in-reply-to|<tweet[^>]*in_reply_to/i.test(raw) ||
      /Replying to/i.test(item.contentHtml || ''),
  );

  let text = (item.text || '').trim();
  if (!text && item.title) text = item.title.trim();
  if (
    item.title &&
    item.text &&
    item.title.length > item.text.length &&
    !/Replying to/i.test(item.title)
  ) {
    text = item.title.trim();
  }

  const link = (item.link || '').trim();
  // 兼容 JSONFeed 风格的 date_published（本地 file provider / 老配置用得到）
  const published = safeDate(item.published || item.date_published);

  return {
    id: String(item.id || link || '').trim(),
    text: truncate(text.replace(/\n{3,}/g, '\n\n'), 2000),
    title: item.title || '',
    link,
    // 作者以推文本身为准：时间线里可能混进别人发的推（会话里的父推），
    // 一律套用本账号的 displayName 会把别人的推标成本人
    author: item.author || cfg.displayName || '',
    // 账号是否真的认证（决定卡片上要不要画蓝 V）
    verified: item.verified === true,
    images: item.images || [],
    // 图片里被标记的人（X 的「人物标记」，显示成「某某 及另外 N 人」）
    photoTags: Array.isArray(item.photoTags) ? item.photoTags : [],
    published,
    isRetweet,
    isReply,
    replyTo: item.replyTo || '',
    replyToStatusId: item.replyToStatusId || '',
    isEdited: item.isEdited === true,
  };
}

function safeDate(value) {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/**
 * X 客户端展示回复时不显示开头的「@某人」，这里保持一致把它剥掉。
 * 只处理行首连续出现的 mention，正文中间的 @ 不动。
 */
export function stripLeadingMentions(text) {
  return String(text || '')
    .replace(/^(?:\s*@[A-Za-z0-9_]{1,15})+[\s\u3000]*/, '')
    .trimStart();
}

export function dedupeKey(tweet) {
  if (tweet.link) {
    const m = tweet.link.match(/status\/(\d+)/);
    if (m) return `x:${m[1]}`;
    return `u:${tweet.link}`;
  }
  return `i:${tweet.id}`;
}
