/**
 * X（Twitter）网页版 GraphQL 客户端：用登录 cookie 直接拉用户时间线。
 *
 * 为什么这么做：第三方 RSS（rss.app）入库延迟不可控，公共 RSSHub 实例已关闭
 * Twitter 路由，付费 API 按条计费很贵。用自己账号的 cookie 直接调 X 的接口，
 * 延迟等于我们的轮询间隔，且免费。
 *
 * 代价：auth_token 会过期，queryId 会随 X 前端改版变化 —— 这里都做了自动处理。
 */
import { readFile } from 'node:fs/promises';
import { writeJsonAtomic } from './util.js';

// X 网页版长期使用的公开 bearer（前端包里就有，不是账号凭据）
const WEB_BEARER =
  'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';

const HOME_URL = 'https://x.com/home';
const BUNDLE_HOST = 'https://abs.twimg.com/responsive-web/client-web';

/** 从 cookie 字符串或单个 auth_token 里解析出需要的字段。 */
export function parseXCookie(raw) {
  const text = String(raw || '').trim();
  if (!text) return { authToken: '', ct0: '' };
  if (!text.includes('=')) return { authToken: text, ct0: '' };
  const map = {};
  for (const part of text.split(';')) {
    const [k, ...rest] = part.split('=');
    if (!k) continue;
    map[k.trim()] = rest.join('=').trim();
  }
  return { authToken: map.auth_token || '', ct0: map.ct0 || '' };
}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// X 对缺少浏览器指纹头的请求会直接回 401，这里补齐一套常见的
const BROWSER_HEADERS = {
  'user-agent': UA,
  'accept-language': 'en-US,en;q=0.9',
  'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'sec-fetch-site': 'same-origin',
};

function baseHeaders(cookie) {
  const { authToken, ct0 } = cookie;
  const headers = {
    ...BROWSER_HEADERS,
    authorization: `Bearer ${WEB_BEARER}`,
    'x-twitter-active-user': 'yes',
    'x-twitter-client-language': 'en',
    'x-twitter-auth-type': 'OAuth2Session',
    accept: '*/*',
    'content-type': 'application/json',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    referer: 'https://x.com/',
    origin: 'https://x.com',
    cookie: [`auth_token=${authToken}`, ct0 ? `ct0=${ct0}` : ''].filter(Boolean).join('; '),
  };
  if (ct0) headers['x-csrf-token'] = ct0;
  return headers;
}

/** 取 HTML 页面（首页）时要用 document 语义的头，否则 X 会返回 401。 */
function documentHeaders(cookie) {
  const { authToken, ct0 } = cookie;
  return {
    ...BROWSER_HEADERS,
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'sec-fetch-dest': 'document',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-site': 'none',
    'upgrade-insecure-requests': '1',
    cookie: [`auth_token=${authToken}`, ct0 ? `ct0=${ct0}` : ''].filter(Boolean).join('; '),
  };
}

/**
 * queryId 兜底表：X 的抓包入口（首页内联的 js 包）在 2026-11 之后不再返回，
 * 但只要 queryId 本身没轮换，接口照样能用。这里放一份「最近验证可用」的值，
 * 抓不到新包时至少不会整个停摆。
 * 最近验证：2026-11-30（与 state.json.xgraphql.json 里的缓存一致）。
 * X 轮换后：日志会提示「内置 queryId 可能已过期」，这时需要重新抓包更新这张表。
 */
export const BUILTIN_QUERY_IDS = {
  UserByScreenName: 'AMIBMjtxEEATh4z8V9GtRg',
  TweetResultByRestId: 'U8lc5aomF5krJzZ9vJ9wxg',
  UserTweets: 'Rf0Oc_XSVYjASOj-Jbz3Xg',
  UserRepliesTimeline: 'e2U1WlALwVhjkDBJnkcLnA',
};

export class XCookieClient {
  constructor(cfg, { request, logger, stateFile } = {}) {
    this.cfg = cfg;
    this.request = request;
    this.logger = logger;
    this.stateFile = stateFile;
    this.cookie = parseXCookie(cfg.net?.xCookie);
    this.queryIds = { ...(cfg.net?.xGraphqlIds || {}) };
  }

  get enabled() {
    return Boolean(this.cookie.authToken);
  }

  async loadState() {
    if (!this.stateFile) return;
    try {
      const data = JSON.parse(await readFile(this.stateFile, 'utf8'));
      if (data?.queryIds) this.queryIds = { ...data.queryIds, ...this.queryIds };
      if (data?.queryIdsAt) this.queryIdsAt = data.queryIdsAt;
    } catch {
      /* 没有缓存文件 */
    }
  }

  async saveState() {
    if (!this.stateFile) return;
    try {
      await writeJsonAtomic(this.stateFile, {
        queryIds: this.queryIds,
        queryIdsAt: this.queryIdsAt,
      });
    } catch {
      /* 写缓存失败不影响主流程 */
    }
  }

  async api(path, params) {
    const url = `https://x.com${path}?${new URLSearchParams(params)}`;
    const res = await this.request(url, {
      proxy: this.cfg.net?.proxyForX || this.cfg.net?.proxy,
      timeoutMs: 25000,
      headers: baseHeaders(this.cookie),
    });
    if (res.status === 401 || res.status === 403) {
      throw Object.assign(new Error(`X 拒绝了请求（${res.status}），cookie 可能已失效`), {
        code: res.status,
      });
    }
    if (res.status === 429) {
      throw Object.assign(new Error('X 限流（429），稍后重试'), { code: 429 });
    }
    if (res.status !== 200) {
      // 带上 code：callGraphql 靠 code/消息判断「是不是 queryId 失效」，好触发刷新重试
      throw Object.assign(
        new Error(`X 接口返回 HTTP ${res.status}: ${res.text.slice(0, 160)}`),
        { code: res.status },
      );
    }
    try {
      return JSON.parse(res.text);
    } catch (err) {
      throw new Error(`X 接口响应解析失败: ${err.message}`);
    }
  }

  /** 抓首页引用的前端 JS 包地址（浏览器指纹头不对会被 401）。 */
  async listBundles() {
    const res = await this.request(HOME_URL, {
      proxy: this.cfg.net?.proxyForX || this.cfg.net?.proxy,
      timeoutMs: 25000,
      headers: documentHeaders(this.cookie),
    });
    if (res.status !== 200) {
      throw new Error(`获取 X 首页失败 HTTP ${res.status}（cookie 失效？）`);
    }
    return [
      ...new Set(
        [...res.text.matchAll(/https:\/\/abs\.twimg\.com\/responsive-web\/client-web\/[^"']+\.js/g)].map(
          (m) => m[0],
        ),
      ),
    ];
  }

  /** 从 X 的前端 JS 包里抓当前生效的 queryId（X 改版后会自动更新）。 */
  async refreshQueryIds() {
    const res = await this.request(HOME_URL, {
      proxy: this.cfg.net?.proxyForX || this.cfg.net?.proxy,
      timeoutMs: 25000,
      headers: documentHeaders(this.cookie),
    });
    if (res.status !== 200) {
      throw new Error(`获取 X 首页失败 HTTP ${res.status}（cookie 失效？）`);
    }

    const scripts = [...res.text.matchAll(/https:\/\/abs\.twimg\.com\/responsive-web\/client-web\/[^"']+\.js/g)]
      .map((m) => m[0])
      .filter((u, i, arr) => arr.indexOf(u) === i);
    const bundles = scripts.filter((u) => /main|bundle|client-web/i.test(u)).slice(0, 24);

    const found = {};
    const candidates = {};
    const addCandidate = (op, id) => {
      if (!op || !id) return;
      const list = candidates[op] || (candidates[op] = []);
      if (!list.includes(id)) list.push(id);
      found[op] = id;
    };
    for (const url of bundles) {
      const bundle = await this.request(url, {
        proxy: this.cfg.net?.proxyForX || this.cfg.net?.proxy,
        timeoutMs: 20000,
        headers: {
          ...BROWSER_HEADERS,
          accept: '*/*',
          'sec-fetch-dest': 'script',
          'sec-fetch-mode': 'no-cors',
        },
      }).catch(() => null);
      if (!bundle || bundle.status !== 200) continue;
      for (const m of bundle.text.matchAll(
        /queryId:"([^"]+)",operationName:"([^"]+)"/g,
      )) {
        addCandidate(m[2], m[1]);
      }
      for (const m of bundle.text.matchAll(
        /operationName:"([^"]+)",queryId:"([^"]+)"/g,
      )) {
        addCandidate(m[1], m[2]);
      }
      if (
        found.UserTweets &&
        found.UserByScreenName &&
        found.UserRepliesTimeline &&
        found.TweetResultByRestId
      ) {
        break;
      }
    }

    if (!found.UserTweets && !found.UserByScreenName) {
      // 抓不到新包（X 现在对未登录态只发 x-web 壳页）：退回内置表，别整个停摆
      const filled = this.fillBuiltinQueryIds();
      if (filled && this.queryIds.UserTweets && this.queryIds.UserByScreenName) {
        if (this.logger) {
          this.logger.warn(
            'X 首页已不再内联前端 js 包，抓不到新 queryId；改用内置兜底表（若接口开始报 400，说明 X 已轮换，需要更新 BUILTIN_QUERY_IDS）',
          );
        }
        return this.queryIds;
      }
      throw new Error('没能从 X 前端包里找到 queryId，内置兜底表也没有可用值');
    }
    this.queryIds = { ...this.queryIds, ...found };
    // 抓到的包里不一定含全部操作（比如 UserRepliesTimeline），缺的用内置表补
    this.fillBuiltinQueryIds();
    this.queryIdCandidates = candidates;
    this.queryIdsAt = new Date().toISOString();
    await this.saveState();
    if (this.logger) this.logger.info('已刷新 X 的 GraphQL queryId');
    return this.queryIds;
  }

  /** 用内置表补上缺失的操作；返回是否有补充。 */
  fillBuiltinQueryIds() {
    let filled = 0;
    for (const [op, id] of Object.entries(BUILTIN_QUERY_IDS)) {
      if (!this.queryIds?.[op] && id) {
        this.queryIds[op] = id;
        filled += 1;
      }
    }
    return filled;
  }

  async ensureQueryIds() {
    if (this.queryIds.UserTweets && this.queryIds.UserByScreenName) {
      this.fillBuiltinQueryIds();
      return this.queryIds;
    }
    await this.loadState();
    this.fillBuiltinQueryIds();
    if (this.queryIds.UserTweets && this.queryIds.UserByScreenName) return this.queryIds;
    return this.refreshQueryIds();
  }

  /** 带一次自动重试：queryId 失效时刷新后重试。 */
  async callGraphql(operation, variables, features) {
    await this.ensureQueryIds();

    // X 的前端包里同一个操作可能残留多个 queryId，逐个试直到有一个能用
    const listOf = () => {
      const list = [...(this.queryIdCandidates?.[operation] || [])];
      if (this.queryIds?.[operation] && !list.includes(this.queryIds[operation])) {
        list.unshift(this.queryIds[operation]);
      }
      return list;
    };

    const attempt = async () => {
      const list = listOf();
      if (!list.length) throw new Error(`缺少 ${operation} 的 queryId`);
      let lastErr;
      for (const queryId of list) {
        try {
          return await this.api(`/i/api/graphql/${queryId}/${operation}`, {
            variables: JSON.stringify(variables),
            features: JSON.stringify(features || {}),
          });
        } catch (err) {
          lastErr = err;
          // 只有 queryId 相关的错误才值得换下一个
          if (!(err.code === 400 || /HTTP 40[04]/.test(err.message))) throw err;
        }
      }
      throw lastErr;
    };

    try {
      return await attempt();
    } catch (err) {
      if (err.code === 400 || /HTTP 40[04]/.test(err.message)) {
        if (this.logger) this.logger.warn(`X 接口 ${operation} 失败，刷新 queryId 后重试`);
        await this.refreshQueryIds();
        try {
          return await attempt();
        } catch (err2) {
          throw Object.assign(
            new Error(
              `X 接口 ${operation} 仍然失败（${err2.message}）；X 可能已轮换 queryId，需要更新 BUILTIN_QUERY_IDS 或 state.json.xgraphql.json`,
            ),
            { code: err2.code },
          );
        }
      }
      throw err;
    }
  }

  async userId(screenName) {
    const json = await this.callGraphql(
      'UserByScreenName',
      { screen_name: screenName.replace(/^@/, ''), withSafetyModeUserFields: true },
      {
        hidden_profile_subscriptions_enabled: true,
        rweb_tipjar_consumption_enabled: true,
        responsive_web_graphql_exclude_directive_enabled: true,
        verified_phone_label_enabled: false,
        subscriptions_verification_info_is_identity_verified_enabled: true,
        subscriptions_verification_info_verified_since_enabled: true,
        highlights_tweets_tab_ui_enabled: true,
        responsive_web_twitter_article_notes_tab_enabled: true,
        subscriptions_feature_can_gift_premium: true,
        creator_subscriptions_tweet_preview_api_enabled: true,
        responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
        responsive_web_graphql_timeline_navigation_enabled: true,
      },
    );
    const id = json?.data?.user?.result?.rest_id;
    if (!id) throw new Error(`找不到用户 ${screenName}`);
    return id;
  }

  /**
   * 按推文 id 取单条推文（GraphQL `TweetResultByRestId`）。
   * 主要用来拿 fxtwitter 没有的字段，比如图片的人物标记。
   */
  async tweetResultByRestId(tweetId) {
    return this.callGraphql(
      'TweetResultByRestId',
      {
        tweetId: String(tweetId),
        withCommunity: false,
        includePromotedContent: false,
        withVoice: false,
      },
      {
        creator_subscriptions_tweet_preview_api_enabled: true,
        communities_web_enable_tweet_community_results_fetch: true,
        c9s_tweet_anatomy_moderator_badge_enabled: true,
        responsive_web_edit_tweet_api_enabled: true,
        graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
        view_counts_everywhere_api_enabled: true,
        longform_notetweets_consumption_enabled: true,
        responsive_web_twitter_article_tweet_consumption_enabled: true,
        tweet_awards_web_tipping_enabled: false,
        creator_subscriptions_quote_tweet_preview_enabled: false,
        freedom_of_speech_not_reach_fetch_enabled: true,
        standardized_nudges_misinfo: true,
        tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
        rweb_video_timestamps_enabled: true,
        longform_notetweets_rich_text_read_enabled: true,
        longform_notetweets_inline_media_enabled: true,
        responsive_web_enhance_cards_enabled: false,
      },
    );
  }

  async userTweets(userId, count = 20) {
    return this.callGraphql(
      'UserTweets',
      {
        userId,
        count,
        includePromotedContent: false,
        withQuickPromoteEligibilityTweetFields: true,
        withVoice: true,
        withV2Timeline: true,
      },
      {
        rweb_video_screen_enabled: false,
        pay_view_count_enabled: true,
        creator_subscriptions_tweet_preview_api_enabled: true,
        responsive_web_graphql_exclude_directive_enabled: true,
        verified_phone_label_enabled: false,
        responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
        responsive_web_graphql_timeline_navigation_enabled: true,
        longform_notetweets_inline_media_enabled: true,
        responsive_web_enhance_cards_enabled: false,
        // 开启后时间线节点才会带 edit_control，用于识别推文是否经过编辑
        responsive_web_edit_tweet_api_enabled: true,
      },
    );
  }

  /**
   * 「回复时间线」：只有开了 includeReplies 才用。
   * X 的 UserTweetsAndReplies 现在用不了（404），UserRepliesTimeline 可以，
   * 它返回的是「推文 + 回复」的混合时间线。
   */
  async userReplies(userId, count = 20) {
    return this.callGraphql(
      'UserRepliesTimeline',
      {
        userId,
        count,
        includePromotedContent: false,
        withCommunity: false,
        withVoice: true,
      },
      {
        rweb_video_screen_enabled: false,
        pay_view_count_enabled: true,
        creator_subscriptions_tweet_preview_api_enabled: true,
        responsive_web_graphql_exclude_directive_enabled: true,
        verified_phone_label_enabled: false,
        responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
        responsive_web_graphql_timeline_navigation_enabled: true,
        longform_notetweets_inline_media_enabled: true,
        responsive_web_enhance_cards_enabled: false,
        responsive_web_edit_tweet_api_enabled: true,
      },
    );
  }

  /**
   * 用 X 自带的翻译（网页上点「显示翻译」走的就是这个接口）。
   * 返回简体中文译文；失败返回空串。
   */
  async translateTweet(tweetId, dest = 'zh-cn') {
    const param =
      `None/tweetId=${tweetId},destinationLanguage=Some(${dest}),` +
      'translationSource=Some(X),feature=None,timeout=None,onlyCached=None';
    const json = await this.api(
      `/i/api/1.1/strato/column/${param}/translation/service/translateTweet`,
      {},
    );
    return String(json?.translation || '').trim();
  }
}

/**
 * 从 media 节点里取「人物标记」。
 * 结构：media[].features.all.tags[] = { name, screen_name, type: 'user', user_id }
 * 同一张图可能标了多个人，一条推文多张图时会重复，这里按 user_id 去重保序。
 */
export function extractPhotoTags(media = []) {
  const out = [];
  const seen = new Set();
  for (const m of Array.isArray(media) ? media : []) {
    const tags = m?.features?.all?.tags || m?.features?.large?.tags || [];
    for (const t of Array.isArray(tags) ? tags : []) {
      if (t?.type && t.type !== 'user') continue;
      const name = String(t?.name || '').trim();
      const screenName = String(t?.screen_name || '').trim();
      if (!name && !screenName) continue;
      const key = String(t?.user_id || screenName || name);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ name, screenName, userId: String(t?.user_id || '') });
    }
  }
  return out;
}

/**
 * 从推文的 card 节点里取「外链卡片」信息（链接预览）。
 * 结构：card.legacy.binding_values[] = [{ key, value: { string_value } | { image_value } }]
 * 图片优先取原图，其次大图，最后缩略图。
 */
/**
 * 从 X 的 entities 里取「官方认定的标签」。
 * 比正则可靠：像 `11月回#17公開されました` 这种开头是数字的，X 不算标签，
 * 这里也就不会把后半句吞进链接。转推要看被转推那条的 entities。
 */
export function extractEntityHashtags(result) {
  let node = result?.tweet_results?.result || result;
  if (node?.__typename === 'TweetWithVisibilityResults' && node.tweet) node = node.tweet;
  const inner = node?.legacy?.retweeted_status_result?.result;
  const target = inner?.tweet || inner || node;
  return (target?.legacy?.entities?.hashtags || [])
    .map((h) => String(h?.text || '').trim())
    .filter(Boolean);
}

export function extractCardLink(result) {
  const values = result?.card?.legacy?.binding_values || [];
  if (!values.length) return null;

  const map = new Map();
  for (const item of values) {
    if (item?.key) map.set(item.key, item.value || {});
  }
  const str = (key) => String(map.get(key)?.string_value || '');
  const img = (key) => {
    const iv = map.get(key)?.image_value;
    if (!iv?.url) return null;
    return { url: iv.url, width: Number(iv.width) || 0, height: Number(iv.height) || 0 };
  };

  const image =
    img('photo_image_full_size_original') ||
    img('summary_photo_image_original') ||
    img('thumbnail_image_original') ||
    img('photo_image_full_size_large') ||
    img('summary_photo_image_large') ||
    img('thumbnail_image_large') ||
    img('photo_image_full_size') ||
    img('summary_photo_image') ||
    img('thumbnail_image');

  const vanity = str('vanity_url') || str('domain');
  // 展示用的域名优先 vanity_url（tiktok.com 比 www.tiktok.com 干净）
  const domain = str('vanity_url') || str('domain');
  // player 卡片（YouTube 之类）会带可直接下载的视频流
  const videoUrl = str('player_stream_url');
  const poster = map.get('player_image')?.image_value;
  if (!image && !domain && !videoUrl) return null;

  return {
    cardName: str('card_name'),
    domain,
    title: str('title'),
    description: str('description'),
    url: /^https?:/i.test(vanity) ? vanity : vanity ? `https://${vanity}` : '',
    imageUrl: image?.url || poster?.url || '',
    width: image?.width || Number(poster?.width) || 0,
    height: image?.height || Number(poster?.height) || 0,
    videoUrl,
  };
}

/**
 * 取「X 长文（Article）」信息。这类推文的正文只有一个
 * `https://x.com/i/article/<id>` 链接，真正的标题/摘要/封面在
 * `result.article.article_results.result` 里。
 */
export function extractArticle(result) {
  const art = result?.article?.article_results?.result || result?.article?.result;
  if (!art) return null;
  const cover = art.cover_media?.media_info || {};
  const id = String(art.rest_id || '');
  const title = String(art.title || '').trim();
  if (!id && !title) return null;
  return {
    id,
    title,
    previewText: String(art.preview_text || '').trim(),
    coverUrl: cover.original_img_url || '',
    coverWidth: Number(cover.original_img_width) || 0,
    coverHeight: Number(cover.original_img_height) || 0,
    url: id ? `https://x.com/i/article/${id}` : '',
  };
}

/**
 * 取用户信息，兼容 X 的两种返回结构：
 * - 老结构：`legacy.name` / `legacy.screen_name` / `legacy.profile_image_url_https`
 * - 新结构：`core.name` / `core.screen_name` / `avatar.image_url`（2026 年起逐步切换）
 */
export function userInfo(userResult = {}) {
  const legacy = userResult.legacy || {};
  const core = userResult.core || {};
  // 认证有三种表现：is_blue_verified（蓝标订阅）、legacy.verified（老式认证）、
  // verification.verified_type（Business / Government / Organization 这类徽章，
  // 此时 verified 仍是 false，但账号确实带标）
  const verifiedType =
    userResult.verification?.verified_type || legacy.verification?.verified_type || '';
  return {
    name: legacy.name || core.name || '',
    screenName: legacy.screen_name || core.screen_name || '',
    avatar: userResult.avatar?.image_url || legacy.profile_image_url_https || '',
    verified: Boolean(
      userResult.is_blue_verified || legacy.verified || legacy.verification?.verified || verifiedType,
    ),
  };
}

/**
 * 判断推文节点是否为「编辑后的版本」（X 蓝标编辑推文后会分配新的 rest_id，
 * 并在 edit_control 中保留 initial_tweet_id 与历次编辑的 edit_tweet_ids）。
 */
export function isEditedTweet(tweet) {
  const ec = tweet?.edit_control;
  if (!ec || typeof ec !== 'object') return false;
  const id = String(tweet?.rest_id || tweet?.legacy?.id_str || '');
  if (ec.initial_tweet_id && id && String(ec.initial_tweet_id) !== id) return true;
  const ids = ec.edit_control_initial?.edit_tweet_ids || ec.edit_tweet_ids;
  return Array.isArray(ids) && ids.length > 1 && Boolean(id && String(ids[0]) !== id);
}

/** 把 GraphQL 的推文节点转成我们内部统一的 items。 */
export function xTweetToItem(node, screenName) {
  if (!node) return null;
  let tweet = node.tweet_results?.result || node;
  if (!tweet) return null;
  // 敏感/年龄限制的推文会被包一层 TweetWithVisibilityResults，真实内容在 .tweet 里；
  // 不解包就会拿不到 legacy（正文、created_at 全空），最后被当成「刚发的」。
  if (tweet.__typename === 'TweetWithVisibilityResults' && tweet.tweet) tweet = tweet.tweet;
  // 墓碑（被删/受限）和「不可用」条目都没有可用字段，直接丢掉，
  // 别混进时间线变成「无正文、无时间」的条目
  if (tweet.__typename === 'TweetTombstone' || tweet.__typename === 'TweetUnavailable') return null;

  const legacy = tweet.legacy || {};
  const user = userInfo(tweet.core?.user_results?.result || {});
  const screen = user.screenName || screenName;

  const idStr = tweet.rest_id || legacy.id_str;
  if (!idStr) return null;

  const media = legacy.extended_entities?.media || legacy.entities?.media || [];
  const images = media
    .map((m) => m.media_url_https || m.media_url)
    .filter((u) => typeof u === 'string' && /^https?:\/\//.test(u));

  // 图片「人物标记」：media[].features.all.tags[]，X 客户端会显示成「某某 及另外 N 人」
  // 转推时原推的 media 在 retweeted_status_result 里，一起看了（兼容 TweetWithVisibilityResults 包装）
  const rtRes = legacy.retweeted_status_result?.result;
  const rtNode = rtRes?.__typename === 'TweetWithVisibilityResults' && rtRes.tweet ? rtRes.tweet : rtRes;
  const innerMedia = rtNode?.legacy?.extended_entities?.media || [];
  const photoTags = extractPhotoTags([...media, ...innerMedia]);

  // 没有 created_at（或非法日期）就留空，绝不拿「当前时间」冒充 —— 否则老推文会像刚发的一样被推出去
  const parsedDate = legacy.created_at ? new Date(legacy.created_at) : null;
  const createdAt = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : null;

  return {
    id: `x:${idStr}`,
    title: legacy.full_text || '',
    link: `https://x.com/${screen}/status/${idStr}`,
    author: user.name || '',
    verified: user.verified === true,
    published: createdAt ? createdAt.toISOString() : '',
    contentHtml: '',
    text: legacy.full_text || '',
    images,
    photoTags,
    raw: JSON.stringify({ id_str: idStr, created_at: legacy.created_at }),
    avatar: user.avatar || '',
    isRetweet: Boolean(legacy.retweeted_status_result),
    // 回复：GraphQL 用 in_reply_to_* 表示，正文里不带「Replying to」
    isReply: Boolean(legacy.in_reply_to_status_id_str || legacy.in_reply_to_screen_name),
    replyTo: legacy.in_reply_to_screen_name || '',
    replyToStatusId: legacy.in_reply_to_status_id_str || '',
    isEdited: isEditedTweet(tweet),
  };
}

/** 从返回的 timeline 里取出所有推文条目。 */
export function extractTimelineItems(json, screenName) {
  const instructions =
    json?.data?.user?.result?.timeline_v2?.timeline?.instructions ||
    json?.data?.user?.result?.timeline?.timeline?.instructions ||
    [];
  const out = [];
  for (const ins of instructions) {
    for (const entry of ins.entries || []) {
      const content = entry.content;
      if (!content) continue;
      if (content.itemContent) {
        const item = xTweetToItem(content.itemContent, screenName);
        if (item) out.push(item);
      }
      for (const mod of content.items || []) {
        const item = xTweetToItem(mod.item?.itemContent, screenName);
        if (item) out.push(item);
      }
    }
  }
  return out;
}

/**
 * 时间线条目是不是「本账号自己发的」（或者他转推的）。
 * UserRepliesTimeline 的会话模块里会混进别人发的父推，
 * 那些不能当成账号的新推去推送，否则卡片会标成本人、内容却是别人写的。
 */
export function isOwnTimelineItem(item, handle) {
  const self = String(handle || '')
    .replace(/^@/, '')
    .toLowerCase();
  if (!self) return true;
  if (item?.isRetweet) return true;
  const m = String(item?.link || '').match(/x\.com\/([^/]+)\/status/i);
  if (!m) return true;
  return m[1].toLowerCase() === self;
}

export async function fetchXCookie(cfg, { request, logger, stateFile, meta }) {
  const client = new XCookieClient(cfg, { request, logger, stateFile });
  if (!client.enabled) {
    throw new Error('缺少 config.net.xCookie（浏览器里的 auth_token）');
  }

  const handle = String(cfg.x.handle || '').replace(/^@/, '');
  if (!handle) throw new Error('缺少 x.handle');

  const userId = cfg.x.userId || (await client.userId(handle));
  const json = await client.userTweets(userId, cfg.x.count || 20);
  let items = extractTimelineItems(json, handle);

  // 需要转发回复时，再拉一遍「推文+回复」的混合时间线，按 id 去重合并
  if (cfg.x.includeReplies) {
    try {
      const replyJson = await client.userReplies(userId, cfg.x.count || 20);
      const merged = new Map(items.map((it) => [it.id, it]));
      for (const it of extractTimelineItems(replyJson, handle)) {
        if (!merged.has(it.id)) merged.set(it.id, it);
      }
      items = [...merged.values()];
    } catch (err) {
      if (logger) logger.warn(`[${handle}] 拉取回复时间线失败（仅推主时间线）：${err.message}`);
    }
  }

  // 会话模块里会混进别人发的父推：只保留本账号发的（和他的转推）
  const before = items.length;
  items = items.filter((it) => isOwnTimelineItem(it, handle));
  if (logger && items.length < before) {
    // 日志前缀统一用 @handle（和轮询里的 [TeamFalconsCS2] 一致）。
    // 别用 key：同一条日志流里出现 [flc] 和 [TeamFalconsCS2] 两种写法，排查时分不清是哪个账号
    logger.debug(`[${handle}] 过滤掉 ${before - items.length} 条别人的推文（会话父推）`);
  }

  if (meta && !meta.avatar) {
    meta.avatar = pickOwnAvatar(json, items, handle);
  }
  if (!items.length) throw new Error('X 返回的时间线是空的');
  return items;
}

/**
 * 从时间线响应里挑出「这个账号自己」的头像。
 *
 * 坑：时间线里混着转推，`item.avatar` 是**被转那个人**的头像。
 * 以前直接 `items.find(i => i.avatar)` 就中招，账号自己的头像被换成了别人的。
 */
export function pickOwnAvatar(json, items = [], handle = '') {
  const result = json?.data?.user?.result || {};
  const own =
    userInfo(result).avatar || userInfo(result.core?.user_results?.result || {}).avatar || '';
  if (own) return own;
  const name = String(handle || '')
    .replace(/^@/, '')
    .toLowerCase();
  if (!name) return '';
  const tag = `/${name}/status/`;
  return (
    items.find(
      (i) => !i.isRetweet && i.avatar && String(i.link || '').toLowerCase().includes(tag),
    )?.avatar || ''
  );
}
