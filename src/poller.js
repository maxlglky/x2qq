import { readFile } from 'node:fs/promises';
import { dedupeKey, toTweet } from './tweet.js';
import {
  XCookieClient,
  extractArticle,
  extractCardLink,
  extractEntityHashtags,
  extractPhotoTags,
  fetchXCookie,
  isEditedTweet,
  userInfo,
} from './xgraphql.js';
import { fetchTweetDetail, resolveRepost } from './fx.js';
import { buildArkCard, formatTweet, formatTweetMarkdown } from './format.js';
import {
  classifyPromo,
  classifyPromoWithCli,
  computeRouteCooldownMs,
  formatRouteChain,
  routeTag,
  translateConfig,
  translateWithApi,
  translateWithCli,
} from './translate.js';
import { isAuthCookieError, isMediaQuotaError } from './alert.js';
import { originalImageUrl, sleep, targetLabel, videoDedupeKey, videoFileName } from './util.js';

/**
 * 轮询多个账号的推文源 → 去重 → 推送给「订阅了该账号」的群。
 *
 * 一个账号 = { key, handle, displayName, userId, provider, includeRetweets, maxAgeHours, ... }
 * 群在 state.json 里用 accounts: ["yuna", ...] 记录订阅关系。
 */
export class Poller {
  constructor({ cfg, qq, store, logger, request, runCli, alerter = null }) {
    this.cfg = cfg;
    this.qq = qq;
    this.store = store;
    this.logger = logger;
    this.request = request;
    this.runCli = runCli;
    this.alerter = alerter;
    this.recent = [];
    this.metaByAccount = new Map();
    this.xStateFile = cfg.statePath ? `${cfg.statePath}.xgraphql.json` : null;
    this.translationCache = new Map();
    this.photoTagCache = new Map();
    // 推文详情缓存：一轮里翻译、引用块、回复块会反复用到同一条推文
    this.detailCache = new Map();
    // 单条模型路由的独立短时熔断：某条路由配额耗尽、超时或不可用后只冷却该路由，
    // 其它备用路由（如 Agent CLI 的备用模型或 LLM API）立即接手，不互相牵连。
    this.routeCooldowns = new Map();
    // 全部账号连续整轮拉取失败次数（用于聚合判定代理/网络全面中断）
    this.allFetchFailRounds = 0;
    // 是否正处于已触发全站拉取故障的恢复观察期（防止部分恢复时误报「全部已恢复」并紧接单账号误告警）
    this.globalFetchOutageActive = false;
    // 独立于全站故障之外的单账号连续失败计数（全站故障触发时重置，避免把全站故障轮次算成单账号故障）
    this.isolatedAccountFailures = new Map();
  }

  /** 带缓存的 fetchTweetDetail（10 分钟内复用，避免重复请求 fxtwitter）。 */
  async tweetDetail(id) {
    const key = String(id || '').replace(/^x:/, '');
    if (!key) return null;
    const hit = this.detailCache.get(key);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.detail;
    const detail = await fetchTweetDetail(key).catch(() => null);
    if (detail) {
      if (this.detailCache.size > 200) this.detailCache.clear();
      this.detailCache.set(key, { detail, at: Date.now() });
    }
    return detail;
  }

  /** 账号列表；没配置 accounts 时退化成单账号（兼容旧配置）。 */
  accounts() {
    if (Array.isArray(this.cfg.accounts) && this.cfg.accounts.length) return this.cfg.accounts;
    return [{ key: 'default', ...this.cfg.x }];
  }

  /** 单个账号的等价配置对象（feed.js 读的是 cfg.x.*）。 */
  accountCfg(account) {
    return { ...this.cfg, x: { ...this.cfg.x, ...account } };
  }

  metaFor(account) {
    const acc = account || this.accounts()[0];
    const key = acc.key || acc.handle || 'default';
    if (!this.metaByAccount.has(key)) this.metaByAccount.set(key, {});
    return this.metaByAccount.get(key);
  }

  /** 兼容旧代码：默认取第一个账号的 meta。 */
  get meta() {
    return this.metaFor(this.accounts()[0]);
  }

  async fetchRaw(acfg, meta) {
    const provider = acfg.x.provider || 'xcookie';
    switch (provider) {
      case 'xcookie':
        return fetchXCookie(acfg, {
          request: this.request,
          meta,
          logger: this.logger,
          stateFile: this.xStateFile,
        });
      case 'file': {
        // 本地 JSON 文件，仅用于测试/调试：数组元素是已归一化的 item
        const raw = await readFile(acfg.x.file, 'utf8');
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : parsed.items || [];
      }
      default:
        throw new Error(`未知的 provider: ${provider}（可选 xcookie / file）`);
    }
  }

  /**
   * 取某条推文 fxtwitter 给不了的额外信息：图片人物标记 + 外链卡片。
   * 只能再查一次 X 的 GraphQL（按 id 取单条），结果按 id 缓存。
   */
  async fetchTweetExtras(acfg, tweetId) {
    const id = String(tweetId || '').replace(/^x:/, '');
    const empty = {
      photoTags: [],
      card: null,
      article: null,
      verified: null,
      hashtags: [],
      isEdited: false,
    };
    if (!id) return empty;
    if (this.photoTagCache.has(id)) return this.photoTagCache.get(id);
    try {
      const client = new XCookieClient(acfg, {
        request: this.request,
        logger: this.logger,
        stateFile: this.xStateFile,
      });
      if (!client.enabled) return empty;
      const json = await client.tweetResultByRestId(id);
      const result = json?.data?.tweetResult?.result || json?.data?.tweet_result?.result;
      const media =
        result?.legacy?.extended_entities?.media || result?.legacy?.entities?.media || [];
      // fxtwitter 的 verification 字段经常是 false（蓝标订阅账号尤其明显），
      // 所以作者认证状态以 GraphQL 的 is_blue_verified 为准，查不到才回退
      const userRes = result?.core?.user_results?.result || result?.user || null;
      const extras = {
        photoTags: extractPhotoTags(media),
        card: extractCardLink(result),
        article: extractArticle(result),
        verified: userRes ? userInfo(userRes).verified : null,
        // X 官方认定的标签（比正则准，见 extractEntityHashtags）
        hashtags: extractEntityHashtags(result),
        isEdited: isEditedTweet(result),
      };
      if (this.photoTagCache.size > 500) this.photoTagCache.clear();
      this.photoTagCache.set(id, extras);
      return extras;
    } catch (err) {
      this.logger.debug?.(`取推文附加信息失败（跳过）：${err.message}`);
      return empty;
    }
  }

  /** 只要人物标记（兼容旧调用）。 */
  async fetchPhotoTags(acfg, tweetId) {
    return (await this.fetchTweetExtras(acfg, tweetId)).photoTags;
  }

  /**
   * 组装要发出去的图片：推文自带图片优先，没有才考虑「外链卡片」的预览图。
   * X 的规矩：有引用推文时只展示引用卡片，正文里那个链接的预览图不展示，
   * 所以这种情况不补卡片图（否则会多出一张 X 上没有的图）。
   */
  buildPhotos(detail, tweet, extras, acfg) {
    const own = detail?.photos?.length
      ? detail.photos
      : (tweet?.images || []).map((url) => ({ url }));
    if (own.length) return { photos: this.preferOriginal(own, acfg), cardSource: '' };
    if (detail?.quote) return { photos: [], cardSource: '' };
    const card = extras?.card;
    // player 卡片：视频会单独发，这里就不再发封面图
    if (card?.videoUrl) return { photos: [], cardSource: card.domain || '' };
    if (card?.imageUrl) {
      return {
        photos: this.preferOriginal(
          [{ url: card.imageUrl, width: card.width, height: card.height }],
          acfg,
        ),
        cardSource: card.domain || '',
      };
    }
    return { photos: [], cardSource: '' };
  }

  /**
   * 要不要用原图。X 时间线/详情里给的图片 URL 默认是压缩过的，
   * `?name=orig` 才是最高画质；打开 `forward.originalImage` 后统一换成原图。
   */
  preferOriginal(photos, acfg) {
    if (!Array.isArray(photos)) return [];
    if (acfg?.forward?.originalImage !== true) return photos;
    return photos.map((p) => ({ ...p, url: originalImageUrl(p.url) }));
  }

  /** 视频：推文自带视频优先，没有就用外链卡片里的 player 视频（有引用时不补，同图片）。 */
  videosWithCard(detail, extras) {
    const own = detail?.videos || [];
    if (own.length) return own;
    if (detail?.quote) return own;
    const src = extras?.card?.videoUrl;
    if (!src) return own;
    return [{ url: src, variants: [{ url: src, bitrate: 0 }] }];
  }

  /**
   * 给视频起个「昵称 日期 时间.mp4」的文件名（QQ 里直接显示这个）。
   * 转推时用原推作者和原推时间，和卡片上显示的一致。
   */
  nameVideos(videos, author, date, timeZone) {
    if (!Array.isArray(videos)) return [];
    return videos.map((video) => ({
      ...video,
      fileName: videoFileName(author, date, timeZone),
    }));
  }

  /** 引用推文要单独发出去的图片（message 模式）：自带图片优先，没有就用卡片图。 */
  quotePhotosFor(quote, extras, acfg) {
    if (!quote) return [];
    return this.buildPhotos(quote, null, extras, acfg).photos;
  }

  /** 主推文图片的人物标记：时间线里带了就直接用，没有就按 id 再查一次。 */
  async mainPhotoTags(acfg, displayTweet, tweet, detail) {
    const fromItem = displayTweet?.photoTags?.length ? displayTweet.photoTags : tweet?.photoTags;
    if (fromItem?.length) return fromItem;
    return this.fetchPhotoTags(acfg, detail?.id || tweet?.id);
  }

  /** 用 X 自带翻译拿简体中文译文；带内存缓存，失败返回空串。 */
  async translateTweet(acfg, tweetId) {
    if (!tweetId) return '';
    const cached = this.translationCache.get(tweetId);
    if (cached && Date.now() - cached.at < 6 * 3600_000) return cached.text;
    try {
      const client = new XCookieClient(acfg, {
        request: this.request,
        logger: this.logger,
        stateFile: this.xStateFile,
      });
      if (!client.enabled) return '';
      const text = await client.translateTweet(tweetId);
      if (text) {
        if (this.translationCache.size > 500) this.translationCache.clear();
        this.translationCache.set(tweetId, { text, at: Date.now() });
      }
      return text;
    } catch (err) {
      this.logger.warn(`翻译失败（本条用原文）：${err.message}`);
      return '';
    }
  }

  /**
   * 翻译一段正文，按模型路由表依次尝试并自动切换：
   * - 支持单通道多模型路由（translate.cli.routes / translate.api.routes）
   * - 支持跨通道自定义路由（translate.routes）
   * - 全部路由不可用或冷却中时，自动回退到 X 自动翻译
   * @returns {Promise<{text: string, by: string}>} by = 显示在「由…翻译」里的名字
   */
  async translateBody(acfg, text, tweetId) {
    const conf = translateConfig(acfg);
    const source = String(text || '').trim();
    const netProxy = acfg?.net?.proxy || this.cfg?.net?.proxy || '';

    if (conf.provider !== 'x' && source) {
      if (conf.routes.length === 0 && conf.provider === 'api') {
        this.logger.warn('LLM API 翻译配置不全（需要 baseUrl / apiKey / model），回退到 X 自动翻译');
      }
      let lastRouteErr = null;
      for (let i = 0; i < conf.routes.length; i += 1) {
        const route = conf.routes[i];
        const nextRoute = conf.routes[i + 1] || null;
        const tag = routeTag(route);
        const now = Date.now();
        const until = this.routeCooldowns.get(route.key) || 0;
        if (now < until) {
          const leftSec = Math.ceil((until - now) / 1000);
          const nextDesc = nextRoute ? `切换到 [${routeTag(nextRoute)}]` : '回退到 X 自动翻译';
          this.logger.debug?.(`模型路由 [${tag}] 冷却中（剩余 ${leftSec}s），跳过并${nextDesc}`);
          continue;
        }
        if (until > 0) this.routeCooldowns.delete(route.key);
        try {
          const out =
            route.type === 'cli'
              ? await translateWithCli(source, route, {
                  runCli: this.runCli,
                  netProxy,
                  logger: this.logger,
                })
              : await translateWithApi(source, route, {
                  request: this.request,
                  logger: this.logger,
                });
          if (out) {
            this.routeCooldowns.delete(route.key);
            await this.alerter?.resolve('translate_all_failed', {
              title: '模型路由已恢复',
              detail: `当前命中：${tag}`,
            });
            return { text: out, by: route.label };
          }
        } catch (err) {
          lastRouteErr = err;
          const cdMs = computeRouteCooldownMs(route, err);
          if (cdMs > 0) this.routeCooldowns.set(route.key, Date.now() + cdMs);
          else this.routeCooldowns.delete(route.key);
          const cdNote = cdMs > 0 ? `，本路由冷却 ${Math.ceil(cdMs / 1000)}s` : '';
          const nextDesc = nextRoute ? `切换到 [${routeTag(nextRoute)}]` : '回退到 X 自动翻译';
          this.logger.warn(`模型路由 [${tag}] 翻译失败，${nextDesc}${cdNote}：${err.message}`);
        }
      }
      if (conf.routes.length > 0 && lastRouteErr) {
        await this.alerter?.notify('translate_all_failed', {
          title: '翻译模型路由全部不可用',
          lines: [
            `路由：${formatRouteChain(conf)}`,
            `原因：${lastRouteErr.message}`,
            '降级：已临时回退到 X 自动翻译',
          ],
        });
      }
    }

    const viaX = await this.translateTweet(acfg, tweetId);
    return viaX ? { text: viaX, by: 'X' } : { text: '', by: '' };
  }

  /** 回复类型：把被回复的原推也拉下来，作为缩进块附在卡片里（拉不到就跳过）。 */
  /**
   * 图片是内嵌进卡片，还是单独发「图片消息」。
   * 具体规则在 QQClient.wantInlineImages（inline / message / auto）。
   */
  async wantInlineImages(acfg) {
    if (!this.qq?.wantInlineImages) {
      return acfg?.forward?.imageMode ? acfg.forward.imageMode === 'inline' : acfg?.forward?.markdownImage === true;
    }
    return this.qq.wantInlineImages(acfg?.forward || this.cfg.forward || {});
  }

  /** 实际生效的图片模式（把 auto 解析成 inline / message）。 */
  effectiveImageMode(acfg) {
    const mode = acfg?.forward?.imageMode || (acfg?.forward?.markdownImage ? 'inline' : 'message');
    if (mode === 'auto') return this.qq?.lastInlineDecision === false ? 'message' : 'inline';
    return mode;
  }

  async buildReplyContext(displayTweet, acfg) {
    const parentId = displayTweet?.replyToStatusId;
    if (!parentId) return null;
    try {
      const parent = await this.tweetDetail(parentId);
      if (!parent) return null;
      const photos = await this.wantInlineImages(acfg).catch(() => false);
      const parentExtras = await this.fetchTweetExtras(acfg, parentId);
      return await this.qq.prepareQuote(
        {
          ...parent,
          photoTags: parentExtras.photoTags,
          card: parentExtras.card,
          verified: parentExtras.verified ?? parent.authorVerified,
          // 原推按它自己的账号名显示，和一张普通卡片一致
          author: parent.author || parent.screenName || displayTweet.replyTo || '对方',
        },
        { photos },
      );
    } catch (err) {
      this.logger.warn(`拉取原推失败（不影响主卡片）：${err.message}`);
      return null;
    }
  }

  /**
   * 引用块 / 回复块里要单独发的视频：推文自带视频 + 外链 player 卡片的视频。
   * 和主推文一样走 deliver 的 sendVideo（码率挑档、100MB 上限）。
   */
  videosOfBlocks(...blocks) {
    const out = [];
    for (const block of blocks) {
      if (!block) continue;
      const list = [];
      for (const v of block.videos || []) {
        if (v?.url) list.push(v);
      }
      // 外链卡片里的视频流只有一个直链，包成和自带视频同构的形状
      if (block.videoUrl) {
        list.push({ url: block.videoUrl, variants: [{ url: block.videoUrl, bitrate: 0 }] });
      }
      out.push(...this.nameVideos(list, block.name, block.time, this.cfg.forward?.timeZone));
    }
    return out;
  }

  /**
   * 被回复对象的显示名：GraphQL 只给 handle（`in_reply_to_screen_name`），
   * 自己回自己时直接写「自己」，回复的是另一个已配置账号则用那个账号的昵称。
   */
  replyToLabel(acfg, handleLike) {
    const raw = String(handleLike || '').trim();
    const h = raw.replace(/^@/, '').toLowerCase();
    if (!h) return '';
    const self = String(acfg?.x?.handle || '')
      .replace(/^@/, '')
      .toLowerCase();
    if (self && h === self) return '自己';
    // 别的账号保持 handle 原样；有回复上下文时展示层会用原推作者昵称
    return raw;
  }

  async collectTweets(account) {
    const acc = account || this.accounts()[0];
    const acfg = this.accountCfg(acc);
    const meta = this.metaFor(acc);
    const raw = await this.fetchRaw(acfg, meta);
    const maxAgeMs = (acfg.x.maxAgeHours ?? 0) * 3600_000;
    const now = Date.now();

    const tweets = [];
    for (const item of raw) {
      const tweet = toTweet(item, acfg.x);
      if (!tweet.id && !tweet.link) continue;
      if (tweet.isRetweet && !acfg.x.includeRetweets) continue;
      if (tweet.isReply && !acfg.x.includeReplies) continue;
      if (maxAgeMs > 0 && tweet.published) {
        const age = now - tweet.published.getTime();
        if (age > maxAgeMs) continue;
      }
      tweets.push(tweet);
    }

    const unique = new Map();
    for (const tweet of tweets) {
      const key = dedupeKey(tweet);
      if (!unique.has(key)) unique.set(key, { tweet, key });
    }

    return [...unique.values()].sort((a, b) => {
      const ta = a.tweet.published?.getTime() ?? 0;
      const tb = b.tweet.published?.getTime() ?? 0;
      return ta - tb;
    });
  }

  /** 订阅了该账号、且推送开启的群。 */
  groupsFor(account) {
    const key = account.key || account.handle || 'default';
    return this.store
      .listGroups()
      .filter((g) => g.enabled !== false)
      .filter((g) => !Array.isArray(g.accounts) || g.accounts.includes(key));
  }

  /**
   * 按会话级开关筛出「这条推文该发给哪些会话」。
   * 抽出来是为了能在「下载素材 / 调大模型翻译」之前就筛掉——
   * 所有会话都关了这个类型时，这条推文根本不需要做任何准备工作。
   */
  filterByItemFlags(groups, accountLabel, tweet) {
    return groups.filter((g) => {
      const flags = this.store?.getItemFlags?.(g.openid, accountLabel) || {
        replies: true,
        retweets: true,
      };
      if (tweet.isReply && !flags.replies) return false;
      if (tweet.isRetweet && !flags.retweets) return false;
      return true;
    });
  }

  seenKey(account, key) {
    return `${account.key || account.handle || 'default'}|${key}`;
  }

  async tick(options = {}) {
    const summary = {
      accounts: 0,
      fetched: 0,
      seeded: 0,
      sent: 0,
      failed: 0,
      remaining: 0,
      lastError: null,
    };
    const staggerMs = Math.max(0, (this.cfg.forward.accountStaggerSec ?? 3) * 1000);
    let firstAccount = true;
    const accounts = this.accounts();
    const fetchFailed = [];
    const okLogNames = [];
    let sawCookieErr = false;
    const silent = Boolean(options.seed || options.dryRun);
    const threshold = this.alerter?.config?.fetchFailThreshold ?? 3;
    this.accountFailures ||= new Map();
    this.isolatedAccountFailures ||= new Map();
    for (const account of accounts) {
      const label = account.key || account.handle || 'default';
      // 内部（已读记录 / 开关 / 失败计数）一律用 key，日志统一显示 handle，
      // 日志里两种写法混着出现（[flc] 和 [TeamFalconsCS2]）排查时分不清是哪个账号
      const logName = account.handle || label;
      try {
        if (!firstAccount && staggerMs) {
          await sleep(Math.floor(Math.random() * staggerMs));
        }
        firstAccount = false;
        const r = await this.tickAccount(account, options);
        const prevFailTimes = this.accountFailures.get(label) || 0;
        this.accountFailures.delete(label);
        this.isolatedAccountFailures.delete(label);
        okLogNames.push(logName);
        if (!silent && prevFailTimes > 0) {
          await this.alerter?.resolve(`x_fetch_account:${label}`, {
            title: `账号 [${logName}] 拉取已恢复`,
            detail: `此前连续失败 ${prevFailTimes} 轮`,
          });
        }
        summary.accounts += 1;
        summary.fetched += r.fetched;
        summary.seeded += r.seeded;
        summary.sent += r.sent;
        summary.failed += r.failed || 0;
        summary.remaining += r.remaining || 0;
        if (r.lastError) summary.lastError = r.lastError;
      } catch (err) {
        summary.failed += 1;
        summary.lastError = err.message;
        const times = (this.accountFailures.get(label) || 0) + 1;
        this.accountFailures.set(label, times);
        fetchFailed.push({ label, logName, times, err });
        // 单次失败多半是代理抖动（已自动重试过），连续失败才算真出问题
        if (times === 1) {
          this.logger.warn(
            `[${logName}] 本轮拉取失败（${err.message}），下一轮将自动重试；连续失败 ${threshold} 轮以上再排查网络或 Cookie`,
          );
        } else {
          this.logger.error(`[${logName}] 连续 ${times} 轮拉取失败：${err.message}`);
        }
        if (!silent && isAuthCookieError(err)) {
          sawCookieErr = true;
          await this.alerter?.notify('x_cookie_invalid', {
            title: 'X Cookie 可能已失效',
            lines: [
              `账号：${logName}`,
              `原因：${err.message}`,
              '建议：请从浏览器重新复制 auth_token 与 ct0，更新配置中的 net.xCookie',
            ],
          });
        }
      }
    }

    if (!silent) {
      // 仅在本轮无任何账号触发鉴权/Cookie 失败且至少有一个账号成功拉取时才宣告 Cookie 恢复，
      // 避免部分账号 403、另一账号成功时每轮反复触发「告警 → 恢复」绕过冷却。
      if (!sawCookieErr && okLogNames.length > 0) {
        const detail =
          okLogNames.length === 1
            ? `[${okLogNames[0]}] 已恢复正常拉取`
            : `${okLogNames.length} 个账号已恢复正常拉取`;
        await this.alerter?.resolve('x_cookie_invalid', {
          title: 'X Cookie 拉取已恢复',
          detail,
        });
      }
      if (accounts.length > 0 && fetchFailed.length === accounts.length) {
        const nonCookieFailed = fetchFailed.filter((item) => !isAuthCookieError(item.err));
        if (!sawCookieErr) {
          this.allFetchFailRounds += 1;
          if (this.allFetchFailRounds >= threshold) {
            // 进入全站拉取故障态：清零单账号独立计数，避免恢复边缘某账号尾随失败 1 次立刻误触发单账号告警
            this.globalFetchOutageActive = true;
            this.isolatedAccountFailures.clear();
            const res = await this.alerter?.notify('x_fetch_all_failed', {
              title: '全部账号拉取连续失败',
              lines: [
                `范围：全部 ${accounts.length} 个账号`,
                `连续失败：${this.allFetchFailRounds} 轮`,
                `原因：${fetchFailed[0].err.message}`,
                '建议：请检查本地代理连通性、网络状态或 X Cookie',
              ],
            });
            // 全站故障告警真正送达后，静默清理此前已挂起的单账号故障态：
            // 避免全部恢复时重复发两条恢复通知，也避免后续退回单账号故障时被旧单账号冷却吞掉告警
            if (res?.sent > 0) {
              for (const item of fetchFailed) {
                await this.alerter?.clear(`x_fetch_account:${item.label}`);
              }
            }
          } else {
            for (const item of fetchFailed) {
              const iso = (this.isolatedAccountFailures.get(item.label) || 0) + 1;
              this.isolatedAccountFailures.set(item.label, iso);
            }
          }
        } else if (nonCookieFailed.length === 0) {
          // 全部账号均为鉴权/Cookie 失败（已由 x_cookie_invalid 接管告警），清理旧网络全站故障态避免恢复时重复通知
          this.allFetchFailRounds = 0;
          this.isolatedAccountFailures.clear();
          if (this.globalFetchOutageActive) {
            this.globalFetchOutageActive = false;
            await this.alerter?.clear('x_fetch_all_failed');
          }
        } else if (this.globalFetchOutageActive) {
          // 仍处于全站故障且本轮全部账号失败（混杂 Cookie 与网络错误），清空部分恢复观察计数
          this.isolatedAccountFailures.clear();
        } else {
          // 混杂个别账号 401/403 与其余账号网络失败时，保留非 Cookie 失败账号的独立连续失败计数
          for (const item of nonCookieFailed) {
            const iso = (this.isolatedAccountFailures.get(item.label) || 0) + 1;
            this.isolatedAccountFailures.set(item.label, iso);
          }
        }
      } else if (accounts.length > 0 && fetchFailed.length === 0) {
        // 只有全部账号均成功拉取时，才宣告「全部账号拉取已恢复」
        this.isolatedAccountFailures.clear();
        if (this.allFetchFailRounds > 0 || this.globalFetchOutageActive) {
          const prevAll = this.allFetchFailRounds;
          this.allFetchFailRounds = 0;
          this.globalFetchOutageActive = false;
          await this.alerter?.resolve('x_fetch_all_failed', {
            title: '全部账号拉取已恢复',
            detail: `此前连续失败 ${prevAll} 轮`,
          });
        }
      } else if (accounts.length > 0) {
        // 部分账号成功、部分账号失败
        const nonCookieFailed = fetchFailed.filter((item) => !isAuthCookieError(item.err));
        if (this.globalFetchOutageActive) {
          if (nonCookieFailed.length === 0) {
            // 其余账号均已恢复，仅剩的失败账号全部属于鉴权/Cookie 错误（已触发 x_cookie_invalid），
            // 静默结束全站网络故障观察期，避免永久卡在观察态或后续重复发两条恢复通知
            this.globalFetchOutageActive = false;
            this.allFetchFailRounds = 0;
            this.isolatedAccountFailures.clear();
            await this.alerter?.clear('x_fetch_all_failed');
          } else {
            // 处于全站故障后的部分恢复观察期：不误发「全部已恢复」，改为从头累计仍失败账号的独立失败轮次；
            // 若下轮全部恢复则补发「全部已恢复」；若个别账号持续独立失败达阈值则切换为单账号告警。
            const escalated = [];
            for (const item of nonCookieFailed) {
              const iso = (this.isolatedAccountFailures.get(item.label) || 0) + 1;
              this.isolatedAccountFailures.set(item.label, iso);
              if (iso >= threshold) escalated.push({ ...item, iso });
            }
            if (escalated.length > 0) {
              this.globalFetchOutageActive = false;
              this.allFetchFailRounds = 0;
              await this.alerter?.clear('x_fetch_all_failed');
              const okScope = fetchFailed.length === 1 ? '其余' : '已有';
              for (const item of escalated) {
                await this.alerter?.notify(`x_fetch_account:${item.label}`, {
                  title: `账号 [${item.logName}] 连续拉取失败`,
                  lines: [
                    `连续失败：${item.times} 轮（${okScope} ${okLogNames.length}/${accounts.length} 个账号已正常，本账号仍连续失败 ${item.iso} 轮）`,
                    `原因：${item.err.message}`,
                    '建议：请检查该账号状态、网络代理或 X Cookie',
                  ],
                });
              }
            } else {
              const failingNames = fetchFailed.map((f) => f.logName).join('、');
              this.logger.info(
                `拉取已部分恢复（${okLogNames.length}/${accounts.length} 个账号正常），仍有 ${fetchFailed.length} 个账号失败（${failingNames}），暂不发送全部恢复通知`,
              );
            }
          }
        } else {
          this.allFetchFailRounds = 0;
          for (const item of nonCookieFailed) {
            const iso = (this.isolatedAccountFailures.get(item.label) || 0) + 1;
            this.isolatedAccountFailures.set(item.label, iso);
            if (iso >= threshold) {
              await this.alerter?.notify(`x_fetch_account:${item.label}`, {
                title: `账号 [${item.logName}] 连续拉取失败`,
                lines: [
                  `连续失败：${item.times} 轮`,
                  `原因：${item.err.message}`,
                  '建议：请检查该账号状态、网络代理或 X Cookie',
                ],
              });
            }
          }
        }
      }
    }
    this.store.recordRound(summary);
    await this.store.save();
    return summary;
  }

  async tickAccount(account, { seed = false, dryRun = false } = {}) {
    const acfg = this.accountCfg(account);
    const label = account.key || account.handle || 'default';
    // 日志统一显示 handle；已读记录、开关、统计这些内部逻辑仍用 key
    const logName = account.handle || label;
    const collected = await this.collectTweets(account);
    const fresh = collected.filter(({ key }) => !this.store.hasSeen(this.seenKey(account, key)));

    if (seed) {
      for (const { key } of fresh) this.store.markSeen(this.seenKey(account, key));
      await this.store.save();
      this.logger.info(`[${logName}] 已把现有 ${fresh.length} 条推文标记为已读`);
      return { fetched: collected.length, seeded: fresh.length, sent: 0 };
    }

    if (fresh.length === 0) {
      this.store.recordAccount(label, {});
      this.logger.debug(`[${logName}] 本轮无新推文（源内 ${collected.length} 条，均已读）`);
      return { fetched: collected.length, seeded: 0, sent: 0 };
    }

    const groups = this.groupsFor(account);
    if (groups.length === 0) {
      this.store.recordAccount(label, {});
      this.logger.debug(`[${logName}] 没有订阅该账号的群`);
      return { fetched: collected.length, seeded: 0, sent: 0, groups: 0 };
    }
    // 陈旧推文过滤：停机一晚上再启动时，别把十几小时前的推当"新推"补发
    const maxPushAgeHours = acfg.forward.maxPushAgeHours ?? 6;
    const maxPushAgeMs = maxPushAgeHours * 3600_000;
    const nowMs = Date.now();
    const stale = [];
    const usable = [];
    const undated = [];
    for (const item of fresh) {
      const t = item.tweet.published?.getTime();
      // 拿不到发布时间就当陈旧处理：宁可漏推一条，也别把几个月前的推当新推补发
      if (!t) undated.push(item);
      else if (maxPushAgeMs > 0 && nowMs - t > maxPushAgeMs) stale.push(item);
      else usable.push(item);
    }
    if (undated.length) {
      for (const { key } of undated) this.store.markSeen(this.seenKey(account, key));
      await this.store.save();
      this.logger.warn(
        `[${logName}] 跳过 ${undated.length} 条没有发布时间的推文（避免把老推当新推）`,
      );
    }
    if (stale.length) {
      for (const { key } of stale) this.store.markSeen(this.seenKey(account, key));
      await this.store.save();
      this.logger.info(
        `[${logName}] 跳过 ${stale.length} 条超过 ${maxPushAgeHours} 小时的陈旧推文（不再补发）`,
      );
    }
    if (usable.length === 0) {
      this.store.recordAccount(label, {});
      return { fetched: collected.length, seeded: 0, sent: 0, stale: stale.length };
    }

    const maxPerRun = acfg.forward.maxPerRun ?? 5;
    const batch = usable.slice(0, maxPerRun);
    let sent = 0;
    let failed = 0;
    let lastError = null;

    for (const { tweet, key } of batch) {
      // 先按会话级开关（/回复、/转贴）筛一遍目标会话，再取详情。
      // 这一步必须放在「取详情 / 下载图片 / 准备头像 / 调大模型翻译」之前：
      // 以前是先做完所有准备工作、再在循环里逐条 `continue` 跳过，
      // 结果「所有群都关了某类转发」时每条推文照样白跑一次 fxtwitter 请求、LLM 翻译和素材上传。
      let targets = this.filterByItemFlags(groups, label, tweet);
      if (!targets.length) {
        this.store.markSeen(this.seenKey(account, key));
        await this.store.save();
        this.logger.debug(
          `[${logName}] ${key} 被所有会话的「回复/转贴」开关挡下，跳过且不再消耗翻译额度`,
        );
        continue;
      }

      const statusId = (tweet.link || '').match(/status\/(\d+)/)?.[1] || tweet.id;
      const detail = await this.tweetDetail(statusId);
      const { displayTweet, repost } = resolveRepost(tweet, detail, acfg);
      const text = formatTweet(displayTweet, acfg);

      if (dryRun) {
        this.logger.info(`[dry-run][${logName}] 将推送 ${key}\n${text}\n`);
        this.pushRecent(displayTweet);
        sent += 1;
        continue;
      }

      let anySuccess = false;
      let header = null;

      // 需要的话先问一次大模型：推广内容就不推（只推给没开过滤的会话）
      const promoAmongTargets = targets.filter((g) =>
        this.store?.wantsPromoFilter?.(g.openid),
      );
      if (promoAmongTargets.length) {
        const verdict = await this.checkPromo(acfg, this.promoSourceText(displayTweet, tweet));
        if (verdict.promo) {
          targets = targets.filter((g) => !this.store?.wantsPromoFilter?.(g.openid));
          this.logger.info(
            `[${logName}] ${key} 判定为推广内容，跳过 ${promoAmongTargets.length} 个开了「推广 关」的会话`,
          );
          if (!targets.length) {
            this.store.markSeen(this.seenKey(account, key));
            await this.store.save();
            continue;
          }
        }
      }

      const extras = await this.fetchTweetExtras(acfg, detail?.id || statusId);
      const { photos, cardSource } = this.buildPhotos(detail, tweet, extras, acfg);
      const videos = this.nameVideos(
        this.videosWithCard(detail, extras),
        detail?.author || displayTweet?.author || acfg.x.displayName,
        detail?.createdAt ? new Date(detail.createdAt) : displayTweet?.published || tweet.published,
        acfg.forward.timeZone,
      );

      if (acfg.forward.style === 'markdown') {
        try {
          // 蓝 V 只在「卡片上显示的那个人」真的认证时才画：
          // 转推看原推作者，普通推文看本账号（GraphQL 的 is_blue_verified 优先）
          const badgeAllowed = acfg.forward.verifiedBadge !== false;
          const shownVerified = repost
            ? (extras.verified ?? Boolean(detail?.authorVerified))
            : Boolean(displayTweet?.verified) || (extras.verified ?? Boolean(detail?.authorVerified));
          header = await this.qq.prepareHeader({
            avatarUrls: repost
              ? [detail?.authorAvatar]
              : [acfg.x.avatarUrl, detail?.authorAvatar, this.metaFor(account).avatar],
            badgePath: badgeAllowed && shownVerified ? acfg.forward.verifiedBadgePath || null : null,
          });
        } catch (err) {
          this.logger.warn(`[${logName}] 准备头像/徽章失败：${err.message}`);
        }
      }

      let quoteBlock = null;
      let quotePhotos = [];
      if (detail?.quote && acfg.forward.quote !== false) {
        try {
          const quoteExtras = await this.fetchTweetExtras(acfg, detail.quote.id);
          quotePhotos = this.quotePhotosFor(detail.quote, quoteExtras, acfg);
          quoteBlock = await this.qq.prepareQuote(
            {
              ...detail.quote,
              photoTags: quoteExtras.photoTags,
              card: quoteExtras.card,
              article: quoteExtras.article,
              verified: quoteExtras.verified ?? detail.quote.verified,
            },
            {
              photos: await this.wantInlineImages(acfg).catch(() => false),
            },
          );
        } catch (err) {
          this.logger.warn(`[${logName}] 准备引用推文失败：${err.message}`);
        }
      }

      let translatedText = '';
      let translatedQuoteText = '';
      let translatedReplyText = '';
      let translateBy = '';
      if (targets.some((g) => g.translate === true)) {
        const main = await this.translateBody(
          acfg,
          detail?.text || displayTweet?.text || tweet?.text,
          detail?.id || statusId,
        );
        translatedText = main.text;
        translateBy = main.by;
        if (detail?.quote?.id) {
          const q = await this.translateBody(acfg, detail.quote.text, detail.quote.id);
          translatedQuoteText = q.text;
          if (!translateBy) translateBy = q.by;
        }
        // 被回复的那条原推也要翻译（回复对象可能是任何账号，甚至没订阅的）
        if (displayTweet?.replyToStatusId) {
          // fxtwitter 只给「回复给谁」，原推正文要单独取一次（有缓存）
          const parentDetail = await this.tweetDetail(displayTweet.replyToStatusId);
          const r = await this.translateBody(
            acfg,
            parentDetail?.text || '',
            displayTweet.replyToStatusId,
          );
          translatedReplyText = r.text;
          if (!translateBy) translateBy = r.by;
        }
        if (!translatedText) translateBy = '';
      }

      // 与群无关的上下文只在循环外准备一次，避免多群推送时重复查原推/上传头像
      const replyContext = displayTweet?.isReply
        ? await this.buildReplyContext(displayTweet, acfg)
        : null;
      const mainPhotoTags = await this.mainPhotoTags(acfg, displayTweet, tweet, detail);
      // 引用推文 / 被回复原推里的视频：顺序与 formatTweetMarkdown 的 [replyContext, quote] 保持一致，
      // 避免触发 maxVideos 截断时卡片提示和实际发送的视频对不上
      const replyBlockVideos = this.videosOfBlocks(replyContext);
      const quoteBlockVideos = this.videosOfBlocks(quoteBlock);
      const quoteVideos = [...replyBlockVideos, ...quoteBlockVideos];
      const quoteVideoGroups = [replyBlockVideos, quoteBlockVideos];
      const videoDedupeHours = Math.max(0, Number(acfg.forward.videoDedupeHours ?? 6) || 0);
      const videoDedupeMs = videoDedupeHours * 3600_000;

      for (const group of targets) {
        try {
          const groupText =
            group.translate && translatedText
              ? formatTweet({ ...displayTweet, text: translatedText }, acfg)
              : text;
          const result = await this.qq.deliver(
            group.openid,
            groupText,
            displayTweet.images || [],
            {
              sendImages: acfg.forward.sendImages !== false,
              style: acfg.forward.style || 'text',
              markdownImage: await this.wantInlineImages(acfg).catch(() => false),
              imageMode: this.effectiveImageMode(acfg),
              quotePhotos,
              quoteVideos,
              quoteVideoGroups,
              header,
              photos,
              videos,
              quote: quoteBlock,
              repost,
              name: repost ? detail?.author : undefined,
              maxImages: acfg.forward.maxImages ?? 6,
              maxVideoMB: acfg.forward.maxVideoMB ?? 30,
              maxVideos: acfg.forward.maxVideos ?? 2,
              videoDedupeHours,
              isVideoSentRecently: (video) =>
                videoDedupeMs > 0 &&
                Boolean(this.store?.hasSentVideoRecently?.(group.openid, videoDedupeKey(video), videoDedupeMs)),
              onVideoSent: (video) => {
                const vk = videoDedupeKey(video);
                if (vk) this.store?.markVideoSent?.(group.openid, vk);
              },
              markdownBuilder: (ctx) =>
                formatTweetMarkdown(displayTweet, acfg, {
                  ...(ctx || {}),
                  replyContext,
                  replyTo: this.replyToLabel(acfg, detail?.replyTo || displayTweet?.replyTo),
                  translatedText: group.translate ? translatedText : '',
                  translatedQuoteText: group.translate ? translatedQuoteText : '',
                  translatedReplyText: group.translate ? translatedReplyText : '',
                  translateBy: group.translate ? translateBy : '',
                  photoTags: mainPhotoTags,
                  cardSource,
                  hashtags: extras.hashtags,
                  isEdited: repost
                    ? Boolean(extras.isEdited)
                    : Boolean(displayTweet?.isEdited || extras.isEdited),
                }),
              arkBuilder: (imageUrl) => buildArkCard(tweet, acfg, imageUrl),
            },
          );
          if (result.text) {
            anySuccess = true;
            sent += 1;
            const mediaNotes = [];
            if (result.images) mediaNotes.push(`+${result.images} 图`);
            if (result.videos) mediaNotes.push(`+${result.videos} 视频`);
            if (result.videosDeduplicated) mediaNotes.push(`跳过 ${result.videosDeduplicated} 重复视频`);
            const suffix = mediaNotes.length ? `（${mediaNotes.join('，')}）` : '';
            this.logger.info(`[${logName}] 已推送 ${key} → ${targetLabel(group.openid)}${suffix}`);
            await this.alerter?.resolve(`push_failed:${group.openid}`, {
              title: '推文转发已恢复',
              detail: `${targetLabel(group.openid)} 已成功送达 [${logName}] ${key}`,
            });
            await this.alerter?.resolve(`push_permission:${group.openid}`, {
              title: '主动推送权限已恢复',
              detail: `${targetLabel(group.openid)} 已成功送达 [${logName}] ${key}`,
            });
          } else {
            failed += 1;
            const errSummary = result.errors.join('；') || '消息未送达';
            lastError = errSummary;
            this.logger.error(`[${logName}] 推送 ${key} → ${targetLabel(group.openid)} 失败：${errSummary}`);
            await this.alerter?.notify(`push_failed:${group.openid}`, {
              title: '推文转发失败',
              lines: [
                `账号：${account.displayName || logName}（@${logName}）`,
                `目标：${targetLabel(group.openid)}`,
                `推文：${key}`,
                `原因：${errSummary}`,
              ],
            });
          }
          for (const err of result.errors) {
            if (result.text) this.logger.warn(`${targetLabel(group.openid)} 部分失败：${err}`);
            if (isMediaQuotaError(err)) {
              await this.alerter?.notify('media_quota_full', {
                title: 'QQ 素材库配额已满（40035007）',
                lines: [
                  `目标：${targetLabel(group.openid)}`,
                  `原因：${err}`,
                  '建议：运行 node src/main.js media --clean 回收旧素材',
                ],
              });
            }
          }
        } catch (err) {
          failed += 1;
          lastError = err.message;
          if (Number(err?.code) === 40034105) {
            this.warnPermissionOnce();
            await this.alerter?.notify(`push_permission:${group.openid}`, {
              title: '缺少主动推送权限（40034105）',
              lines: [
                `目标：${targetLabel(group.openid)}`,
                `账号：${account.displayName || logName}（@${logName}）`,
                '建议：请群主在手机 QQ → 群设置 → 群机器人 → 该机器人 → 设置权限中开启「主动推送消息」',
              ],
            });
          } else {
            this.logger.error(`[${logName}] 推送 ${key} → ${targetLabel(group.openid)} 失败：${err.message}`);
            await this.alerter?.notify(`push_failed:${group.openid}`, {
              title: '推文转发失败',
              lines: [
                `账号：${account.displayName || logName}（@${logName}）`,
                `目标：${targetLabel(group.openid)}`,
                `推文：${key}`,
                `原因：${err.message}`,
              ],
            });
            if (isMediaQuotaError(err)) {
              await this.alerter?.notify('media_quota_full', {
                title: 'QQ 素材库配额已满（40035007）',
                lines: [
                  `目标：${targetLabel(group.openid)}`,
                  `原因：${err.message}`,
                  '建议：运行 node src/main.js media --clean 回收旧素材',
                ],
              });
            }
          }
        }
      }

      if (anySuccess) {
        this.store.markSeen(this.seenKey(account, key));
        // 转推的「转帖 id」和「原推 id」是两个 id，同一内容只该推一次：
        // 两个 id 都记为已读，避免换源后重复推送
        const originalId = detail?.id ? `x:${detail.id}` : null;
        if (originalId && originalId !== key) this.store.markSeen(this.seenKey(account, originalId));
        this.pushRecent(displayTweet);
        // 每条推送成功后立刻落盘，避免本轮中途异常/重启导致已发推文重复推送
        await this.store.save();
      }
    }

    this.store.recordAccount(label, { sent, failed, error: lastError });
    await this.store.save();
    if (usable.length > batch.length) {
      this.logger.info(`[${logName}] 还有 ${usable.length - batch.length} 条新推文留到下一轮`);
    }
    return {
      fetched: collected.length,
      seeded: 0,
      sent,
      failed,
      lastError,
      remaining: Math.max(0, usable.length - batch.length),
      stale: stale.length,
    };
  }

  /** 主动消息无权限时，每小时只提醒一次，且不标记已读（权限开通后自动补推）。 */
  warnPermissionOnce() {
    const now = Date.now();
    if (!this.permissionWarnedAt || now - this.permissionWarnedAt > 3600_000) {
      this.permissionWarnedAt = now;
      this.logger.warn(
        '主动消息无权限（40034105）：请群主在手机 QQ → 群设置 → 群机器人 → 该机器人 → 设置权限中开启「主动推送消息」（当前不标记已读，开通后自动补推）',
      );
    }
  }

  /** 预热最近推文（给「最新」指令用）。 */
  async primeRecent(limit = 10) {
    for (const account of this.accounts()) {
      try {
        const collected = await this.collectTweets(account);
        for (const { tweet } of collected.slice(-limit)) this.pushRecent(tweet);
      } catch {
        /* 单个账号失败不影响其他账号 */
      }
    }
    return this.recent.length;
  }

  /**
   * 订阅某个账号时：先把该账号最新一条推文推到群里，再把其余推文标记为已读。
   * 新订阅的群能立刻看到效果，又不会被历史推文刷屏。
   */
  async subscribeGreet(account, groupOpenid) {
    const collected = await this.collectTweets(account);
    const latest = collected[collected.length - 1];
    let delivered = false;

    if (latest) {
      try {
        const result = await this.sendTweetToGroup(account, latest.tweet, groupOpenid);
        delivered = Boolean(result?.text);
      } catch (err) {
        this.logger.warn(`[${account.handle || account.key}] 最新推文推送失败：${err.message}`);
      }
    }

    // 已读标记是「账号 × 推文」级别、所有会话共享的。
    // 如果还有别的会话也订阅了这个账号，它们可能正有「留到下一轮」的存量没推完，
    // 整批标记已读会让那些推文永远发不出去。所以只有「这是唯一订阅方」时才批量标记；
    // 有别的会话时只把已经超出补发时限的标记掉（它们本来也会被 tick 跳过）。
    const otherSubscribers = this.groupsFor(account).filter((g) => g.openid !== groupOpenid);
    const maxPushAgeMs = (this.accountCfg(account).forward.maxPushAgeHours ?? 6) * 3600_000;
    const now = Date.now();
    let marked = 0;
    for (const { tweet, key } of collected) {
      const t = tweet.published?.getTime();
      const stale = maxPushAgeMs > 0 && t && now - t > maxPushAgeMs;
      if (otherSubscribers.length && !stale) continue;
      if (this.store.markSeen(this.seenKey(account, key))) marked += 1;
    }
    await this.store.save();
    if (otherSubscribers.length) {
      this.logger.debug(
        `[${account.handle || account.key}] 还有 ${otherSubscribers.length} 个会话订阅该账号，订阅时只标记了 ${marked} 条超时推文，避免吞掉其它会话的存量`,
      );
    }
    if (latest) this.pushRecent(latest.tweet);
    return { delivered, total: collected.length, tweet: latest?.tweet || null, marked };
  }

  /** 把单条推文按当前卡片样式发给指定群（订阅欢迎、手动补推用）。 */
  async sendTweetToGroup(account, tweet, groupOpenid, options = {}) {
    const acfg = this.accountCfg(account);
    const statusId = (tweet.link || '').match(/status\/(\d+)/)?.[1] || tweet.id;
    const detail = await this.tweetDetail(statusId);
    const { displayTweet, repost } = resolveRepost(tweet, detail, acfg);
    const text = formatTweet(displayTweet, acfg);

    const extras = await this.fetchTweetExtras(acfg, detail?.id || statusId);
    const { photos, cardSource } = this.buildPhotos(detail, tweet, extras, acfg);

    let header = null;
    if (acfg.forward.style === 'markdown') {
      try {
        // 同 tickAccount：只有卡片上显示的那个人真认证才画蓝 V（GraphQL 的 is_blue_verified 优先）
        const badgeAllowed = acfg.forward.verifiedBadge !== false;
        const shownVerified = repost
          ? (extras.verified ?? Boolean(detail?.authorVerified))
          : Boolean(displayTweet?.verified) || (extras.verified ?? Boolean(detail?.authorVerified));
        header = await this.qq.prepareHeader({
          avatarUrls: repost
            ? [detail?.authorAvatar]
            : [acfg.x.avatarUrl, detail?.authorAvatar, this.metaFor(account).avatar],
          badgePath: badgeAllowed && shownVerified ? acfg.forward.verifiedBadgePath || null : null,
        });
      } catch (err) {
        this.logger.warn(`[${account.handle || account.key}] 准备头像/徽章失败：${err.message}`);
      }
    }

    let quoteBlock = null;
    let quotePhotos = [];
    if (detail?.quote && acfg.forward.quote !== false) {
      try {
        const quoteExtras = await this.fetchTweetExtras(acfg, detail.quote.id);
        quotePhotos = this.quotePhotosFor(detail.quote, quoteExtras, acfg);
        quoteBlock = await this.qq.prepareQuote(
          {
            ...detail.quote,
            photoTags: quoteExtras.photoTags,
            card: quoteExtras.card,
            article: quoteExtras.article,
            verified: quoteExtras.verified ?? detail.quote.verified,
          },
          {
            photos: await this.wantInlineImages(acfg).catch(() => false),
          },
        );
      } catch {
        /* 引用块失败不影响主卡片 */
      }
    }

    const replyContext = displayTweet?.isReply
      ? await this.buildReplyContext(displayTweet, acfg)
      : null;
    const mainPhotoTags = await this.mainPhotoTags(acfg, displayTweet, tweet, detail);
    // 顺序与 formatTweetMarkdown 的 [replyContext, quote] 保持一致
    const replyBlockVideos = this.videosOfBlocks(replyContext);
    const quoteBlockVideos = this.videosOfBlocks(quoteBlock);
    const quoteVideos = [...replyBlockVideos, ...quoteBlockVideos];
    const quoteVideoGroups = [replyBlockVideos, quoteBlockVideos];
    const videoDedupeHours = Math.max(0, Number(acfg.forward.videoDedupeHours ?? 6) || 0);
    const videoDedupeMs = videoDedupeHours * 3600_000;
    let recordedVideo = false;
    const wantTranslate = this.store?.isTranslateOn?.(groupOpenid) === true;
    let translatedText = '';
    let translatedQuoteText = '';
    let translatedReplyText = '';
    let translateBy = '';
    if (wantTranslate) {
      const main = await this.translateBody(
        acfg,
        detail?.text || displayTweet?.text || tweet?.text,
        detail?.id || statusId,
      );
      translatedText = main.text;
      translateBy = main.by;
      if (detail?.quote?.id) {
        const q = await this.translateBody(acfg, detail.quote.text, detail.quote.id);
        translatedQuoteText = q.text;
        if (!translateBy) translateBy = q.by;
      }
      if (displayTweet?.replyToStatusId) {
        const parentDetail = await this.tweetDetail(displayTweet.replyToStatusId);
        const r = await this.translateBody(
          acfg,
          parentDetail?.text || '',
          displayTweet.replyToStatusId,
        );
        translatedReplyText = r.text;
        if (!translateBy) translateBy = r.by;
      }
      if (!translatedText) translateBy = '';
    }

    const fallbackText =
      wantTranslate && translatedText
        ? formatTweet({ ...displayTweet, text: translatedText }, acfg)
        : text;
    const result = await this.qq.deliver(groupOpenid, fallbackText, displayTweet.images || [], {
      replyTo: options.replyTo || null,
      sendImages: acfg.forward.sendImages !== false,
      style: acfg.forward.style || 'text',
      markdownImage: await this.wantInlineImages(acfg).catch(() => false),
      imageMode: this.effectiveImageMode(acfg),
      quotePhotos,
      quoteVideos,
      quoteVideoGroups,
      header,
      photos,
      videos: this.nameVideos(
        this.videosWithCard(detail, extras),
        detail?.author || displayTweet?.author || acfg.x.displayName,
        detail?.createdAt ? new Date(detail.createdAt) : displayTweet?.published || tweet.published,
        acfg.forward.timeZone,
      ),
      quote: quoteBlock,
      repost,
      name: repost ? detail?.author : undefined,
      maxImages: acfg.forward.maxImages ?? 6,
      maxVideoMB: acfg.forward.maxVideoMB ?? 30,
      maxVideos: acfg.forward.maxVideos ?? 2,
      videoDedupeHours,
      isVideoSentRecently: (video) =>
        videoDedupeMs > 0 &&
        Boolean(this.store?.hasSentVideoRecently?.(groupOpenid, videoDedupeKey(video), videoDedupeMs)),
      onVideoSent: (video) => {
        const vk = videoDedupeKey(video);
        if (vk && this.store?.markVideoSent?.(groupOpenid, vk)) recordedVideo = true;
      },
      markdownBuilder: (ctx) =>
        formatTweetMarkdown(displayTweet, acfg, {
          ...(ctx || {}),
          replyContext,
          replyTo: this.replyToLabel(acfg, detail?.replyTo || displayTweet?.replyTo),
          translatedText,
          translatedQuoteText,
          translatedReplyText,
          translateBy,
          photoTags: mainPhotoTags,
          cardSource,
          hashtags: extras.hashtags,
          isEdited: repost
            ? Boolean(extras.isEdited)
            : Boolean(displayTweet?.isEdited || extras.isEdited),
        }),
      arkBuilder: (imageUrl) => buildArkCard(tweet, acfg, imageUrl),
    });
    if (recordedVideo) await this.store?.save?.();
    return result;
  }

  /**
   * 送去做推广判定的正文：只看这条推文自己的正文。
   * 引用推文的内容、被回复的那条原推都不参与判定（用户明确要求）。
   */
  promoSourceText(displayTweet, tweet) {
    return String(displayTweet?.text || tweet?.text || '').trim();
  }

  /**
   * 判断一条推文是不是推广内容（复用翻译的 Agent CLI / 大模型 API 路由表）。
   * 按路由表顺序依次尝试；全部不可用、冷却中或判定失败时按「不是推广」处理，宁可多推也不误吞。
   */
  async checkPromo(acfg, text) {
    const conf = translateConfig(acfg);
    if (conf.provider === 'x') return { promo: false, skipped: true };
    const source = String(text || '').trim();
    if (!source) return { promo: false };
    if (conf.routes.length === 0) return { promo: false, skipped: true };
    const netProxy = acfg?.net?.proxy || this.cfg?.net?.proxy || '';

    let lastErr = null;
    for (let i = 0; i < conf.routes.length; i += 1) {
      const route = conf.routes[i];
      const nextRoute = conf.routes[i + 1] || null;
      const tag = routeTag(route);
      const now = Date.now();
      const until = this.routeCooldowns.get(route.key) || 0;
      if (now < until) {
        const leftSec = Math.ceil((until - now) / 1000);
        const nextDesc = nextRoute ? `切换到 [${routeTag(nextRoute)}]` : '按非推广跳过';
        this.logger.debug?.(`模型路由 [${tag}] 冷却中（剩余 ${leftSec}s），推广判定跳过并${nextDesc}`);
        continue;
      }
      if (until > 0) this.routeCooldowns.delete(route.key);
      try {
        const res =
          route.type === 'cli'
            ? await classifyPromoWithCli(source, route, {
                runCli: this.runCli,
                netProxy,
                logger: this.logger,
              })
            : await classifyPromo(source, route, {
                request: this.request,
                logger: this.logger,
              });
        this.routeCooldowns.delete(route.key);
        await this.alerter?.resolve('translate_all_failed', {
          title: '模型路由已恢复',
          detail: `推广判定命中：${tag}`,
        });
        return res;
      } catch (err) {
        lastErr = err;
        const cdMs = computeRouteCooldownMs(route, err);
        if (cdMs > 0) this.routeCooldowns.set(route.key, Date.now() + cdMs);
        else this.routeCooldowns.delete(route.key);
        const cdNote = cdMs > 0 ? `，本路由冷却 ${Math.ceil(cdMs / 1000)}s` : '';
        if (nextRoute) {
          this.logger.warn(
            `模型路由 [${tag}] 推广判定失败，切换到 [${routeTag(nextRoute)}]${cdNote}：${err.message}`,
          );
        } else {
          this.logger.warn(`模型路由 [${tag}] 推广判定失败（按非推广继续${cdNote}）：${err.message}`);
        }
      }
    }

    if (lastErr) {
      await this.alerter?.notify('translate_all_failed', {
        title: '推广判定模型路由全部不可用',
        lines: [
          `路由：${formatRouteChain(conf)}`,
          `原因：${lastErr.message}`,
          '降级：推广判定已临时跳过，按非推广放行',
        ],
      });
    }
    return lastErr ? { promo: false, error: lastErr.message } : { promo: false, skipped: true };
  }

  /** 把某个账号当前源里的推文全部标记为已读（订阅时避免刷屏）。 */
  async syncSeen(account) {
    let marked = 0;
    for (const acc of account ? [account] : this.accounts()) {
      try {
        const collected = await this.collectTweets(acc);
        for (const { key } of collected) {
          if (this.store.markSeen(this.seenKey(acc, key))) marked += 1;
        }
      } catch (err) {
        this.logger.warn(`[${acc.handle || acc.key}] 同步已读失败：${err.message}`);
      }
    }
    if (marked) await this.store.save();
    return marked;
  }

  pushRecent(tweet) {
    this.recent.unshift(tweet);
    const max = this.cfg.forward?.recentMax ?? 50;
    if (this.recent.length > max) this.recent.length = max;
  }

  async runLoop() {
    const intervalMs = (this.cfg.forward.intervalSec ?? 300) * 1000;
    // 随机抖动：避免每小时整点、固定秒数地打 X 接口（容易被风控）
    const jitterMs = Math.max(0, (this.cfg.forward.intervalJitterSec ?? 60) * 1000);
    this.logger.info(
      `开始轮询 ${this.accounts().length} 个账号，间隔 ${Math.round(intervalMs / 1000)}s` +
        (jitterMs ? `（随机抖动 0~${Math.round(jitterMs / 1000)}s）` : ''),
    );
    for (;;) {
      const startedAt = Date.now();
      try {
        const summary = await this.tick();
        await this.alerter?.resolve('poller_loop_error', {
          title: '轮询主循环已恢复',
          detail: `本轮正常完成（处理 ${summary.accounts} 个账号）`,
        });
        this.logger.debug(
          `本轮结束：账号 ${summary.accounts} 个，源内 ${summary.fetched} 条，` +
            `推送 ${summary.sent} 条，失败 ${summary.failed} 条，剩余 ${summary.remaining} 条`,
        );
      } catch (err) {
        this.logger.error(`本轮轮询失败：${err.message}`);
        await this.alerter?.notify('poller_loop_error', {
          title: '轮询主循环异常',
          lines: [`原因：${err.message}`, '说明：下一轮仍会自动重试，请留意运行日志'],
        });
      }
      const elapsed = Date.now() - startedAt;
      const jitter = jitterMs ? Math.floor(Math.random() * jitterMs) : 0;
      const waitMs = Math.max(5000, intervalMs - elapsed) + jitter;
      if (jitter) this.logger.debug(`下一轮将在 ${(waitMs / 1000).toFixed(1)}s 后开始`);
      await sleep(waitMs);
    }
  }
}
