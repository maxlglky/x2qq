import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isUrlRejectedError, sanitizeAlertText } from './alert.js';
import { formatNoticeMarkdown } from './format.js';
import { request, requestJson } from './http.js';
import { imageDimensions, imageFallbackUrls, sleep, writeJsonAtomic } from './util.js';

export class QQApiError extends Error {
  constructor(status, payload) {
    const code = payload?.code ?? status;
    const message = payload?.message || payload?.msg || `HTTP ${status}`;
    super(`QQ API ${status} [${code}] ${message}`);
    this.name = 'QQApiError';
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

/**
 * 消息被平台判定「内容违规」的错误。
 * 实测码是 40034006（消息内容违规），文案里也可能直接写「违规」。
 */
export function isViolationError(err) {
  const code = Number(err?.code);
  if (code === 40034006) return true;
  return /内容违规|违规|sensitive|violat/i.test(String(err?.message || ''));
}

/** 单群发送节流：滑动窗口限每分钟，并限制每日总量。 */
export class GroupRateLimiter {
  constructor({ perMinute = 15, perDay = 200 } = {}) {
    this.perMinute = perMinute;
    this.perDay = perDay;
    this.state = new Map();
  }

  bucket(group) {
    let b = this.state.get(group);
    if (!b) {
      b = { minute: [], day: 0, dayStart: startOfDay() };
      this.state.set(group, b);
    }
    const today = startOfDay();
    if (b.dayStart !== today) {
      b.dayStart = today;
      b.day = 0;
    }
    return b;
  }

  /** 返回需要等待的毫秒数；0 表示可以立即发送（并已计入配额）。 */
  acquire(group) {
    const b = this.bucket(group);
    const now = Date.now();
    b.minute = b.minute.filter((t) => now - t < 60_000);

    if (b.day >= this.perDay) {
      throw new Error(`群 ${group} 今日推送已达上限 ${this.perDay} 条`);
    }
    if (b.minute.length >= this.perMinute) {
      return Math.max(1000, 60_000 - (now - b.minute[0]));
    }
    b.minute.push(now);
    b.day += 1;
    return 0;
  }
}

function startOfDay() {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

export class QQClient {
  constructor(cfg, logger) {
    this.cfg = cfg;
    this.logger = logger;
    this.tokenCache = { value: null, expiresAt: 0 };
    this.limiter = new GroupRateLimiter(cfg.forward);
    this.mediaCache = new Map();
    this.headerCache = new Map();
    this.mediaCacheFile = cfg.statePath
      ? String(cfg.statePath).replace(/\.json$/i, '') + '.media.json'
      : null;
    // 素材缓存有效期：QQ 的素材库上限 100 张，超出会自动淘汰最旧的，
    // 被淘汰的 qqbot-media 链接就永久失效（群里表现是「加载中」/「加载失败」）。
    // 所以缓存不能永久有效，超过这个时长的缓存一律重新上传。0 = 不复用缓存。
    this.mediaCacheTtlMs = Math.max(0, Number(cfg.forward?.mediaCacheHours ?? 6) * 3600_000);
    this.mediaCacheLoaded = false;
  }

  get apiBase() {
    return (this.cfg.qq.apiBase || 'https://api.sgroup.qq.com').replace(/\/+$/, '');
  }

  get tokenBase() {
    return (this.cfg.qq.tokenBase || 'https://bots.qq.com').replace(/\/+$/, '');
  }

  async token(force = false) {
    const now = Date.now();
    if (!force && this.tokenCache.value && now < this.tokenCache.expiresAt - 60_000) {
      return this.tokenCache.value;
    }
    if (!force && this._tokenPromise) return this._tokenPromise;
    const req = (async () => {
      const { status, data } = await requestJson(
        `${this.tokenBase}/app/getAppAccessToken`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            appId: this.cfg.qq.appId,
            clientSecret: this.cfg.qq.appSecret,
          }),
          timeoutMs: 15_000,
        },
      );
      if (status !== 200 || !data?.access_token) {
        throw new Error(`获取 access_token 失败: HTTP ${status} ${JSON.stringify(data)}`);
      }
      this.tokenCache = {
        value: data.access_token,
        expiresAt: Date.now() + (data.expires_in ?? 7200) * 1000,
      };
      return this.tokenCache.value;
    })();
    this._tokenPromise = req;
    try {
      return await req;
    } finally {
      if (this._tokenPromise === req) this._tokenPromise = null;
    }
  }

  async api(method, path, body, { allowRetry = true, timeoutMs = 20_000 } = {}) {
    const token = await this.token();
    const res = await request(`${this.apiBase}${path}`, {
      method,
      headers: {
        authorization: `QQBot ${token}`,
        'content-type': 'application/json',
        'x-union-appid': String(this.cfg.qq.appId),
        'user-agent': 'x2qq/1.0',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      timeoutMs,
    });

    let data = {};
    try {
      data = res.text ? JSON.parse(res.text) : {};
    } catch {
      data = { raw: res.text };
    }

    if (res.status >= 200 && res.status < 300) return data;

    const expired =
      res.status === 401 || data?.code === 11244 || /token/i.test(String(data?.message || ''));
    if (expired && allowRetry) {
      await this.token(true);
      return this.api(method, path, body, { allowRetry: false, timeoutMs });
    }
    throw new QQApiError(res.status, data);
  }

  /**
   * 目标路径：群用 /v2/groups/{id}，私聊用 /v2/users/{id}。
   * 私聊的 openid 在库里以 "c2c:" 前缀保存。
   */
  targetPath(target, suffix) {
    const raw = String(target || '');
    const isC2C = raw.startsWith('c2c:');
    const id = isC2C ? raw.slice(4) : raw;
    return `/v2/${isC2C ? 'users' : 'groups'}/${id}/${suffix}`;
  }

  /** 发送群文本消息（msg_type=0）。 */
  async sendGroupText(groupOpenid, content, extra = {}) {
    return this.api('POST', this.targetPath(groupOpenid, 'messages'), {
      content,
      msg_type: 0,
      ...extra,
    });
  }

  /**
   * 发送提示/回复等非推文消息：默认优先使用 Markdown（msg_type=2），
   * 遇 QQ 拒绝 URL（40034005）时自动对域名去点重发，Markdown 发送失败时自动回退为纯文本（msg_type=0）；
   * 频控（22009）与缺主动权限（40034105）直接透传，不无谓重试。
   */
  async sendGroupNotice(groupOpenid, content, extra = {}, opts = {}) {
    const plain = String(content ?? '');
    const safeOpts = opts || {};
    const maxChars = this.cfg?.forward?.maxMarkdownChars ?? 4000;
    const customMd =
      typeof safeOpts.markdownContent === 'string' && safeOpts.markdownContent.trim()
        ? safeOpts.markdownContent
        : '';
    const preferMd = safeOpts.markdown !== false && typeof this.sendGroupMarkdown === 'function';
    let urlRejected = false;
    let defangedPlain = null;
    const getDefangedPlain = () => {
      if (defangedPlain === null) {
        defangedPlain = sanitizeAlertText(plain, { defangDomains: true });
      }
      return defangedPlain;
    };

    if (preferMd) {
      const md = customMd || formatNoticeMarkdown(plain, { maxChars });
      if (md) {
        try {
          const data = await this.sendGroupMarkdown(groupOpenid, md, extra);
          return { ...(data && typeof data === 'object' ? data : {}), styleUsed: 'markdown' };
        } catch (err) {
          let mdErr = err;
          if (isUrlRejectedError(err)) {
            urlRejected = true;
            const defangedMd = customMd
              ? sanitizeAlertText(customMd, { defangDomains: true })
              : formatNoticeMarkdown(getDefangedPlain(), { maxChars });
            if (defangedMd && defangedMd !== md) {
              try {
                const data = await this.sendGroupMarkdown(groupOpenid, defangedMd, extra);
                return { ...(data && typeof data === 'object' ? data : {}), styleUsed: 'markdown' };
              } catch (retryErr) {
                mdErr = retryErr;
              }
            }
          }
          const code = Number(mdErr?.code);
          if (code === 22009 || code === 40034105) throw mdErr;
          this.logger?.debug?.(`Markdown 提示消息发送失败，回退纯文本：${mdErr?.message || mdErr}`);
        }
      }
    }

    const initialPlain = urlRejected && getDefangedPlain() ? getDefangedPlain() : plain;
    try {
      const data = await this.sendGroupText(groupOpenid, initialPlain, extra);
      return { ...(data && typeof data === 'object' ? data : {}), styleUsed: 'text' };
    } catch (err) {
      if (!urlRejected && isUrlRejectedError(err)) {
        const dp = getDefangedPlain();
        if (dp && dp !== initialPlain) {
          const data = await this.sendGroupText(groupOpenid, dp, extra);
          return { ...(data && typeof data === 'object' ? data : {}), styleUsed: 'text' };
        }
      }
      throw err;
    }
  }

  /** 被动回复某条群消息（5 分钟内有效，不占用主动消息配额）：默认 Markdown，失败回退纯文本。 */
  async sendGroupReply(groupOpenid, content, msgId, seq = 1, opts = {}) {
    return this.sendGroupNotice(
      groupOpenid,
      content,
      { msg_id: msgId, msg_seq: seq },
      opts,
    );
  }

  /** 发送群 Ark 结构化卡片（msg_type=3，需要平台授予 Ark 权限）。 */
  async sendGroupArk(groupOpenid, { templateId, kv }) {
    return this.api('POST', this.targetPath(groupOpenid, 'messages'), {
      content: ' ',
      msg_type: 3,
      ark: { template_id: templateId, kv },
    });
  }

  /**
   * 准备卡片头部素材（头像 + 认证徽章）。
   * avatarUrls 支持传多个候选，按顺序尝试，前面失败会退到下一个。
   */
  async prepareHeader({ avatarUrl, avatarUrls, badgePath }) {
    const out = { avatar: null, badge: null };
    const candidates = [
      ...(avatarUrls || []),
      ...(avatarUrl ? [avatarUrl] : []),
    ].filter(Boolean);

    const headerTtlMs = Math.max(0, (this.cfg.forward?.headerCacheHours ?? 2) * 3600_000);
    const avatarTtlHours = Math.max(0, Number(this.cfg.forward?.avatarCacheHours ?? 168) || 0);
    const freshHeader = (key) => {
      const hit = this.headerCache.get(key);
      if (!hit) return null;
      if (headerTtlMs && Date.now() - hit.at > headerTtlMs) {
        this.headerCache.delete(key);
        return null;
      }
      return hit.url;
    };

    for (const candidate of candidates) {
      const cachedAvatar = freshHeader(candidate);
      if (cachedAvatar) {
        out.avatar = cachedAvatar;
        break;
      }
      try {
        const local = await this.downloadImage(candidate);
        if (!local) continue;
        // 复用 state.media.json 缓存（uploadMarkdownImage 会先通过 verifyMediaCache 核对素材库存活，
        // 被回收的死链会自动清掉并重传，活着的链接直接复用，避免重启后频繁重传浪费配额或遇超时掉头像）
        const uploaded = await this.uploadMarkdownImage(local.buffer, {
          ...imageMeta(local),
          ttlHours: avatarTtlHours,
        });
        this.headerCache.set(candidate, { url: uploaded.url, at: Date.now() });
        out.avatar = uploaded.url;
        break;
      } catch (err) {
        this.logger.warn(`头像上传失败（${candidate.slice(0, 60)}）：${err.message}`);
      }
    }
    // 只想要徽章（没有给任何头像候选）时不该报「拿不到头像」
    if (!out.avatar && candidates.length > 0) {
      this.logger.warn('获取头像失败，本条卡片将不带头像');
    }

    if (badgePath) {
      const key = `file:${badgePath}`;
      const cachedBadge = freshHeader(key);
      if (cachedBadge) {
        out.badge = cachedBadge;
      } else {
        try {
          const buf = await readFile(badgePath);
          const uploaded = await this.uploadMarkdownImage(buf, {
            contentType: 'image/png',
            fileName: 'verified.png',
            ttlHours: avatarTtlHours,
          });
          this.headerCache.set(key, { url: uploaded.url, at: Date.now() });
          out.badge = uploaded.url;
        } catch {
          /* 没有徽章素材就不显示 */
        }
      }
    }

    return out;
  }

  /**
   * 图片是内嵌进卡片，还是单独发「图片消息」。
   * inline  = 内嵌（好看，但每张图占一张素材配额，100 张封顶）
   * message = 单独发（不占配额，图不会失效，但会另起气泡）
   * auto    = 素材库还宽裕就内嵌，快满了自动降级成单独发（默认，避免再撞 40035007）
   */
  async wantInlineImages(forward = this.cfg.forward || {}) {
    const mode =
      forward.imageMode || (forward.markdownImage === true ? 'inline' : 'message');
    if (mode === 'inline') return (this.lastInlineDecision = true);
    if (mode !== 'auto') return (this.lastInlineDecision = false);
    const limit = forward.mediaInlineUntil ?? 80;
    let total = await this.mediaTotal().catch(() => 0);
    if (total >= limit) {
      // 库快满时先回收旧素材再判断：能腾出空间就继续内嵌，
      // 别因为配额一时占满就把图拆成单独消息。
      const freed = await this.pruneMediaIfNeeded({ force: true }).catch(() => 0);
      if (freed > 0) total = await this.mediaTotal({ maxAgeMs: 0 }).catch(() => total - freed);
    }
    return (this.lastInlineDecision = total < limit);
  }

  /** 读素材库当前张数（带缓存，避免每条推送都打一次列表接口）。 */
  async mediaTotal({ maxAgeMs = 5 * 60_000 } = {}) {
    if (this.mediaTotalCache && Date.now() - this.mediaTotalCache.at < maxAgeMs) {
      return this.mediaTotalCache.total;
    }
    const list = await this.api('GET', '/v2/media-images');
    const total = Number(list?.total || 0);
    this.mediaTotalCache = { total, at: Date.now() };
    return total;
  }

  /**
   * 取回整库素材（列表接口一页 20 条，要用 next_cursor 翻页）。
   * 官方文档：`GET /v2/media-images?cursor=xxx`，按上传时间倒序，next_cursor 为空即末页。
   */
  async listAllMedia({ maxPages = 20 } = {}) {
    const all = [];
    let cursor = '';
    for (let page = 0; page < maxPages; page += 1) {
      const path = cursor
        ? `/v2/media-images?cursor=${encodeURIComponent(cursor)}`
        : '/v2/media-images';
      const res = await this.api('GET', path);
      const images = res?.images || [];
      all.push(...images);
      this.mediaTotalCache = { total: Number(res?.total || all.length), at: Date.now() };
      cursor = res?.next_cursor || '';
      if (!cursor || !images.length) break;
    }
    return all;
  }

  /**
   * 核对本地缓存：把「链接已经不在素材库里」的条目删掉，避免拿死链去发新消息
   * （表现就是群里「加载中」「加载失败」）。默认 15 分钟最多核对一次。
   * @returns {Promise<number>} 清掉了几个失效条目
   */
  async verifyMediaCache({ maxAgeMs = 15 * 60_000, force = false } = {}) {
    if (!force && this.mediaVerifiedAt && Date.now() - this.mediaVerifiedAt < maxAgeMs) return 0;
    if (!this.mediaCache.size && !this.headerCache.size) return 0;
    this.mediaVerifiedAt = Date.now();
    try {
      const alive = new Set((await this.listAllMedia()).map((i) => i.url));
      let dropped = 0;
      for (const [key, value] of [...this.mediaCache]) {
        if (value?.url && !alive.has(value.url)) {
          this.mediaCache.delete(key);
          dropped += 1;
        }
      }
      for (const [key, value] of [...this.headerCache]) {
        if (value?.url && !alive.has(value.url)) this.headerCache.delete(key);
      }
      if (dropped) {
        await this.saveMediaCache().catch(() => {});
        this.logger.debug(`素材缓存核对：已清理 ${dropped} 条失效链接`);
      }
      return dropped;
    } catch (err) {
      this.logger.debug(`素材缓存核对失败：${err.message}`);
      return 0;
    }
  }

  /**
   * 素材回收。
   *
   * 官方文档（素材管理）：
   * - 单机器人上限 100 张，超了 prepare/complete 直接 40035007；
   * - 列表接口一页 20 条，翻页要用 next_cursor；
   * - 删除后**已发送的消息不受影响**（发送时平台已转存副本），只是引用链接不能再被新消息用。
   *
   * 所以：按创建时间从旧到新删，删到 mediaKeep 以下就停，最近发的图一张都不动。
   *
   * @param {object} [opts]
   * @param {boolean} [opts.force] 配额已经爆了时无视阈值、立刻回收
   * @returns {Promise<number>} 实际删掉几张
   */
  async pruneMediaIfNeeded({ force = false } = {}) {
    const threshold = this.cfg.forward?.mediaPruneAt ?? 90;
    const keep = this.cfg.forward?.mediaKeep ?? 60;
    // 平时 5 分钟最多查一次，避免每条推送都打一次列表接口；配额爆了则立刻回收
    const cooldown = force ? 0 : 5 * 60_000;
    if (this.mediaPrunedAt && Date.now() - this.mediaPrunedAt < cooldown) return 0;
    this.mediaPrunedAt = Date.now();

    try {
      const total = await this.mediaTotal({ maxAgeMs: 0 });
      if (!force && total < threshold) return 0;
      const wantFree = total - keep;
      if (wantFree <= 0) return 0;

      const images = (await this.listAllMedia())
        .slice()
        .sort((a, b) => Number(a.created_at || 0) - Number(b.created_at || 0));
      if (!images.length) return 0;

      const deletedUrls = new Set();
      let removed = 0;
      for (const img of images) {
        if (removed >= wantFree) break;
        try {
          await this.api('DELETE', `/v2/media-images/${img.image_id}/delete`);
          if (img.url) deletedUrls.add(img.url);
          removed += 1;
        } catch (err) {
          this.logger.debug(`素材删除失败（${img.image_id}）：${err.message}`);
        }
      }
      if (!removed) return 0;
      this.mediaTotalCache = { total: Math.max(0, total - removed), at: Date.now() };

      // 只丢掉被删掉的那几条缓存，其余的继续复用（别为了清缓存把整库重传一遍）
      let cacheChanged = false;
      for (const [key, value] of [...this.mediaCache]) {
        if (deletedUrls.has(value?.url)) {
          this.mediaCache.delete(key);
          cacheChanged = true;
        }
      }
      for (const [key, value] of [...this.headerCache]) {
        if (deletedUrls.has(value?.url)) this.headerCache.delete(key);
      }
      if (cacheChanged) await this.saveMediaCache().catch(() => {});

      this.logger.info(`素材回收：库内 ${total} 张，按时间从旧到新删除 ${removed} 张`);
      return removed;
    } catch (err) {
      this.logger.warn(`素材回收失败：${err.message}`);
      return 0;
    }
  }

  /** 批量准备内嵌图片（下载 → 素材上传 → 带真实尺寸），返回 Markdown 可用的数组。 */
  async prepareInlineImages(photos = [], { maxWidth = 600, limit = 6, concurrency = 4 } = {}) {
    const slice = photos.slice(0, limit);
    if (!slice.length) return [];

    const results = new Array(slice.length).fill(null);
    let cursor = 0;

    // 并发下载+上传，单条推文的多图处理从 ~60s 降到 ~20s
    const worker = async () => {
      while (cursor < slice.length) {
        const index = cursor;
        cursor += 1;
        const photo = slice[index];
        try {
          const local = await this.downloadImage(photo.url);
          if (!local) continue;
          const uploaded = await this.uploadMarkdownImage(local.buffer, imageMeta(local));
          const dims =
            imageDimensions(local.buffer) ||
            { width: photo.width || 600, height: photo.height || 400 };
          const scale = dims.width > maxWidth ? maxWidth / dims.width : 1;
          results[index] = {
            url: uploaded.url,
            width: Math.max(1, Math.round(dims.width * scale)),
            height: Math.max(1, Math.round(dims.height * scale)),
          };
        } catch (err) {
          this.logger.warn(`图片处理失败：${err.message}`);
        }
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(concurrency, slice.length) }, () => worker()),
    );
    return results.filter(Boolean);
  }

  /** 准备引用推文的缩进块素材（imageMode=message 时不准备图片，改走图片消息）。 */
  async prepareQuote(quote, { maxWidth = 520, limit = 2, photos = true } = {}) {
    if (!quote) return null;
    let avatar = null;
    if (quote.authorAvatar) {
      const header = await this.prepareHeader({ avatarUrl: quote.authorAvatar }).catch(() => null);
      avatar = header?.avatar || null;
    }
    let badge = null;
    // 只对真认证的账号画蓝 V：主推头部 / 引用块 / 回复块用的是同一套判断
    if (quote.verified === true && this.cfg.forward.verifiedBadge !== false) {
      const header = await this
        .prepareHeader({ badgePath: this.cfg.forward.verifiedBadgePath })
        .catch(() => null);
      badge = header?.badge || null;
    }
    // 引用推文自己没有图片、但有外链卡片时，用卡片预览图代替
    const hasOwnPhotos = Boolean(quote.photos && quote.photos.length);
    const cardVideoUrl = !hasOwnPhotos ? quote.card?.videoUrl || '' : '';
    // X 长文（Article）：正文只有一条 article 链接，封面图当配图用
    const article = quote.article || null;
    const quoteCard =
      !hasOwnPhotos && quote.card && quote.card.imageUrl
        ? { url: quote.card.imageUrl, width: quote.card.width, height: quote.card.height }
        : null;
    const quoteArticleCover =
      !hasOwnPhotos && !quoteCard && article?.coverUrl
        ? { url: article.coverUrl, width: article.coverWidth, height: article.coverHeight }
        : null;
    const photoList = hasOwnPhotos
      ? quote.photos
      : quoteCard
        ? [quoteCard]
        : quoteArticleCover
          ? [quoteArticleCover]
          : [];
    const images = photos
      ? await this.prepareInlineImages(photoList, { maxWidth, limit })
      : [];
    return {
      avatar,
      badge,
      name: quote.author,
      text: quote.text,
      images,
      photoTags: Array.isArray(quote.photoTags) ? quote.photoTags : [],
      cardSource: quoteCard || cardVideoUrl ? quote.card?.domain || '' : '',
      // 引用推文自带的视频：和主推一样，卡片里只留提示，视频交给上层单独发
      videos: Array.isArray(quote.videos) ? quote.videos : [],
      // 外链 player 卡片的视频：同样单独发
      videoUrl: cardVideoUrl,
      article,
      link: quote.url,
      time: quote.createdAt,
    };
  }

  /** 发送群 Markdown 消息（msg_type=2）；带内嵌素材时平台校验稍慢，给更充裕的超时。 */
  async sendGroupMarkdown(groupOpenid, content, extra = {}) {
    return this.api(
      'POST',
      this.targetPath(groupOpenid, 'messages'),
      {
        content: ' ',
        msg_type: 2,
        markdown: { content },
        ...extra,
      },
      { timeoutMs: 35_000 },
    );
  }

  /**
   * 把图片上传到「素材管理」，返回 qqbot-media:// 引用（可在 Markdown 里直接用）。
   * 同一张图（md5 相同）在本进程内只上传一次。
   */
  async uploadMarkdownImage(
    buffer,
    { contentType = 'image/jpeg', fileName = 'image.jpg', force = false, ttlHours } = {},
  ) {
    await this.loadMediaCache();
    // 复用它之前先确认它还在库里；死链发出去就是「加载失败」
    await this.verifyMediaCache().catch(() => {});
    const md5 = createHash('md5').update(buffer).digest('hex');
    const cached = this.mediaCache.get(md5);
    // force=true 时忽略缓存重新上传。
    // 缓存带时效：过期的链接可能已经被回收，继续用就是「加载中」。
    // 头像这类长期不变的图可以传更长的 ttlHours，省配额。
    if (cached && !force) {
      const ttlMs =
        ttlHours === undefined ? this.mediaCacheTtlMs : Math.max(0, Number(ttlHours) * 3600_000);
      const fresh = ttlMs > 0 && Date.now() - Number(cached.at || 0) <= ttlMs;
      if (fresh) return { url: cached.url, previewUrl: cached.previewUrl || null };
      this.mediaCache.delete(md5);
    }

    await this.pruneMediaIfNeeded();

    try {
      return await this.doUploadMarkdownImage(buffer, { md5, contentType, fileName });
    } catch (err) {
      // 40035007 = 素材配额爆了，回收一批旧素材后再试一次
      if (Number(err?.code) === 40035007) {
        const freed = await this.pruneMediaIfNeeded({ force: true });
        if (!freed) throw err;
        return this.doUploadMarkdownImage(buffer, { md5, contentType, fileName });
      }
      // 瞬态网络故障（请求超时 / 连接重置）自动重试一次，避免偶发抖动导致头像或配图丢失
      if (/请求超时|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|TLS/i.test(String(err?.message || ''))) {
        await sleep(600);
        return this.doUploadMarkdownImage(buffer, { md5, contentType, fileName });
      }
      throw err;
    }
  }

  /** 真正走「prepare → PUT → complete」的那段，配额不足时会被重试一次。 */
  async doUploadMarkdownImage(buffer, { md5, contentType, fileName }) {
    const sha1 = createHash('sha1').update(buffer).digest('hex');
    const prep = await this.api('POST', '/v2/media-images/prepare', {
      file_name: fileName,
      file_size: buffer.length,
      content_type: contentType,
      md5,
      sha1,
    });
    if (!prep?.presigned_url || !prep?.upload_id) {
      throw new Error(`素材上传 prepare 返回异常: ${JSON.stringify(prep).slice(0, 160)}`);
    }

    const put = await request(prep.presigned_url, {
      method: 'PUT',
      body: buffer,
      headers: { 'content-type': contentType },
      timeoutMs: 90_000,
    });
    if (put.status < 200 || put.status >= 300) {
      throw new Error(`素材图片直传失败 HTTP ${put.status}`);
    }

    const etag = String(put.headers.etag || '').replace(/"/g, '') || md5;
    const done = await this.api('POST', '/v2/media-images/complete', {
      upload_id: prep.upload_id,
      md5: etag,
    });
    const url = done?.url;
    if (!url) throw new Error('素材上传 complete 未返回 url');
    this.mediaCache.set(md5, {
      url,
      previewUrl: done?.preview_url || null,
      at: Date.now(),
    });
    this.trimMediaCache();
    await this.saveMediaCache();
    return { url, previewUrl: done?.preview_url || null };
  }

  /** 缓存别无限增长：超过 300 条就丢掉最旧的。 */
  trimMediaCache(max = 300) {
    if (this.mediaCache.size <= max) return;
    const entries = [...this.mediaCache.entries()].sort(
      (a, b) => Number(a[1]?.at || 0) - Number(b[1]?.at || 0),
    );
    for (const [key] of entries.slice(0, this.mediaCache.size - max)) this.mediaCache.delete(key);
  }

  /** 素材图片缓存（QQ 单机器人上限 100 张，避免重复上传）。 */
  async loadMediaCache() {
    if (this.mediaCacheLoaded) return;
    this.mediaCacheLoaded = true;
    if (!this.mediaCacheFile) return;
    try {
      const data = JSON.parse(await readFile(this.mediaCacheFile, 'utf8'));
      for (const [key, value] of Object.entries(data)) {
        // 老格式是纯字符串（没有时间戳）：不知道什么时候传的，一律当过期，下次重传
        if (typeof value === 'string') {
          this.mediaCache.set(key, { url: value, previewUrl: null, at: 0 });
        } else if (value?.url) {
          this.mediaCache.set(key, {
            url: value.url,
            previewUrl: value.previewUrl || null,
            at: Number(value.at || 0),
          });
        }
      }
    } catch {
      /* 首次运行没有缓存文件 */
    }
  }

  async saveMediaCache() {
    if (!this.mediaCacheFile) return;
    try {
      await writeJsonAtomic(this.mediaCacheFile, Object.fromEntries(this.mediaCache));
    } catch {
      /* 缓存写失败不影响发送 */
    }
  }

  /** 以 URL 方式上传群图片，返回 file_info（要求 QQ 侧能下载该 URL）。 */
  async uploadGroupImage(groupOpenid, imageUrl) {
    const data = await this.api('POST', this.targetPath(groupOpenid, 'files'), {
      file_type: 1,
      url: imageUrl,
      srv_send_msg: false,
    });
    const info = data?.file_info;
    if (!info) throw new Error('图片上传未返回 file_info');
    return info;
  }

  /**
   * 挑视频档位：按「码率 × 时长」估算文件大小，选**装得下的最高画质**。
   * 官方限制：视频软限 30MB（超了会被平台降级成「文件」）、硬限 200MB。
   * @param {{variants?:Array<{url:string,bitrate?:number}>,url?:string,duration?:number}} video
   * @param {number} [maxMB] 接受的最大体积（MB）
   */
  pickVideoVariant(video, maxMB) {
    const capMB = Number(maxMB) > 0 ? Number(maxMB) : 100;
    const cap = capMB * 1024 * 1024;
    const duration = Number(video?.duration) || 0;
    const ordered = [...(video?.variants || [])]
      .filter((v) => v?.url)
      .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
    if (!ordered.length) {
      return video?.url ? { url: video.url, ordered, cap, note: '' } : null;
    }

    const estimate = (v) =>
      duration && v.bitrate ? Math.round((v.bitrate * duration) / 8) : 0;
    const fits = ordered.find((v) => {
      const est = estimate(v);
      return !est || est <= cap;
    });
    // 都装不下就取最小的一档（仍然比超限失败好）
    const chosen = fits || ordered[ordered.length - 1];

    const res = String(chosen.url).match(/(\d{2,5})x(\d{2,5})/);
    const size = estimate(chosen);
    const note =
      `${res ? res[1] + 'x' + res[2] : '未知分辨率'}` +
      `${chosen.bitrate ? ` @${Math.round(chosen.bitrate / 1000)}kbps` : ''}` +
      `${size ? ` ≈ ${(size / 1024 / 1024).toFixed(1)}MB` : ''}` +
      `（上限 ${capMB}MB${fits ? '' : '，没有装得下的档，已取最小'}）`;
    return { url: chosen.url, ordered, cap, note };
  }

  /** 先把图片下载到本地（可走代理），再分片上传——绕开 QQ 侧下载不了的情况。 */
  async downloadImage(url) {
    const proxy = this.cfg.net?.proxy || undefined;
    const candidates = [];
    const push = (u) => {
      if (u && !candidates.includes(u)) candidates.push(u);
    };
    push(url);
    // 原图可能超过平台 10MB 限制，依次退到更小的尺寸再试
    for (const alt of imageFallbackUrls(url)) push(alt);
    if (url.includes('?')) push(url.split('?')[0]);
    for (const candidate of candidates) {
      try {
        const res = await request(candidate, {
          proxy,
          timeoutMs: 25_000,
          maxBytes: 10 * 1024 * 1024,
        });
        if (res.status === 200 && res.body.length) {
          const name = (candidate.split('/').pop() || 'image.jpg').split('?')[0] || 'image.jpg';
          return { buffer: res.body, name };
        }
      } catch {
        /* 换下一个候选 */
      }
    }
    return null;
  }

  /** 分片上传本地文件，返回 file_info（fileType: 1 图片 / 2 视频 / 3 语音 / 4 文件）。 */
  async uploadGroupFileBuffer(groupOpenid, buffer, fileName = 'file.bin', fileType = 1) {
    const md5 = createHash('md5').update(buffer).digest('hex');
    const sha1 = createHash('sha1').update(buffer).digest('hex');
    const md5_10m = createHash('md5').update(buffer.subarray(0, 10_002_432)).digest('hex');

    const prep = await this.api('POST', this.targetPath(groupOpenid, 'upload_prepare'), {
      file_type: fileType,
      file_name: fileName,
      file_size: buffer.length,
      md5,
      sha1,
      md5_10m,
    });

    const uploadId = prep?.upload_id;
    const blockSize = Number(prep?.block_size || 0);
    const parts = Array.isArray(prep?.parts) ? prep.parts : [];
    if (!uploadId || !blockSize || !parts.length) {
      throw new Error(`upload_prepare 返回异常: ${JSON.stringify(prep).slice(0, 160)}`);
    }

    for (const part of parts) {
      const offset = (part.index - 1) * blockSize;
      const chunk = buffer.subarray(offset, Math.min(offset + blockSize, buffer.length));
      const putRes = await request(part.presigned_url, {
        method: 'PUT',
        body: chunk,
        timeoutMs: 60_000,
        headers: { 'content-type': 'application/octet-stream' },
      });
      if (putRes.status < 200 || putRes.status >= 300) {
        throw new Error(`分片 ${part.index} 上传失败 HTTP ${putRes.status}`);
      }
      await this.api('POST', this.targetPath(groupOpenid, 'upload_part_finish'), {
        upload_id: uploadId,
        part_index: part.index,
        block_size: chunk.length,
        md5: createHash('md5').update(chunk).digest('hex'),
      });
    }

    const done = await this.api('POST', this.targetPath(groupOpenid, 'files'), { upload_id: uploadId });
    const info = done?.file_info;
    if (!info) throw new Error('完成上传未返回 file_info');
    return info;
  }

  /** 分片上传本地图片（file_type=1）。 */
  async uploadGroupImageBuffer(groupOpenid, buffer, fileName = 'image.jpg') {
    return this.uploadGroupFileBuffer(groupOpenid, buffer, fileName, 1);
  }

  /** 下载任意二进制（可走代理），默认上限 40MB。 */
  async downloadBinary(input, { maxBytes = 100 * 1024 * 1024, timeoutMs = 180_000 } = {}) {
    const proxy = this.cfg.net?.proxy || undefined;
    const list = Array.isArray(input) ? input : [input];
    const candidates = [];
    for (const url of list.filter(Boolean)) {
      candidates.push(url);
      if (url.includes('?')) candidates.push(url.split('?')[0]);
    }
    for (const candidate of candidates) {
      try {
        const res = await request(candidate, { proxy, timeoutMs, maxBytes });
        if (res.status === 200 && res.body.length) {
          const name = (candidate.split('/').pop() || 'file').split('?')[0] || 'file';
          return { buffer: res.body, name };
        }
      } catch {
        /* 换下一个候选 */
      }
    }
    return null;
  }

  /** 发送群富媒体消息（msg_type=7），content 会作为同一条消息里的文字显示。 */
  async sendGroupMedia(groupOpenid, fileInfo, content = ' ', extra = {}) {
    return this.api('POST', this.targetPath(groupOpenid, 'messages'), {
      content: content || ' ',
      msg_type: 7,
      media: { file_info: fileInfo },
      ...extra,
    });
  }

  /** 把一条推文发到指定群：Markdown 卡片优先，失败退回纯文本。 */
  async deliver(groupOpenid, text, imageUrls = [], opts = {}) {
    for (;;) {
      const wait = this.limiter.acquire(groupOpenid);
      if (wait <= 0) break;
      await sleep(wait);
    }

    const result = { text: false, images: 0, errors: [], markdown: false, ark: false };
    // 被动回复（5 分钟内有效，不占主动消息配额）：带上 msg_id 与递增的 msg_seq
    const replyExtra = opts.replyTo
      ? { msg_id: opts.replyTo.msgId, msg_seq: opts.replyTo.seq ?? 1 }
      : {};

    // 图文同条：把文字放进富媒体消息的 content 里
    if (opts.style === 'media' && imageUrls.length && opts.sendImages !== false) {
      try {
        const first = imageUrls[0];
        const local = await this.downloadImage(first);
        const info = local
          ? await this.uploadGroupImageBuffer(groupOpenid, local.buffer, local.name)
          : await this.uploadGroupImage(groupOpenid, first);
        await this.sendGroupMedia(groupOpenid, info, text);
        result.text = true;
        result.images = 1;
        result.styleUsed = 'media';
        return result;
      } catch (err) {
        result.errors.push(`图文: ${err.message}`);
        // 失败退回纯文本
      }
    }

    // 图文同条（imageMode=media）：文字和第一张图放进同一条图片消息里，
    // 不占素材库配额，但正文只能是纯文本，卡片样式用不了。
    if (opts.imageMode === 'media' && opts.sendImages !== false) {
      const photos = [
        ...(opts.photos && opts.photos.length ? opts.photos : imageUrls.map((url) => ({ url }))),
        ...(opts.quotePhotos || []),
      ].slice(0, opts.maxImages ?? 6);
      if (photos.length) {
        try {
          const first = photos[0];
          const local = await this.downloadImage(first.url);
          const info = local
            ? await this.uploadGroupImageBuffer(groupOpenid, local.buffer, local.name)
            : await this.uploadGroupImage(groupOpenid, first.url);
          await this.sendGroupMedia(groupOpenid, info, text, replyExtra);
          result.text = true;
          result.styleUsed = 'media';
          result.images = 1;

          let seq = opts.replyTo ? (opts.replyTo.seq ?? 1) + 1 : 0;
          for (const photo of photos.slice(1)) {
            const extra = !seq ? {} : seq > 5 ? null : { msg_id: opts.replyTo.msgId, msg_seq: seq };
            if (extra === null) break;
            if (seq) seq += 1;
            try {
              const l = await this.downloadImage(photo.url);
              const fi = l
                ? await this.uploadGroupImageBuffer(groupOpenid, l.buffer, l.name)
                : await this.uploadGroupImage(groupOpenid, photo.url);
              await this.sendGroupMedia(groupOpenid, fi, ' ', extra);
              result.images += 1;
            } catch (err) {
              result.errors.push(`图片: ${err.message}`);
            }
          }
          return result;
        } catch (err) {
          result.errors.push(`图文: ${err.message}`);
          // 失败继续走卡片
        }
      }
    }

    if (opts.style === 'ark' && typeof opts.arkBuilder === 'function') {
      try {
        let imageUrl = null;
        const first = imageUrls[0];
        if (first) {
          const local = await this.downloadImage(first);
          if (local) {
            const uploaded = await this.uploadMarkdownImage(local.buffer, imageMeta(local));
            // Ark 的 #IMG# 需要公网可访问 URL，优先用素材上传返回的临时预览链接
            imageUrl = uploaded.previewUrl || uploaded.url;
          }
        }
        const card = opts.arkBuilder(imageUrl);
        await this.sendGroupArk(groupOpenid, card);
        result.text = true;
        result.ark = true;
        result.images = imageUrl ? 1 : 0;
        return result;
      } catch (err) {
        result.errors.push(`Ark: ${err.message}`);
        // 没有 Ark 权限时继续走纯文本兜底
      }
    }

    if (opts.style === 'markdown' && typeof opts.markdownBuilder === 'function') {
      try {
        const wantInline = opts.markdownImage === true;
        const photos =
          opts.photos && opts.photos.length ? opts.photos : imageUrls.map((url) => ({ url }));
        const limit = Math.min(opts.maxImages ?? 4, photos.length);
        const images = [];

        if (wantInline && opts.sendImages !== false) {
          images.push(
            ...(await this.prepareInlineImages(photos, {
              maxWidth: opts.markdownMaxWidth ?? 600,
              limit,
            })),
          );
        }

        // 不走内嵌时，图片单独作为「图片消息」发出去：不占素材库配额，
        // 也就不会因为素材被回收而变成「加载失败」。
        // 被动回复最多 5 条（卡片占 1 条），所以最多再跟 4 张图。
        const passiveCap = opts.replyTo ? 4 : Number.POSITIVE_INFINITY;
        const mediaQueue =
          !wantInline && opts.sendImages !== false
            ? [
                ...photos.slice(0, limit),
                ...(opts.quotePhotos || []).slice(0, opts.maxQuoteImages ?? 2),
              ].slice(0, passiveCap)
            : [];

        const maxVideosRaw = opts.maxVideos ?? this.cfg?.forward?.maxVideos ?? 2;
        const maxVideosInt = Math.floor(Number(maxVideosRaw));
        const maxVideos = Number.isFinite(maxVideosInt) && maxVideosInt > 0 ? maxVideosInt : 0;
        const videoDedupeHoursRaw = opts.videoDedupeHours ?? this.cfg?.forward?.videoDedupeHours ?? 6;
        const videoDedupeHours =
          Number.isFinite(Number(videoDedupeHoursRaw)) && Number(videoDedupeHoursRaw) > 0
            ? Number(videoDedupeHoursRaw)
            : 0;
        const isVideoSentRecently =
          videoDedupeHours > 0 && typeof opts.isVideoSentRecently === 'function'
            ? opts.isVideoSentRecently
            : null;

        // 预先算好本条要发哪些视频、哪些因近期已发而跳过，确保卡片文案与实际发送严格一致
        const allMainVideos = opts.videos || [];
        const plannedMainVideos = maxVideos > 0 ? allMainVideos.slice(0, maxVideos) : allMainVideos;
        const mainVideosToSend = [];
        let mainVideosDeduplicated = 0;
        for (const video of plannedMainVideos) {
          if (isVideoSentRecently?.(video)) mainVideosDeduplicated += 1;
          else mainVideosToSend.push(video);
        }

        const quoteGroups = Array.isArray(opts.quoteVideoGroups)
          ? opts.quoteVideoGroups
          : [opts.quoteVideos || []];
        let remainingQuoteQuota =
          maxVideos > 0 ? Math.max(0, maxVideos - mainVideosToSend.length) : Number.POSITIVE_INFINITY;
        const quoteVideosToSend = [];
        let quoteVideosDeduplicated = 0;
        for (const groupList of quoteGroups) {
          const list = Array.isArray(groupList) ? groupList : [];
          if (!list.length) continue;
          const planned = maxVideos > 0 ? list.slice(0, remainingQuoteQuota) : list;
          let sentInGroup = 0;
          for (const video of planned) {
            if (isVideoSentRecently?.(video)) {
              quoteVideosDeduplicated += 1;
            } else {
              quoteVideosToSend.push(video);
              sentInGroup += 1;
            }
          }
          if (maxVideos > 0) remainingQuoteQuota = Math.max(0, remainingQuoteQuota - sentInGroup);
        }
        const totalVideosDeduplicated = mainVideosDeduplicated + quoteVideosDeduplicated;

        const buildCard = (extra = {}) =>
          opts.markdownBuilder({
            images,
            imageCount: mediaQueue.length,
            header: opts.header || null,
            quote: opts.quote || null,
            name: opts.name,
            repost: opts.repost || null,
            videoCount: allMainVideos.length,
            videoPlanned: plannedMainVideos.length,
            videoSkipped: mainVideosDeduplicated,
            videoToSend: mainVideosToSend.length,
            maxVideos,
            videoDedupeHours,
            isVideoSentRecently,
            ...extra,
          });

        try {
          await this.sendGroupMarkdown(groupOpenid, buildCard(), replyExtra);
        } catch (err) {
          // 图片被判违规时，整条卡片会被拒。这里去掉图片、留一行文字标注再发一次，
          // 保住卡片排版，而不是直接降级成纯文本。
          if (!isViolationError(err)) throw err;
          const blocked = Math.max(images.length, mediaQueue.length);
          this.logger.warn(
            `卡片配图被判违规（${err.message}），移除配图并保留卡片排版重发`,
          );
          await this.sendGroupMarkdown(
            groupOpenid,
            buildCard({ images: [], imageCount: 0, imagesBlocked: true, blockedImages: blocked }),
            replyExtra,
          );
          result.errors.push('配图因内容违规无法发送，已改成文字标注');
          result.text = true;
          result.markdown = true;
          result.images = 0;
          result.imagesBlocked = blocked;
          return result;
        }
        result.text = true;
        result.markdown = true;
        result.images = images.length;
        if (totalVideosDeduplicated > 0) result.videosDeduplicated = totalVideosDeduplicated;

        // 卡片占了 seq = replyTo.seq，后面的图片消息要接着往后排（最多到 5）
        let seq = opts.replyTo ? (opts.replyTo.seq ?? 1) + 1 : 0;
        let blockedImages = 0;
        const nextExtra = () => {
          if (!seq) return {};
          if (seq > 5) return null; // 被动回复最多 5 条
          const extra = { msg_id: opts.replyTo.msgId, msg_seq: seq };
          seq += 1;
          return extra;
        };

        for (const photo of mediaQueue) {
          const extra = nextExtra();
          if (!extra) break;
          try {
            const local = await this.downloadImage(photo.url);
            const info = local
              ? await this.uploadGroupImageBuffer(groupOpenid, local.buffer, local.name)
              : await this.uploadGroupImage(groupOpenid, photo.url);
            await this.sendGroupMedia(groupOpenid, info, ' ', extra);
            result.images += 1;
          } catch (err) {
            if (isViolationError(err)) {
              // 单张图违规：跳过它，最后补一句说明，别让整条推送看起来「吞图」
              blockedImages += 1;
              this.logger.warn(`配图被判违规，已跳过该图：${err.message}`);
              continue;
            }
            result.errors.push(`图片: ${err.message}`);
          }
        }
        if (blockedImages > 0) {
          result.imagesBlocked = blockedImages;
          result.errors.push(`${blockedImages} 张配图因内容违规无法发送`);
          const noteExtra = nextExtra();
          if (noteExtra) {
            await this.sendGroupNotice(
              groupOpenid,
              `⚠️ 有 ${blockedImages} 张配图因内容违规无法发送`,
              noteExtra,
            ).catch(() => {});
          }
        }

        // 视频：Markdown 不能内嵌，单独作为视频消息发送
        const sendVideo = async (video) => {
          // 先占被动回复的序号再下载：被动回复最多 5 条，额度用完就发不出去了。
          // 以前是先下载 + 上传（可能上百 MB）最后才发现没额度，白耗流量和时间。
          const extra = nextExtra();
          if (!extra) {
            result.videosSkipped = (result.videosSkipped || 0) + 1;
            this.logger.warn('被动回复条数已用完，跳过剩余视频（不计入已发）');
            return;
          }
          const pick = this.pickVideoVariant(video, opts.maxVideoMB);
          if (!pick?.url) throw new Error('没有可用的视频地址');
          if (pick.note) this.logger.info(`视频选档：${pick.note}`);
          // 选中的排最前，其余按码率从高到低作为兜底
          const urls = [
            ...new Set([pick.url, ...pick.ordered.map((v) => v.url), video.url]),
          ].filter(Boolean);
          // 平台硬限制 200MB，超过就没必要再下了
          const local = await this.downloadBinary(urls, {
            maxBytes: Math.min(Math.max(pick.cap, 100 * 1024 * 1024), 200 * 1024 * 1024),
          });
          if (!local) throw new Error('视频下载失败');
          // 文件名用「昵称 日期 时间」，由上层算好放进 video.fileName
          const fileName = video.fileName || local.name;
          const info = await this.uploadGroupFileBuffer(groupOpenid, local.buffer, fileName, 2);
          await this.sendGroupMedia(groupOpenid, info, '🎬 视频', extra);
          result.videos = (result.videos || 0) + 1;
          opts.onVideoSent?.(video);
        };

        // 视频违规时同样补一句说明，别让卡片里的「视频共 N 段」落空
        const noteVideoBlocked = async () => {
          result.videosBlocked = (result.videosBlocked || 0) + 1;
          const extra = nextExtra();
          if (!extra) return;
          await this.sendGroupNotice(
            groupOpenid,
            '⚠️ 视频因内容违规无法发送',
            extra,
          ).catch(() => {});
        };

        for (const video of mainVideosToSend) {
          try {
            await sendVideo(video);
          } catch (err) {
            if (isViolationError(err)) await noteVideoBlocked();
            else result.errors.push(`视频: ${err.message}`);
          }
        }

        // 引用推文 / 被回复原推里的视频（外链 player 卡片），与主推共享单条上限
        for (const video of quoteVideosToSend) {
          try {
            await sendVideo(video);
          } catch (err) {
            if (isViolationError(err)) await noteVideoBlocked();
            else result.errors.push(`引用视频: ${err.message}`);
          }
        }

        return result;
      } catch (err) {
        result.errors.push(`卡片: ${err.message}`);
        // 继续走纯文本兜底
      }
    }

    try {
      await this.sendGroupText(groupOpenid, text, replyExtra);
      result.text = true;
    } catch (err) {
      result.errors.push(`文本: ${err.message}`);
      // 频控（22009）与主动消息无权限（40034105）交给上层统一处理
      if (err instanceof QQApiError && (err.code === 22009 || err.code === 40034105)) throw err;
      return result;
    }

    const fallbackUrls =
      opts.photos && opts.photos.length ? opts.photos.map((p) => p?.url).filter(Boolean) : imageUrls;
    if (opts.sendImages && fallbackUrls.length) {
      let seq = opts.replyTo ? (opts.replyTo.seq ?? 1) + 1 : 0;
      const limit = Math.min(opts.maxImages ?? 1, fallbackUrls.length);
      for (const url of fallbackUrls.slice(0, limit)) {
        const mediaExtra = !seq ? {} : seq > 5 ? null : { msg_id: opts.replyTo.msgId, msg_seq: seq };
        if (mediaExtra === null) break;
        if (seq) seq += 1;
        try {
          // 优先：本地下载（可走代理）后分片上传；失败再退回 URL 上传
          const local = await this.downloadImage(url);
          const info = local
            ? await this.uploadGroupImageBuffer(groupOpenid, local.buffer, local.name)
            : await this.uploadGroupImage(groupOpenid, url);
          await this.sendGroupMedia(groupOpenid, info, ' ', mediaExtra);
          result.images += 1;
        } catch (err) {
          result.errors.push(`图片: ${err.message}`);
          break;
        }
      }
    }

    return result;
  }
}

function guessContentType(name = '') {
  const ext = String(name).toLowerCase().split('.').pop();
  if (ext === 'png') return 'image/png';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'webp') return 'image/webp';
  return 'image/jpeg';
}

/** 从字节头判断真实图片类型（QQ 素材接口要求扩展名与 content-type 一致）。 */
function sniffImageType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0x89 && buffer[1] === 0x50) return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg';
  if (buffer.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
  if (
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

/** 根据真实字节决定 content-type 和带正确扩展名的文件名。 */
function imageMeta(local) {
  const contentType = sniffImageType(local.buffer) || guessContentType(local.name);
  const ext = contentType === 'image/jpeg' ? 'jpg' : contentType.split('/')[1];
  const base = String(local.name || 'image').replace(/\.[^.]+$/, '') || 'image';
  return { contentType, fileName: `${base}.${ext}`, ext };
}
