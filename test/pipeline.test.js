import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  DEFAULT_COMMANDS,
  extractCommandArg,
  matchKeyword,
  normalizeCommand,
  parseItemToggle,
  formatItemStatus,
  parseTweetId,
  resolveAccount,
} from '../src/commands.js';
import { dedupeKey, toTweet } from '../src/tweet.js';
import {
  pickOwnAvatar,
  extractPhotoTags,
  extractCardLink,
  extractEntityHashtags,
  BUILTIN_QUERY_IDS,
  XCookieClient,
  userInfo,
  xTweetToItem,
  isOwnTimelineItem,
} from '../src/xgraphql.js';
import { isVerifiedAuthor } from '../src/fx.js';
import { parseClashListYaml, rewriteClashConfig } from '../scripts/prepare-local-proxy.mjs';
import {
  AdminAlerter,
  alertConfig,
  isAuthCookieError,
  isMediaQuotaError,
  sanitizeAlertText,
} from '../src/alert.js';
import {
  agyModelIncludesEffort,
  buildCliInvocation,
  classifyPromo,
  classifyPromoWithCli,
  cleanTranslation,
  computeRouteCooldownMs,
  execAgentCli,
  extractCliOutput,
  formatRouteChain,
  hasApiConfig,
  isTimeoutError,
  parseQuotaResetMs,
  routeTag,
  translateConfig,
  translateWithApi,
  translateWithCli,
} from '../src/translate.js';
import {
  formatFooterTime,
  imageDimensions,
  originalImageUrl,
  readJson,
  targetLabel,
  truncate,
  videoDedupeKey,
  videoFileName,
  writeJsonAtomic,
} from '../src/util.js';
import {
  formatNoticeMarkdown,
  formatTweet,
  formatTweetMarkdown,
  escapeMarkdownText,
  extractHashtags,
  linkifyEntities,
  linkifyMentions,
  shortenLongUrls,
  similarHashtag,
  resolveHashtagRun,
  truncateMarkdown,
  urlLinkLabel,
} from '../src/format.js';
import { request } from '../src/http.js';
import { GroupWatcher } from '../src/gateway.js';
import { Poller } from '../src/poller.js';
import { GroupRateLimiter, QQClient } from '../src/qq.js';
import { Store } from '../src/store.js';

const SAMPLE_ITEMS = [
  {
    id: 'x:1111111111',
    title: '今天的拍摄结束啦！',
    text: '今天的拍摄结束啦！',
    link: 'https://x.com/yunachan_akb48/status/1111111111',
    published: '2026-10-26T10:00:00.000Z',
    images: ['https://pbs.twimg.com/media/a.jpg'],
    author: '秋山由奈',
  },
  {
    id: 'x:2222222222',
    title: 'RT by @fan: 好想去现场',
    text: 'RT @fan: 好想去现场',
    link: 'https://x.com/other/status/2222222222',
    published: '2026-10-26T09:00:00.000Z',
    images: [],
    author: '秋山由奈',
  },
  {
    id: 'x:3333333333',
    title: '回复 @someone',
    text: 'Replying to @someone: 谢谢！',
    link: 'https://x.com/yunachan_akb48/status/3333333333',
    published: '2026-10-26T08:00:00.000Z',
    images: [],
    author: '秋山由奈',
  },
];

function baseConfig(overrides = {}) {
  return {
    logLevel: 'error',
    qq: {
      appId: 'app',
      appSecret: 'secret',
      apiBase: 'http://127.0.0.1:1',
      tokenBase: 'http://127.0.0.1:1',
      ...(overrides.qq || {}),
    },
    x: {
      handle: 'yunachan_akb48',
      displayName: '秋山由奈',
      provider: 'file',
      file: overrides.file,
      includeReplies: false,
      includeRetweets: false,
      maxAgeHours: 0,
      ...(overrides.x || {}),
    },
    forward: {
      intervalSec: 300,
      includeLink: true,
      maxChars: 1200,
      maxPerRun: 5,
      maxPushAgeHours: 0, // 测试用固定日期，关闭陈旧推文过滤
      sendImages: false,
      maxImages: 1,
      perMinute: 15,
      perDay: 200,
      timeZone: 'Asia/Shanghai',
      ...(overrides.forward || {}),
    },
    net: { proxy: '' },
    commands: DEFAULT_COMMANDS,
    localRss: { enabled: false, maxItems: 50 },
  };
}

function captureLogger() {
  const lines = [];
  return {
    lines,
    debug: () => {},
    info: (...args) => lines.push(args.join(' ')),
    warn: (...args) => lines.push(args.join(' ')),
    error: (...args) => lines.push(args.join(' ')),
  };
}

async function startMockQq(onCall) {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (req.url === '/app/getAppAccessToken') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'token-1', expires_in: 7200 }));
        return;
      }
      onCall?.(req.url, body ? JSON.parse(body) : null);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url.endsWith('/files')) {
        res.end(JSON.stringify({ file_info: 'FILE_INFO_1' }));
      } else {
        res.end(JSON.stringify({ id: 'msg-1', timestamp: Date.now() }));
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: server.address().port };
}

test('toTweet 过滤规则：转推与回复可识别', () => {
  const items = SAMPLE_ITEMS.map((item) => toTweet(item, { displayName: '秋山由奈' }));
  assert.equal(items[0].isRetweet, false);
  assert.equal(items[1].isRetweet, true);
  assert.equal(items[2].isReply, true);
});

test('dedupeKey 用推文数字 id 去重', () => {
  assert.equal(dedupeKey({ link: 'https://x.com/a/status/12345', id: 'x' }), 'x:12345');
});

test('formatTweet 含账号名、正文和链接', () => {
  const cfg = baseConfig();
  cfg.x.displayName = '秋山由奈';
  const text = formatTweet(
    {
      text: '今天的拍摄结束啦！',
      link: 'https://x.com/yunachan_akb48/status/1111111111',
      published: new Date('2026-10-26T10:00:00Z'),
      isReply: false,
      isRetweet: false,
    },
    cfg,
  );
  assert.match(text, /^秋山由奈$/m);
  assert.match(text, /今天的拍摄结束啦/);
  assert.match(text, /查看原帖 ↗ https:\/\/x\.com\/yunachan_akb48\/status\/1111111111/);
  assert.match(text, /10-26 18:00$/m);

  const legacy = formatTweet(
    {
      text: '今天的拍摄结束啦！',
      link: 'https://x.com/yunachan_akb48/status/1111111111',
      published: new Date('2026-10-26T10:00:00Z'),
      isReply: false,
      isRetweet: false,
    },
    { ...cfg, forward: { ...cfg.forward, compact: false } },
  );
  assert.match(legacy, /【秋山由奈】新推文/);
  assert.match(legacy, /🕒 2026-10-26，18:00/);
});

test('GroupRateLimiter 每日上限会抛错', () => {
  const limiter = new GroupRateLimiter({ perMinute: 100, perDay: 1 });
  assert.equal(limiter.acquire('g1'), 0);
  assert.throws(() => limiter.acquire('g1'), /上限/);
});

test('端到端：拉取 → 推送 → 去重', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'x2qq-'));
  const rssFile = join(dir, 'feed.xml');
  await writeFile(rssFile, JSON.stringify(SAMPLE_ITEMS), 'utf8');

  const sent = [];
  const { server, port } = await startMockQq((url, body) => sent.push({ url, body }));

  try {
    const cfg = baseConfig({
      file: rssFile,
      qq: { apiBase: `http://127.0.0.1:${port}`, tokenBase: `http://127.0.0.1:${port}` },
    });
    const store = new Store(join(dir, 'state.json'));
    await store.load();
    store.addGroup('GROUP_A', { source: 'test', enabled: true });

    const qq = new QQClient(cfg, captureLogger());
    const poller = new Poller({ cfg, qq, store, logger: captureLogger(), request });

    const first = await poller.tick();
    assert.equal(first.sent, 1, '只应推送 1 条原创推文（转推/回复被过滤）');
    assert.equal(sent.length, 1);
    assert.match(sent[0].url, /\/v2\/groups\/GROUP_A\/messages$/);
    assert.equal(sent[0].body.msg_type, 0);
    assert.match(sent[0].body.content, /今天的拍摄结束啦/);

    const second = await poller.tick();
    assert.equal(second.sent, 0, '第二条 tick 不应重复推送');
    assert.equal(sent.length, 1);
  } finally {
    server.close();
  }
});

test('seed 模式只标记已读，不发送', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'x2qq-'));
  const rssFile = join(dir, 'feed.xml');
  await writeFile(rssFile, JSON.stringify(SAMPLE_ITEMS), 'utf8');

  let calls = 0;
  const { server, port } = await startMockQq(() => {
    calls += 1;
  });

  try {
    const cfg = baseConfig({
      file: rssFile,
      qq: { apiBase: `http://127.0.0.1:${port}`, tokenBase: `http://127.0.0.1:${port}` },
    });
    const store = new Store(join(dir, 'state.json'));
    await store.load();
    store.addGroup('GROUP_A', { source: 'test', enabled: true });

    const qq = new QQClient(cfg, captureLogger());
    const poller = new Poller({ cfg, qq, store, logger: captureLogger(), request });

    const result = await poller.tick({ seed: true });
    assert.equal(result.sent, 0);
    assert.ok(result.seeded >= 1);
    assert.equal(calls, 0, 'seed 模式不应调用发送接口');
  } finally {
    server.close();
  }
});

test('发送图片：先上传 file_info 再发 msg_type=7', async () => {
  const calls = [];
  const { server, port } = await startMockQq((url, body) => calls.push({ url, body }));

  try {
    const cfg = baseConfig({
      qq: { apiBase: `http://127.0.0.1:${port}`, tokenBase: `http://127.0.0.1:${port}` },
    });
    const qq = new QQClient(cfg, captureLogger());
    // 不让单元测试依赖外网：下载失败就走「URL 上传」那条路径（mock 会返回 file_info）
    qq.downloadImage = async () => null;
    const result = await qq.deliver('GROUP_B', 'hello', ['https://pbs.twimg.com/media/x.jpg'], {
      sendImages: true,
      maxImages: 1,
    });

    assert.equal(result.text, true);
    assert.equal(result.images, 1);
    assert.equal(calls.length, 3, '应有：文本、上传、富媒体三条请求');
    assert.match(calls[0].url, /messages$/);
    assert.equal(calls[0].body.msg_type, 0);
    assert.match(calls[1].url, /\/files$/);
    assert.equal(calls[1].body.file_type, 1);
    assert.equal(calls[2].body.msg_type, 7);
    assert.equal(calls[2].body.media.file_info, 'FILE_INFO_1');
  } finally {
    server.close();
  }
});

test('图片单独发消息：卡片 1 条 + 图片 N 条，msg_seq 接着排且不超 5', async () => {
  const calls = [];
  const { server, port } = await startMockQq((url, body) => calls.push({ url, body }));

  try {
    const cfg = baseConfig({
      qq: { apiBase: `http://127.0.0.1:${port}`, tokenBase: `http://127.0.0.1:${port}` },
    });
    const qq = new QQClient(cfg, captureLogger());
    // 单元测试不依赖外网：下载失败 → 走 URL 上传（mock 返回 file_info）
    qq.downloadImage = async () => null;
    let cardText = '';
    const result = await qq.deliver('GROUP_M', 'text', [], {
      sendImages: true,
      style: 'markdown',
      markdownImage: false, // message 模式：图片不内嵌
      maxImages: 6,
      photos: [
        { url: 'https://pbs.twimg.com/media/a.jpg' },
        { url: 'https://pbs.twimg.com/media/b.jpg' },
      ],
      quotePhotos: [{ url: 'https://pbs.twimg.com/media/c.jpg' }],
      replyTo: { msgId: 'MSG1', seq: 1 },
      markdownBuilder: (ctx) => {
        cardText = `图片 ${ctx.imageCount} 张`;
        return cardText;
      },
    });

    assert.equal(result.markdown, true);
    assert.equal(result.images, 3, '主推 2 张 + 引用 1 张都该发出来');
    assert.equal(cardText, '图片 3 张', '卡片要告诉用户有几张图在后面');

    const markdownCall = calls.find((c) => c.body.msg_type === 2);
    assert.equal(markdownCall.body.msg_id, 'MSG1');
    assert.equal(markdownCall.body.msg_seq, 1);

    const medias = calls.filter((c) => c.body.msg_type === 7);
    assert.equal(medias.length, 3);
    assert.deepEqual(
      medias.map((c) => c.body.msg_seq),
      [2, 3, 4],
      '图片消息的 msg_seq 要接着卡片往后排',
    );
    assert.ok(medias.every((c) => c.body.msg_id === 'MSG1'));
  } finally {
    server.close();
  }
});

test('图片模式 auto：素材库宽裕就内嵌，快满了自动改成单独发', async () => {
  const make = (forward, total) => {
    const qq = new QQClient({ ...baseConfig(), forward }, captureLogger());
    qq.mediaCacheFile = null;
    qq.api = async () => ({ total, images: [] });
    return qq;
  };

  assert.equal(await make({ imageMode: 'auto', mediaInlineUntil: 80 }, 52).wantInlineImages(), true);
  assert.equal(await make({ imageMode: 'auto', mediaInlineUntil: 80 }, 85).wantInlineImages(), false);
  assert.equal(await make({ imageMode: 'inline' }, 99).wantInlineImages(), true);
  assert.equal(await make({ imageMode: 'message' }, 1).wantInlineImages(), false);
  // 老配置项 markdownImage 仍然生效
  assert.equal(await make({ markdownImage: true }, 99).wantInlineImages(), true);
});

test('网络瞬断（TLS/连接重置）会自动重试，POST 默认不重试', async () => {
  let hits = 0;
  const server = createServer((req, res) => {
    hits += 1;
    if (hits < 3) {
      req.socket.destroy(); // 模拟代理抖断
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    const res = await request(`http://127.0.0.1:${port}/x`, { retries: 2, timeoutMs: 5000 });
    assert.equal(res.status, 200);
    assert.equal(res.text, 'ok');
    assert.equal(hits, 3, '失败两次后第三次应成功');
  } finally {
    server.close();
  }

  // POST 默认不重试，免得重复提交
  let postHits = 0;
  const server2 = createServer((req) => {
    postHits += 1;
    req.socket.destroy();
  });
  await new Promise((r) => server2.listen(0, '127.0.0.1', r));
  const port2 = server2.address().port;
  try {
    await assert.rejects(() =>
      request(`http://127.0.0.1:${port2}/x`, { method: 'POST', body: 'a', timeoutMs: 5000 }),
    );
    assert.equal(postHits, 1, 'POST 不应该被自动重试');
  } finally {
    server2.close();
  }
});

test('账号头像不会被转推对象的头像顶替', () => {
  // 时间线第一条是别人的转推，它的 avatar 属于被转的人
  const items = [
    { link: 'https://x.com/other/status/1', avatar: 'https://pbs.twimg.com/other.jpg' },
    { link: 'https://x.com/yunachan_akb48/status/2', avatar: 'https://pbs.twimg.com/mine.jpg' },
  ];
  assert.equal(pickOwnAvatar({}, items, 'yunachan_akb48'), 'https://pbs.twimg.com/mine.jpg');
  // 响应里带账号本体信息时优先用它
  assert.equal(
    pickOwnAvatar(
      { data: { user: { result: { avatar: { image_url: 'https://pbs.twimg.com/own.jpg' } } } } },
      items,
      'yunachan_akb48',
    ),
    'https://pbs.twimg.com/own.jpg',
  );
  // 全都拿不到就返回空串（宁可没头像，也别显示别人的）
  assert.equal(pickOwnAvatar({}, [], 'yunachan_akb48'), '');
});

test('回复的原推也会翻成中文（回复对象没订阅也一样）', () => {
  const cfg = baseConfig();
  cfg.forward.timeZone = 'Asia/Shanghai';
  const md = formatTweetMarkdown(
    {
      id: 'x:1',
      link: 'https://x.com/yunachan_akb48/status/1',
      text: '这段对话太离谱了！',
      published: new Date('2026-10-31T12:55:00Z'),
      isReply: true,
      replyTo: '下尾みう',
      replyToStatusId: '2',
      images: [],
    },
    cfg,
    {
      replyContext: {
        name: '下尾みう',
        text: '@yunachan_akb48 やば会話すぎる！😏',
        link: 'https://x.com/shimoo/status/2',
        time: '2026-10-31T12:49:00Z',
      },
      translatedText: '这段对话太离谱了！',
      translatedReplyText: '这对话也太夸张了！😏',
    },
  );

  assert.match(md, /\*\*↩ 回复 下尾みう\*\*/, '要有回复标记');
  assert.match(md, /这对话也太夸张了！/, '原推应显示译文');
  assert.ok(!md.includes('やば会話すぎる'), '原推的日文原文应被译文替换');
});

test('图片人物标记：显示成「某某 及另外 N 人」，去掉重复和非法类型', () => {
  const media = [
    {
      features: {
        all: {
          tags: [
            { name: '伊藤百花', screen_name: 'momoka_ito1206', type: 'user', user_id: '1' },
            { name: '小栗有以', screen_name: 'yuiyui_maromaro', type: 'user', user_id: '2' },
            { name: '小栗有以', screen_name: 'yuiyui_maromaro', type: 'user', user_id: '2' },
            { name: '某个话题', screen_name: 'topic', type: 'hashtag', user_id: '9' },
          ],
        },
      },
    },
    {
      features: {
        all: {
          tags: [{ name: '山口結愛', screen_name: 'yuichi_akb48', type: 'user', user_id: '3' }],
        },
      },
    },
  ];
  const tags = extractPhotoTags(media);
  assert.deepEqual(
    tags.map((t) => t.name),
    ['伊藤百花', '小栗有以', '山口結愛'],
  );

  const cfg = baseConfig();
  cfg.forward.timeZone = 'Asia/Shanghai';
  const tweet = {
    id: 'x:1',
    link: 'https://x.com/a/status/1',
    text: '今天是万圣节',
    published: new Date('2026-10-31T14:19:00Z'),
    images: ['https://pbs.twimg.com/media/a.jpg'],
    isReply: false,
    isRetweet: false,
  };

  const many = formatTweetMarkdown(tweet, cfg, {
    images: [{ url: 'qqbot-media://image/v1/A', width: 600, height: 800 }],
    photoTags: tags,
  });
  assert.match(many, /> 伊藤百花 及另外2人/, '多个人时用「及另外 N 人」');
  assert.ok(
    many.indexOf('伊藤百花') > many.indexOf('qqbot-media://image/v1/A'),
    '标记要排在图片下面',
  );

  const one = formatTweetMarkdown(tweet, cfg, {
    images: [{ url: 'qqbot-media://image/v1/A', width: 600, height: 800 }],
    photoTags: [{ name: '伊藤百花' }],
  });
  assert.match(one, /> 伊藤百花\n/, '只有一个人时直接写名字');
  assert.ok(!one.includes('及另外'), '单人时不显示「及另外」');

  // 没有标记就不要多出这一行
  const none = formatTweetMarkdown(tweet, cfg, {
    images: [{ url: 'qqbot-media://image/v1/A', width: 600, height: 800 }],
  });
  assert.ok(!none.includes('及另外'));

  // 引用块里的图片标记也要显示在引用块内
  const quoted = formatTweetMarkdown(tweet, cfg, {
    images: [],
    quote: {
      name: '被引用的人',
      text: '引用正文',
      link: 'https://x.com/b/status/2',
      time: '2026-10-31T13:00:00Z',
      images: [{ url: 'qqbot-media://image/v1/Q', width: 520, height: 390 }],
      photoTags: [{ name: '小栗有以' }, { name: '山口結愛' }],
    },
  });
  assert.match(quoted, /> 小栗有以 及另外1人/, '引用块里也要显示人物标记');
  assert.ok(
    quoted.indexOf('小栗有以') > quoted.indexOf('qqbot-media://image/v1/Q'),
    '引用块的标记要排在引用图下面',
  );
});

test('外链卡片：没有媒体时用卡片的预览图，并在图下标「来自 站点」', () => {
  // X GraphQL 的 card.legacy.binding_values 结构
  const result = {
    card: {
      legacy: {
        binding_values: [
          { key: 'domain', value: { string_value: 'fanicon.net', type: 'STRING' } },
          { key: 'vanity_url', value: { string_value: 'fanicon.net', type: 'STRING' } },
          { key: 'title', value: { string_value: '愛美のファンコミュニティ', type: 'STRING' } },
          {
            key: 'photo_image_full_size_original',
            value: {
              image_value: {
                url: 'https://pbs.twimg.com/card_img/1/x?format=jpg&name=orig',
                width: 1200,
                height: 675,
              },
              type: 'IMAGE',
            },
          },
        ],
      },
    },
  };
  const card = extractCardLink(result);
  assert.equal(card.domain, 'fanicon.net');
  assert.equal(card.title, '愛美のファンコミュニティ');
  assert.equal(card.imageUrl, 'https://pbs.twimg.com/card_img/1/x?format=jpg&name=orig');
  assert.equal(card.width, 1200);
  assert.equal(extractCardLink({}), null, '没有 card 就返回 null');

  // 组装图片：有推文自带图片时优先，没有才用卡片图
  const poller = new Poller({ cfg: baseConfig(), qq: null, store: null, logger: captureLogger() });
  const own = poller.buildPhotos({ photos: [{ url: 'https://pbs.twimg.com/media/a.jpg' }] }, {}, { card });
  assert.equal(own.photos[0].url, 'https://pbs.twimg.com/media/a.jpg');
  assert.equal(own.cardSource, '');

  const fallback = poller.buildPhotos({ photos: [] }, { images: [] }, { card });
  assert.equal(fallback.photos[0].url, card.imageUrl);
  assert.equal(fallback.cardSource, 'fanicon.net');

  // player 卡片：带可下载视频流时，视频单独发，卡片里只留「来自 站点」
  const playerCard = extractCardLink({
    card: {
      legacy: {
        binding_values: [
          { key: 'card_name', value: { string_value: 'player' } },
          { key: 'vanity_url', value: { string_value: 'youtube.com' } },
          { key: 'player_stream_url', value: { string_value: 'https://video.twimg.com/x.mp4' } },
          {
            key: 'player_image',
            value: { image_value: { url: 'https://pbs.twimg.com/poster.jpg', width: 640, height: 360 } },
          },
        ],
      },
    },
  });
  assert.equal(playerCard.videoUrl, 'https://video.twimg.com/x.mp4');
  assert.equal(playerCard.domain, 'youtube.com');
  assert.equal(playerCard.imageUrl, 'https://pbs.twimg.com/poster.jpg', 'player_image 作为封面兜底');

  const playerPhotos = poller.buildPhotos({ photos: [] }, { images: [] }, { card: playerCard });
  assert.deepEqual(playerPhotos.photos, [], '有视频时不再发封面图');
  assert.equal(playerPhotos.cardSource, 'youtube.com');
  assert.equal(
    poller.videosWithCard({ videos: [] }, { card: playerCard })[0].url,
    'https://video.twimg.com/x.mp4',
  );

  // 渲染：图片下面一行「来自 fanicon.net」
  const cfg = baseConfig();
  cfg.forward.timeZone = 'Asia/Shanghai';
  const md = formatTweetMarkdown(
    {
      id: 'x:1',
      link: 'https://x.com/aimi_sound/status/1',
      text: '笑ってやって',
      published: new Date('2026-10-31T15:14:00Z'),
      images: [],
      isReply: false,
      isRetweet: false,
    },
    cfg,
    {
      images: [{ url: 'qqbot-media://image/v1/C', width: 600, height: 338 }],
      cardSource: 'fanicon.net',
    },
  );
  assert.match(md, /> 来自 fanicon\.net/);
  assert.ok(md.indexOf('来自 fanicon.net') > md.indexOf('qqbot-media://image/v1/C'), '要在图片下面');
});

test('蓝 V 只对真认证的账号显示（引用块 / 回复块同一套判断）', async () => {  const cfg = baseConfig();
  cfg.forward.verifiedBadgePath = 'assets/verified.png';
  const qq = new QQClient(cfg, captureLogger());
  qq.prepareHeader = async () => ({
    avatar: 'qqbot-media://image/v1/A',
    badge: 'qqbot-media://image/v1/B',
  });

  // 真认证 → 有标
  const yes = await qq.prepareQuote({ author: '真认证', text: 't', verified: true }, { photos: false });
  assert.equal(yes.badge, 'qqbot-media://image/v1/B');

  // X 说不认证（蓝标订阅 / 机构号常返回 false）→ 不画
  const no = await qq.prepareQuote({ author: '秋山由奈', text: 't', verified: false }, { photos: false });
  assert.equal(no.badge, null);

  // 连 verified 字段都没有（数据缺失）→ 也不画
  const missing = await qq.prepareQuote({ author: '某人', text: 't' }, { photos: false });
  assert.equal(missing.badge, null);

  // 开关关掉：即使真认证也没有
  const off = new QQClient({ ...cfg, forward: { ...cfg.forward, verifiedBadge: false } }, captureLogger());
  off.prepareHeader = async () => ({ avatar: null, badge: 'qqbot-media://image/v1/B' });
  const none = await off.prepareQuote({ author: '某人', text: 't', verified: true }, { photos: false });
  assert.equal(none.badge, null);
});

test('引用 / 回复块也会用卡片图并标「来自 站点」', async () => {
  const qq = new QQClient({ ...baseConfig(), forward: {} }, captureLogger());
  qq.mediaCacheFile = null;
  // 内嵌图要下载+上素材，这里直接打桩
  qq.prepareInlineImages = async (photos) =>
    photos.map((p) => ({ url: `qqbot-media://image/v1/${String(p.url).split('/').pop()}`, width: 600, height: 338 }));

  const card = {
    domain: 'fanicon.net',
    imageUrl: 'https://pbs.twimg.com/card_img/1/card.jpg',
    width: 1200,
    height: 675,
  };

  const fromCard = await qq.prepareQuote(
    { author: '爱美/AIMI', text: '笑ってやって', card },
    { photos: true },
  );
  assert.equal(fromCard.images.length, 1, '没有自带图片时用卡片图');
  assert.equal(fromCard.cardSource, 'fanicon.net');

  const fromPhoto = await qq.prepareQuote(
    { author: 'x', text: 't', photos: [{ url: 'https://pbs.twimg.com/media/own.jpg' }], card },
    { photos: true },
  );
  assert.equal(fromPhoto.cardSource, '', '有自带图片时不标卡片来源');

  // player 卡片（带视频）：块里回传 videoUrl，交给上层单独发
  const fromPlayer = await qq.prepareQuote(
    {
      author: 'x',
      text: 't',
      card: {
        ...card,
        domain: 'youtube.com',
        videoUrl: 'https://video.twimg.com/x.mp4',
      },
    },
    { photos: false },
  );
  assert.equal(fromPlayer.videoUrl, 'https://video.twimg.com/x.mp4');
  assert.equal(fromPlayer.cardSource, 'youtube.com');

  // 渲染：引用块里图片下面要有「来自 fanicon.net」
  const cfg = baseConfig();
  cfg.forward.timeZone = 'Asia/Shanghai';
  const md = formatTweetMarkdown(
    {
      id: 'x:1',
      link: 'https://x.com/aimi_sound/status/1',
      text: '看这个',
      published: new Date('2026-10-31T15:20:00Z'),
      images: [],
      isReply: false,
      isRetweet: false,
    },
    cfg,
    { images: [], quote: { ...fromCard, link: 'https://x.com/aimi_sound/status/2' } },
  );
  assert.match(md, /> 来自 fanicon\.net/, '引用块里也要标来源');
});

test('引用里的外链视频会单独发一条视频消息', async () => {
  const calls = [];
  const { server, port } = await startMockQq((url, body) => calls.push({ url, body }));

  try {
    const cfg = baseConfig({
      qq: { apiBase: `http://127.0.0.1:${port}`, tokenBase: `http://127.0.0.1:${port}` },
    });
    const qq = new QQClient(cfg, captureLogger());
    qq.downloadBinary = async () => ({ buffer: Buffer.from('fake-video'), name: 'v.mp4' });
    qq.uploadGroupFileBuffer = async () => 'FILE_INFO_V';

    const result = await qq.deliver('GROUP_V', 'text', [], {
      sendImages: false,
      style: 'markdown',
      markdownImage: false,
      markdownBuilder: () => '# 卡片',
      quoteVideos: [
        { url: 'https://video.twimg.com/x.mp4', variants: [{ url: 'https://video.twimg.com/x.mp4', bitrate: 0 }] },
      ],
    });

    assert.equal(result.markdown, true);
    assert.equal(result.videos, 1, '引用块里的视频要发出去');
    const media = calls.filter((c) => c.body.msg_type === 7);
    assert.equal(media.length, 1);
    assert.equal(media[0].body.media.file_info, 'FILE_INFO_V');
  } finally {
    server.close();
  }
});

test('用户信息兼容 X 的新老两种 GraphQL 结构', () => {
  // 老结构：都在 legacy 里
  assert.deepEqual(
    userInfo({
      legacy: { name: 'A', screen_name: 'a', profile_image_url_https: 'https://x/a.jpg' },
    }),
    { name: 'A', screenName: 'a', avatar: 'https://x/a.jpg', verified: false },
  );
  // 新结构：name/screen_name 挪到 core，头像在 avatar.image_url
  const next = userInfo({
    core: { name: '倉知玲鳳（Reo Kurachi）', screen_name: 'kurachireo' },
    avatar: { image_url: 'https://x/reo.jpg' },
    is_blue_verified: true,
  });
  assert.equal(next.name, '倉知玲鳳（Reo Kurachi）');
  assert.equal(next.screenName, 'kurachireo');
  assert.equal(next.avatar, 'https://x/reo.jpg');
  assert.equal(next.verified, true);
  // 两种都没有也不该抛
  assert.deepEqual(userInfo({}), { name: '', screenName: '', avatar: '', verified: false });

  // 机构徽章：verified 为 false，但 verified_type 有值（Business / Government…）
  assert.equal(userInfo({ verification: { verified: false, verified_type: 'Business' } }).verified, true);
  // 真没认证：两个字段都没有
  assert.equal(userInfo({ verification: { verified: false } }).verified, false);
  // fxtwitter 同理：verified 或 type 有一个就算带标
  assert.equal(isVerifiedAuthor({ verification: { verified: true } }), true);
  assert.equal(isVerifiedAuthor({ verification: { verified: false, type: 'organization' } }), true);
  assert.equal(isVerifiedAuthor({ verification: { verified: false, type: null } }), false);
  assert.equal(isVerifiedAuthor(undefined), false);
});

test('原图开关：打开后图片走 ?name=orig，关掉保持原样', () => {
  // URL 改写
  assert.equal(
    originalImageUrl('https://pbs.twimg.com/media/a.jpg'),
    'https://pbs.twimg.com/media/a.jpg?name=orig',
  );
  assert.equal(
    originalImageUrl('https://pbs.twimg.com/media/a.jpg?name=small'),
    'https://pbs.twimg.com/media/a.jpg?name=orig',
  );
  assert.equal(
    originalImageUrl('https://pbs.twimg.com/media/a.jpg:small'),
    'https://pbs.twimg.com/media/a.jpg:orig',
  );
  assert.equal(
    originalImageUrl('https://example.com/a.jpg?name=small'),
    'https://example.com/a.jpg?name=small',
    '非 pbs 图床不动',
  );

  const poller = new Poller({ cfg: baseConfig(), qq: null, store: null, logger: captureLogger() });
  const detail = { photos: [{ url: 'https://pbs.twimg.com/media/a.jpg' }] };

  const off = poller.buildPhotos(detail, {}, {}, { forward: { originalImage: false } });
  assert.equal(off.photos[0].url, 'https://pbs.twimg.com/media/a.jpg', '默认不换原图');

  const on = poller.buildPhotos(detail, {}, {}, { forward: { originalImage: true } });
  assert.equal(on.photos[0].url, 'https://pbs.twimg.com/media/a.jpg?name=orig');

  // 引用推文的图片也走同一个开关
  assert.equal(
    poller.quotePhotosFor(
      { photos: [{ url: 'https://pbs.twimg.com/media/b.jpg' }] },
      {},
      { forward: { originalImage: true } },
    )[0].url,
    'https://pbs.twimg.com/media/b.jpg?name=orig',
  );
});

test('视频选档：按码率 × 时长估体积，挑装得下的最高画质', () => {
  const qq = new QQClient({ ...baseConfig(), forward: {} }, captureLogger());
  const video = {
    duration: 755.066,
    url: 'https://video.twimg.com/a/480x270/min.mp4',
    variants: [
      { bitrate: 10368000, url: 'https://video.twimg.com/1/1920x1080/hi.mp4' },
      { bitrate: 2176000, url: 'https://video.twimg.com/1/1280x720/mid.mp4' },
      { bitrate: 832000, url: 'https://video.twimg.com/1/640x360/low.mp4' },
      { bitrate: 256000, url: 'https://video.twimg.com/1/480x270/min.mp4' },
    ],
  };

  // 12.5 分钟：30MB 只能装 270p，200MB 能装 720p
  assert.match(qq.pickVideoVariant(video, 30).url, /480x270/);
  assert.match(qq.pickVideoVariant(video, 100).url, /640x360/);
  assert.match(qq.pickVideoVariant(video, 200).url, /1280x720/);

  // 30 秒的短片：30MB 就能上 720p
  assert.match(qq.pickVideoVariant({ ...video, duration: 30 }, 30).url, /1280x720/);

  // 一个都装不下时取最小档，而不是直接失败
  const huge = { ...video, duration: 7200 };
  assert.match(qq.pickVideoVariant(huge, 30).url, /480x270/);
  assert.match(qq.pickVideoVariant(huge, 30).note, /没有装得下/);

  // 只有 url、没有 variants 时也能用
  assert.equal(
    qq.pickVideoVariant({ url: 'https://video.twimg.com/only.mp4' }, 30).url,
    'https://video.twimg.com/only.mp4',
  );
  assert.equal(qq.pickVideoVariant({}, 30), null);
});

test('长短标签同时出现时不会互相嵌套（#愛美 / #愛美_星々の宴）', () => {
  const text = '#愛美 #愛美_星々の宴';
  const tags = extractHashtags(text);
  assert.deepEqual(tags, ['愛美', '愛美_星々の宴']);

  const out = linkifyEntities(text, { hashtags: tags });
  assert.equal(
    out,
    '[#愛美](https://x.com/hashtag/%E6%84%9B%E7%BE%8E) ' +
      '[#愛美_星々の宴](https://x.com/hashtag/%E6%84%9B%E7%BE%8E_%E6%98%9F%E3%80%85%E3%81%AE%E5%AE%B4)',
  );
  // 逐个 replace 会产出 [[#愛美](…)_星々の宴](…) 这种坏结构
  assert.doesNotMatch(out, /\[\[/);
  assert.doesNotMatch(out, /\]\([^)]*\)_/);
});

test('引用的 X 长文（Article）显示标题和摘要，而不是链接', () => {
  const cfg = baseConfig();
  const tweet = {
    id: 'x:5',
    link: 'https://x.com/a/status/5',
    text: '主推正文',
    published: new Date('2026-11-10T01:45:00Z'),
    images: [],
    isReply: false,
    isRetweet: false,
  };
  const article = {
    id: '2108102622565842944',
    title: '「ヘブバン×ラ チッタデッラコラボ」開催決定！',
    previewText: '2026年11月13日（金）より、ラ チッタデッラとのコラボ開催決定！\n【開催概要】',
    coverUrl: 'https://pbs.twimg.com/media/HUGAYjzaIAAhVqi.jpg',
    coverWidth: 1500,
    coverHeight: 600,
    url: 'https://x.com/i/article/2108102622565842944',
  };
  const card = formatTweetMarkdown(tweet, cfg, {
    quote: {
      name: 'ヘブンバーンズレッド公式',
      // 这种推文的正文只有一条 article 链接
      text: 'https://x.com/i/article/2108102622565842944',
      images: [{ url: 'qqbot-media://image/v1/cover', width: 520, height: 208 }],
      time: '2026-10-08T11:42:00Z',
      article,
    },
  });

  assert.match(card, /\*\*「ヘブバン×ラ チッタデッラコラボ」開催決定！\*\*/, '标题加粗显示');
  assert.match(card, /2026年11月13日（金）より/, '摘要显示');
  assert.match(card, /查看原帖 ↗\]\(https:\/\/x\.com\/i\/article\/2108102622565842944\)/);
  assert.doesNotMatch(card, /> https:\/\/x\.com\/i\/article\/2108102622565842944\n/, '不再显示裸链接');
  assert.match(card, /!\[引用配图 #520px #208px\]/);
  // 长文的 preview_text 本身就是节选，所以提示常显；字数是实际转发出去的长度
  const chars = article.previewText.replace(/\s*\n\s*/g, '\n').trim().length;
  assert.match(card, new RegExp(`长文仅节选前 ${chars} 字，全文见原帖`), '提示用实际字数');
});

test('长文只要转发就是节选：摘要尾部补字数提示（短摘要 / 截断两种措辞）', () => {
  const cfg = baseConfig();
  const tweet = {
    id: 'x:6',
    link: 'https://x.com/a/status/6',
    text: '主推正文',
    published: new Date('2026-11-10T01:45:00Z'),
    images: [],
    isReply: false,
    isRetweet: false,
  };
  const longText = 'あ'.repeat(300);
  const card = formatTweetMarkdown(tweet, cfg, {
    quote: {
      name: '公式',
      text: 'https://x.com/i/article/1',
      images: [],
      time: '2026-10-08T11:42:00Z',
      article: { title: '长文标题', previewText: longText, url: 'https://x.com/i/article/1' },
    },
  });

  // 摘要只保留前 200 字
  const excerptLine = card.split('\n').find((l) => l.includes('あああ'));
  assert.ok(excerptLine.includes('…'), '截断处有省略号');
  assert.equal(excerptLine.replace(/^>\s*/, '').replace(/…$/, '').length, 199, '前 200 字（含省略号）');

  // 提示要在引用块内部（> 开头），且排在摘要下面
  const hintIndex = card.split('\n').findIndex((l) => l.includes('字数过多'));
  assert.ok(hintIndex > 0);
  assert.match(card.split('\n')[hintIndex], /^> 字数过多，仅转发前 200 字$/, '缩进在引用块里');
  assert.ok(
    card.split('\n')[hintIndex - 1].trim() === '>',
    '提示和摘要之间空一行',
  );

  // 摘要没超过 200 字时，提示里写实际字数（X 给的 preview_text 本身就是节选）
  const short = formatTweetMarkdown(tweet, cfg, {
    quote: {
      name: '公式',
      text: 'https://x.com/i/article/2',
      images: [],
      article: { title: '短标题', previewText: 'あ'.repeat(120), url: 'https://x.com/i/article/2' },
    },
  });
  assert.match(short, /长文仅节选前 120 字，全文见原帖/);
  assert.doesNotMatch(short, /字数过多/);
});

test('翻译：可切换大模型 / X 自动翻译，失败回退到 X', async () => {
  // 默认走 X
  assert.deepEqual(translateConfig({}).provider, 'x');
  assert.deepEqual(translateConfig({ translate: { provider: 'api' } }).provider, 'api');
  const api = translateConfig({
    translate: {
      provider: 'api',
      api: { displayName: '大肥鱼', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com', apiKey: 'k' },
    },
  }).api;
  assert.equal(api.displayName, '大肥鱼');
  assert.equal(api.timeoutMs, 30000, '没配超时用默认值');

  // 模型返回被 ``` 或「译文：」包裹时要清掉
  assert.equal(cleanTranslation('```\n你好\n```'), '你好');
  assert.equal(cleanTranslation('译文：你好'), '你好');
  assert.equal(cleanTranslation('  你好  '), '你好');

  // 请求体：OpenAI 兼容的 /chat/completions
  const calls = [];
  const fakeRequest = async (url, opts) => {
    calls.push({ url, opts });
    return { status: 200, data: { choices: [{ message: { content: '这是译文' } }] } };
  };
  const out = await translateWithApi('これはテスト', api, { request: fakeRequest });
  assert.equal(out, '这是译文');
  assert.equal(calls[0].url, 'https://api.deepseek.com/chat/completions');
  const body = JSON.parse(calls[0].opts.body);
  assert.equal(body.model, 'deepseek-flash');
  assert.equal(body.messages[1].content, 'これはテスト');
  assert.match(calls[0].opts.headers.authorization, /^Bearer k$/);

  // 接口报错 / 空内容都要抛错（交给上层回退）
  await assert.rejects(
    translateWithApi('x', api, {
      request: async () => ({ status: 400, data: { error: { message: '模型不存在' } } }),
    }),
    /模型不存在/,
  );
  await assert.rejects(
    translateWithApi('x', api, {
      request: async () => ({ status: 200, data: { choices: [{ message: { content: '  ' } }] } }),
    }),
    /没有返回内容/,
  );
  await assert.rejects(translateWithApi('x', {}, { request: fakeRequest }), /配置不全/);

  // poller：API 失败要回退到 X 翻译，并标记 by='X'
  const poller = new Poller({ cfg: baseConfig(), qq: null, store: null, logger: captureLogger() });
  poller.translateTweet = async () => 'X 给的译文';

  const apiCfg = (overrides = {}) => ({
    ...baseConfig(),
    translate: {
      provider: 'api',
      api: { displayName: '大肥鱼', model: 'm', baseUrl: 'https://api.deepseek.com', apiKey: 'k', ...overrides },
    },
  });

  // 大模型可用 → by 用显示名
  poller.request = fakeRequest;
  const ok = await poller.translateBody(apiCfg(), 'これはテスト', '123');
  assert.equal(ok.by, '大肥鱼');
  assert.equal(ok.text, '这是译文');

  // 配置不全 → 抛出后被兜住，回退 X
  const fallback = await poller.translateBody(apiCfg({ apiKey: '' }), 'これはテスト', '123');
  assert.equal(fallback.by, 'X');
  assert.equal(fallback.text, 'X 给的译文');

  // provider=x 时不会调大模型
  const onlyX = await poller.translateBody(
    { ...baseConfig(), translate: { provider: 'x' } },
    'これはテスト',
    '123',
  );
  assert.equal(onlyX.by, 'X');
});

test('翻译标记：大模型显示模型名，X 保持「由X自动翻译」', () => {
  const cfg = baseConfig();
  const tweet = {
    id: 'x:9',
    link: 'https://x.com/a/status/9',
    text: '本文',
    published: new Date('2026-11-04T09:05:00Z'),
    images: [],
    isReply: false,
    isRetweet: false,
  };
  const byModel = formatTweetMarkdown(tweet, cfg, { translatedText: '译文', translateBy: '大肥鱼' });
  assert.match(byModel, /由大肥鱼翻译/);

  const byX = formatTweetMarkdown(tweet, cfg, { translatedText: '译文', translateBy: 'X' });
  assert.match(byX, /由X自动翻译/);

  // 没传 translateBy 也要是 X 的措辞
  const legacy = formatTweetMarkdown(tweet, cfg, { translatedText: '译文' });
  assert.match(legacy, /由X自动翻译/);
});

test('不带协议的裸链接（twitch.tv/xxx）也变成可点击链接', () => {
  const cfg = baseConfig();
  // 短裸链接：原样显示、点开补上 https
  assert.equal(
    linkifyEntities('twitch.tv/fmg_', { longUrlChars: 25 }),
    '[twitch.tv/fmg_](https://twitch.tv/fmg_)',
  );
  // 一行的三行裸链接都能转
  const card = formatTweetMarkdown(
    {
      id: 'x:9',
      link: 'https://x.com/a/status/9',
      text: 'English:\ntwitch.tv/pgl\nArabic:\ntwitch.tv/ires\ntwitch.tv/fmg_',
      author: 'Falcons CS',
      published: new Date('2026-12-05T10:55:00Z'),
      images: [],
      isReply: false,
      isRetweet: false,
    },
    cfg,
    {},
  );
  assert.match(card, /\[twitch\.tv\/pgl\]\(https:\/\/twitch\.tv\/pgl\)/);
  assert.match(card, /\[twitch\.tv\/ires\]\(https:\/\/twitch\.tv\/ires\)/);
  assert.match(card, /\[twitch\.tv\/fmg_\]\(https:\/\/twitch\.tv\/fmg_\)/);
  // 长裸链接同样折叠
  assert.equal(
    linkifyEntities('看 idol-afterschool.com/news/19004?utm=x', { longUrlChars: 25 }),
    '看 [idol-afterschool.com/…](https://idol-afterschool.com/news/19004?utm=x)',
  );
  // 普通文本不能被误判：句点后跟小写、版本号、缩写
  assert.equal(linkifyEntities('Mr.Smith said e.g. hello', { longUrlChars: 25 }), 'Mr.Smith said e.g. hello');
  assert.equal(linkifyEntities('Version 1.2.3 is out', { longUrlChars: 25 }), 'Version 1.2.3 is out');
});

test('超长链接改成「域名/…」的跳转链接，阈值可配', () => {
  const long = 'https://idol-afterschool.com/news/19004?utm_source=twitter&utm_medium=social';
  const short = 'https://t.co/AbCdEf1234';

  assert.equal(urlLinkLabel(long), 'idol-afterschool.com/…');
  assert.equal(urlLinkLabel('https://example.com/'), 'example.com');
  assert.equal(urlLinkLabel('不是链接'), '链接');

  // 超过阈值才处理
  assert.equal(
    linkifyEntities(`详情 ${long}`, { longUrlChars: 50 }),
    `详情 [idol-afterschool.com/…](${long})`,
  );
  // 没超过阈值原样输出
  assert.equal(linkifyEntities(`详情 ${short}`, { longUrlChars: 50 }), `详情 ${short}`);
  // 0 = 关闭
  assert.equal(linkifyEntities(`详情 ${long}`, { longUrlChars: 0 }), `详情 ${long}`);
  // 不传配置也不处理
  assert.equal(linkifyEntities(`详情 ${long}`, {}), `详情 ${long}`);
  // 阈值可以调大
  assert.equal(linkifyEntities(`详情 ${long}`, { longUrlChars: 200 }), `详情 ${long}`);
  // 只有长链接、没有 @/# 时也要处理
  assert.equal(linkifyEntities(long, { longUrlChars: 50 }), `[idol-afterschool.com/…](${long})`);
  // 和标签一起出现时互不影响
  assert.equal(
    linkifyEntities(`${long} #爱美`, { longUrlChars: 50, hashtags: ['爱美'] }),
    `[idol-afterschool.com/…](${long}) [#爱美](https://x.com/hashtag/%E7%88%B1%E7%BE%8E)`,
  );

  // 卡片里生效；关掉就还原
  const cfg = baseConfig();
  cfg.forward.longUrlChars = 50;
  const tweet = {
    id: 'x:3',
    link: 'https://x.com/a/status/3',
    text: `详情 ${long} 谢谢`,
    published: new Date('2026-11-14T10:00:00Z'),
    images: [],
    isReply: false,
    isRetweet: false,
  };
  assert.match(formatTweetMarkdown(tweet, cfg, {}), /\[idol-afterschool\.com\/…\]\(https:/);
  cfg.forward.longUrlChars = 0;
  assert.doesNotMatch(formatTweetMarkdown(tweet, cfg, {}), /\]\(https:\/\/idol-afterschool/);
});

test('译文把标签字改掉时，仍能链回原文标签（#夜行性自論 → #夜行性自论）', () => {
  const original = '『 #愛美 と #千春 の #夜行性自論』';
  const translated = '『#愛美 与 #千春 的 #夜行性自论』';
  const tags = extractHashtags(original);
  assert.deepEqual(tags, ['愛美', '千春', '夜行性自論']);

  assert.equal(similarHashtag('夜行性自论', tags), '夜行性自論');
  assert.equal(similarHashtag('完全不同的标签', tags), null);
  assert.equal(similarHashtag('愛美', tags), '愛美');

  const out = linkifyEntities(translated, { hashtags: tags });
  // 三条都要有链接，且被改字的标签显示回原文
  assert.equal((out.match(/\]\(https:\/\/x\.com\/hashtag\//g) || []).length, 3);
  assert.match(out, /\[#夜行性自論\]\(https:\/\/x\.com\/hashtag\//);
  assert.doesNotMatch(out, /#夜行性自论/);

  // 原文没有的标签：兜底也链上，指向自己
  const extra = linkifyEntities('新增 #テスト', { hashtags: ['愛美'] });
  assert.match(extra, /\[#テスト\]\(https:\/\/x\.com\/hashtag\/%E3%83%86%E3%82%B9%E3%83%88\)/);

  // 标签后面紧跟正文时，只链标签本身，剩下的字留在外面
  const glued = linkifyEntities('#夜行性自论とても楽しみ', { hashtags: ['夜行性自論'] });
  assert.match(glued, /\[#夜行性自論\]\(https:\/\/x\.com\/hashtag\/[^)]+\)とても楽しみ/);
  assert.equal(resolveHashtagRun('夜行性自论とても', ['夜行性自論']).tag, '夜行性自論');
  assert.equal(resolveHashtagRun('夜行性自论とても', ['夜行性自論']).rest, 'とても');
});

test('卡片超长时按行截断，不会切出半截 Markdown', () => {
  const body = `# 标题\n\n${'あ'.repeat(100)}\n\n![图 #600px #400px](qqbot-media://image/v1/ABC)\n\n结尾`;
  const cut = truncateMarkdown(body, 130);
  assert.ok(cut.length <= 131, '不超上限');
  assert.ok(cut.endsWith('…'), '有省略号');
  assert.ok(!/\]\([^)]*$/.test(cut), '没有未闭合的链接');
  assert.ok(!cut.includes('](qqbot-media://image/v1/ABC'), '被截断的图片行整行丢掉');

  assert.equal(truncateMarkdown('短文本', 4000), '短文本', '没超上限原样返回');
  assert.equal(truncateMarkdown('短文本', 0), '短文本', '0 当作不限');
});

test('auto 模式库快满时先回收素材，腾出空间就继续内嵌', async () => {
  const forward = { imageMode: 'auto', mediaInlineUntil: 92, mediaPruneAt: 90, mediaKeep: 60 };
  const qq = new QQClient({ ...baseConfig(), forward }, captureLogger());

  let total = 95;
  let pruneCalls = 0;
  qq.mediaTotal = async () => total;
  qq.pruneMediaIfNeeded = async ({ force } = {}) => {
    pruneCalls += 1;
    if (!force) return 0;
    const freed = total - 60;
    total = 60;
    return freed;
  };

  // 95 ≥ 92：先回收，回收完 60 < 92 → 仍然内嵌
  assert.equal(await qq.wantInlineImages(forward), true);
  assert.equal(pruneCalls, 1);
  assert.equal(total, 60);

  // 库还宽裕时不做多余回收
  pruneCalls = 0;
  total = 20;
  assert.equal(await qq.wantInlineImages(forward), true);
  assert.equal(pruneCalls, 0);

  // 回收也腾不出空间 → 才降级成单独发
  total = 99;
  qq.pruneMediaIfNeeded = async () => 0;
  assert.equal(await qq.wantInlineImages(forward), false);

  // mode 显式设置时不看库容
  assert.equal(await qq.wantInlineImages({ imageMode: 'inline' }), true);
  assert.equal(await qq.wantInlineImages({ imageMode: 'message' }), false);
});

test('引用推文里的视频：卡片留提示，视频单独发（和主推一致）', async () => {
  const cfg = baseConfig();
  const tweet = {
    id: 'x:4',
    link: 'https://x.com/a/status/4',
    text: '主推正文',
    published: new Date('2026-11-19T12:00:00Z'),
    images: [],
    isReply: false,
    isRetweet: false,
  };
  const quoteBase = {
    name: 'AKB48公式',
    text: '引用正文',
    images: [],
    time: '2026-11-18T12:30:00Z',
    link: 'https://x.com/b/status/3',
  };

  // 自带 1 段视频
  const one = formatTweetMarkdown(tweet, cfg, {
    quote: { ...quoteBase, videos: [{ url: 'https://v/a.mp4', variants: [{ url: 'https://v/a.mp4', bitrate: 0 }] }] },
  });
  assert.match(one, /^> 🎬 视频共 1 段，见下条消息$/m);

  // 自带 2 段
  const two = formatTweetMarkdown(tweet, cfg, {
    quote: {
      ...quoteBase,
      videos: [
        { url: 'https://v/a.mp4', variants: [] },
        { url: 'https://v/b.mp4', variants: [] },
      ],
    },
  });
  assert.match(two, /^> 🎬 视频共 2 段，见下 2 条消息$/m);

  // 外链 player 卡片的视频（只有一个直链）
  const card = formatTweetMarkdown(tweet, cfg, {
    quote: { ...quoteBase, videoUrl: 'https://v/card.mp4' },
  });
  assert.match(card, /^> 🎬 视频共 1 段，见下条消息$/m);

  // 没有视频就不出现提示
  const none = formatTweetMarkdown(tweet, cfg, { quote: { ...quoteBase } });
  assert.doesNotMatch(none, /🎬/);

  // poller：把「自带视频 + 卡片视频」摊平成待发列表，顺序是自带优先
  const poller = new Poller({ cfg, qq: null, store: null, logger: captureLogger() });
  const flat = poller.videosOfBlocks(
    { videos: [{ url: 'https://v/a.mp4' }], videoUrl: '' },
    { videos: [], videoUrl: 'https://v/card.mp4' },
    null,
  );
  assert.deepEqual(
    flat.map((v) => v.url),
    ['https://v/a.mp4', 'https://v/card.mp4'],
  );
  assert.ok(flat[1].variants.length === 1, '卡片视频也包成同构形状');

  // prepareQuote 要把 videos 透传出去
  const qq = new QQClient({ ...cfg, forward: { ...cfg.forward } }, captureLogger());
  qq.prepareInlineImages = async () => [];
  const prepared = await qq.prepareQuote(
    { author: 'AKB48公式', text: 't', videos: [{ url: 'https://v/a.mp4', variants: [] }] },
    { photos: false },
  );
  assert.equal(prepared.videos.length, 1);
  assert.equal(prepared.videos[0].url, 'https://v/a.mp4');
});

test('视频文件名用「昵称 日期 时间」，发送时用这个名字', async () => {
  assert.equal(
    videoFileName('秋山由奈', new Date('2026-11-19T14:15:00Z'), 'Asia/Shanghai'),
    '秋山由奈 2026-11-19 22-15.mp4',
  );
  // 非法字符要清掉（Windows 不允许 : / * ? 等）
  assert.equal(
    videoFileName('A/B:C*?', new Date('2026-11-19T14:15:00Z'), 'Asia/Shanghai'),
    'A_B_C__ 2026-11-19 22-15.mp4',
  );
  // 没有作者/时间也不该出现空名字
  assert.equal(videoFileName('', null, 'Asia/Shanghai'), '视频.mp4');
  assert.ok(videoFileName('x'.repeat(200), new Date(), 'Asia/Shanghai').length <= 90);

  // poller 给主推视频命名：昵称取原推作者，时间取原推发布时间
  const poller = new Poller({ cfg: baseConfig(), qq: null, store: null, logger: captureLogger() });
  const named = poller.nameVideos(
    [{ url: 'https://v/a.mp4', variants: [] }],
    '秋山由奈',
    new Date('2026-11-19T14:15:00Z'),
    'Asia/Shanghai',
  );
  assert.equal(named[0].fileName, '秋山由奈 2026-11-19 22-15.mp4');

  // 引用块的视频用引用作者的昵称 / 时间
  const blockVideos = poller.videosOfBlocks(
    {
      name: 'AKB48公式',
      time: '2026-11-18T12:30:00Z',
      videos: [{ url: 'https://v/b.mp4', variants: [] }],
      videoUrl: 'https://v/card.mp4',
    },
    null,
  );
  assert.deepEqual(
    blockVideos.map((v) => v.fileName),
    ['AKB48公式 2026-11-18 20-30.mp4', 'AKB48公式 2026-11-18 20-30.mp4'],
  );

  // deliver 上传时用的是 video.fileName（不是 twimg 的原始文件名）
  const uploaded = [];
  const { server, port } = await startMockQq(() => {});
  try {
    const cfg = baseConfig({
      qq: { apiBase: `http://127.0.0.1:${port}`, tokenBase: `http://127.0.0.1:${port}` },
    });
    const qq = new QQClient(cfg, captureLogger());
    qq.downloadBinary = async () => ({ buffer: Buffer.from('v'), name: '_nkCj6IHB1G6TxvM.mp4' });
    qq.uploadGroupFileBuffer = async (_g, _buf, name) => {
      uploaded.push(name);
      return 'FILE_V';
    };
    await qq.deliver('G', 'text', [], {
      sendImages: false,
      style: 'markdown',
      markdownImage: false,
      markdownBuilder: () => '# card',
      videos: [
        {
          url: 'https://video.twimg.com/a.mp4',
          variants: [{ url: 'https://video.twimg.com/a.mp4', bitrate: 0 }],
          fileName: '秋山由奈 2026-11-19 22-15.mp4',
        },
      ],
    });
    assert.deepEqual(uploaded, ['秋山由奈 2026-11-19 22-15.mp4']);
  } finally {
    server.close();
  }
});

test('会话里混进来的「别人的推文」不会当成账号自己发的', () => {
  // 时间线里只有本账号发的、以及他转推的才算数
  assert.equal(
    isOwnTimelineItem({ link: 'https://x.com/yunachan_akb48/status/1', isRetweet: false }, 'yunachan_akb48'),
    true,
  );
  assert.equal(
    isOwnTimelineItem({ link: 'https://x.com/az_yuki_xxx/status/2', isRetweet: false }, 'yunachan_akb48'),
    false,
    '别人的推（会话父推）不算',
  );
  assert.equal(
    isOwnTimelineItem({ link: 'https://x.com/az_yuki_xxx/status/3', isRetweet: true }, 'yunachan_akb48'),
    true,
    '转推别人的保留',
  );

  // 作者名以推文本身为准，不能被账号 displayName 顶掉
  const tweet = toTweet(
    {
      id: 'x:9',
      link: 'https://x.com/az_yuki_xxx/status/9',
      text: '@yunachan_akb48 那时候谢谢你为我应援啦',
      author: '八木愛月 (AKB48)',
      published: '2026-11-19T08:21:00Z',
      isReply: true,
    },
    { displayName: '秋山由奈' },
  );
  assert.equal(tweet.author, '八木愛月 (AKB48)');

  const cfg = baseConfig();
  cfg.x.displayName = '秋山由奈';
  const card = formatTweetMarkdown(tweet, cfg, {});
  assert.match(card, /八木愛月 \(AKB48\)/, '头部用推文作者');
  assert.doesNotMatch(card.split('\n')[0], /秋山由奈/);

  // 没有作者信息时才回退到配置里的名字
  const fallback = toTweet({ id: 'x:8', link: 'https://x.com/a/status/8', text: 't' }, { displayName: '秋山由奈' });
  assert.equal(fallback.author, '秋山由奈');
});

test('指令解析：/回复 开 与 /转贴 关 作用于全部已订阅账号', () => {
  // 不带账号：批量
  const bulk = parseItemToggle(normalizeCommand('/回复 开'));
  assert.deepEqual(
    { kind: bulk.kind, bulk: bulk.bulk, wantOn: bulk.wantOn, account: bulk.account },
    { kind: 'replies', bulk: true, wantOn: true, account: '' },
  );
  const bulkOff = parseItemToggle(normalizeCommand('/转贴 关'));
  assert.equal(bulkOff.kind, 'retweets');
  assert.equal(bulkOff.bulk, true);
  assert.equal(bulkOff.wantOn, false);

  // 带账号：单个
  const single = parseItemToggle(normalizeCommand('/转贴 hina 关'));
  assert.equal(single.bulk, false);
  assert.equal(single.account, 'hina');
  assert.equal(single.wantOn, false);

  const english = parseItemToggle(normalizeCommand('/回复 aimi on'));
  assert.equal(english.account, 'aimi');
  assert.equal(english.wantOn, true);

  // 只发指令名：查看状态（bulk 与 account 都空）
  const status = parseItemToggle(normalizeCommand('/转贴'));
  assert.equal(status.bulk, false);
  assert.equal(status.account, '');
  assert.equal(status.toggle, '');

  // 不是这条指令
  assert.equal(parseItemToggle(normalizeCommand('/翻译 开')), null);
  assert.equal(parseItemToggle(normalizeCommand('/订阅 hina')), null);
});

test('状态列表只列已订阅的账号，格式固定', () => {
  const text = formatItemStatus({
    kindName: '转贴',
    verb: '转贴',
    subs: ['yuna', 'ami', 'aimi', 'reo', 'hina'],
    names: {
      yuna: '秋山由奈',
      ami: '前島亜美_Official',
      aimi: '爱美/AIMI',
      reo: '倉知玲鳳',
      hina: '青木阳菜',
    },
    flags: { yuna: true, ami: true, aimi: true, reo: false, hina: true },
  });

  assert.equal(
    text,
    [
      'ℹ️ 当前已订阅的「转贴」转发状态：',
      '  ✅ yuna · 秋山由奈',
      '  ✅ ami · 前島亜美_Official',
      '  ✅ aimi · 爱美/AIMI',
      '  🔕 reo · 倉知玲鳳',
      '  ✅ hina · 青木阳菜',
      '',
      '用法：/转贴 <账号> 开|关',
      '      /转贴 开|关（批量）',
    ].join('\n'),
  );
  // 没订阅的账号不出现在列表里
  assert.doesNotMatch(text, /未订阅/);

  // 一个都没订阅时的提示
  const empty = formatItemStatus({ kindName: '回复', verb: '回复' });
  assert.match(empty, /本会话还没订阅任何账号/);
  assert.match(empty, /\/回复 开\|关（批量）/);
});

test('回复对象是自己时，「↩ 回复」写「自己」', () => {
  const cfg = baseConfig();
  cfg.x.displayName = '青木阳菜';
  cfg.accounts = [
    { key: 'hina', handle: 'aoki__hina', displayName: '青木阳菜' },
    { key: 'yuna', handle: 'yunachan_akb48', displayName: '秋山由奈' },
  ];
  const poller = new Poller({ cfg, qq: null, store: null, logger: captureLogger() });
  const hina = poller.accountCfg(cfg.accounts[0]);

  // 自己回自己 → 自己
  assert.equal(poller.replyToLabel(hina, 'aoki__hina'), '自己');
  assert.equal(poller.replyToLabel(hina, '@aoki__hina'), '自己');
  // 别的账号保持 handle 原样（昵称由回复上下文提供）
  assert.equal(poller.replyToLabel(hina, 'yunachan_akb48'), 'yunachan_akb48');
  assert.equal(poller.replyToLabel(hina, 'azuki_yagi0322'), 'azuki_yagi0322');
  assert.equal(poller.replyToLabel(hina, ''), '');

  const tweet = {
    id: 'x:1',
    link: 'https://x.com/aoki__hina/status/1',
    text: '正文',
    author: '青木阳菜',
    published: new Date('2026-11-20T10:00:00Z'),
    images: [],
    isReply: true,
    replyTo: 'aoki__hina',
  };

  // 有回复上下文时也写「自己」（不能又被上下文里的作者名覆盖）
  const withContext = formatTweetMarkdown(tweet, cfg, {
    replyTo: '自己',
    replyContext: { name: '青木阳菜', text: '原推正文', link: 'https://x.com/aoki__hina/status/0' },
  });
  assert.match(withContext, /^\*\*↩ 回复 自己\*\*$/m);
  assert.doesNotMatch(withContext, /↩ 回复 青木阳菜/);

  // 没有上下文时同样是「自己」
  const withoutContext = formatTweetMarkdown(tweet, cfg, { replyTo: '自己' });
  assert.match(withoutContext, /^\*\*↩ 回复 自己\*\*$/m);

  // 回复别人时仍用对方昵称
  const other = formatTweetMarkdown(
    { ...tweet, replyTo: 'azuki_yagi0322' },
    cfg,
    {
      replyTo: '八木愛月（AKB48）',
      replyContext: { name: '八木愛月（AKB48）', text: 'x', link: 'https://x.com/azuki_yagi0322/status/0' },
    },
  );
  assert.match(other, /^\*\*↩ 回复 八木愛月（AKB48）\*\*$/m);
});

test('回复正文开头的 @被回复人 会去掉（译文也去掉）', () => {
  const cfg = baseConfig();
  const body = '@airi_sato0624 https://x.com/airi_sato0624 可爱(*´`)♡';
  const reply = {
    id: 'x:2',
    link: 'https://x.com/a/status/2',
    text: body,
    author: '某成员',
    published: new Date('2026-11-20T12:00:00Z'),
    images: [],
    isReply: true,
    replyTo: 'airi_sato0624',
  };

  // 原文
  const plain = formatTweetMarkdown(reply, cfg, {});
  assert.doesNotMatch(plain, /@airi_sato0624/, '正文开头的 mention 要去掉');
  assert.match(plain, /https:\/\/x\.com\/airi_sato0624/, '正文里的链接保留');
  assert.match(plain, /可爱/, '正文内容保留');

  // 译文（LLM 也会把开头的 @ 带上）
  const translated = formatTweetMarkdown(reply, cfg, {
    translatedText: body,
    translateBy: '大肥鱼',
  });
  assert.doesNotMatch(translated, /@airi_sato0624/);
  assert.match(translated, /可爱/);

  // 不是回复时，开头的 @ 是正文的一部分，不能删
  const normal = {
    ...reply,
    isReply: false,
    replyTo: '',
    text: '@airi_sato0624 你好',
  };
  const kept = formatTweetMarkdown(normal, cfg, {});
  assert.match(kept, /@airi_sato0624/);
});

test('推广判定：PROMO/OK 解析、缺配置报错、判定失败按非推广', async () => {
  const api = {
    displayName: '大肥鱼',
    model: 'm',
    baseUrl: 'https://api.test',
    apiKey: 'k',
    timeoutMs: 5000,
  };

  const fake = (content, status = 200) => async () => ({
    status,
    data: { choices: [{ message: { content } }] },
  });

  assert.deepEqual(
    (await classifyPromo('买它！优惠券码 ABC', api, { request: fake('PROMO') })).promo,
    true,
  );
  assert.deepEqual((await classifyPromo('今天的演出谢谢大家', api, { request: fake('OK') })).promo, false);
  // 模型多输出标点/小写也能认
  assert.equal((await classifyPromo('x', api, { request: fake(' promo. ') })).promo, true);
  // 空内容当非推广
  assert.equal((await classifyPromo('   ', api, { request: fake('PROMO') })).promo, false);
  // 配置不全要抛错
  await assert.rejects(classifyPromo('x', {}, { request: fake('OK') }), /需要大模型配置/);
  // 接口报错要抛错
  await assert.rejects(
    classifyPromo('x', api, { request: async () => ({ status: 500, data: { error: { message: 'boom' } } }) }),
    /boom/,
  );

  // poller.checkPromo：provider=x 直接跳过；接口失败按非推广
  const poller = new Poller({ cfg: baseConfig(), qq: null, store: null, logger: captureLogger() });
  const noLlm = await poller.checkPromo({ ...baseConfig(), translate: { provider: 'x' } }, '文本');
  assert.equal(noLlm.promo, false);
  assert.equal(noLlm.skipped, true);

  poller.request = async () => ({ status: 500, data: { error: { message: 'down' } } });
  const failed = await poller.checkPromo(
    { ...baseConfig(), translate: { provider: 'api', api } },
    '文本',
  );
  assert.equal(failed.promo, false);
  assert.match(failed.error, /down/);
});

test('store：推广开关默认开，只有显式关才需要过滤', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'x2qq-'));
  const store = new Store(join(dir, 'state.json'));
  await store.load();
  store.addGroup('G', { enabled: true });

  assert.equal(store.isPromoOn('G'), true, '默认照常转发推广');
  assert.equal(store.wantsPromoFilter('G'), false);

  store.setPromo('G', false);
  assert.equal(store.isPromoOn('G'), false);
  assert.equal(store.wantsPromoFilter('G'), true);

  store.setPromo('G', true);
  assert.equal(store.wantsPromoFilter('G'), false);
  // 未登记的会话不算需要过滤
  assert.equal(store.wantsPromoFilter('NOPE'), false);
});

test('推广过滤：/推广 关 的会话不推推广内容，其它会话照推', async () => {
  const api = { displayName: '大肥鱼', model: 'm', baseUrl: 'https://api.test', apiKey: 'k' };

  async function run({ promo, filterOn }) {
    const dir = await mkdtemp(join(tmpdir(), 'x2qq-'));
    const feed = join(dir, 'feed.json');
    await writeFile(
      feed,
      JSON.stringify({
        version: 'https://jsonfeed.org/version/1.1',
        items: [
          {
            id: 'h1',
            url: 'https://x.com/yunachan_akb48/status/1234567890',
            title: '新推文一条',
            date_published: '2026-11-20T12:00:00.000Z',
          },
        ],
      }),
      'utf8',
    );

    const sent = [];
    const { server, port } = await startMockQq((url) => sent.push(url));
    try {
      const cfg = baseConfig({
        file: feed,
        qq: { apiBase: `http://127.0.0.1:${port}`, tokenBase: `http://127.0.0.1:${port}` },
      });
      cfg.translate = { provider: 'api', api };

      const store = new Store(join(dir, 'state.json'));
      await store.load();
      store.addGroup('GROUP_FILTER', { enabled: true });
      store.setAccountSub('GROUP_FILTER', 'default', true);
      if (filterOn) store.setPromo('GROUP_FILTER', false);
      store.addGroup('GROUP_ALL', { enabled: true });
      store.setAccountSub('GROUP_ALL', 'default', true);

      const poller = new Poller({
        cfg,
        qq: new QQClient(cfg, captureLogger()),
        store,
        logger: captureLogger(),
        request,
      });
      let calls = 0;
      poller.checkPromo = async () => {
        calls += 1;
        return { promo };
      };
      await poller.tick();
      return { sent, calls, store };
    } finally {
      server.close();
    }
  }

  // 判定为推广：过滤会话不推，另一个照推；只调一次大模型
  const promo = await run({ promo: true, filterOn: true });
  assert.equal(promo.calls, 1, '有会话需要过滤才判定，且每条只判一次');
  assert.ok(promo.sent.some((u) => u.includes('GROUP_ALL')), '没开过滤的会话照推');
  assert.ok(!promo.sent.some((u) => u.includes('GROUP_FILTER')), '开了过滤的会话不推推广');

  // 判定不是推广：两个会话都推
  const normal = await run({ promo: false, filterOn: true });
  assert.ok(normal.sent.some((u) => u.includes('GROUP_ALL')));
  assert.ok(normal.sent.some((u) => u.includes('GROUP_FILTER')));

  // 没人开过滤：根本不去判定
  const noFilter = await run({ promo: true, filterOn: false });
  assert.equal(noFilter.calls, 0, '没有会话订阅过滤时不该发去判断');
  assert.ok(noFilter.sent.some((u) => u.includes('GROUP_ALL')));
});

test('推广判定只看主推正文，引用和父推不参与', () => {
  const poller = new Poller({ cfg: baseConfig(), qq: null, store: null, logger: captureLogger() });

  const display = {
    text: '今日のライブ最高だった！',
    quote: { text: '激安セール開催！クーポンコードで20%OFF' },
    replyTo: { text: '抽選でプレゼント' },
  };
  const tweet = { text: '（时间线里的原始文本）' };

  // 只取主推正文，引用 / 父推都不进判定文本
  assert.equal(poller.promoSourceText(display, tweet), '今日のライブ最高だった！');
  assert.doesNotMatch(poller.promoSourceText(display, tweet), /セール|プレゼント/);

  // 没有 displayTweet 时退回 tweet.text
  assert.equal(poller.promoSourceText(null, tweet), '（时间线里的原始文本）');
  // 都没有就给空串
  assert.equal(poller.promoSourceText(null, null), '');
});

test('标签边界和 X 一致：数字开头的 #17公開されました 不算标签', () => {
  // X 的 entities 里只有 #前島亜美、#あみラボ
  assert.deepEqual(extractHashtags('11月回#17公開されました📢📢\n\n#前島亜美\n#あみラボ'), [
    '前島亜美',
    'あみラボ',
  ]);

  const cfg = baseConfig();
  const tweet = {
    id: 'x:3',
    link: 'https://x.com/a/status/3',
    text: '11月回#17公開されました📢📢\n\n#前島亜美\n#あみラボ',
    author: '【番組公式】前島亜美のAMILAB.',
    published: new Date('2026-11-29T10:36:00Z'),
    images: [],
    isReply: false,
    isRetweet: false,
  };

  // 有 X entities 时以它为准
  const card = formatTweetMarkdown(tweet, cfg, { hashtags: ['前島亜美', 'あみラボ'] });
  assert.match(card, /^11月回#17公開されました/m, '#17… 保持纯文本');
  assert.doesNotMatch(card, /\[#17公開/);
  assert.match(card, /\[#前島亜美\]\(https:\/\/x\.com\/hashtag\//);
  assert.match(card, /\[#あみラボ\]\(https:\/\/x\.com\/hashtag\//);

  // 没有 entities 时退回正则，也不能把 #17… 当标签
  const fallback = formatTweetMarkdown(tweet, cfg, {});
  assert.doesNotMatch(fallback, /\[#17公開/);
  assert.match(fallback, /\[#前島亜美\]/);

  // 转推：标签要从被转推那条取
  const wrapped = {
    tweet_results: {
      result: {
        __typename: 'Tweet',
        rest_id: '1',
        legacy: {
          full_text: 'RT @AmilabNiconico: 番組のお知らせ',
          entities: { user_mentions: [{ screen_name: 'AmilabNiconico' }] },
          retweeted_status_result: {
            result: {
              __typename: 'Tweet',
              legacy: {
                full_text: '#前島亜美\n#あみラボ',
                entities: { hashtags: [{ text: '前島亜美' }, { text: 'あみラボ' }] },
              },
            },
          },
        },
      },
    },
  };
  assert.deepEqual(extractEntityHashtags(wrapped), ['前島亜美', 'あみラボ']);
  // 没有 entities 时返回空数组，让渲染层退回正则
  assert.deepEqual(extractEntityHashtags({ legacy: { full_text: 'x' } }), []);
});

test('queryId 抓不到时退回内置兜底表，抓得到时用新抓的', async () => {
  const mk = (request) =>
    new XCookieClient(
      { net: { xCookie: 'auth_token=abc' } },
      { request, logger: captureLogger(), stateFile: null },
    );

  // 内置表至少要覆盖代码里用到的 4 个操作
  for (const op of ['UserByScreenName', 'TweetResultByRestId', 'UserTweets', 'UserRepliesTimeline']) {
    assert.ok(BUILTIN_QUERY_IDS[op], `内置表缺少 ${op}`);
  }

  // 1) 首页没有前端 js 包（X 现在的未登录壳页）→ 退回内置表，不抛错
  const noBundles = mk(async () => ({ status: 200, text: '<html>no bundles here</html>' }));
  const ids = await noBundles.refreshQueryIds();
  assert.equal(ids.UserTweets, BUILTIN_QUERY_IDS.UserTweets);
  assert.equal(ids.UserRepliesTimeline, BUILTIN_QUERY_IDS.UserRepliesTimeline);

  // 2) 首页里有包 → 用抓到的值覆盖内置表，缺的操作仍用内置补
  const html = `<script src="https://abs.twimg.com/responsive-web/client-web/main.abc123.js"></script>`;
  const bundle = 'var a={queryId:"NEWID_TWEETS",operationName:"UserTweets"},b={operationName:"UserByScreenName",queryId:"NEWID_USER"};';
  const scraped = mk(async (url) => {
    if (String(url).endsWith('.js')) return { status: 200, text: bundle };
    return { status: 200, text: html };
  });
  const got = await scraped.refreshQueryIds();
  assert.equal(got.UserTweets, 'NEWID_TWEETS');
  assert.equal(got.UserByScreenName, 'NEWID_USER');
  // 包里没出现的操作，用内置表补上
  assert.equal(got.TweetResultByRestId, BUILTIN_QUERY_IDS.TweetResultByRestId);
  assert.equal(got.UserRepliesTimeline, BUILTIN_QUERY_IDS.UserRepliesTimeline);

  // 3) 已有缓存时不覆盖，只补缺失
  const withCache = mk(async () => ({ status: 200, text: '<html></html>' }));
  withCache.queryIds = { UserTweets: 'CACHED', UserByScreenName: 'CACHED_USER' };
  await withCache.ensureQueryIds();
  assert.equal(withCache.queryIds.UserTweets, 'CACHED');
  assert.equal(withCache.queryIds.UserRepliesTimeline, BUILTIN_QUERY_IDS.UserRepliesTimeline);
});

test('页脚时间是「日期，时间」格式（全角逗号）', () => {
  assert.equal(formatFooterTime(new Date('2026-11-06T11:48:00Z'), 'Asia/Shanghai'), '2026-11-06，19:48');

  const cfg = baseConfig();
  const tweet = {
    id: 'x:7',
    link: 'https://x.com/a/status/7',
    text: '正文',
    published: new Date('2026-11-06T11:48:00Z'),
    images: [],
    isReply: false,
    isRetweet: false,
  };
  const card = formatTweetMarkdown(tweet, cfg, {
    quote: { name: '对方', text: '引用正文', link: 'https://x.com/b/status/6', time: '2026-11-05T13:20:00Z' },
  });
  assert.match(card, /2026-11-06，19:48｜\[查看原帖 ↗\]/);
  assert.match(card, /2026-11-05，21:20｜\[查看原帖 ↗\]/, '引用块页脚同样格式');
  assert.doesNotMatch(card, /2026-11-06 19:48｜/, '不再是空格分隔');
  // 「转帖于」那一行保持原样
  const reposted = formatTweetMarkdown(tweet, cfg, {
    repost: { name: '某人', time: new Date('2026-11-06T12:00:00Z') },
  });
  assert.match(reposted, /> 转帖于 2026-11-06，20:00/, '转帖行也用同一个格式');
});

test('横幅式的分隔线（￣ ー ─ === ---）不会把上一行变成标题', () => {
  const cfg = baseConfig();
  // 日文推文常用 ￣ ￣ ￣ 做分隔；不挡住的话 QQ 会把上一行当 setext 标题
  const tweet = {
    id: 'x:8',
    link: 'https://x.com/a/status/8',
    text: '🪐AIMI ASIA TOUR 2026「STAR RISING」🪐\n￣￣￣￣￣￣￣￣￣￣\nありがとうございました🎤',
    published: new Date('2026-11-07T12:00:00Z'),
    images: [],
    isReply: false,
    isRetweet: false,
  };

  for (const line of ['￣￣￣￣￣', 'ーーーー', '────────', '---', '===']) {
    assert.ok(
      escapeMarkdownText(line).startsWith('\u200B'),
      `${line} 应该被零宽空格挡住`,
    );
  }
  // 普通文本不受影响
  assert.equal(escapeMarkdownText('ありがとう🎤'), 'ありがとう🎤');
  assert.equal(escapeMarkdownText('— 分隔 —'), '— 分隔 —');

  const card = formatTweetMarkdown(tweet, cfg, {});
  const ruleLine = card.split('\n').find((l) => l.includes('￣'));
  assert.ok(ruleLine.startsWith('\u200B'), '卡片里的分隔线也要被挡住');
  assert.ok(card.includes('🪐AIMI ASIA TOUR 2026「STAR RISING」🪐'), '标题行原样保留');
});

test('译文把标签和后面汉字粘在一起时，标签范围按原文来', () => {
  const original = '#SAF2026 #早稲田祭 お疲れ様でした！';
  // X 的译文会吃掉标签后面的空格，汉字直接贴上
  const translated = '#SAF2026 #早稲田祭感谢大家的辛勤付出！';

  const tags = extractHashtags(original);
  assert.deepEqual(tags, ['SAF2026', '早稲田祭']);

  const fixed = linkifyEntities(translated, { hashtags: tags });
  assert.match(fixed, /\[#早稲田祭\]\(https:\/\/x\.com\/hashtag\/[^)]+\)感谢大家的辛勤付出！/);

  // 不传原文标签时会把后面整句吞进链接（旧行为，留个对照）
  assert.match(linkifyEntities(translated), /\[#早稲田祭感谢大家的辛勤付出\]/);

  // 渲染层：正文和译文都给出来时，用的是原文的标签边界
  const cfg = baseConfig();
  const tweet = {
    id: 'x:9',
    link: 'https://x.com/a/status/9',
    text: original,
    published: new Date('2026-11-07T10:49:00Z'),
    images: [],
    isReply: false,
    isRetweet: false,
  };
  const card = formatTweetMarkdown(tweet, cfg, { translatedText: translated });
  assert.match(card, /\[#早稲田祭\]\(https:\/\/x\.com\/hashtag\/[^)]+\)感谢/);
  assert.doesNotMatch(card, /\[#早稲田祭感谢/);

  // 引用块里的译文同理
  const quoted = formatTweetMarkdown(tweet, cfg, {
    quote: { name: '对方', text: original, link: 'https://x.com/b/status/8' },
    translatedQuoteText: translated,
  });
  assert.match(quoted, /\[#早稲田祭\]\(https:\/\/x\.com\/hashtag\/[^)]+\)感谢/);
  assert.doesNotMatch(quoted, /\[#早稲田祭感谢/);
});

test('正文里的 @提及 和 #标签 变成可点击链接（主推 / 引用 / 回复都生效）', () => {
  // 基本替换
  assert.equal(
    linkifyMentions('引用先は（@kurachire0123）まで'),
    '引用先は（[@kurachire0123](https://x.com/kurachire0123)）まで',
  );
  // 邮箱、URL 里的 @ 不动
  assert.equal(linkifyMentions('联系 foo@bar.com'), '联系 foo@bar.com');
  assert.equal(linkifyMentions('见 https://x.com/@someone'), '见 https://x.com/@someone');
  // 中文/假名贴着 @ 不算提及
  assert.equal(linkifyMentions('中@文 と あ@い'), '中@文 と あ@い');
  // 连续 @@ 不重复替换
  assert.equal(linkifyMentions('@a@a'), '@a@a');

  // 标签：和 X 一样链到 hashtag 页
  assert.equal(
    linkifyEntities('#TikTok'),
    '[#TikTok](https://x.com/hashtag/TikTok)',
  );
  assert.equal(
    linkifyEntities('今天 #ハロウィン🎃 快乐'),
    '今天 [#ハロウィン](https://x.com/hashtag/%E3%83%8F%E3%83%AD%E3%82%A6%E3%82%A3%E3%83%B3)🎃 快乐',
    'emoji 不算进标签',
  );
  assert.equal(linkifyEntities('##标题'), '##标题', '标题语法不算标签');
  assert.equal(linkifyEntities('abc#def'), 'abc#def', '紧贴字母不算标签');
  assert.equal(
    linkifyEntities('见 https://x.com/i/hashtag/foo'),
    '见 https://x.com/i/hashtag/foo',
    'URL 里的 # 不动',
  );
  assert.equal(
    linkifyEntities('@a #B'),
    '[@a](https://x.com/a) [#B](https://x.com/hashtag/B)',
    '提及和标签可以同时出现',
  );

  const cfg = baseConfig();
  cfg.forward.timeZone = 'Asia/Shanghai';
  const tweet = {
    id: 'x:1',
    link: 'https://x.com/a/status/1',
    text: '放送延期です。（@kurac hire0123）まで #お詫び',
    published: new Date('2026-11-04T09:05:00Z'),
    images: [],
    isReply: false,
    isRetweet: false,
  };

  // 主推正文
  const main = formatTweetMarkdown(tweet, cfg, {});
  assert.match(main, /\[@kurac\]\(https:\/\/x\.com\/kurac\)/);
  assert.match(main, /\[#お詫び\]\(https:\/\/x\.com\/hashtag\//);

  // 引用块正文
  const quoted = formatTweetMarkdown(tweet, cfg, {
    quote: { name: '对方', text: '問い合わせは @help_jp まで #公式', link: 'https://x.com/b/status/2' },
  });
  assert.match(quoted, /\[@help_jp\]\(https:\/\/x\.com\/help_jp\)/);
  assert.match(quoted, /\[#公式\]\(https:\/\/x\.com\/hashtag\//);

  // 回复上下文
  const replied = formatTweetMarkdown(tweet, cfg, {
    replyContext: { name: '对方', text: '（@kurac hire0123）さんへ #お知らせ' },
  });
  assert.match(replied, /\[@kurac\]\(https:\/\/x\.com\/kurac\)/);
  assert.match(replied, /\[#お知らせ\]\(https:\/\/x\.com\/hashtag\//);
});

test('图片违规时保留卡片排版，用文字标注代替配图', async () => {
  const posted = [];
  let markdownTries = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url === '/app/getAppAccessToken') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: 't', expires_in: 7200 }));
        return;
      }
      const payload = body ? JSON.parse(body) : {};
      if (payload.msg_type === 2) {
        markdownTries += 1;
        if (markdownTries === 1) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 40034006, message: '消息内容违规' }));
          return;
        }
        posted.push(payload.markdown.content);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'm1' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'm2' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    const cfg = baseConfig({
      qq: { apiBase: `http://127.0.0.1:${port}`, tokenBase: `http://127.0.0.1:${port}` },
    });
    const qq = new QQClient(cfg, captureLogger());
    qq.prepareInlineImages = async (photos) =>
      photos.map((p) => ({ url: `qqbot-media://image/v1/${String(p.url).split('/').pop()}`, width: 600, height: 400 }));

    const result = await qq.deliver('G', '文本兜底', [], {
      sendImages: true,
      style: 'markdown',
      markdownImage: true,
      photos: [{ url: 'https://pbs.twimg.com/media/a.jpg' }],
      markdownBuilder: (ctx) =>
        `images=${ctx.images.length} blocked=${ctx.imagesBlocked ? 'yes' : 'no'} n=${ctx.blockedImages || 0}`,
    });

    assert.equal(result.markdown, true, '仍然是一张卡片，而不是纯文本');
    assert.equal(result.imagesBlocked, 1);
    assert.equal(markdownTries, 2, '先带图发一次，被拒后去掉图再发一次');
    assert.match(posted[0], /images=0 blocked=yes n=1/, '第二次的卡片里没有图，但有文字标注');
  } finally {
    server.close();
  }
});

test('单独发的图片被判违规时，补一句文字说明而不是静默吞掉', async () => {
  const texts = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url === '/app/getAppAccessToken') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: 't', expires_in: 7200 }));
        return;
      }
      const payload = body ? JSON.parse(body) : {};
      if (payload.msg_type === 2) {
        texts.push(payload.markdown?.content || '');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'card' }));
        return;
      }
      if (payload.msg_type === 7) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 40034006, message: '消息内容违规' }));
        return;
      }
      if (payload.msg_type === 0) texts.push(payload.content);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'x' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    const cfg = baseConfig({
      qq: { apiBase: `http://127.0.0.1:${port}`, tokenBase: `http://127.0.0.1:${port}` },
    });
    const qq = new QQClient(cfg, captureLogger());
    qq.downloadImage = async () => ({ buffer: Buffer.from('img'), name: 'a.jpg' });
    qq.uploadGroupImageBuffer = async () => 'FILE_INFO';

    const result = await qq.deliver('G', '文本', [], {
      sendImages: true,
      style: 'markdown',
      markdownImage: false,
      photos: [{ url: 'https://pbs.twimg.com/media/a.jpg' }],
      markdownBuilder: (ctx) => `images=${ctx.imageCount}`,
    });

    assert.equal(result.markdown, true);
    assert.equal(result.images, 0);
    assert.equal(result.imagesBlocked, 1);
    assert.ok(
      texts.some((t) => t.includes('**⚠️ 有 1 张配图因内容违规无法发送**')),
      '应该优先以 Markdown 补一条违规提示说明',
    );
  } finally {
    server.close();
  }
});

test('有引用推文时不再补正文链接的预览图（和 X 的展示一致）', () => {
  const poller = new Poller({ cfg: baseConfig(), qq: null, store: null, logger: captureLogger() });
  const acfg = { forward: { originalImage: false } };
  const card = {
    domain: 'youtube.com',
    imageUrl: 'https://pbs.twimg.com/card_img/1/x.jpg',
    width: 1280,
    height: 720,
    videoUrl: '',
  };

  // 有引用：X 只显示引用卡片，正文链接不显示预览图
  assert.deepEqual(poller.buildPhotos({ photos: [], quote: { id: '2' } }, {}, { card }, acfg), {
    photos: [],
    cardSource: '',
  });
  // 没引用：照旧用卡片预览图
  const plain = poller.buildPhotos({ photos: [], quote: null }, {}, { card }, acfg);
  assert.equal(plain.photos.length, 1);
  assert.equal(plain.cardSource, 'youtube.com');
  // 推文自带图片时优先用自己的
  const own = poller.buildPhotos(
    { photos: [{ url: 'https://pbs.twimg.com/media/a.jpg' }], quote: { id: '2' } },
    {},
    { card },
    acfg,
  );
  assert.equal(own.photos.length, 1);
  assert.equal(own.cardSource, '');

  // 视频卡同理
  assert.deepEqual(
    poller.videosWithCard({ videos: [], quote: { id: '2' } }, { card: { videoUrl: 'https://v/x.mp4' } }),
    [],
  );
  assert.equal(
    poller.videosWithCard({ videos: [], quote: null }, { card: { videoUrl: 'https://v/x.mp4' } }).length,
    1,
  );
});

test('群指令匹配：@占位符、空格、大小写都能识别', () => {
  assert.equal(normalizeCommand('<@!BOT123> 订阅'), '订阅');
  assert.equal(matchKeyword('<@!BOT123> 订阅', DEFAULT_COMMANDS.enable), true);
  assert.equal(matchKeyword('  订阅  ', DEFAULT_COMMANDS.enable), true);
  assert.equal(matchKeyword('RSS ON', DEFAULT_COMMANDS.enable), true);
  assert.equal(matchKeyword('订阅 @yunachan_akb48', DEFAULT_COMMANDS.enable), true);
  assert.equal(matchKeyword('退订', DEFAULT_COMMANDS.disable), true);
  assert.equal(matchKeyword('今天天气怎么样', DEFAULT_COMMANDS.enable), false);
  assert.equal(matchKeyword('你好', DEFAULT_COMMANDS.disable), false);
});

test('拿不到发布时间的推文跳过，不会当成刚发的补推', async () => {
  // GraphQL 里 TweetWithVisibilityResults 之类的包裹节点若没解包，就没有 created_at
  const wrapper = {
    __typename: 'TweetWithVisibilityResults',
    tweet: {
      __typename: 'Tweet',
      rest_id: '1900000000000000001',
      legacy: { created_at: 'Tue Jun 30 14:44:06 +0000 2026', full_text: '6 月的推文' },
      core: { user_results: { result: { core: { name: '爱美', screen_name: 'aimi_sound' } } } },
    },
  };
  const unwrapped = xTweetToItem({ tweet_results: { result: wrapper } }, 'aimi_sound');
  assert.equal(unwrapped.id, 'x:1900000000000000001');
  assert.equal(unwrapped.published, '2026-06-30T14:44:06.000Z', '解包后拿得到真实时间');
  assert.equal(unwrapped.text, '6 月的推文');

  // 真没有 created_at：留空，绝不拿当前时间顶替
  const noDate = xTweetToItem(
    { tweet_results: { result: { __typename: 'Tweet', rest_id: '999', legacy: { full_text: '没有时间' } } } },
    'x',
  );
  assert.equal(noDate.published, '');
  assert.equal(toTweet(noDate, { displayName: 'x' }).published, undefined);

  // tick 里这类条目不推送、只标记已读
  const dir = await mkdtemp(join(tmpdir(), 'x2qq-'));
  const rssFile = join(dir, 'feed.json');
  await writeFile(
    rssFile,
    JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      items: [{ id: 'h9', url: 'https://x.com/a/status/1900000000000000009', title: '没有时间的推文' }],
    }),
    'utf8',
  );

  const sent = [];
  const { server, port } = await startMockQq((url) => sent.push(url));
  try {
    const cfg = baseConfig({
      file: rssFile,
      qq: { apiBase: `http://127.0.0.1:${port}`, tokenBase: `http://127.0.0.1:${port}` },
    });
    const store = new Store(join(dir, 'state.json'));
    await store.load();
    store.addGroup('GROUP_ON', { enabled: true });

    const qq = new QQClient(cfg, captureLogger());
    const poller = new Poller({ cfg, qq, store, logger: captureLogger(), request });
    const result = await poller.tick();

    assert.equal(result.sent, 0, '没有发布时间的推文不推');
    assert.equal(sent.length, 0);
  } finally {
    server.close();
  }
});

test('只推送给已开启推送的群', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'x2qq-'));
  const rssFile = join(dir, 'feed.json');
  await writeFile(
    rssFile,
    JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      items: [
        {
          id: 'h1',
          url: 'https://x.com/yunachan_akb48/status/1234567890',
          title: '新推文一条',
          date_published: '2026-10-27T01:03:00.000Z',
        },
      ],
    }),
    'utf8',
  );

  const sent = [];
  const { server, port } = await startMockQq((url) => sent.push(url));

  try {
    const cfg = baseConfig({
      file: rssFile,
      qq: { apiBase: `http://127.0.0.1:${port}`, tokenBase: `http://127.0.0.1:${port}` },
    });
    const store = new Store(join(dir, 'state.json'));
    await store.load();
    store.addGroup('GROUP_OFF', { enabled: false });
    store.addGroup('GROUP_ON', { enabled: true });

    const qq = new QQClient(cfg, captureLogger());
    const poller = new Poller({ cfg, qq, store, logger: captureLogger(), request });
    const result = await poller.tick();

    assert.equal(result.sent, 1);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /GROUP_ON/);
    assert.ok(!sent.some((u) => u.includes('GROUP_OFF')), '未开启的群不应收到推送');
  } finally {
    server.close();
  }
});

test('指令参数解析与账号匹配', () => {
  const accounts = [
    { key: 'yuna', handle: 'yunachan_akb48', displayName: '秋山由奈' },
    { key: 'ami', handle: '_maeshima_ami', displayName: '前島亜美' },
  ];
  assert.equal(extractCommandArg('/订阅 yuna', DEFAULT_COMMANDS.enable), 'yuna');
  assert.equal(extractCommandArg('订阅', DEFAULT_COMMANDS.enable), '');
  assert.equal(extractCommandArg('你好', DEFAULT_COMMANDS.enable), null);
  assert.equal(resolveAccount(accounts, 'yuna')?.key, 'yuna');
  assert.equal(resolveAccount(accounts, '@Yunachan_AKB48')?.key, 'yuna');
  assert.equal(resolveAccount(accounts, '前島')?.key, 'ami');
  assert.equal(resolveAccount(accounts, '不存在'), null);
});

test('群只收到自己订阅的账号', () => {
  const store = new Store('unused.json');
  store.groups = [
    { openid: 'A', enabled: true, accounts: ['yuna'] },
    { openid: 'B', enabled: true, accounts: ['ami'] },
    { openid: 'C', enabled: false, accounts: ['yuna'] },
  ];
  const poller = new Poller({
    cfg: baseConfig(),
    qq: null,
    store,
    logger: captureLogger(),
    request,
  });
  assert.deepEqual(
    poller.groupsFor({ key: 'yuna' }).map((g) => g.openid),
    ['A'],
  );
  assert.deepEqual(
    poller.groupsFor({ key: 'ami' }).map((g) => g.openid),
    ['B'],
  );
});

test('转推指令：能从 id / 链接里取出推文 id', () => {
  assert.equal(parseTweetId('2115790539924918461'), '2115790539924918461');
  assert.equal(
    parseTweetId('https://x.com/yunachan_akb48/status/2115790539924918461?s=20'),
    '2115790539924918461',
  );
  assert.equal(
    parseTweetId('https://twitter.com/a/status/2115790539924918461'),
    '2115790539924918461',
  );
  assert.equal(parseTweetId(''), '');
  assert.equal(parseTweetId('转推'), '');
  assert.equal(matchKeyword('/转推 2115790539924918461', DEFAULT_COMMANDS.retweet), true);
  assert.equal(
    extractCommandArg('/转推 2115790539924918461', DEFAULT_COMMANDS.retweet),
    '2115790539924918461',
  );
  // 不能和「/最新」「/转贴」互相误判
  assert.equal(matchKeyword('/转推 2115790539924918461', DEFAULT_COMMANDS.latest), false);
  assert.equal(matchKeyword('/转推 2115790539924918461', DEFAULT_COMMANDS.enable), false);
  assert.equal(matchKeyword('/转贴 xaccount1 开', DEFAULT_COMMANDS.retweet), false);
});

test('素材回收：按 cursor 翻页取全库，从最旧的开始删到 mediaKeep', async () => {
  const qq = new QQClient(
    { ...baseConfig(), forward: { mediaPruneAt: 90, mediaKeep: 60 } },
    captureLogger(),
  );
  qq.mediaCacheFile = null;
  qq.mediaCacheLoaded = true;

  const now = Math.floor(Date.now() / 1000);
  // 两页：第 1 页 20 条（新），第 2 页 10 条（旧），total 70 → 要删 10 张（70-60）
  const page1 = Array.from({ length: 20 }, (_, i) => ({
    image_id: `new${i}`,
    url: `qqbot-media://image/v1/new${i}`,
    created_at: String(now - (20 - i) * 60),
  }));
  const page2 = Array.from({ length: 10 }, (_, i) => ({
    image_id: `old${i}`,
    url: `qqbot-media://image/v1/old${i}`,
    created_at: String(now - 86400 - (10 - i) * 60),
  }));
  const deleted = [];
  qq.api = async (method, path) => {
    if (method === 'GET') {
      if (path.includes('cursor=')) return { total: 70, images: page2, next_cursor: '' };
      return { total: 70, images: page1, next_cursor: 'CURSOR2' };
    }
    if (method === 'DELETE') {
      deleted.push(path.split('/')[3]);
      return {};
    }
    return {};
  };

  qq.mediaCache.set('gone', { url: 'qqbot-media://image/v1/old0', at: Date.now() });
  qq.mediaCache.set('kept', { url: 'qqbot-media://image/v1/new19', at: Date.now() });

  const freed = await qq.pruneMediaIfNeeded({ force: true });
  assert.equal(freed, 10, '70 张要删到 60 张');
  assert.equal(deleted.length, 10);
  assert.ok(deleted.includes('old0'), '最旧的先删');
  assert.ok(!deleted.includes('new19'), '最新的不能被删');
  assert.equal(qq.mediaCache.has('gone'), false, '被删掉的缓存要清掉');
  assert.equal(qq.mediaCache.has('kept'), true, '没删的缓存要留着');
});

test('素材回收：配额报错 40035007 时自动回收后重传一次', async () => {
  const qq = new QQClient(
    { ...baseConfig(), forward: { mediaPruneAt: 90, mediaKeep: 60 } },
    captureLogger(),
  );
  qq.mediaCacheFile = null;
  qq.mediaCacheLoaded = true;

  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { etag: '"etag"' });
      res.end('');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const now = Math.floor(Date.now() / 1000);
  const images = Array.from({ length: 20 }, (_, i) => ({
    image_id: `id${i}`,
    url: `qqbot-media://image/v1/img${i}`,
    created_at: String(now - (20 - i) * 60),
  }));
  let prepares = 0;
  let deletes = 0;
  qq.api = async (method, path) => {
    if (method === 'GET') return { total: 100, images, next_cursor: '' };
    if (method === 'DELETE') {
      deletes += 1;
      return {};
    }
    if (path.endsWith('/prepare')) {
      prepares += 1;
      if (prepares === 1) {
        const err = new Error('QQ API 400 [40035007] markdown image quota exceeded');
        err.code = 40035007;
        throw err;
      }
      return { presigned_url: `http://127.0.0.1:${port}/put`, upload_id: 'u1' };
    }
    if (path.endsWith('/complete')) return { url: 'qqbot-media://image/v1/fresh' };
    return {};
  };

  const out = await qq.uploadMarkdownImage(Buffer.from('quota-test'), {});
  assert.equal(out.url, 'qqbot-media://image/v1/fresh', '回收后应该重传成功');
  assert.equal(prepares, 2, 'prepare 应该被调用两次');
  assert.ok(deletes > 0, '重试前应该回收了旧素材');

  await new Promise((r) => server.close(r));
});

test('发消息前核对缓存：库里已经没了的链接会被清掉，不再拿死链去发', async () => {
  const qq = new QQClient({ ...baseConfig(), forward: { mediaCacheHours: 6 } }, captureLogger());
  qq.mediaCacheFile = null;
  qq.mediaCacheLoaded = true;
  qq.mediaCache.set('dead', { url: 'qqbot-media://image/v1/gone', at: Date.now() });
  qq.mediaCache.set('alive', { url: 'qqbot-media://image/v1/here', at: Date.now() });

  qq.api = async (method, path) => {
    if (path.startsWith('/v2/media-images')) {
      return {
        total: 1,
        images: [
          {
            image_id: 'i1',
            url: 'qqbot-media://image/v1/here',
            created_at: String(Date.now() / 1000),
          },
        ],
        next_cursor: '',
      };
    }
    return {};
  };

  const dropped = await qq.verifyMediaCache({ force: true });
  assert.equal(dropped, 1);
  assert.equal(qq.mediaCache.has('dead'), false, '失效的缓存要删掉');
  assert.equal(qq.mediaCache.has('alive'), true, '还在库里的要留着');
});

test('素材缓存带有效期：过期后重新上传，不再引用已失效的链接', async () => {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { etag: '"etag"' });
      res.end('');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  let uploaded = 0;
  const alive = [];
  const stubApi = async (method, path) => {
    if (path.endsWith('/prepare')) {
      return { presigned_url: `http://127.0.0.1:${port}/put`, upload_id: 'u1' };
    }
    if (path.endsWith('/complete')) {
      uploaded += 1;
      const url = `qqbot-media://image/v1/test${uploaded}`;
      alive.push({ image_id: `id${uploaded}`, url, created_at: String(Date.now() / 1000) });
      return { url };
    }
    if (path.startsWith('/v2/media-images')) {
      return { total: alive.length, images: alive, next_cursor: '' };
    }
    return {};
  };

  const qq = new QQClient({ ...baseConfig(), forward: { mediaCacheHours: 6 } }, captureLogger());
  qq.mediaCacheFile = null;
  qq.api = stubApi;

  const buf = Buffer.from('same-image-bytes');
  const md5 = createHash('md5').update(buf).digest('hex');
  const first = await qq.uploadMarkdownImage(buf, {});
  const again = await qq.uploadMarkdownImage(buf, {});
  assert.equal(again.url, first.url, '有效期内应命中缓存');
  assert.equal(uploaded, 1);

  // 缓存过期（等价于素材被 QQ 淘汰）：必须重新上传，而不是继续用旧链接
  qq.mediaCache.get(md5).at = Date.now() - 7 * 3600_000;
  const third = await qq.uploadMarkdownImage(buf, {});
  assert.notEqual(third.url, first.url, '过期后必须重新上传');
  assert.equal(uploaded, 2);

  // mediaCacheHours: 0 表示完全不复用缓存
  qq.mediaCacheTtlMs = 0;
  await qq.uploadMarkdownImage(buf, {});
  assert.equal(uploaded, 3);

  // 老格式（纯字符串、没有时间戳）的缓存一律当作已过期
  const dir = await mkdtemp(join(tmpdir(), 'lgq-media-'));
  const mediaFile = join(dir, 'state.media.json');
  await writeFile(mediaFile, JSON.stringify({ [md5]: 'qqbot-media://image/v1/legacy' }), 'utf8');
  const legacy = new QQClient({ ...baseConfig(), forward: { mediaCacheHours: 6 } }, captureLogger());
  legacy.mediaCacheFile = mediaFile;
  legacy.api = stubApi;
  const before = uploaded;
  const after = await legacy.uploadMarkdownImage(buf, {});
  assert.notEqual(after.url, 'qqbot-media://image/v1/legacy', '老格式缓存必须重传');
  assert.equal(uploaded, before + 1);

  await new Promise((r) => server.close(r));
});

test('转推判定不再误伤本人写的「RT 请求」', () => {
  // 日文推文里常见「RTお願いします」「RTした人の中から抽選で」，
  // 旧的 /^RT\b/ 把「T 后面跟日文」也算成词边界，整条被当成转推
  for (const text of [
    'RTお願いします！',
    'RT＆フォローお願いします🐥',
    'RTした人の中から抽選でプレゼント！',
    'RTしてくれた人ありがとう',
  ]) {
    const t = toTweet({ id: 'x:1', text, link: 'https://x.com/a/status/1' }, {});
    assert.equal(t.isRetweet, false, `不该判成转推: ${text}`);
  }
  // 真正的转推写法仍然要认
  assert.equal(
    toTweet({ id: 'x:2', text: 'RT @someone: こんにちは', link: 'https://x.com/a/status/2' }, {}).isRetweet,
    true,
  );
  assert.equal(
    toTweet({ id: 'x:3', title: 'RT by @fan: 好想去现场', link: 'https://x.com/other/status/3' }, {}).isRetweet,
    true,
  );
  // provider 明确说了就以它为准
  assert.equal(
    toTweet(
      {
        id: 'x:4',
        title: 'RT by @fan: 好想去现场',
        text: 'RT @fan: 好想去现场',
        link: 'https://x.com/a/status/4',
        isRetweet: false,
      },
      {},
    ).isRetweet,
    false,
  );
});

test('回复判定只认行首的「Replying to / 回复 @」，正文中间出现不算', () => {
  for (const text of [
    '谢谢回复 @yunachan_akb48！',
    'In reply to your question, yes!',
    '今日も楽しかった',
  ]) {
    assert.equal(
      toTweet({ id: 'x:1', text, link: 'https://x.com/a/status/1' }, {}).isReply,
      false,
      text,
    );
  }
  assert.equal(
    toTweet({ id: 'x:2', text: 'Replying to @someone: 谢谢！', link: 'https://x.com/a/status/2' }, {})
      .isReply,
    true,
  );
  // provider 明确说不是回复时，不能被正文里的词句翻案
  assert.equal(
    toTweet(
      { id: 'x:3', text: '谢谢回复 @yunachan_akb48', link: 'https://x.com/a/status/3', isReply: false },
      {},
    ).isReply,
    false,
  );
});

test('长链接里成对的括号（维基百科）不会被截断', () => {
  const out = linkifyEntities('詳細はこちら https://ja.wikipedia.org/wiki/前島亜美_(声優) です', {
    longUrlChars: 25,
  });
  assert.match(out, /\[ja\.wikipedia\.org\/…\]\(https:\/\/ja\.wikipedia\.org\/wiki\/前島亜美_\(声優\)\)/);
  // 中文句号也不能被吞进链接
  assert.equal(
    shortenLongUrls('https://example.com。よろしく', 10),
    '[example.com](https://example.com)。よろしく',
  );
});

test('JPEG 段间填充字节 FF FF 不影响宽高解析；截断不切半个 emoji', () => {
  // SOF0：精度 8、高 0x02D0(720)、宽 0x0500(1280)
  const sof = Buffer.from([
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0xd0, 0x05, 0x00, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11,
    0x00,
  ]);
  const plain = Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.alloc(16)]);
  assert.deepEqual(imageDimensions(plain), { width: 1280, height: 720 });
  const padded = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xff]), sof, Buffer.alloc(16)]);
  assert.deepEqual(imageDimensions(padded), { width: 1280, height: 720 }, 'FF 填充字节要跳过');

  const lone = (s) =>
    /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s);
  assert.equal(lone(truncate('🌈'.repeat(12), 10).slice(0, -1)), false, '截断后不能留下半个 emoji');
  assert.equal(
    lone(videoFileName('🌈'.repeat(60), new Date('2026-11-19T14:15:00Z'), 'Asia/Shanghai')),
    false,
  );
});

test('所有会话都关了「回复」时不调大模型翻译，也不再上传素材', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'x2qq-'));
  const feed = join(dir, 'feed.json');
  await writeFile(
    feed,
    JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      items: [
        {
          id: 'h1',
          link: 'https://x.com/yunachan_akb48/status/1234567890',
          title: '@someone 谢谢',
          published: '2026-11-20T12:00:00.000Z',
          isReply: true,
        },
      ],
    }),
    'utf8',
  );

  const calls = [];
  const { server, port } = await startMockQq((url) => calls.push(url));
  try {
    const cfg = baseConfig({
      file: feed,
      x: { includeReplies: true }, // 要能收集到回复推文，才谈得上「开关挡下」
      qq: { apiBase: `http://127.0.0.1:${port}`, tokenBase: `http://127.0.0.1:${port}` },
      forward: { style: 'markdown', sendImages: false },
    });
    cfg.translate = {
      provider: 'api',
      api: { displayName: '大肥鱼', model: 'm', baseUrl: 'https://t', apiKey: 'k' },
    };
    const store = new Store(join(dir, 'state.json'));
    await store.load();
    store.addGroup('GROUP_ON', { enabled: true });
    store.setItemFlag('GROUP_ON', 'default', 'replies', false); // 关掉回复转发
    store.setTranslate('GROUP_ON', true);

    const poller = new Poller({
      cfg,
      qq: new QQClient(cfg, captureLogger()),
      store,
      logger: captureLogger(),
      request,
    });
    let translateCalls = 0;
    poller.translateBody = async () => {
      translateCalls += 1;
      return { text: '译文', by: '大肥鱼' };
    };
    const r = await poller.tick();

    assert.equal(r.sent, 0, '会话关了回复转发就不该发');
    assert.equal(translateCalls, 0, '被开关挡下的推文不该消耗翻译额度');
    assert.equal(calls.filter((u) => u.includes('/messages')).length, 0);
    assert.equal(store.hasSeen('default|x:1234567890'), true, '要标记已读，避免每轮重复判断');
  } finally {
    server.close();
  }
});

test('有其它会话订阅时，/订阅 不能把整批推文标记已读', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'x2qq-'));
  const feed = join(dir, 'feed.json');
  const now = Date.now();
  const iso = (ms) => new Date(now - ms).toISOString();
  await writeFile(
    feed,
    JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      items: [
        // file provider 用的是「已归一化 item」，链接字段是 link（不是 JSONFeed 的 url）
        { id: 'h1', link: 'https://x.com/yunachan_akb48/status/1001', title: 'A', published: iso(10 * 60_000) },
        { id: 'h2', link: 'https://x.com/yunachan_akb48/status/1002', title: 'B', published: iso(20 * 60_000) },
      ],
    }),
    'utf8',
  );

  const { server, port } = await startMockQq(() => {});
  try {
    const cfg = baseConfig({
      file: feed,
      qq: { apiBase: `http://127.0.0.1:${port}`, tokenBase: `http://127.0.0.1:${port}` },
      forward: { style: 'markdown', maxPushAgeHours: 6, sendImages: false },
    });
    const store = new Store(join(dir, 'state.json'));
    await store.load();
    store.addGroup('GROUP_OLD', { enabled: true }); // 老会话，还有存量没推
    store.addGroup('GROUP_NEW', { enabled: true });
    const poller = new Poller({
      cfg,
      qq: new QQClient(cfg, captureLogger()),
      store,
      logger: captureLogger(),
      request,
    });
    poller.sendTweetToGroup = async () => ({ text: true });

    await poller.subscribeGreet({ key: 'default', ...cfg.x }, 'GROUP_NEW');

    // GROUP_OLD 还有没推完的存量：不能被 GROUP_NEW 的订阅动作标记已读
    assert.equal(store.hasSeen('default|x:1001'), false, '10 分钟前的推文不该被全局标记已读');
    assert.equal(store.hasSeen('default|x:1002'), false, '20 分钟前的推文不该被全局标记已读');

    // 只有一个订阅方时，才按老行为整批标记（避免新群被历史刷屏）
    const solo = new Store(join(dir, 'solo.json'));
    await solo.load();
    solo.addGroup('ONLY', { enabled: true });
    const poller2 = new Poller({
      cfg,
      qq: new QQClient(cfg, captureLogger()),
      store: solo,
      logger: captureLogger(),
      request,
    });
    poller2.sendTweetToGroup = async () => ({ text: true });
    await poller2.subscribeGreet({ key: 'default', ...cfg.x }, 'ONLY');
    assert.equal(solo.hasSeen('default|x:1001'), true, '唯一订阅方时仍然整批标记已读');
  } finally {
    server.close();
  }
});

test('被动回复额度用完时不再下载/上传视频', async () => {
  const { server, port } = await startMockQq(() => {});
  try {
    const cfg = baseConfig({
      qq: { apiBase: `http://127.0.0.1:${port}`, tokenBase: `http://127.0.0.1:${port}` },
      forward: { style: 'markdown', sendImages: true, maxImages: 6, maxVideoMB: 200 },
    });
    const qq = new QQClient(cfg, captureLogger());
    let uploads = 0;
    qq.downloadImage = async () => ({ buffer: Buffer.from('img'), name: 'a.jpg' });
    qq.uploadGroupImageBuffer = async () => 'FILE_IMG';
    qq.uploadGroupFileBuffer = async () => {
      uploads += 1;
      return 'FILE_VIDEO';
    };
    qq.sendGroupMarkdown = async () => {};
    qq.sendGroupMedia = async () => {};

    const photos = Array.from({ length: 6 }, (_, i) => ({
      url: `https://pbs.twimg.com/media/${i}.jpg`,
    }));
    const r = await qq.deliver('GROUP', 'text', [], {
      replyTo: { msgId: 'm1', seq: 1 },
      style: 'markdown',
      sendImages: true,
      markdownImage: false, // 不内嵌 → 图片走图片消息，最多 4 张（卡片占 1 条）
      photos,
      maxImages: 6,
      videos: [
        {
          url: 'https://video.twimg.com/v.mp4',
          variants: [{ url: 'https://video.twimg.com/v.mp4', bitrate: 0 }],
        },
      ],
      markdownBuilder: () => '# card',
    });

    // 卡片 1 条 + 图片 4 条 = 5 条，被动回复额度刚好用完 → 视频必须直接跳过
    assert.equal(uploads, 0, '额度已满时不该再上传视频');
    assert.equal(r.videos || 0, 0, '没发出去就不能计成已发送视频');
    assert.equal(r.videosSkipped, 1, '要记录被跳过的视频数量');
    assert.equal(r.images, 4);
  } finally {
    server.close();
  }
});

test('推广判定：NOT PROMO / NON-PROMO 不误判为推广', async () => {
  const apiCfg = { baseUrl: 'https://api.example.com', apiKey: 'sk-test', model: 'test-m' };
  for (const reply of ['NOT PROMO', 'non-promo', 'No promo']) {
    const res = await classifyPromo('普通演出情报', apiCfg, {
      request: async () => ({
        status: 200,
        data: { choices: [{ message: { content: reply } }] },
      }),
    });
    assert.equal(res.promo, false, `模型回答 ${reply} 不应判为推广`);
  }
});

test('xTweetToItem：非法 created_at 不崩溃，且转推 VisibilityResults 仍能取人物标记', () => {
  const node = {
    rest_id: '99887766',
    core: { user_results: { result: { legacy: { name: 'A', screen_name: 'UserA' } } } },
    legacy: {
      id_str: '99887766',
      full_text: 'RT @b: photo',
      created_at: 'not-a-valid-date',
      retweeted_status_result: {
        result: {
          __typename: 'TweetWithVisibilityResults',
          tweet: {
            legacy: {
              extended_entities: {
                media: [
                  {
                    features: {
                      all: { tags: [{ type: 'user', user_id: '123', name: '张三', screen_name: 'zs' }] },
                    },
                  },
                ],
              },
            },
          },
        },
      },
    },
  };
  const item = xTweetToItem(node, 'usera');
  assert.equal(item.published, '');
  assert.equal(item.photoTags.length, 1);
  assert.equal(item.photoTags[0].name, '张三');

  const avatar = pickOwnAvatar(
    {},
    [
      { isRetweet: true, avatar: 'https://pbs.twimg.com/rt.jpg', link: 'https://x.com/UserA/status/1' },
      { isRetweet: false, avatar: 'https://pbs.twimg.com/own.jpg', link: 'https://x.com/UserA/status/2' },
    ],
    'usera',
  );
  assert.equal(avatar, 'https://pbs.twimg.com/own.jpg');
});

test('writeJsonAtomic 并发写同一文件不互相冲突', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'x2qq-atomic-'));
  const file = join(dir, 'state.json');
  await Promise.all(
    Array.from({ length: 12 }, (_, i) => writeJsonAtomic(file, { seq: i, list: [1, 2, 3] })),
  );
  const final = await readJson(file, null);
  assert.equal(final.seq, 11, '串行化队列后最后一次写入应生效');
});

test('imageDimensions 支持 WebP（VP8X / VP8L / VP8）宽高解析', () => {
  // VP8X: 800x600 -> width-1=799 (0x00031f), height-1=599 (0x000257)
  const vp8x = Buffer.alloc(30);
  vp8x.write('RIFF', 0, 'ascii');
  vp8x.write('WEBP', 8, 'ascii');
  vp8x.write('VP8X', 12, 'ascii');
  vp8x.writeUIntLE(799, 24, 3);
  vp8x.writeUIntLE(599, 27, 3);
  assert.deepEqual(imageDimensions(vp8x), { width: 800, height: 600 });

  // VP8L: 320x240 -> (319) | ((239) << 14)
  const vp8l = Buffer.alloc(30);
  vp8l.write('RIFF', 0, 'ascii');
  vp8l.write('WEBP', 8, 'ascii');
  vp8l.write('VP8L', 12, 'ascii');
  vp8l[20] = 0x2f;
  vp8l.writeUInt32LE((319 & 0x3fff) | ((239 & 0x3fff) << 14), 21);
  assert.deepEqual(imageDimensions(vp8l), { width: 320, height: 240 });
});

test('formatTweetMarkdown 无效时间不产生前导竖线；truncateMarkdown 不留半截图片', () => {
  const cfg = baseConfig({ forward: { style: 'markdown', includeLink: true, timeZone: 'Asia/Shanghai' } });
  const md = formatTweetMarkdown(
    { text: 'hello', link: 'https://x.com/a/status/1', published: new Date('invalid') },
    cfg,
    { quote: { name: 'Q', text: 'q', link: 'https://x.com/q/status/2', time: 'invalid' } },
  );
  assert.ok(!md.includes('\n｜['), '主推页脚不应出现前导竖线');
  assert.ok(!md.includes('> ｜['), '引用页脚不应出现前导竖线');

  const cut = truncateMarkdown('第一行\n![推文配图 #600px #400px](https://example.com/a.jpg)', 15);
  assert.ok(!cut.includes('!['), '截在半截图片语法上时应整行去掉');
});

test('request 跨域重定向时剥离 Authorization 与 Cookie 头', async () => {
  let targetHeaders = null;
  const target = createServer((req, res) => {
    targetHeaders = req.headers;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  const targetPort = target.address().port;

  const origin = createServer((_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${targetPort}/dest` });
    res.end();
  });
  await new Promise((r) => origin.listen(0, '127.0.0.1', r));
  const originPort = origin.address().port;

  try {
    const res = await request(`http://127.0.0.1:${originPort}/start`, {
      headers: {
        authorization: 'Bearer secret',
        cookie: 'auth_token=abc',
        'x-csrf-token': 'tok',
        'x-custom': 'keep',
      },
    });
    assert.equal(res.status, 200);
    assert.equal(targetHeaders.authorization, undefined);
    assert.equal(targetHeaders.cookie, undefined);
    assert.equal(targetHeaders['x-csrf-token'], undefined);
    assert.equal(targetHeaders['x-custom'], 'keep');
  } finally {
    origin.close();
    target.close();
  }
});

test('QQClient.deliver 会发送推文里的全部视频而不是只发第一段', async () => {
  const { server, port } = await startMockQq(() => {});
  try {
    const cfg = baseConfig({
      qq: { apiBase: `http://127.0.0.1:${port}`, tokenBase: `http://127.0.0.1:${port}` },
      forward: { style: 'markdown', sendImages: false, maxVideoMB: 200 },
    });
    const qq = new QQClient(cfg, captureLogger());
    const sentUrls = [];
    qq.downloadBinary = async (urls) => {
      sentUrls.push(urls[0]);
      return { buffer: Buffer.from('mp4'), name: 'v.mp4' };
    };
    qq.uploadGroupFileBuffer = async () => 'FILE_VIDEO';
    qq.sendGroupMarkdown = async () => {};
    qq.sendGroupMedia = async () => {};

    const r = await qq.deliver('GROUP', 'text', [], {
      style: 'markdown',
      sendImages: false,
      videos: [
        { url: 'https://video.twimg.com/v1.mp4', variants: [{ url: 'https://video.twimg.com/v1.mp4', bitrate: 0 }] },
        { url: 'https://video.twimg.com/v2.mp4', variants: [{ url: 'https://video.twimg.com/v2.mp4', bitrate: 0 }] },
      ],
      markdownBuilder: () => '# card',
    });
    assert.equal(r.videos, 2);
    assert.deepEqual(sentUrls, ['https://video.twimg.com/v1.mp4', 'https://video.twimg.com/v2.mp4']);
  } finally {
    server.close();
  }
});

test('编辑过的推文：识别 edit_control 并在页脚日期前加「编辑于」', async () => {
  // 1. xTweetToItem：未编辑为 false，编辑后的新版本为 true
  const initialNode = {
    rest_id: '2130666016078487762',
    edit_control: {
      edit_tweet_ids: ['2130666016078487762'],
    },
    core: { user_results: { result: { legacy: { name: '倉知玲鳳', screen_name: 'kurachireo' } } } },
    legacy: {
      id_str: '2130666016078487762',
      full_text: '初始正文',
      created_at: new Date('2026-10-28T12:00:00Z').toUTCString(),
    },
  };
  assert.equal(xTweetToItem(initialNode, 'kurachireo').isEdited, false);

  const editedNode = {
    rest_id: '2130667110045212713',
    edit_control: {
      initial_tweet_id: '2130666016078487762',
      edit_control_initial: {
        edit_tweet_ids: ['2130666016078487762', '2130667110045212713'],
      },
    },
    core: { user_results: { result: { legacy: { name: '倉知玲鳳', screen_name: 'kurachireo' } } } },
    legacy: {
      id_str: '2130667110045212713',
      full_text: '编辑后的正文',
      created_at: new Date('2026-10-28T12:06:00Z').toUTCString(),
    },
  };
  assert.equal(xTweetToItem(editedNode, 'kurachireo').isEdited, true);

  // 2. formatTweetMarkdown 页脚渲染：编辑后为「编辑于2026-10-28，20:06｜[查看原帖 ↗](…)」
  const mdCfg = baseConfig({
    forward: { style: 'markdown', includeLink: true, timeZone: 'Asia/Shanghai' },
  });
  const normalMd = formatTweetMarkdown(
    {
      text: '普通推文',
      link: 'https://x.com/kurachireo/status/2130666016078487762',
      published: new Date('2026-10-28T12:06:00Z'),
      isEdited: false,
    },
    mdCfg,
    { translatedText: '普通推文译文', translateBy: 'X' },
  );
  assert.ok(
    normalMd.includes('由X自动翻译\n2026-10-28，20:06｜[查看原帖 ↗](https://x.com/kurachireo/status/2130666016078487762)'),
  );

  const editedMd = formatTweetMarkdown(
    {
      text: '编辑后的正文',
      link: 'https://x.com/kurachireo/status/2130667110045212713',
      published: new Date('2026-10-28T12:06:00Z'),
      isEdited: true,
    },
    mdCfg,
    { translatedText: '编辑后的译文', translateBy: 'X' },
  );
  assert.ok(
    editedMd.includes('由X自动翻译\n编辑于2026-10-28，20:06｜[查看原帖 ↗](https://x.com/kurachireo/status/2130667110045212713)'),
  );

  // 3. 端到端：编辑后生成新 id 照常推送，卡片页脚带上「编辑于」
  const dir = await mkdtemp(join(tmpdir(), 'x2qq-edit-'));
  const feed = join(dir, 'feed.json');
  const now = new Date();
  await writeFile(
    feed,
    JSON.stringify([
      {
        id: 'x:2130666016078487762',
        text: '初始正文',
        link: 'https://x.com/kurachireo/status/2130666016078487762',
        published: now.toISOString(),
        isEdited: false,
      },
    ]),
    'utf8',
  );

  const { server, port } = await startMockQq(() => {});
  try {
    const cfg = baseConfig({
      file: feed,
      qq: { apiBase: `http://127.0.0.1:${port}`, tokenBase: `http://127.0.0.1:${port}` },
      forward: { style: 'markdown', sendImages: false, maxPushAgeHours: 6, timeZone: 'Asia/Shanghai' },
    });
    const store = new Store(join(dir, 'state.json'));
    await store.load();
    store.addGroup('GROUP_1', { enabled: true });
    const qq = new QQClient(cfg, captureLogger());
    const cards = [];
    qq.deliver = async (_g, _text, _imgs, opts) => {
      cards.push(opts.markdownBuilder({}));
      return { text: true, images: 0, errors: [] };
    };
    const poller = new Poller({ cfg, qq, store, logger: captureLogger(), request });
    poller.tweetDetail = async () => null;
    poller.fetchTweetExtras = async () => ({
      photoTags: [],
      card: null,
      article: null,
      verified: null,
      hashtags: [],
      isEdited: false,
    });

    const r1 = await poller.tickAccount({ key: 'kurachireo', ...cfg.x });
    assert.equal(r1.sent, 1);
    assert.ok(!cards[0].includes('编辑于'), '初版不应带「编辑于」');

    await writeFile(
      feed,
      JSON.stringify([
        {
          id: 'x:2130667110045212713',
          text: '编辑后的正文',
          link: 'https://x.com/kurachireo/status/2130667110045212713',
          published: new Date(now.getTime() + 5 * 60_000).toISOString(),
          isEdited: true,
        },
      ]),
      'utf8',
    );

    const r2 = await poller.tickAccount({ key: 'kurachireo', ...cfg.x });
    assert.equal(r2.sent, 1, '编辑后的新 id 应照常推送');
    assert.ok(cards[1].includes('编辑于'), '编辑后的卡片页脚应带「编辑于」');
  } finally {
    server.close();
  }
});

test('单条推文视频转发上限（maxVideos）：超限时只发前 N 段并更新卡片提示文案', async () => {
  const cfg = baseConfig({
    forward: { style: 'markdown', sendImages: false, maxVideos: 2, timeZone: 'Asia/Shanghai' },
  });

  // 1. 主推 16 段视频超限：显示「🎬 视频共 16 段，仅转发前 2 段，见下 2 条消息」
  const mainCard = formatTweetMarkdown(
    { text: '多段视频测试', link: 'https://x.com/a/status/1', published: new Date('2026-12-14T14:00:00Z') },
    cfg,
    { videoCount: 16, maxVideos: 2 },
  );
  assert.ok(
    mainCard.includes('> 🎬 视频共 16 段，仅转发前 2 段，见下 2 条消息'),
    `实际输出:\n${mainCard}`,
  );

  // 未超上限（2 段）显示「见下 2 条消息」，1 段保持「见下条消息」
  const withinCard = formatTweetMarkdown(
    { text: '两段视频', link: 'https://x.com/a/status/2', published: new Date('2026-12-14T14:00:00Z') },
    cfg,
    { videoCount: 2, maxVideos: 2 },
  );
  assert.ok(withinCard.includes('> 🎬 视频共 2 段，见下 2 条消息'));

  const singleCard = formatTweetMarkdown(
    { text: '一段视频', link: 'https://x.com/a/status/2b', published: new Date('2026-12-14T14:00:00Z') },
    cfg,
    { videoCount: 1, maxVideos: 2 },
  );
  assert.ok(singleCard.includes('> 🎬 视频共 1 段，见下条消息'));

  // 2. 引用推文 16 段视频超限：同样显示「🎬 视频共 16 段，仅转发前 2 段，见下 2 条消息」
  const quoteCard = formatTweetMarkdown(
    { text: '引用多段视频', link: 'https://x.com/a/status/3', published: new Date('2026-12-14T14:00:00Z') },
    cfg,
    {
      maxVideos: 2,
      quote: {
        name: '被引用者',
        text: '原推',
        videos: Array.from({ length: 16 }, (_, i) => ({ url: `https://video.twimg.com/${i}.mp4` })),
      },
    },
  );
  assert.ok(
    quoteCard.includes('> 🎬 视频共 16 段，仅转发前 2 段，见下 2 条消息'),
    `实际输出:\n${quoteCard}`,
  );

  // 3. QQClient.deliver 实际只发前 maxVideos 段，且卡片拿到正确的 maxVideos
  const { server, port } = await startMockQq(() => {});
  try {
    const deliverCfg = baseConfig({
      qq: { apiBase: `http://127.0.0.1:${port}`, tokenBase: `http://127.0.0.1:${port}` },
      forward: { style: 'markdown', sendImages: false, maxVideoMB: 200, maxVideos: 2 },
    });
    const qq = new QQClient(deliverCfg, captureLogger());
    const sentUrls = [];
    let builtCard = '';
    qq.downloadBinary = async (urls) => {
      sentUrls.push(urls[0]);
      return { buffer: Buffer.from('mp4'), name: 'v.mp4' };
    };
    qq.uploadGroupFileBuffer = async () => 'FILE_VIDEO';
    qq.sendGroupMarkdown = async (_g, content) => {
      builtCard = content;
    };
    qq.sendGroupMedia = async () => {};

    const videos = Array.from({ length: 16 }, (_, i) => ({
      url: `https://video.twimg.com/v${i + 1}.mp4`,
      variants: [{ url: `https://video.twimg.com/v${i + 1}.mp4`, bitrate: 0 }],
    }));
    const r = await qq.deliver('GROUP', 'text', [], {
      style: 'markdown',
      sendImages: false,
      maxVideos: 2,
      videos,
      markdownBuilder: (ctx) =>
        formatTweetMarkdown(
          { text: '16段视频', link: 'https://x.com/a/status/4', published: new Date('2026-12-14T14:00:00Z') },
          deliverCfg,
          ctx,
        ),
    });
    assert.equal(r.videos, 2, '最多只应发送 2 段视频');
    assert.deepEqual(sentUrls, ['https://video.twimg.com/v1.mp4', 'https://video.twimg.com/v2.mp4']);
    assert.ok(builtCard.includes('> 🎬 视频共 16 段，仅转发前 2 段，见下 2 条消息'));

    // 4. replyContext 与 quote 都有视频时，videosOfBlocks 顺序与卡片扣减顺序一致（replyContext 优先）
    const poller = new Poller({ cfg: deliverCfg, qq, store: null, logger: captureLogger(), request });
    const replyBlock = {
      name: '父推作者',
      videos: [{ url: 'https://video.twimg.com/reply1.mp4' }, { url: 'https://video.twimg.com/reply2.mp4' }],
    };
    const quoteBlock = {
      name: '引用作者',
      videos: [{ url: 'https://video.twimg.com/quote1.mp4' }],
    };
    const orderedBlockVideos = poller.videosOfBlocks(replyBlock, quoteBlock);
    assert.deepEqual(
      orderedBlockVideos.map((v) => v.url),
      [
        'https://video.twimg.com/reply1.mp4',
        'https://video.twimg.com/reply2.mp4',
        'https://video.twimg.com/quote1.mp4',
      ],
    );
    const bothCard = formatTweetMarkdown(
      { text: '同时回复与引用', link: 'https://x.com/a/status/5', published: new Date('2026-12-14T14:00:00Z') },
      deliverCfg,
      { maxVideos: 2, replyContext: replyBlock, quote: quoteBlock },
    );
    assert.ok(bothCard.includes('> 🎬 视频共 2 段，见下 2 条消息'));
    assert.ok(bothCard.includes('> 🎬 视频共 1 段（已达单条视频转发上限，请看原帖）'));

    // 5. 小数配置按整数向下取整，避免卡片出现「仅转发前 1.5 段」
    const floatCard = formatTweetMarkdown(
      { text: '小数上限', link: 'https://x.com/a/status/6', published: new Date('2026-12-14T14:00:00Z') },
      deliverCfg,
      { videoCount: 3, maxVideos: 1.5 },
    );
    assert.ok(floatCard.includes('> 🎬 视频共 3 段，仅转发前 1 段，见下条消息'));
  } finally {
    server.close();
  }
});

test('targetLabel 区分私聊与群聊会话标签', () => {
  assert.equal(targetLabel('c2c:ABC123'), '私聊 c2c:ABC123');
  assert.equal(targetLabel('GROUP_OPENID_1'), '群 GROUP_OPENID_1');
  assert.equal(targetLabel(''), '未知会话');
});

test('视频近期去重（videoDedupeHours）：窗口内不再重发并更新卡片提示文案', async () => {
  // 1. videoDedupeKey：同一 X 视频不同码率/分辨率/query 应归一化为同一个键
  const vHigh = {
    url: 'https://video.twimg.com/ext_tw_video/1850123456789012345/pu/vid/avc1/1080x1920/a.mp4?tag=16',
  };
  const vLow = {
    url: 'https://video.twimg.com/ext_tw_video/1850123456789012345/pu/vid/avc1/320x568/b.mp4?tag=12',
  };
  assert.equal(videoDedupeKey(vHigh), videoDedupeKey(vLow));
  assert.equal(videoDedupeKey(vHigh), 'xvid:ext_tw_video/1850123456789012345');

  // 2. Store 持久化、按会话隔离、窗口过期
  const dir = await mkdtemp(join(tmpdir(), 'x2qq-vdedupe-'));
  const stateFile = join(dir, 'state.json');
  const store = new Store(stateFile);
  await store.load();
  const baseNow = Date.now();
  const sixHoursMs = 6 * 3600_000;
  store.markVideoSent('GROUP_A', 'xvid:ext_tw_video/111', baseNow);
  assert.equal(store.hasSentVideoRecently('GROUP_A', 'xvid:ext_tw_video/111', sixHoursMs, baseNow + 3600_000), true);
  assert.equal(store.hasSentVideoRecently('GROUP_B', 'xvid:ext_tw_video/111', sixHoursMs, baseNow + 3600_000), false);
  assert.equal(store.hasSentVideoRecently('GROUP_A', 'xvid:ext_tw_video/111', sixHoursMs, baseNow + sixHoursMs + 1000), false);
  await store.save();

  const reloaded = new Store(stateFile);
  await reloaded.load();
  assert.equal(reloaded.hasSentVideoRecently('GROUP_A', 'xvid:ext_tw_video/111', sixHoursMs, baseNow + 1000), true);

  // 3. 端到端：同一会话 6 小时内再次遇到含同一 16 段视频的推文不再发视频，文案精确匹配；另一会话照发
  const { server, port } = await startMockQq(() => {});
  try {
    const cfg = baseConfig({
      qq: { apiBase: `http://127.0.0.1:${port}`, tokenBase: `http://127.0.0.1:${port}` },
      forward: { style: 'markdown', sendImages: false, maxVideoMB: 200, maxVideos: 2, videoDedupeHours: 6 },
    });
    const qq = new QQClient(cfg, captureLogger());
    const sentByGroup = [];
    const cardsByGroup = [];
    qq.downloadBinary = async (urls) => ({ buffer: Buffer.from('mp4'), name: urls[0].split('/').pop() || 'v.mp4' });
    qq.uploadGroupFileBuffer = async () => 'FILE_VIDEO';
    qq.sendGroupMarkdown = async (g, content) => {
      cardsByGroup.push({ g, content });
    };
    qq.sendGroupMedia = async (g, _info, content) => {
      if (content === '🎬 视频') sentByGroup.push(g);
    };

    const videos16 = Array.from({ length: 16 }, (_, i) => ({
      url: `https://video.twimg.com/ext_tw_video/${900000000000000 + i}/pu/vid/avc1/1080x1920/v.mp4?tag=16`,
      variants: [
        {
          url: `https://video.twimg.com/ext_tw_video/${900000000000000 + i}/pu/vid/avc1/1080x1920/v.mp4?tag=16`,
          bitrate: 2000000,
        },
      ],
    }));

    const deliverOnce = (groupOpenid, videos, hours = 6) =>
      qq.deliver(groupOpenid, 'text', [], {
        style: 'markdown',
        sendImages: false,
        maxVideos: 2,
        videoDedupeHours: hours,
        videos,
        isVideoSentRecently: (v) =>
          hours > 0 && store.hasSentVideoRecently(groupOpenid, videoDedupeKey(v), hours * 3600_000),
        onVideoSent: (v) => store.markVideoSent(groupOpenid, videoDedupeKey(v)),
        markdownBuilder: (ctx) =>
          formatTweetMarkdown(
            { text: '16段视频推文', link: 'https://x.com/a/status/1', published: new Date('2026-12-15T08:00:00Z') },
            cfg,
            ctx,
          ),
      });

    // 第一次给 GROUP_A：发前 2 段，卡片提示「仅转发前 2 段，见下 2 条消息」
    const r1 = await deliverOnce('GROUP_A', videos16);
    assert.equal(r1.videos, 2);
    assert.ok(cardsByGroup[0].content.includes('> 🎬 视频共 16 段，仅转发前 2 段，见下 2 条消息'));

    // 第二次给 GROUP_A（6 小时内，就算换成低码率 URL 也能识别是同一个视频）：不发视频，提示「见上方聊天记录」
    const videos16Low = videos16.map((v) => ({
      ...v,
      url: v.url.replace('1080x1920', '320x568'),
      variants: [{ url: v.url.replace('1080x1920', '320x568'), bitrate: 500000 }],
    }));
    const r2 = await deliverOnce('GROUP_A', videos16Low);
    assert.equal(r2.videos || 0, 0, '6 小时内已发过此视频，不应重复发送');
    assert.equal(r2.videosDeduplicated, 2);
    assert.ok(
      cardsByGroup[1].content.includes(
        '> 🎬 视频共 16 段，因 6 小时内已转发过此视频而不再重复发送，见上方聊天记录',
      ),
      `实际输出:\n${cardsByGroup[1].content}`,
    );

    // 给 GROUP_B：不同会话互不影响，照常发送前 2 段
    const r3 = await deliverOnce('GROUP_B', videos16);
    assert.equal(r3.videos, 2);
    assert.ok(cardsByGroup[2].content.includes('> 🎬 视频共 16 段，仅转发前 2 段，见下 2 条消息'));

    // 引用推文里的 16 段视频同样支持去重提示
    const quoteCard = formatTweetMarkdown(
      { text: '引用16段视频', link: 'https://x.com/a/status/2', published: new Date('2026-12-15T08:00:00Z') },
      cfg,
      {
        maxVideos: 2,
        videoDedupeHours: 6,
        isVideoSentRecently: (v) =>
          store.hasSentVideoRecently('GROUP_A', videoDedupeKey(v), 6 * 3600_000),
        quote: { name: '被引用者', text: '原推', videos: videos16 },
      },
    );
    assert.ok(
      quoteCard.includes('> 🎬 视频共 16 段，因 6 小时内已转发过此视频而不再重复发送，见上方聊天记录'),
      `实际输出:\n${quoteCard}`,
    );

    // 配置 videoDedupeHours = 0 关闭去重：即使 GROUP_A 刚发过也照常再发
    const r4 = await deliverOnce('GROUP_A', videos16, 0);
    assert.equal(r4.videos, 2);
  } finally {
    server.close();
  }
});

test('Agent CLI 参数组装、输出解析与子进程调用', async () => {
  // 1. agy 预设：-p 必须紧跟 prompt，未带档位后缀的模型保留 --effort；已带档位后缀的模型自动省略 --effort
  const agyInv = buildCliInvocation('你好', {
    preset: 'agy',
    command: 'agy',
    model: 'claude-sonnet-5-5',
    effort: 'medium',
    outputFormat: 'json',
    timeoutMs: 90000,
  });
  assert.equal(agyInv.command, 'agy');
  assert.equal(agyInv.stdin, null);
  assert.deepEqual(agyInv.args, [
    '--model',
    'claude-sonnet-5-5',
    '--effort',
    'medium',
    '--disable-slash-commands',
    '--output-format',
    'json',
    '--print-timeout',
    '90s',
    '-p',
    '你好',
  ]);

  const agySuffixed = buildCliInvocation('你好', {
    preset: 'agy',
    command: 'agy',
    model: 'gemini-helium-low',
    effort: 'low',
    outputFormat: 'json',
  });
  assert.deepEqual(agySuffixed.args, [
    '--model',
    'gemini-helium-low',
    '--disable-slash-commands',
    '--output-format',
    'json',
    '--print-timeout',
    '90s',
    '-p',
    '你好',
  ]);

  // 2. custom 预设：带 {{prompt}} 替换参数，不带时走 stdin
  const customArg = buildCliInvocation('hi', { preset: 'custom', command: 'my-cli', args: ['run', '{{prompt}}'] });
  assert.deepEqual(customArg.args, ['run', 'hi']);
  assert.equal(customArg.stdin, null);
  const customStdin = buildCliInvocation('hi', { preset: 'custom', command: 'my-cli', args: ['run'] });
  assert.deepEqual(customStdin.args, ['run']);
  assert.equal(customStdin.stdin, 'hi');

  // 3. extractCliOutput：支持标准 JSON、前后带噪声行的 JSON、错误状态抛错
  assert.equal(extractCliOutput('{"status":"SUCCESS","response":"译文\\n"}', 'json'), '译文');
  assert.equal(extractCliOutput('warn line\n{"status":"SUCCESS","response":"干净译文"}\n', 'json'), '干净译文');
  assert.throws(() => extractCliOutput('{"status":"ERROR","response":""}', 'json'));
  assert.throws(() => extractCliOutput('{"is_error":true,"result":"quota exceeded"}', 'json'));
  assert.equal(extractCliOutput('  纯文本结果  ', 'text'), '纯文本结果');

  // 4. execAgentCli 真实子进程调用（用当前 node 模拟 custom CLI，验证 stdin/json/非 0 退出码）
  const okOut = await execAgentCli('hello', {
    preset: 'custom',
    command: process.execPath,
    args: ['-e', 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>console.log(JSON.stringify({status:"SUCCESS",response:"echo:"+s})))'],
    outputFormat: 'json',
    timeoutMs: 10000,
  });
  assert.equal(okOut, 'echo:hello');

  // custom 预设 {{prompt}} 替换不受推文内 $& / $$ 影响
  const customDollar = buildCliInvocation('price $& and $$100', {
    preset: 'custom',
    command: 'my-cli',
    args: ['--prompt', '{{prompt}}'],
  });
  assert.deepEqual(customDollar.args, ['--prompt', 'price $& and $$100']);
  assert.equal(customDollar.stdin, null);

  await assert.rejects(
    execAgentCli('hello', {
      preset: 'custom',
      command: process.execPath,
      args: ['-e', 'console.error("not signed in"); process.exit(1)'],
      outputFormat: 'text',
      timeoutMs: 10000,
    }),
    /退出码 1.*not signed in/,
  );
});

test('翻译与推广判定三级降级：Agent CLI → 大模型 API → X 自动翻译 / 非推广兜底', async () => {
  const mkCfg = ({ withApi = true } = {}) => ({
    ...baseConfig(),
    translate: {
      provider: 'cli',
      cli: {
        displayName: 'Claude Sonnet 5.5',
        preset: 'agy',
        command: 'agy',
        model: 'claude-sonnet-5-5-medium',
        effort: 'medium',
        outputFormat: 'json',
        timeoutMs: 60000,
      },
      api: withApi
        ? {
            displayName: '大肥鱼',
            model: 'deepseek-flash',
            baseUrl: 'https://api.deepseek.com',
            apiKey: 'sk-test',
            timeoutMs: 30000,
          }
        : { displayName: '', model: '', baseUrl: '', apiKey: '' },
    },
  });

  // 1. CLI 正常：直接走 CLI，不调 API 和 X
  {
    let apiCalls = 0;
    let xCalls = 0;
    const poller = new Poller({
      cfg: mkCfg(),
      qq: null,
      store: null,
      logger: captureLogger(),
      request: async () => {
        apiCalls += 1;
        return { status: 200, data: {} };
      },
      runCli: async (prompt) => (prompt.includes('PROMO') ? 'PROMO' : '来自 CLI 的译文'),
    });
    poller.translateTweet = async () => {
      xCalls += 1;
      return 'X 译文';
    };

    const tr = await poller.translateBody(poller.cfg, '元のテキスト', '100');
    assert.deepEqual(tr, { text: '来自 CLI 的译文', by: 'Claude Sonnet 5.5' });
    const pr = await poller.checkPromo(poller.cfg, '限时优惠码 8 折购买');
    assert.equal(pr.promo, true);
    assert.equal(apiCalls, 0);
    assert.equal(xCalls, 0);
  }

  // 2. CLI 不可用 → 自动降级为大模型 API，并进入冷却避免重复卡顿
  {
    let cliCalls = 0;
    let xCalls = 0;
    const poller = new Poller({
      cfg: mkCfg({ withApi: true }),
      qq: null,
      store: null,
      logger: captureLogger(),
      request: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        const sys = body.messages[0].content;
        const reply = sys.includes('PROMO') ? 'PROMO' : '来自 API 的降级译文';
        return { status: 200, data: { choices: [{ message: { content: reply } }] } };
      },
      runCli: async () => {
        cliCalls += 1;
        throw new Error('找不到 Agent CLI 命令「agy」');
      },
    });
    poller.translateTweet = async () => {
      xCalls += 1;
      return 'X 译文';
    };

    const tr = await poller.translateBody(poller.cfg, '元のテキスト', '101');
    assert.deepEqual(tr, { text: '来自 API 的降级译文', by: '大肥鱼' });
    // 紧接着的推广判定与二次翻译应在冷却期内直接走 API，不再重复调 CLI
    const pr = await poller.checkPromo(poller.cfg, '限时优惠码');
    assert.equal(pr.promo, true);
    const tr2 = await poller.translateBody(poller.cfg, '次のテキスト', '101b');
    assert.deepEqual(tr2, { text: '来自 API 的降级译文', by: '大肥鱼' });
    assert.equal(cliCalls, 1, 'CLI 失败进入冷却后不应在冷却期内重复调用');
    assert.equal(xCalls, 0);
  }

  // 3. CLI 不可用 + API 也失败 → 翻译降级到 X，推广判定按非推广继续
  {
    const poller = new Poller({
      cfg: mkCfg({ withApi: true }),
      qq: null,
      store: null,
      logger: captureLogger(),
      request: async () => {
        throw new Error('API 503');
      },
      runCli: async () => {
        throw new Error('CLI quota exceeded');
      },
    });
    poller.translateTweet = async () => '来自 X 的兜底译文';

    const tr = await poller.translateBody(poller.cfg, '元のテキスト', '102');
    assert.deepEqual(tr, { text: '来自 X 的兜底译文', by: 'X' });
    const pr = await poller.checkPromo(poller.cfg, '普通推文');
    assert.equal(pr.promo, false);
  }

  // 4. CLI 不可用且未配置 API → 直接降级到 X
  {
    let apiCalls = 0;
    const poller = new Poller({
      cfg: mkCfg({ withApi: false }),
      qq: null,
      store: null,
      logger: captureLogger(),
      request: async () => {
        apiCalls += 1;
        return { status: 500, data: {} };
      },
      runCli: async () => {
        throw new Error('CLI failed');
      },
    });
    poller.translateTweet = async () => '直落 X 译文';

    const tr = await poller.translateBody(poller.cfg, '元のテキスト', '103');
    assert.deepEqual(tr, { text: '直落 X 译文', by: 'X' });
    assert.equal(apiCalls, 0);
    assert.equal(hasApiConfig(translateConfig(poller.cfg).api), false);
  }
});

test('Agent CLI 交互登录立即中止；Markdown 降级纯文本保留译文且图片沿用被动回复序号', async () => {
  // 1. 子进程输出交互式登录提示时应立刻中止，不等满超时
  const t0 = Date.now();
  await assert.rejects(
    execAgentCli('hello', {
      preset: 'custom',
      command: process.execPath,
      args: ['-e', 'console.error("Please sign in to continue"); setTimeout(() => {}, 10000);'],
      outputFormat: 'text',
      timeoutMs: 10000,
    }),
    /需要登录|交互式 OAuth/,
  );
  assert.ok(Date.now() - t0 < 5000, '检测到交互式登录提示应快速中止');

  // JSON 译文里本身包含 "Please sign in" 不应被误杀；cooldownMs 为空串/null 时保持默认 180000
  const safeJsonOut = await execAgentCli('hello', {
    preset: 'custom',
    command: process.execPath,
    args: ['-e', 'console.log(JSON.stringify({status:"SUCCESS",response:"Please sign in to vote!"}))'],
    outputFormat: 'json',
    timeoutMs: 10000,
  });
  assert.equal(safeJsonOut, 'Please sign in to vote!');
  assert.equal(translateConfig({ translate: { cli: { cooldownMs: '' } } }).cli.cooldownMs, 180000);
  assert.equal(translateConfig({ translate: { cli: { cooldownMs: null } } }).cli.cooldownMs, 180000);
  assert.equal(translateConfig({ translate: { cli: { cooldownMs: 0 } } }).cli.cooldownMs, 0);

  // 2. Markdown 卡片发送失败降级纯文本时：开启翻译应发译文，且兜底发图携带 msg_id / msg_seq
  const { server, port } = await startMockQq(() => {});
  try {
    const cfg = {
      ...baseConfig({
        qq: { apiBase: `http://127.0.0.1:${port}`, tokenBase: `http://127.0.0.1:${port}` },
        forward: { style: 'markdown', sendImages: true, maxImages: 4 },
      }),
      translate: {
        provider: 'api',
        api: {
          displayName: 'AI',
          model: 'm',
          baseUrl: 'https://api.example.com',
          apiKey: 'sk-test',
          timeoutMs: 5000,
        },
      },
    };
    const store = new Store(join(await mkdtemp(join(tmpdir(), 'x2qq-fb-')), 'state.json'));
    await store.load();
    store.addGroup('GROUP_1', { enabled: true });
    store.setTranslate('GROUP_1', true);

    const qq = new QQClient(cfg, captureLogger());
    const sentTexts = [];
    const sentMediaExtras = [];
    qq.prepareHeader = async () => ({ avatar: null, badge: null });
    qq.prepareInlineImages = async () => [];
    qq.sendGroupMarkdown = async () => {
      throw new Error('请求超时');
    };
    qq.sendGroupText = async (_g, content, extra) => {
      sentTexts.push({ content, extra });
    };
    qq.downloadImage = async () => ({ buffer: Buffer.from('img'), name: 'a.jpg' });
    qq.uploadGroupImageBuffer = async () => 'FILE_IMG';
    qq.sendGroupMedia = async (_g, _fi, _c, extra) => {
      sentMediaExtras.push(extra);
    };

    const poller = new Poller({
      cfg,
      qq,
      store,
      logger: captureLogger(),
      request: async () => ({
        status: 200,
        data: { choices: [{ message: { content: '这是翻译后的中文正文' } }] },
      }),
    });
    poller.tweetDetail = async () => null;
    poller.fetchTweetExtras = async () => ({
      photoTags: [],
      card: null,
      article: null,
      verified: null,
      hashtags: [],
      isEdited: false,
    });

    await poller.sendTweetToGroup(
      { key: 'reo', handle: 'kurachireo', displayName: '倉知玲鳳', ...cfg.x },
      {
        id: 'x:999',
        text: '元の日本語テキスト',
        link: 'https://x.com/kurachireo/status/999',
        published: new Date('2026-12-19T08:00:00Z'),
        images: ['https://pbs.twimg.com/media/a.jpg'],
        isReply: false,
        isRetweet: false,
      },
      'GROUP_1',
      { replyTo: { msgId: 'MSG_1', seq: 1 } },
    );

    assert.equal(sentTexts.length, 1);
    assert.ok(sentTexts[0].content.includes('这是翻译后的中文正文'), '纯文本降级应使用中文译文');
    assert.deepEqual(sentTexts[0].extra, { msg_id: 'MSG_1', msg_seq: 1 });
    assert.equal(sentMediaExtras.length, 1);
    assert.deepEqual(sentMediaExtras[0], { msg_id: 'MSG_1', msg_seq: 2 }, '兜底发图应继承被动回复序号');
  } finally {
    server.close();
  }
});

test('Agent CLI 吐出完整 JSON 后立即早返回，不因退出清理慢而被误杀超时', async () => {
  const t0 = Date.now();
  const out = await execAgentCli('hello', {
    preset: 'custom',
    command: process.execPath,
    // 模拟 agy 输出完整 JSON 后还在后台做 10s 清理未退出
    args: [
      '-e',
      'console.log(JSON.stringify({status:"SUCCESS",response:"已拿到的译文"})); setTimeout(() => {}, 10000);',
    ],
    outputFormat: 'json',
    timeoutMs: 2500,
  });
  assert.equal(out, '已拿到的译文');
  assert.ok(Date.now() - t0 < 2000, '收到完整 JSON 后应立即返回，无需等待进程退出或撞超时');

  // text 模式下只吐出半截文本后卡死超时，必须按超时报错而不能把半截文本当成功结果
  await assert.rejects(
    execAgentCli('hello', {
      preset: 'custom',
      command: process.execPath,
      args: ['-e', 'process.stdout.write("半截译文..."); setTimeout(() => {}, 10000);'],
      outputFormat: 'text',
      timeoutMs: 800,
    }),
    /调用超时/,
  );
});

test('Agent CLI 瞬断自动重试：首次偶发 OAuth/网络失败重试一次成功，找不到命令不重试', async () => {
  // 1. 首次触发交互式 OAuth（代理瞬断导致静默认证失败），重试一次后成功
  let calls = 0;
  const out = await translateWithCli(
    'こんにちは',
    { preset: 'agy', command: 'agy', retries: 1 },
    {
      retryDelayMs: 0,
      runCli: async () => {
        calls += 1;
        if (calls === 1) throw new Error('Agent CLI 需要登录或触发了交互式 OAuth，已中止并降级');
        return '你好';
      },
    },
  );
  assert.equal(out, '你好');
  assert.equal(calls, 2);

  // 2. 找不到命令属于确定性错误，不浪费时间重试
  let enoentCalls = 0;
  await assert.rejects(
    translateWithCli(
      'こんにちは',
      { preset: 'agy', command: 'agy', retries: 2 },
      {
        retryDelayMs: 0,
        runCli: async () => {
          enoentCalls += 1;
          throw new Error('找不到 Agent CLI 命令「agy」');
        },
      },
    ),
    /找不到 Agent CLI 命令/,
  );
  assert.equal(enoentCalls, 1);

  // 3. retries: 0 关闭重试，且推广判定同样遵守 retries 配置
  let promoCalls = 0;
  await assert.rejects(
    classifyPromoWithCli(
      '限时折扣',
      { preset: 'agy', command: 'agy', retries: 0 },
      {
        retryDelayMs: 0,
        runCli: async () => {
          promoCalls += 1;
          throw new Error('Agent CLI 调用超时（60s）');
        },
      },
    ),
    /超时/,
  );
  assert.equal(promoCalls, 1);
});

test('prepareHeader 复用经核对存活的头像缓存，且素材上传偶发超时会自动重试一次', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'x2qq-avatar-'));
  const statePath = join(dir, 'state.json');
  const avatarBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  const md5 = createHash('md5').update(avatarBytes).digest('hex');

  // 预置 state.media.json 里有一条 1 小时前上传过的头像缓存
  await writeFile(
    join(dir, 'state.media.json'),
    JSON.stringify({
      [md5]: { url: 'qqbot-media://image/v1/ALIVE_AVATAR', previewUrl: null, at: Date.now() - 3600_000 },
    }),
    'utf8',
  );

  // 1. 素材库里该头像仍存活：prepareHeader 应直接复用，不触发重传
  {
    const qq = new QQClient(
      { ...baseConfig({ forward: { avatarCacheHours: 168 } }), statePath },
      captureLogger(),
    );
    let uploadCalls = 0;
    qq.downloadImage = async () => ({ buffer: avatarBytes, name: 'avatar.jpg' });
    qq.listAllMedia = async () => [{ image_id: '1', url: 'qqbot-media://image/v1/ALIVE_AVATAR' }];
    qq.pruneMediaIfNeeded = async () => 0;
    qq.doUploadMarkdownImage = async () => {
      uploadCalls += 1;
      return { url: 'qqbot-media://image/v1/NEW_AVATAR', previewUrl: null };
    };
    const h = await qq.prepareHeader({ avatarUrls: ['https://pbs.twimg.com/profile_images/1/a.jpg'] });
    assert.equal(h.avatar, 'qqbot-media://image/v1/ALIVE_AVATAR');
    assert.equal(uploadCalls, 0, '素材库里仍存活的头像缓存应直接复用，避免重启强行重传');
  }

  // 2. 素材库里已淘汰且首次重传偶发请求超时：应自动重试一次并成功拿到新头像
  {
    const qq = new QQClient(
      { ...baseConfig({ forward: { avatarCacheHours: 168 } }), statePath },
      captureLogger(),
    );
    let uploadCalls = 0;
    qq.downloadImage = async () => ({ buffer: avatarBytes, name: 'avatar.jpg' });
    qq.listAllMedia = async () => []; // 线上已被回收，verifyMediaCache 会清掉死链
    qq.pruneMediaIfNeeded = async () => 0;
    qq.doUploadMarkdownImage = async () => {
      uploadCalls += 1;
      if (uploadCalls === 1) throw new Error('请求超时');
      return { url: 'qqbot-media://image/v1/RETRIED_AVATAR', previewUrl: null };
    };
    const h = await qq.prepareHeader({ avatarUrls: ['https://pbs.twimg.com/profile_images/1/a.jpg'] });
    assert.equal(h.avatar, 'qqbot-media://image/v1/RETRIED_AVATAR');
    assert.equal(uploadCalls, 2, '上传偶发请求超时应自动重试一次');
  }
});

test('prepare-local-proxy：解析 Clash list.yml 激活订阅并兼容 port/mixed-port 两种配置格式', () => {
  const listYaml = [
    'files:',
    '  - url: ""',
    '    time: 1000.yml',
    '    name: config.yaml',
    '    selected: []',
    '  - time: 2000.yml',
    '    name: SubA.yaml',
    '    selected:',
    '      - name: 🔰 选择节点',
    '        now: 🇯🇵 日本S03 | IEPL',
    '      - name: GLOBAL',
    '        now: "DIRECT"',
    'index: 1',
    '',
  ].join('\n');

  const parsed = parseClashListYaml(listYaml);
  assert.equal(parsed.index, 1);
  assert.equal(parsed.files.length, 2);
  assert.equal(parsed.files[1].time, '2000.yml');
  assert.equal(parsed.files[1].name, 'SubA.yaml');
  assert.deepEqual(parsed.files[1].selected, [
    { name: '🔰 选择节点', now: '🇯🇵 日本S03 | IEPL' },
    { name: 'GLOBAL', now: 'DIRECT' },
  ]);

  // 1. 源配置只有 port / socks-port + secret（没有 mixed-port）
  const legacyCfg = [
    'port: 7890',
    'socks-port: 7891',
    'allow-lan: true',
    'mode: Rule',
    'external-controller: 0.0.0.0:9090',
    'secret: top-secret',
    'proxies:',
    '  - name: node-a',
    '    port: 443',
  ].join('\n');
  const rewritten1 = rewriteClashConfig(legacyCfg, { httpPort: 17899, controllerPort: 17898 });
  assert.match(rewritten1, /^mixed-port: 17899$/m);
  assert.match(rewritten1, /^allow-lan: false$/m);
  assert.match(rewritten1, /^external-controller: '127\.0\.0\.1:17898'$/m);
  assert.doesNotMatch(rewritten1, /^port:/m, '顶层 port 应移除，改由 mixed-port 接管');
  assert.doesNotMatch(rewritten1, /^socks-port:/m);
  assert.doesNotMatch(rewritten1, /^secret:/m, '顶层 secret 应移除');
  assert.match(rewritten1, /^    port: 443$/m, '节点缩进里的 port 不能误删');

  // 2. 源配置只有 mixed-port（没有 external-controller）
  const mixedCfg = [
    'mixed-port: 7890',
    'allow-lan: false',
    'mode: rule',
    'rules:',
    '  - MATCH,PROXY',
  ].join('\n');
  const rewritten2 = rewriteClashConfig(mixedCfg, { httpPort: 17899, controllerPort: 17898 });
  assert.match(rewritten2, /^mixed-port: 17899$/m);
  assert.match(rewritten2, /^external-controller: '127\.0\.0\.1:17898'$/m, '缺失 controller 时应自动补上');
  assert.match(rewritten2, /^mode: rule$/m);

  // 3. 源配置带 YAML 文档起始符 `---` 时不能把 header 与正文拆成两个文档
  const docStartCfg = ['---', 'port: 7890', 'proxies:', '  - name: node-b'].join('\n');
  const rewritten3 = rewriteClashConfig(docStartCfg, { httpPort: 17899, controllerPort: 17898 });
  assert.doesNotMatch(rewritten3, /^---$/m, '前导 --- 应剥离，避免破坏单文档结构');
  assert.match(rewritten3, /^mixed-port: 17899$/m);
  assert.match(rewritten3, /^proxies:$/m);
});

test('模型路由配置解析：支持 cli.routes、api.routes、跨通道 translate.routes 与配额冷却解析', () => {
  // 1. cli.routes 继承父级公共配置，切换 model 不泄露父级 displayName，切换 preset 自动重置 command/outputFormat
  const conf = translateConfig({
    translate: {
      provider: 'cli',
      cli: {
        displayName: 'Claude Sonnet 5.5',
        preset: 'agy',
        command: 'agy',
        model: 'claude-sonnet-5-5-low',
        effort: 'low',
        outputFormat: 'json',
        proxy: 'http://127.0.0.1:17899',
        routes: [
          { displayName: 'Claude Sonnet 5.5', model: 'claude-sonnet-5-5-low', effort: 'low' },
          { displayName: 'Gemini Helium', model: 'gemini-helium-low', effort: 'low' },
          { model: 'gemini-4-neon-low' }, // 未写 displayName 时不应继承父级 Claude Sonnet 5.5
          { preset: 'codex', model: 'o4-mini' }, // 切换 preset 后 command / outputFormat 应随新预设
          { displayName: '禁用路由', model: 'disabled-model', enabled: false },
        ],
      },
      api: {
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-a',
        routes: [
          { displayName: '主力API', model: 'api-model-a' },
          { displayName: '备用API', model: 'gpt-4o-mini', baseUrl: 'https://api2.example.com/v1', apiKey: 'sk-b' },
          { displayName: '缺密钥忽略', model: 'bad', apiKey: '' },
        ],
      },
    },
  });

  assert.equal(conf.cli.routes.length, 4);
  assert.equal(conf.cli.routes[0].label, 'Claude Sonnet 5.5');
  assert.equal(conf.cli.routes[1].label, 'Gemini Helium');
  assert.equal(conf.cli.routes[1].proxy, 'http://127.0.0.1:17899', '子路由应继承父级 proxy');
  assert.equal(conf.cli.routes[2].label, 'gemini-4-neon-low', '换模型未写 displayName 时回退模型 ID');
  assert.equal(conf.cli.routes[3].command, 'codex', '切换 preset 应重置默认命令');
  assert.equal(conf.cli.routes[3].outputFormat, 'text', '切换 preset 应重置默认输出格式');
  assert.equal(conf.api.routes.length, 2);
  assert.equal(conf.routes.length, 6);
  assert.equal(
    formatRouteChain(conf),
    'Claude Sonnet 5.5（Agent CLI）→Gemini Helium（Agent CLI）→gemini-4-neon-low（Agent CLI）→o4-mini（Agent CLI）→主力API（LLM API）→备用API（LLM API）→X自动翻译',
  );
  assert.equal(routeTag(conf.routes[0]), 'Claude Sonnet 5.5（Agent CLI）');
  assert.equal(routeTag(conf.routes[4]), '主力API（LLM API）');
  assert.equal(hasApiConfig(conf.api), true);

  // 2. 顶层 translate.routes 跨通道自由混排（CLI → API → CLI）
  const mixed = translateConfig({
    translate: {
      provider: 'auto',
      routes: [
        { type: 'cli', displayName: '主CLI', model: 'claude-sonnet-5-5-low' },
        { type: 'api', displayName: '中段API', model: 'deepseek-flash' },
        { displayName: '兜底CLI', preset: 'agy', model: 'gemini-helium-low' }, // 省略 type 自动推断为 cli
      ],
      cli: { preset: 'agy', command: 'agy', effort: 'low' },
      api: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-a' },
    },
  });
  assert.deepEqual(
    mixed.routes.map((r) => `${r.type}:${r.label}`),
    ['cli:主CLI', 'api:中段API', 'cli:兜底CLI'],
  );

  // provider = 'x' 时即使写了 routes 也不启用
  const xOnly = translateConfig({
    translate: {
      provider: 'x',
      routes: [{ type: 'cli', displayName: '主CLI', model: 'm' }],
    },
  });
  assert.equal(xOnly.routes.length, 0);
  assert.equal(formatRouteChain(xOnly), 'X自带的中文翻译');

  // 3. 配额重置时间解析与上限封顶（30 分钟），cooldownMs=0 始终禁用冷却
  assert.equal(parseQuotaResetMs(new Error('Third-party quota reached. Resets in 78h56m15s.')), (78 * 3600 + 56 * 60 + 15) * 1000);
  assert.equal(parseQuotaResetMs(new Error('Resets in 5m30s')), 330_000);
  assert.equal(
    computeRouteCooldownMs({ cooldownMs: 180000 }, new Error('Resets in 78h56m15s')),
    30 * 60_000,
    '超长重置时间应封顶 30 分钟',
  );
  assert.equal(computeRouteCooldownMs({ cooldownMs: 180000 }, new Error('Resets in 10m')), 600_000);
  assert.equal(computeRouteCooldownMs({ cooldownMs: 0 }, new Error('Resets in 78h56m15s')), 0);
});

test('Agent CLI 多模型路由故障切换：主模型配额耗尽无重试切备模，且单路由独立冷却不阻塞备模', async () => {
  const cfg = {
    ...baseConfig(),
    translate: {
      provider: 'cli',
      cli: {
        displayName: 'Primary CLI',
        preset: 'agy',
        command: 'agy',
        model: 'primary-cli-model',
        effort: 'low',
        retries: 1,
        cooldownMs: 180000,
        routes: [
          { displayName: 'Primary CLI', model: 'primary-cli-model', effort: 'low' },
          { displayName: 'Fallback CLI', model: 'fallback-cli-model', effort: 'low' },
        ],
      },
      api: {
        displayName: 'Fallback API',
        model: 'fallback-api-model',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test',
        cooldownMs: 180000,
      },
    },
  };

  const calls = [];
  let fallbackDown = false;
  const poller = new Poller({
    cfg,
    qq: null,
    store: null,
    logger: captureLogger(),
    request: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      calls.push(`api:${body.model}`);
      const isPromo = body.messages[0].content.includes('PROMO');
      return { status: 200, data: { choices: [{ message: { content: isPromo ? 'OK' : '来自 API 的译文' } }] } };
    },
    runCli: async (prompt, cliCfg) => {
      calls.push(`cli:${cliCfg.model}`);
      if (cliCfg.model === 'primary-cli-model') {
        throw new Error(
          'Agent CLI 退出码 3：error: Third-party quota reached. Please switch to Gemini models. Resets in 78h56m15s. AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED"}',
        );
      }
      if (cliCfg.model === 'fallback-cli-model') {
        if (fallbackDown) throw new Error('Agent CLI 调用超时（60s）');
        return prompt.includes('PROMO') ? 'PROMO' : '来自备模的译文';
      }
      throw new Error(`unexpected model: ${cliCfg.model}`);
    },
  });
  poller.translateTweet = async () => 'X 译文';

  // 1. 首条推文：主模型报 RESOURCE_EXHAUSTED（不浪费重试，仅调用 1 次）→ 立刻路由到备模
  const tr1 = await poller.translateBody(cfg, 'テスト推文1', '201');
  assert.deepEqual(tr1, { text: '来自备模的译文', by: 'Fallback CLI' });
  assert.deepEqual(calls, ['cli:primary-cli-model', 'cli:fallback-cli-model']);

  // 2. 紧接着的推广判定与第二条翻译：主模型处于独立冷却中被直接跳过，备模直接命中
  const pr = await poller.checkPromo(cfg, '限时优惠码下单');
  assert.equal(pr.promo, true);
  const tr2 = await poller.translateBody(cfg, 'テスト推文2', '202');
  assert.deepEqual(tr2, { text: '来自备模的译文', by: 'Fallback CLI' });
  assert.deepEqual(calls, [
    'cli:primary-cli-model',
    'cli:fallback-cli-model',
    'cli:fallback-cli-model',
    'cli:fallback-cli-model',
  ]);

  // 3. 若备模随后也不可用，则继续自动路由到大模型 API
  fallbackDown = true;
  const tr3 = await poller.translateBody(cfg, 'テスト推文3', '203');
  assert.deepEqual(tr3, { text: '来自 API 的译文', by: 'Fallback API' });
});

test('LLM API 多模型路由与跨通道路由：主 API 报错自动切备用 API，并支持跨通道混排', async () => {
  // 1. 纯 API 多模型路由：模型 A 返回 429 → 立即切到另一供应商的模型 B，且只冷却模型 A
  const apiRouteCfg = {
    ...baseConfig(),
    translate: {
      provider: 'api',
      api: {
        baseUrl: 'https://api1.example.com/v1',
        apiKey: 'sk-1',
        cooldownMs: 180000,
        routes: [
          { displayName: '主API', model: 'model-a' },
          { displayName: '备API', model: 'model-b', baseUrl: 'https://api2.example.com/v1', apiKey: 'sk-2' },
        ],
      },
    },
  };
  const apiHits = [];
  const poller = new Poller({
    cfg: apiRouteCfg,
    qq: null,
    store: null,
    logger: captureLogger(),
    request: async (url, opts) => {
      const body = JSON.parse(opts.body);
      apiHits.push(`${url}#${body.model}#${opts.headers.authorization}`);
      if (body.model === 'model-a') {
        return { status: 429, data: { error: { message: 'rate limit exceeded' } } };
      }
      const isPromo = body.messages[0].content.includes('PROMO');
      return { status: 200, data: { choices: [{ message: { content: isPromo ? 'OK' : '备API译文' } }] } };
    },
  });
  poller.translateTweet = async () => 'X 译文';

  const r1 = await poller.translateBody(apiRouteCfg, 'hello', '301');
  assert.deepEqual(r1, { text: '备API译文', by: '备API' });
  // 第二次调用应跳过已冷却的 model-a，直达 model-b
  const r2 = await poller.checkPromo(apiRouteCfg, '普通分享');
  assert.equal(r2.promo, false);
  assert.deepEqual(apiHits, [
    'https://api1.example.com/v1/chat/completions#model-a#Bearer sk-1',
    'https://api2.example.com/v1/chat/completions#model-b#Bearer sk-2',
    'https://api2.example.com/v1/chat/completions#model-b#Bearer sk-2',
  ]);

  // 2. 跨通道混排 translate.routes：CLI A → API B → CLI C
  const crossCfg = {
    ...baseConfig(),
    translate: {
      provider: 'auto',
      routes: [
        { type: 'cli', displayName: 'CLIA', model: 'cli-a', retries: 0 },
        { type: 'api', displayName: 'APIB', model: 'api-b' },
        { type: 'cli', displayName: 'CLIC', model: 'cli-c', retries: 0 },
      ],
      cli: { preset: 'agy', command: 'agy', cooldownMs: 180000 },
      api: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-x', cooldownMs: 180000 },
    },
  };
  const trace = [];
  const crossPoller = new Poller({
    cfg: crossCfg,
    qq: null,
    store: null,
    logger: captureLogger(),
    runCli: async (_prompt, cliCfg) => {
      trace.push(`cli:${cliCfg.model}`);
      if (cliCfg.model === 'cli-a') throw new Error('quota exceeded');
      return '来自 CLIC 的译文';
    },
    request: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      trace.push(`api:${body.model}`);
      return { status: 503, data: { error: { message: 'service unavailable' } } };
    },
  });
  const r3 = await crossPoller.translateBody(crossCfg, 'hello', '302');
  assert.deepEqual(r3, { text: '来自 CLIC 的译文', by: 'CLIC' });
  assert.deepEqual(trace, ['cli:cli-a', 'api:api-b', 'cli:cli-c']);

  // 3. 边界：同模型仅 useProxy 不同不应被误去重；hasApiConfig 兼容未归一化的子路由继承；500ms 不应误判为 500 分钟
  const proxyDiffConf = translateConfig({
    translate: {
      provider: 'cli',
      cli: {
        preset: 'agy',
        routes: [
          { model: 'same-m', useProxy: true },
          { model: 'same-m', useProxy: false },
        ],
      },
    },
  });
  assert.equal(proxyDiffConf.routes.length, 2, '仅 useProxy 不同的两条 CLI 路由不应被误去重');
  assert.equal(
    hasApiConfig({ baseUrl: 'https://api.example.com/v1', apiKey: 'sk-1', routes: [{ model: 'm-sub' }] }),
    true,
    '原始配置中子路由继承父级 baseUrl/apiKey 时 hasApiConfig 应返回 true',
  );
  assert.equal(parseQuotaResetMs('Resets in 500ms'), 0, '500ms 不应误判为 500 分钟');
  assert.equal(parseQuotaResetMs('Resets in 2 hours 30 minutes'), (2 * 60 + 30) * 60_000);
});

test('管理员告警 AdminAlerter：冷却折叠、恢复通知、URL 脱敏与 40034005 自动降级重发', async () => {
  // 1. 配置归一化：支持 targets 数组与单 target 去重，enabled=false 关闭
  const c1 = alertConfig({
    alert: { target: 'c2c:ADMIN1', targets: ['c2c:ADMIN1', 'GROUP_OPS'], cooldownMinutes: 30, fetchFailThreshold: 4 },
  });
  assert.equal(c1.enabled, true);
  assert.deepEqual(c1.targets, ['c2c:ADMIN1', 'GROUP_OPS']);
  assert.equal(c1.cooldownMs, 30 * 60_000);
  assert.equal(c1.fetchFailThreshold, 4);
  assert.equal(alertConfig({ alert: { enabled: false, targets: ['c2c:ADMIN1'] } }).enabled, false);
  assert.equal(alertConfig({}).enabled, false);

  assert.equal(isAuthCookieError(Object.assign(new Error('denied'), { code: 401 })), true);
  assert.equal(isAuthCookieError(new Error('X 拒绝了请求（403），cookie 可能已失效')), true);
  assert.equal(isAuthCookieError(new Error('获取 X 首页失败 HTTP 401（cookie 失效？）')), true);
  assert.equal(
    isAuthCookieError(new Error('获取 X 首页失败 HTTP 502（cookie 失效？）')),
    false,
    'HTTP 502 不应误判为 Cookie 失效',
  );
  assert.equal(isAuthCookieError(new Error('read ECONNRESET')), false);
  assert.equal(isMediaQuotaError(Object.assign(new Error('full'), { code: 40035007 })), true);
  assert.equal(isMediaQuotaError('图片: QQ 接口错误 40035007'), true);
  assert.equal(isMediaQuotaError('素材库已满'), true);
  assert.equal(isMediaQuotaError('文件大小超过 100MB'), false, '文件体积限制不应误判为素材库满');
  assert.equal(isMediaQuotaError('消息长度超过 1000 字符'), false, '字符上限不应误判为素材库满');
  assert.equal(sanitizeAlertText('访问 https://api.example.com/v1 失败'), '访问 api.example.com/v1 失败');
  assert.equal(
    sanitizeAlertText('代理 127.0.0.1 访问 https://m.x.com/a 失败', { defangDomains: true }),
    '代理 127·0·0·1 访问 m·x·com/a 失败',
    '单字符域名段与 IPv4 应全部去点脱敏',
  );

  // 2. 冷却折叠与恢复通知
  let clock = 1_700_000_000_000;
  const sentMsgs = [];
  const fakeQq = {
    sendGroupText: async (target, content) => {
      sentMsgs.push({ target, content });
    },
  };
  const alerter = new AdminAlerter({
    cfg: { alert: { enabled: true, targets: ['c2c:ADMIN1'], cooldownMinutes: 10, notifyRecovery: true } },
    qq: fakeQq,
    logger: captureLogger(),
    now: () => clock,
  });

  const r1 = await alerter.notify('x_fetch_all_failed', { title: '全部账号拉取连续失败', lines: ['原因：ECONNRESET'] });
  assert.equal(r1.sent, 1);
  assert.match(sentMsgs[0].content, /^🚨 告警：全部账号拉取连续失败/);
  assert.doesNotMatch(sentMsgs[0].content, /x2qq/, '告警文案不应硬编码程序名');
  assert.equal(sentMsgs[0].target, 'c2c:ADMIN1');

  // 冷却期内重复触发会被折叠
  clock += 60_000;
  const r2 = await alerter.notify('x_fetch_all_failed', { title: '全部账号拉取连续失败', lines: ['原因：ECONNRESET'] });
  const r3 = await alerter.notify('x_fetch_all_failed', { title: '全部账号拉取连续失败', lines: ['原因：ECONNRESET'] });
  assert.equal(r2.throttled, true);
  assert.equal(r3.suppressed, 2);
  assert.equal(sentMsgs.length, 1);

  // 冷却到期后重发，并附带折叠次数
  clock += 10 * 60_000;
  const r4 = await alerter.notify('x_fetch_all_failed', { title: '全部账号拉取连续失败', lines: ['原因：ECONNRESET'] });
  assert.equal(r4.sent, 1);
  assert.match(sentMsgs[1].content, /折叠：冷却期间已折叠同类异常 2 次/);

  // 故障恢复后补发一条恢复通知，并清理状态
  clock += 30_000;
  const rec = await alerter.resolve('x_fetch_all_failed', { detail: '已恢复正常拉取' });
  assert.equal(rec.sent, 1);
  assert.match(sentMsgs[2].content, /^✅ 恢复：全部账号拉取连续失败/);
  assert.doesNotMatch(sentMsgs[2].content, /x2qq/, '恢复文案不应硬编码程序名');
  // 未处于告警态时再次 resolve 不会重复发消息
  const recAgain = await alerter.resolve('x_fetch_all_failed', { detail: '重复调用' });
  assert.equal(recAgain.skipped, true);

  // 3. QQ 拒绝 URL（40034005）时自动把域名脱敏为 · 后重发成功
  const retryMsgs = [];
  const strictQq = {
    sendGroupText: async (_target, content) => {
      if (/[a-z]\.[a-z]/i.test(content)) {
        throw Object.assign(new Error('不允许发送URL'), { code: 40034005 });
      }
      retryMsgs.push(content);
    },
  };
  const alerter2 = new AdminAlerter({
    cfg: { alert: { enabled: true, targets: ['c2c:ADMIN1'], cooldownMinutes: 0 } },
    qq: strictQq,
    logger: captureLogger(),
  });
  const rUrl = await alerter2.notify('url_test', {
    title: '接口错误',
    lines: ['错误：请求 https://m.x.com/v1 超时（代理 127.0.0.1）'],
  });
  assert.equal(rUrl.sent, 1);
  assert.match(retryMsgs[0], /m·x·com/);
  assert.match(retryMsgs[0], /127·0·0·1/);

  // 4. 首次发信失败（sent=0）不锁死 60 分钟，1 分钟后恢复可重发；并发触发不重复发信且 resolve 等待在途告警
  let failClock = 1_700_000_000_000;
  let shouldFailSend = true;
  let releaseSlowSend = null;
  const failRetrySent = [];
  const flakyQq = {
    sendGroupText: async (_target, content) => {
      if (shouldFailSend) throw new Error('QQ 暂时不可达');
      if (releaseSlowSend === 'wait') {
        await new Promise((resolve) => {
          releaseSlowSend = resolve;
        });
      }
      failRetrySent.push(content);
    },
  };
  const alerter3 = new AdminAlerter({
    cfg: { alert: { enabled: true, targets: ['c2c:ADMIN1'], cooldownMinutes: 60, notifyRecovery: true } },
    qq: flakyQq,
    logger: captureLogger(),
    now: () => failClock,
  });
  const f1 = await alerter3.notify('flaky_key', { title: '网关异常', lines: ['原因：网络抖动'] });
  assert.equal(f1.sent, 0);
  // 同 1 分钟内短退避防风暴，且不记折叠次数
  failClock += 10_000;
  const f2 = await alerter3.notify('flaky_key', { title: '网关异常', lines: ['原因：网络抖动'] });
  assert.equal(f2.throttled, true);
  assert.equal(f2.suppressed, 0);
  // 2 分钟后 QQ 恢复，无需苦等 60 分钟即可成功送达，且首次送达不带“已折叠”
  failClock += 120_000;
  shouldFailSend = false;
  const f3 = await alerter3.notify('flaky_key', { title: '网关异常', lines: ['原因：网络抖动'] });
  assert.equal(f3.sent, 1);
  assert.doesNotMatch(failRetrySent[0], /折叠：/);

  // 并发 notify 只发 1 次，resolve 等待在途 notify 完成后正常发恢复通知
  releaseSlowSend = 'wait';
  const pSlow1 = alerter3.notify('burst_key', { title: '并发异常', lines: ['原因：boom'] });
  const pSlow2 = alerter3.notify('burst_key', { title: '并发异常', lines: ['原因：boom'] });
  const pResolve = alerter3.resolve('burst_key', { detail: '并发恢复' });
  const slow2Res = await pSlow2;
  assert.equal(slow2Res.throttled, true);
  releaseSlowSend();
  const [slow1Res, resolveRes] = await Promise.all([pSlow1, pResolve]);
  assert.equal(slow1Res.sent, 1);
  assert.equal(resolveRes.sent, 1);
  assert.equal(failRetrySent.length, 3, '并发触发应只发 1 条告警 + 1 条恢复');
  assert.match(failRetrySent[2], /告警期间共折叠 1 次/);
});

test('Poller 拉取与 Cookie 重大事故告警：401 立刻告警、全部账号连续失败聚合告警并自动发恢复通知', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'x2qq-alert-fetch-'));
  const store = new Store(join(dir, 'state.json'));
  await store.load();

  const alerts = [];
  const fakeQq = {
    sendGroupText: async (target, content) => {
      alerts.push({ target, content });
    },
  };
  const cfg = {
    ...baseConfig({ forward: { accountStaggerSec: 0 } }),
    accounts: [
      { key: 'a1', handle: 'acc_one', displayName: '账号一', provider: 'file' },
      { key: 'a2', handle: 'acc_two', displayName: '账号二', provider: 'file' },
    ],
    alert: {
      enabled: true,
      targets: ['c2c:ADMIN1'],
      cooldownMinutes: 60,
      fetchFailThreshold: 3,
      notifyRecovery: true,
    },
  };
  const alerter = new AdminAlerter({ cfg, qq: fakeQq, logger: captureLogger() });
  const poller = new Poller({ cfg, qq: fakeQq, store, logger: captureLogger(), alerter });

  // 1. 模拟全部账号连续代理中断（ECONNRESET）：第 1、2 轮不告警，第 3 轮聚合发 1 条告警
  let mode = 'econnreset';
  poller.collectTweets = async (acc) => {
    if (mode === 'econnreset') throw new Error('read ECONNRESET');
    if (mode === 'cookie401') throw Object.assign(new Error('X 拒绝了请求（401），cookie 可能已失效'), { code: 401 });
    if (mode === 'partialCookie403' && acc.key === 'a2') {
      throw Object.assign(new Error('X 拒绝了请求（403），cookie 可能已失效'), { code: 403 });
    }
    if (mode === 'singleFail' && acc.key === 'a1') throw new Error('找不到用户 acc_one');
    return [];
  };

  await poller.tick();
  await poller.tick();
  assert.equal(alerts.length, 0, '未达连续失败阈值前不打扰管理员');

  await poller.tick();
  assert.equal(alerts.length, 1, '第 3 轮全部失败应聚合发 1 条告警');
  assert.match(alerts[0].content, /全部账号拉取连续失败/);
  assert.match(alerts[0].content, /全部 2 个账号/);

  // 恢复正常后自动发恢复通知
  mode = 'ok';
  await poller.tick();
  assert.equal(alerts.length, 2);
  assert.match(alerts[1].content, /^✅ 恢复：全部账号拉取已恢复/);

  // 2. X Cookie 401 失效：首轮立刻发 1 条告警（不按 2 个账号重复发）
  mode = 'cookie401';
  await poller.tick();
  assert.equal(alerts.length, 3);
  assert.match(alerts[2].content, /X Cookie 可能已失效/);

  mode = 'ok';
  await poller.tick();
  assert.equal(alerts.length, 4);
  assert.match(alerts[3].content, /^✅ 恢复：X Cookie 拉取已恢复/);

  // 3. 部分账号 403、另一账号成功：不应在同一轮或下一轮被成功账号误判恢复而绕过冷却
  mode = 'partialCookie403';
  await poller.tick();
  assert.equal(alerts.length, 5, '首个 403 账号应立即发 1 条 Cookie 告警');
  assert.match(alerts[4].content, /X Cookie 可能已失效/);
  await poller.tick();
  assert.equal(alerts.length, 5, '另一账号成功时不应误发恢复通知或绕过冷却重复告警');

  mode = 'ok';
  await poller.tick();
  assert.equal(alerts.length, 6, '全部账号无鉴权报错后才补发 Cookie 恢复通知');
  assert.match(alerts[5].content, /^✅ 恢复：X Cookie 拉取已恢复/);

  // 4. 单账号连续 3 轮失败：只告警该账号
  mode = 'singleFail';
  await poller.tick();
  await poller.tick();
  assert.equal(alerts.length, 6);
  await poller.tick();
  assert.equal(alerts.length, 7);
  assert.match(alerts[6].content, /账号 \[acc_one\] 连续拉取失败/);
});

test('Poller 推送失败（含无抛错未送达）、无权限 40034105、素材满 40035007 与全翻译路由崩溃告警', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'x2qq-alert-push-'));
  const store = new Store(join(dir, 'state.json'));
  await store.load();
  store.addGroup('G1', { enabled: true, accounts: ['a1'] });
  store.setTranslate('G1', false);

  const alerts = [];
  let deliverMode = 'silentFail';
  const fakeQq = {
    sendGroupText: async (target, content) => {
      alerts.push({ target, content });
    },
    wantInlineImages: async () => false,
    prepareHeader: async () => null,
    deliver: async () => {
      if (deliverMode === 'silentFail') {
        return { text: false, images: 0, errors: ['卡片: HTTP 500', '文本: 接口超时'] };
      }
      if (deliverMode === 'perm40105') {
        throw Object.assign(new Error('no proactive permission'), { code: 40034105 });
      }
      if (deliverMode === 'quota40035007') {
        return { text: true, images: 0, errors: ['图片: QQ 接口错误 40035007 素材已满'] };
      }
      return { text: true, images: 0, errors: [] };
    },
  };

  const cfg = {
    ...baseConfig({ forward: { accountStaggerSec: 0 } }),
    accounts: [{ key: 'a1', handle: 'acc_one', displayName: '账号一', provider: 'file' }],
    translate: {
      provider: 'cli',
      cli: {
        preset: 'agy',
        command: 'agy',
        retries: 0,
        cooldownMs: 0,
        routes: [
          { displayName: '主模', model: 'm1' },
          { displayName: '备模', model: 'm2' },
        ],
      },
    },
    alert: {
      enabled: true,
      targets: ['c2c:ADMIN1'],
      cooldownMinutes: 60,
      notifyRecovery: true,
    },
  };
  const alerter = new AdminAlerter({ cfg, qq: fakeQq, logger: captureLogger() });
  let m2Fail = false;
  const poller = new Poller({
    cfg,
    qq: fakeQq,
    store,
    logger: captureLogger(),
    alerter,
    runCli: async (_p, cliCfg) => {
      if (cliCfg.model === 'm1') throw new Error('RESOURCE_EXHAUSTED');
      if (m2Fail) throw new Error('m2 down');
      return '备模译文';
    },
  });
  poller.tweetDetail = async () => null;
  poller.fetchTweetExtras = async () => ({ photoTags: new Map(), card: null, hashtags: [], verified: null, isEdited: false });
  poller.collectTweets = async () => [
    {
      key: 'x:9001',
      tweet: {
        id: 'x:9001',
        link: 'https://x.com/acc_one/status/9001',
        text: '测试推文',
        published: new Date(),
        images: [],
        isReply: false,
        isRetweet: false,
      },
    },
  ];
  poller.translateTweet = async () => 'X 译文';

  // 1. deliver 返回 { text: false }（不抛错但实际未送达）：应计入失败并立刻告警管理员
  const r1 = await poller.tick();
  assert.equal(r1.failed, 1);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].content, /推文转发失败/);
  assert.match(alerts[0].content, /文本: 接口超时/);

  // 2. 40034105 无主动消息权限：告警管理员去手机 QQ 开权限
  deliverMode = 'perm40105';
  await poller.tick();
  assert.equal(alerts.length, 2);
  assert.match(alerts[1].content, /缺少主动推送权限（40034105）/);

  // 3. 推送恢复成功且遇到 40035007 素材库满：触发恢复通知 + 素材库满告警
  deliverMode = 'quota40035007';
  await poller.tick();
  assert.ok(alerts.some((a) => /推文转发已恢复/.test(a.content)));
  assert.ok(alerts.some((a) => /主动推送权限已恢复/.test(a.content)));
  assert.ok(alerts.some((a) => /QQ 素材库配额已满（40035007）/.test(a.content)));

  // 4. 翻译路由：单模型切备模成功不告警；全部路由挂掉回退 X 才告警，恢复后发恢复通知
  const countBeforeTr = alerts.length;
  const okFailover = await poller.translateBody(cfg, 'テスト', '9002');
  assert.deepEqual(okFailover, { text: '备模译文', by: '备模' });
  assert.equal(alerts.length, countBeforeTr, '单路由切备模成功属于正常路由，不应告警');

  m2Fail = true;
  const allFail = await poller.translateBody(cfg, 'テスト', '9003');
  assert.deepEqual(allFail, { text: 'X 译文', by: 'X' });
  assert.equal(alerts.length, countBeforeTr + 1);
  assert.match(alerts[alerts.length - 1].content, /翻译模型路由全部不可用/);

  m2Fail = false;
  await poller.translateBody(cfg, 'テスト', '9004');
  assert.equal(alerts.length, countBeforeTr + 2);
  assert.match(alerts[alerts.length - 1].content, /^✅ 恢复：模型路由已恢复/);

  // 5. 网关闪断（READY 后未满 stableSessionMs 即断开）不提前 resolve 绕过冷却，稳定连接后才发恢复通知
  const gwAlerts = [];
  const gwAlerter = new AdminAlerter({
    cfg: { alert: { enabled: true, targets: ['c2c:ADMIN1'], cooldownMinutes: 60, gatewayFailThreshold: 2, notifyRecovery: true } },
    qq: {
      sendGroupText: async (target, content) => {
        gwAlerts.push({ target, content });
      },
    },
    logger: captureLogger(),
  });
  const gwSrv = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ url: 'ws://127.0.0.1:1/mock' }));
  });
  await new Promise((r) => gwSrv.listen(0, '127.0.0.1', r));
  const OrigWebSocket = globalThis.WebSocket;
  let wsAttempt = 0;
  let activeMockWs = null;
  let stableDone;
  const stablePromise = new Promise((r) => {
    stableDone = r;
  });
  class MockWebSocket extends EventTarget {
    constructor() {
      super();
      activeMockWs = this;
      const attempt = ++wsAttempt;
      setTimeout(() => {
        this.dispatchEvent(new Event('open'));
        this.dispatchEvent(
          Object.assign(new Event('message'), {
            data: JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }),
          }),
        );
        this.dispatchEvent(
          Object.assign(new Event('message'), {
            data: JSON.stringify({ op: 0, t: 'READY', d: { session_id: `s-${attempt}` } }),
          }),
        );
        // 前 3 次 READY 后立刻被踢（< stableSessionMs），第 4 次稳定保持
        if (attempt <= 3) {
          setTimeout(() => {
            this.dispatchEvent(Object.assign(new Event('close'), { code: 1006, reason: 'kicked' }));
          }, 15);
        }
      }, 5);
    }
    send() {}
    close() {}
  }
  try {
    globalThis.WebSocket = MockWebSocket;
    const port = gwSrv.address().port;
    const watcher = new GroupWatcher({
      cfg: { qq: { apiBase: `http://127.0.0.1:${port}` } },
      logger: captureLogger(),
      getToken: async () => 'tok',
      stableSessionMs: 80,
      onDisconnect: (streak, err) => {
        if (streak >= gwAlerter.config.gatewayFailThreshold) {
          gwAlerter
            .notify('gateway_disconnected', {
              title: 'QQ 网关监听持续中断',
              lines: [`连续中断：${streak} 次`, `原因：${err.message}`],
            })
            .catch(() => {});
        }
      },
      onStable: async () => {
        await gwAlerter.resolve('gateway_disconnected', {
          title: 'QQ 网关事件监听已恢复',
          detail: '群/私聊指令监听已恢复稳定连接',
        });
        stableDone();
      },
    });
    const runTask = watcher.run();
    await stablePromise;
    watcher.stop();
    activeMockWs?.dispatchEvent(Object.assign(new Event('close'), { code: 1000, reason: 'bye' }));
    await runTask;
    assert.equal(gwAlerts.length, 2, '闪断期间只应发 1 条告警，稳定重连后补发 1 条恢复，不得风暴刷屏');
    assert.match(gwAlerts[0].content, /^🚨 告警：QQ 网关监听持续中断/);
    assert.match(gwAlerts[1].content, /^✅ 恢复：QQ 网关事件监听已恢复/);
    assert.match(gwAlerts[1].content, /告警期间共折叠 1 次/);
  } finally {
    globalThis.WebSocket = OrigWebSocket;
    gwSrv.close();
  }
});

test('全站拉取故障部分恢复时不误发「全部已恢复」，也不会立刻串扰触发单账号告警', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'x2qq-alert-partial-'));
  const store = new Store(join(dir, 'state.json'));
  await store.load();

  const alerts = [];
  const fakeQq = {
    sendGroupText: async (target, content) => {
      alerts.push({ target, content });
    },
  };
  const cfg = {
    ...baseConfig({ forward: { accountStaggerSec: 0 } }),
    accounts: [
      { key: 'a1', handle: 'acc_one', displayName: '账号一', provider: 'file' },
      { key: 'a2', handle: 'acc_two', displayName: '账号二', provider: 'file' },
      { key: 'a3', handle: 'acc_three', displayName: '账号三', provider: 'file' },
    ],
    alert: {
      enabled: true,
      targets: ['c2c:ADMIN1'],
      cooldownMinutes: 60,
      fetchFailThreshold: 3,
      notifyRecovery: true,
    },
  };
  const alerter = new AdminAlerter({ cfg, qq: fakeQq, logger: captureLogger() });
  const poller = new Poller({ cfg, qq: fakeQq, store, logger: captureLogger(), alerter });

  let mode = 'allFail';
  poller.collectTweets = async (acc) => {
    if (mode === 'allFail') throw new Error('read ECONNRESET');
    if (mode === 'onlyA1Fail' && acc.key === 'a1') throw new Error('read ECONNRESET');
    return [];
  };

  // 1. 场景一：全站连续 4 轮失败 → 第 5 轮 2/3 恢复、a1 尾随失败 1 次 → 第 6 轮全部恢复
  await poller.tick();
  await poller.tick();
  await poller.tick();
  await poller.tick();
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].content, /^🚨 告警：全部账号拉取连续失败/);

  // 模拟恢复边缘：a1 仍在失败（总计第 5 轮），a2/a3 已正常
  mode = 'onlyA1Fail';
  await poller.tick();
  assert.equal(
    alerts.length,
    1,
    '仅部分账号恢复时不得误发「全部账号拉取已恢复」，也不得把全站故障轮次算成单账号立刻再告警',
  );

  // 下一轮 3/3 全部正常：此时才发送唯一一条「全部账号拉取已恢复」
  mode = 'allOk';
  await poller.tick();
  assert.equal(alerts.length, 2);
  assert.match(alerts[1].content, /^✅ 恢复：全部账号拉取已恢复/);
  assert.match(alerts[1].content, /此前连续失败 4 轮/);

  // 2. 场景二：全站故障后 a2/a3 恢复，但 a1 确实独立损坏，持续再失败满 3 轮后才切换为单账号告警
  mode = 'allFail';
  await poller.tick();
  await poller.tick();
  await poller.tick();
  assert.equal(alerts.length, 3);
  assert.match(alerts[2].content, /^🚨 告警：全部账号拉取连续失败/);

  mode = 'onlyA1Fail';
  await poller.tick(); // a1 独立失败第 1 轮
  await poller.tick(); // a1 独立失败第 2 轮
  assert.equal(alerts.length, 3, '全站故障后单账号独立失败未达阈值前不打扰');

  await poller.tick(); // a1 独立失败第 3 轮 → 静默清理全站故障并切换为单账号告警
  assert.equal(alerts.length, 4, '应直接转为单账号告警，不误发「全部已恢复」');
  assert.match(alerts[3].content, /^🚨 告警：账号 \[acc_one\] 连续拉取失败/);
  assert.match(alerts[3].content, /其余 2\/3 个账号已正常/);

  // 随后 a1 也恢复正常 → 只发该账号的恢复通知
  mode = 'allOk';
  await poller.tick();
  assert.equal(alerts.length, 5);
  assert.match(alerts[4].content, /^✅ 恢复：账号 \[acc_one\] 拉取已恢复/);
});

test('Poller 拉取故障状态机边界：全站再故障、Cookie 401/403 混杂/切换、预存单账号告警接管与 threshold=1/单账号', async () => {
  // 1. 全站故障 → 部分恢复 → 再次全站故障 → 全部恢复；以及全站故障后仅剩 Cookie 403 / 全部转 401
  {
    const dir = await mkdtemp(join(tmpdir(), 'x2qq-alert-edge1-'));
    const store = new Store(join(dir, 'state.json'));
    await store.load();
    const alerts = [];
    const fakeQq = {
      sendGroupText: async (target, content) => {
        alerts.push({ target, content });
      },
    };
    const cfg = {
      ...baseConfig({ forward: { accountStaggerSec: 0 } }),
      accounts: [
        { key: 'a1', handle: 'acc_one', displayName: '账号一', provider: 'file' },
        { key: 'a2', handle: 'acc_two', displayName: '账号二', provider: 'file' },
        { key: 'a3', handle: 'acc_three', displayName: '账号三', provider: 'file' },
      ],
      alert: {
        enabled: true,
        targets: ['c2c:ADMIN1'],
        cooldownMinutes: 60,
        fetchFailThreshold: 3,
        notifyRecovery: true,
      },
    };
    const alerter = new AdminAlerter({ cfg, qq: fakeQq, logger: captureLogger() });
    const poller = new Poller({ cfg, qq: fakeQq, store, logger: captureLogger(), alerter });

    let mode = 'allFail';
    poller.collectTweets = async (acc) => {
      if (mode === 'allFail') throw new Error('read ECONNRESET');
      if (mode === 'onlyA1Fail' && acc.key === 'a1') throw new Error('read ECONNRESET');
      if (mode === 'onlyA1Cookie403' && acc.key === 'a1') {
        throw Object.assign(new Error('X 拒绝了请求（403），cookie 可能已失效'), { code: 403 });
      }
      if (mode === 'allCookie401') {
        throw Object.assign(new Error('X 拒绝了请求（401），cookie 可能已失效'), { code: 401 });
      }
      if (mode === 'a1CookieOthersNet') {
        if (acc.key === 'a1') throw Object.assign(new Error('HTTP 403'), { code: 403 });
        throw new Error('read ECONNRESET');
      }
      return [];
    };

    // 1a. 全站失败 3 轮 → 部分恢复 2 轮 → 再次全站失败 → 部分恢复 1 轮（独立计数应已重置，不误报单账号）→ 全恢复
    await poller.tick();
    await poller.tick();
    await poller.tick();
    assert.equal(alerts.length, 1);

    mode = 'onlyA1Fail';
    await poller.tick();
    await poller.tick();
    assert.equal(alerts.length, 1);

    mode = 'allFail';
    await poller.tick(); // 再次全站失败：清零单账号观察计数
    assert.equal(alerts.length, 1);

    mode = 'onlyA1Fail';
    await poller.tick(); // 若未清零此处 iso 会变 3 误报单账号
    assert.equal(alerts.length, 1, '再次全站失败后应重置单账号观察计数，不能在恢复首轮误报单账号');

    mode = 'allOk';
    await poller.tick();
    assert.equal(alerts.length, 2);
    assert.match(alerts[1].content, /^✅ 恢复：全部账号拉取已恢复/);
    assert.match(alerts[1].content, /此前连续失败 4 轮/);

    // 1b. 全站故障后部分恢复，仅剩账号为 Cookie 403：应静默退出全站观察期，恢复后仅发 Cookie 恢复通知
    mode = 'allFail';
    await poller.tick();
    await poller.tick();
    await poller.tick();
    assert.equal(alerts.length, 3);
    assert.match(alerts[2].content, /^🚨 告警：全部账号拉取连续失败/);

    mode = 'onlyA1Cookie403';
    await poller.tick();
    assert.equal(alerts.length, 4);
    assert.match(alerts[3].content, /^🚨 告警：X Cookie 可能已失效/);
    assert.equal(poller.globalFetchOutageActive, false, '仅剩 Cookie 403 时应静默结束全站网络观察态');

    mode = 'allOk';
    await poller.tick();
    assert.equal(alerts.length, 5, '恢复时只应发一条 Cookie 恢复通知，不应重复发全站恢复');
    assert.match(alerts[4].content, /^✅ 恢复：X Cookie 拉取已恢复/);

    // 1c. 全站网络故障直接演变为全站 Cookie 401：应由 Cookie 告警接管，恢复后不重复发两条恢复
    mode = 'allFail';
    await poller.tick();
    await poller.tick();
    await poller.tick();
    assert.equal(alerts.length, 6);

    mode = 'allCookie401';
    await poller.tick();
    assert.equal(alerts.length, 7);
    assert.match(alerts[6].content, /^🚨 告警：X Cookie 可能已失效/);
    assert.equal(poller.globalFetchOutageActive, false);

    mode = 'allOk';
    await poller.tick();
    assert.equal(alerts.length, 8);
    assert.match(alerts[7].content, /^✅ 恢复：X Cookie 拉取已恢复/);

    // 1d. 非全站故障态下：a1 报 Cookie 403 同时其余账号报网络失败 2 轮，第 3 轮 a1/a3 恢复而 a2 仍网络失败 → a2 应立刻按满 3 轮告警
    mode = 'a1CookieOthersNet';
    await poller.tick();
    await poller.tick();
    assert.equal(alerts.length, 9);
    assert.match(alerts[8].content, /^🚨 告警：X Cookie 可能已失效/);

    poller.collectTweets = async (acc) => {
      if (acc.key === 'a2') throw new Error('read ECONNRESET');
      return [];
    };
    await poller.tick();
    assert.equal(alerts.length, 11, 'Cookie 恢复且 a2 连续网络失败满 3 轮应立即触发单账号告警');
    assert.match(alerts[9].content, /^✅ 恢复：X Cookie 拉取已恢复/);
    assert.match(alerts[10].content, /^🚨 告警：账号 \[acc_two\] 连续拉取失败/);
  }

  // 2. 预存单账号告警 → 全站故障接管 → 退回单账号告警（不得被旧单账号冷却吞掉）
  {
    const dir = await mkdtemp(join(tmpdir(), 'x2qq-alert-edge2-'));
    const store = new Store(join(dir, 'state.json'));
    await store.load();
    const alerts = [];
    const fakeQq = {
      sendGroupText: async (target, content) => {
        alerts.push({ target, content });
      },
    };
    const cfg = {
      ...baseConfig({ forward: { accountStaggerSec: 0 } }),
      accounts: [
        { key: 'a1', handle: 'acc_one', displayName: '账号一', provider: 'file' },
        { key: 'a2', handle: 'acc_two', displayName: '账号二', provider: 'file' },
        { key: 'a3', handle: 'acc_three', displayName: '账号三', provider: 'file' },
      ],
      alert: {
        enabled: true,
        targets: ['c2c:ADMIN1'],
        cooldownMinutes: 60,
        fetchFailThreshold: 3,
        notifyRecovery: true,
      },
    };
    const alerter = new AdminAlerter({ cfg, qq: fakeQq, logger: captureLogger() });
    const poller = new Poller({ cfg, qq: fakeQq, store, logger: captureLogger(), alerter });

    let mode = 'onlyA1Fail';
    poller.collectTweets = async (acc) => {
      if (mode === 'allFail') throw new Error('read ECONNRESET');
      if (mode === 'onlyA1Fail' && acc.key === 'a1') throw new Error('User not found');
      return [];
    };

    await poller.tick();
    await poller.tick();
    await poller.tick();
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].content, /^🚨 告警：账号 \[acc_one\] 连续拉取失败/);

    mode = 'allFail';
    await poller.tick();
    await poller.tick();
    await poller.tick();
    assert.equal(alerts.length, 2);
    assert.match(alerts[1].content, /^🚨 告警：全部账号拉取连续失败/);

    mode = 'onlyA1Fail';
    await poller.tick();
    await poller.tick();
    assert.equal(alerts.length, 2);
    await poller.tick();
    assert.equal(alerts.length, 3, '全站故障接管后再退回单账号故障时，不应被全站前的旧冷却静默吞掉');
    assert.match(alerts[2].content, /^🚨 告警：账号 \[acc_one\] 连续拉取失败/);
    assert.match(alerts[2].content, /其余 2\/3 个账号已正常/);

    mode = 'allOk';
    await poller.tick();
    assert.equal(alerts.length, 4);
    assert.match(alerts[3].content, /^✅ 恢复：账号 \[acc_one\] 拉取已恢复/);
  }

  // 3. fetchFailThreshold = 1 与单账号（accounts.length === 1）边界
  {
    const dir = await mkdtemp(join(tmpdir(), 'x2qq-alert-edge3-'));
    const store = new Store(join(dir, 'state.json'));
    await store.load();
    const alerts = [];
    const fakeQq = {
      sendGroupText: async (target, content) => {
        alerts.push({ target, content });
      },
    };
    const cfg = {
      ...baseConfig({ forward: { accountStaggerSec: 0 } }),
      accounts: [{ key: 'solo', handle: 'solo_acc', displayName: '独苗', provider: 'file' }],
      alert: {
        enabled: true,
        targets: ['c2c:ADMIN1'],
        cooldownMinutes: 60,
        fetchFailThreshold: 1,
        notifyRecovery: true,
      },
    };
    const alerter = new AdminAlerter({ cfg, qq: fakeQq, logger: captureLogger() });
    const poller = new Poller({ cfg, qq: fakeQq, store, logger: captureLogger(), alerter });

    let fail = true;
    poller.collectTweets = async () => {
      if (fail) throw new Error('read ECONNRESET');
      return [];
    };

    await poller.tick();
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].content, /^🚨 告警：全部账号拉取连续失败/);
    assert.match(alerts[0].content, /全部 1 个账号/);

    fail = false;
    await poller.tick();
    assert.equal(alerts.length, 2);
    assert.match(alerts[1].content, /^✅ 恢复：全部账号拉取已恢复/);
    assert.match(alerts[1].content, /此前连续失败 1 轮/);
  }
});

test('AdminAlerter.clear 并发等待全部在途告警（含 force 并发），清理后不复活也不误发恢复通知', async () => {
  const sent = [];
  const resolvers = [];
  const qq = {
    sendGroupText: async (_target, content) => {
      await new Promise((resolve) => {
        resolvers.push(() => {
          sent.push(content);
          resolve();
        });
      });
    },
  };
  const alerter = new AdminAlerter({
    cfg: { alert: { enabled: true, targets: ['c2c:ADMIN1'], cooldownMinutes: 60, notifyRecovery: true } },
    qq,
    logger: captureLogger(),
  });

  // 触发一条慢发送 notify 与一条同 key 并发 force notify，随后调用 clear
  const pSlow = alerter.notify('race_key', { title: '慢告警', lines: ['原因：1'] });
  const pForce = alerter.notify('race_key', { title: '强制告警', lines: ['原因：2'], force: true });
  const pClear = alerter.clear('race_key');

  // 让 force 先结束、慢告警后结束：clear 必须等待二者都完成后再删除状态
  assert.equal(resolvers.length, 2);
  resolvers[1]();
  await pForce;
  resolvers[0]();
  const [slowRes, cleared] = await Promise.all([pSlow, pClear]);
  assert.equal(slowRes.sent, 1);
  assert.equal(cleared, true);
  assert.equal(sent.length, 2);

  // clear 后状态已干净：resolve 不应发恢复，再次 notify 不应被冷却拦截
  const rec = await alerter.resolve('race_key', { detail: '不应发送' });
  assert.equal(rec.skipped, true);
  assert.equal(sent.length, 2);

  const pAfter = alerter.notify('race_key', { title: '新告警', lines: ['原因：3'] });
  assert.equal(resolvers.length, 3);
  resolvers[2]();
  const afterRes = await pAfter;
  assert.equal(afterRes.sent, 1);
  assert.equal(sent.length, 3);
});

test('routeTag 与 formatRouteChain 边界处理：缺 label、空项、空 custom CLI 与已有后缀不重复拼接', () => {
  assert.equal(routeTag(null), '未知路由');
  assert.equal(routeTag({ type: 'cli', displayName: '主模' }), '主模（Agent CLI）');
  assert.equal(routeTag({ type: 'cli', model: 'm1' }), 'm1（Agent CLI）');
  assert.equal(routeTag({ type: 'cli', label: 'Agent CLI' }), 'Agent CLI');
  assert.equal(routeTag({ type: 'cli' }), 'Agent CLI');
  assert.equal(routeTag({ type: 'api' }), 'AI（LLM API）');
  assert.equal(routeTag({ type: 'cli', label: '主模（Agent CLI）' }), '主模（Agent CLI）');
  assert.equal(
    formatRouteChain({
      provider: 'auto',
      routes: [null, { type: 'cli', model: 'm1' }, { type: 'api', displayName: '备模' }, { type: 'cli', label: 'Agent CLI' }],
    }),
    'm1（Agent CLI）→备模（LLM API）→Agent CLI→X自动翻译',
  );
  assert.equal(
    formatRouteChain({ provider: 'cli', routes: [null, undefined] }),
    'X自动翻译（未配齐可用模型路由）',
  );
});

test('agy 档位后缀自动去重 --effort、90s 默认超时与偶发超时独立短冷却', async () => {
  // 1. agyModelIncludesEffort：覆盖全部连字符与括号档位后缀，普通基础模型返回 false
  for (const m of [
    'gemini-helium-low',
    'gemini-helium-medium',
    'gemini-helium-high',
    'gemini-helium-xhigh',
    'claude-sonnet-5-5-none',
    'claude-opus-5-5-max',
    'Gemini Helium (Low)',
    'Gemini Neon (XHigh)',
  ]) {
    assert.equal(agyModelIncludesEffort(m), true, `${m} 应识别为已含档位后缀`);
  }
  for (const m of ['', 'claude-sonnet-5-5', 'gemini-pro-orchestrator', 'deepseek-flash', 'my-model-preview']) {
    assert.equal(agyModelIncludesEffort(m), false, `${m} 不应误判为已含档位后缀`);
  }

  // claude 预设不受 agy 规则影响，仍透传 --effort
  const claudeInv = buildCliInvocation('hi', {
    preset: 'claude',
    command: 'claude',
    model: 'claude-sonnet-low',
    effort: 'low',
    outputFormat: 'json',
  });
  assert.ok(claudeInv.args.includes('--effort'), '非 agy 预设仍应透传 --effort');

  // 2. translateConfig：默认 CLI 超时为 90s；agy 含档位后缀的路由自动剥离冗余 effort，同组无后缀路由仍正常继承
  const conf = translateConfig({
    translate: {
      provider: 'cli',
      cli: {
        preset: 'agy',
        effort: 'low',
        cooldownMs: 180000,
        timeoutCooldownMs: 25000,
        routes: [
          { displayName: '主力', model: 'claude-sonnet-5-5-low', effort: 'low' },
          { displayName: '重复主力', model: 'claude-sonnet-5-5-low' },
          { displayName: '备模', model: 'gemini-helium-low', timeoutCooldownMs: 0 },
          { displayName: '基础模型', model: 'gemini-pro-orchestrator', timeoutCooldownMs: '' },
        ],
      },
      api: {
        displayName: 'API',
        model: 'm-api',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test',
      },
    },
  });
  assert.equal(conf.cli.timeoutMs, 90000);
  assert.equal(conf.cli.routes.length, 3, '仅冗余 effort 差异的同模型 agy 路由应去重');
  assert.equal(conf.cli.routes[0].effort, '');
  assert.equal(conf.cli.routes[0].timeoutCooldownMs, 25000);
  assert.equal(conf.cli.routes[1].effort, '');
  assert.equal(conf.cli.routes[1].timeoutCooldownMs, 0);
  assert.equal(conf.cli.routes[2].effort, 'low', '无档位后缀的 agy 模型仍应继承父级 effort');
  assert.equal(conf.cli.routes[2].timeoutCooldownMs, null, '子路由写空串应回退自动超时冷却');

  // 3. isTimeoutError 与 computeRouteCooldownMs 拆分策略
  assert.equal(isTimeoutError(new Error('Agent CLI 调用超时（90s）')), true);
  assert.equal(isTimeoutError(new Error('请求超时')), true);
  assert.equal(isTimeoutError(new Error('context deadline exceeded')), true);
  assert.equal(isTimeoutError(Object.assign(new Error('socket hung'), { code: 'ETIMEDOUT' })), true);
  assert.equal(isTimeoutError(new Error('翻译接口返回错误 (HTTP 504): Gateway Timeout')), true);
  assert.equal(isTimeoutError(new Error('翻译接口返回错误 (HTTP 400): timeout field invalid')), false);
  assert.equal(isTimeoutError(new Error('Third-party quota reached. Resets in 10m')), false);

  // 默认偶发超时冷却为 min(cooldownMs, 30s)，普通错误保持 cooldownMs，配额重置优先
  assert.equal(computeRouteCooldownMs({ cooldownMs: 180000 }, new Error('Agent CLI 调用超时（90s）')), 30_000);
  assert.equal(computeRouteCooldownMs({ cooldownMs: 10000 }, new Error('Agent CLI 调用超时（90s）')), 10_000);
  assert.equal(computeRouteCooldownMs({ cooldownMs: 0, timeoutCooldownMs: 30000 }, new Error('请求超时')), 0);
  assert.equal(computeRouteCooldownMs({ cooldownMs: 180000, timeoutCooldownMs: 0 }, new Error('请求超时')), 0);
  assert.equal(computeRouteCooldownMs({ cooldownMs: 180000, timeoutCooldownMs: 45000 }, new Error('请求超时')), 45_000);
  assert.equal(computeRouteCooldownMs({ cooldownMs: 180000, timeoutCooldownMs: 0 }, new Error('HTTP 502')), 180_000);
  assert.equal(
    computeRouteCooldownMs({ cooldownMs: 180000, timeoutCooldownMs: 0 }, new Error('Resets in 10m (timeout)')),
    600_000,
  );

  // 4. Poller 端到端：偶发超时按 timeoutCooldownMs 短冷却（0 时不连累下一条；默认 30s 时日志记录冷却 30s 而非 180s）
  const cfgNoTimeoutCd = {
    ...baseConfig(),
    translate: {
      provider: 'cli',
      cli: {
        preset: 'agy',
        command: 'agy',
        model: 'gemini-helium-low',
        displayName: '备模CLI',
        retries: 0,
        cooldownMs: 180000,
        timeoutCooldownMs: 0,
      },
      api: {
        displayName: '兜底API',
        model: 'api-m',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test',
      },
    },
  };
  let cliCount = 0;
  const poller0 = new Poller({
    cfg: cfgNoTimeoutCd,
    qq: null,
    store: null,
    logger: captureLogger(),
    runCli: async () => {
      cliCount += 1;
      if (cliCount === 1) throw new Error('Agent CLI 调用超时（90s）');
      return 'CLI 恢复译文';
    },
    request: async () => ({ status: 200, data: { choices: [{ message: { content: 'API 兜底译文' } }] } }),
  });
  assert.deepEqual(await poller0.translateBody(cfgNoTimeoutCd, '推文1', 't1'), { text: 'API 兜底译文', by: '兜底API' });
  assert.deepEqual(
    await poller0.translateBody(cfgNoTimeoutCd, '推文2', 't2'),
    { text: 'CLI 恢复译文', by: '备模CLI' },
    'timeoutCooldownMs=0 时偶发超时不应连累下一条推文',
  );
  assert.equal(cliCount, 2);

  const logs = [];
  const baseLog = captureLogger();
  const spyLogger = {
    ...baseLog,
    warn: (m) => {
      logs.push(m);
      baseLog.warn(m);
    },
  };
  const cfgDefaultTimeoutCd = {
    ...cfgNoTimeoutCd,
    translate: {
      ...cfgNoTimeoutCd.translate,
      cli: { ...cfgNoTimeoutCd.translate.cli, timeoutCooldownMs: undefined },
    },
  };
  const poller30 = new Poller({
    cfg: cfgDefaultTimeoutCd,
    qq: null,
    store: null,
    logger: spyLogger,
    runCli: async () => {
      throw new Error('Agent CLI 调用超时（90s）');
    },
    request: async () => ({ status: 200, data: { choices: [{ message: { content: 'API 兜底译文' } }] } }),
  });
  await poller30.translateBody(cfgDefaultTimeoutCd, '推文3', 't3');
  assert.ok(
    logs.some((m) => m.includes('本路由冷却 30s')),
    `偶发超时默认应只冷却 30s 而非 180s，实际日志：${logs.join(' | ')}`,
  );
});

test('agy 路由归一化、isTimeoutError 与冷却策略边界回归', async () => {
  // 1. agyModelIncludesEffort：空白/大小写/括号内空白正常识别，无基础模型名的孤立后缀不误判
  for (const m of ['  gemini-helium-low  ', 'GEMINI-HELIUM-XHIGH', 'Gemini Helium ( Low )', 'a-none']) {
    assert.equal(agyModelIncludesEffort(m), true, `${JSON.stringify(m)} 应识别为已含档位后缀`);
  }
  for (const m of ['-low', '--low', '(low)', ' (High) ', '', '   ', null, undefined]) {
    assert.equal(agyModelIncludesEffort(m), false, `${JSON.stringify(m)} 不应误判为已含档位后缀`);
  }

  // 2. 自定义 command、跨预设切换不泄漏 effort、非 effort 预设路由去重、顶层 translate.routes 去重
  const customCmdInv = buildCliInvocation('hi', {
    preset: 'agy',
    command: 'C:\\tools\\agy.cmd',
    model: '  Gemini Helium (Low)  ',
    effort: 'high',
    outputFormat: 'json',
  });
  assert.equal(customCmdInv.command, 'C:\\tools\\agy.cmd');
  assert.ok(!customCmdInv.args.includes('--effort'), '自定义 agy 路径下带档位后缀模型也应省略 --effort');

  for (const badTimeout of [-5000, 0, NaN, Infinity, true, false, '   ', 'abc']) {
    const inv = buildCliInvocation('hi', { preset: 'agy', model: 'claude-sonnet-5-5', timeoutMs: badTimeout });
    const idx = inv.args.indexOf('--print-timeout');
    assert.equal(inv.args[idx + 1], '90s', `非法 timeoutMs=${String(badTimeout)} 应回退 90s`);
  }

  const presetConf = translateConfig({
    translate: {
      provider: 'cli',
      cli: {
        preset: 'agy',
        effort: 'xhigh',
        timeoutCooldownMs: 20000,
        routes: [
          { displayName: 'Claude默认', preset: 'claude', model: 'claude-sonnet-4' },
          { displayName: 'Claude显式', preset: 'claude', model: 'claude-sonnet-low', effort: 'low' },
          { displayName: 'Codex1', preset: 'codex', model: 'o4-mini' },
          { displayName: 'Codex2', preset: 'codex', model: 'o4-mini', effort: 'high' },
          { displayName: 'Gemini1', preset: 'gemini', model: 'gemini-2.5-pro', effort: 'medium' },
        ],
      },
    },
  });
  assert.equal(presetConf.cli.routes.length, 4, '不支持 effort 的 codex 同模型路由应去重');
  assert.equal(presetConf.cli.routes[0].effort, '', '切换 preset 到 claude 时不应泄漏父级 agy effort');
  assert.equal(presetConf.cli.routes[1].effort, 'low', 'claude 显式 effort 即使模型以 -low 结尾也应保留');
  assert.equal(presetConf.cli.routes[2].effort, '', 'codex 预设不应保留 effort');
  assert.equal(presetConf.cli.routes[3].effort, '', 'gemini 预设不应保留 effort');

  const topRoutesConf = translateConfig({
    translate: {
      provider: 'auto',
      routes: [
        { type: 'cli', displayName: 'A1', model: 'claude-sonnet-5-5-low', effort: 'low' },
        { type: 'cli', displayName: 'A2', model: '  claude-sonnet-5-5-low  ' },
        { type: 'cli', displayName: 'B低', model: 'claude-sonnet-5-5', effort: 'low' },
        { type: 'cli', displayName: 'B高', model: 'claude-sonnet-5-5', effort: 'high' },
      ],
      cli: { preset: 'agy', effort: 'medium' },
    },
  });
  assert.equal(topRoutesConf.routes.length, 3, '顶层 translate.routes 中仅冗余 effort 差异的 agy 路由应去重');
  assert.equal(topRoutesConf.routes[0].effort, '');
  assert.equal(topRoutesConf.routes[1].effort, 'low');
  assert.equal(topRoutesConf.routes[2].effort, 'high');

  // 3. isTimeoutError：防误判（非 Error、4xx/429、配额、CLI 参数错误、字段名）与防漏判（代理超时、408/504/524、嵌套 cause）
  for (const nonErr of [null, undefined, 0, false, true, {}, '']) {
    assert.equal(isTimeoutError(nonErr), false, `非超时输入 ${String(nonErr)} 应返回 false`);
  }
  assert.equal(isTimeoutError('request timed out'), true);
  assert.equal(isTimeoutError('HTTP 400: timeout field invalid'), false);

  const cyclicErr = new Error('普通错误');
  cyclicErr.cause = cyclicErr;
  assert.equal(isTimeoutError(cyclicErr), false, '循环 cause 引用不应死循环');

  for (const yesErr of [
    new Error('代理连接超时'),
    new Error('翻译接口返回错误 (HTTP 408): HTTP 408'),
    new Error('翻译接口返回错误 (HTTP 504): HTTP 504'),
    new Error('翻译接口返回的不是 JSON (HTTP 504): <html>504</html>'),
    new Error('翻译接口返回错误 (HTTP 524): Cloudflare error'),
    { status: 408 },
    { statusCode: 504 },
    new Error('Agent CLI 退出码 1：error: TLS handshake timeout'),
    new Error('Agent CLI 退出码 1：error: read tcp: i/o timeout'),
    new Error('fetch failed', { cause: new Error('request timed out') }),
    new Error('wrapper', {
      cause: new Error('inner', {
        cause: Object.assign(new Error('failed'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
      }),
    }),
    new Error('wrapper', {
      cause: Object.assign(new Error('aborted'), { name: 'TimeoutError' }),
    }),
  ]) {
    assert.equal(isTimeoutError(yesErr), true, `应识别为超时错误：${yesErr?.message || JSON.stringify(yesErr)}`);
  }

  for (const noErr of [
    new Error('翻译接口返回错误 (HTTP 400): timeout field invalid'),
    new Error('翻译接口返回错误 (HTTP 401): token timeout'),
    new Error('翻译接口返回错误 (HTTP 403): session timeout'),
    new Error('翻译接口返回错误 (HTTP 404): /timeout not found'),
    new Error('翻译接口返回错误 (HTTP 422): timeout must be positive'),
    new Error('翻译接口返回错误 (HTTP 429): rate limit timeout'),
    { status: 429, message: 'rate limit timeout' },
    new Error('Third-party quota reached (timeout)'),
    new Error('RESOURCE_EXHAUSTED: request timeout'),
    new Error('Agent CLI 退出码 2：unknown flag: --print-timeout'),
    new Error('Agent CLI 退出码 2：flag provided but not defined: -print-timeout'),
    new Error('Agent CLI 退出码 1：--effort is not supported for model "foo-timeout"'),
    new Error('Agent CLI 退出码 1：error: timeout_ms must be > 0'),
  ]) {
    assert.equal(isTimeoutError(noErr), false, `不应误判为超时错误：${noErr?.message || JSON.stringify(noErr)}`);
  }

  // 4. parseOptionalNonNegInt / timeoutCooldownMs 继承覆盖 & computeRouteCooldownMs 边界
  const cdConf = translateConfig({
    translate: {
      provider: 'cli',
      cli: {
        preset: 'agy',
        cooldownMs: '   ', // 空白串不应被 Number('   ') 当成 0 关闭冷却
        timeoutCooldownMs: 25000,
        routes: [
          { displayName: '继承', model: 'm1' },
          { displayName: '空白清回自动', model: 'm2', timeoutCooldownMs: '   ' },
          { displayName: 'null清回自动', model: 'm3', timeoutCooldownMs: null },
          { displayName: '显式关超时冷却', model: 'm4', timeoutCooldownMs: '0' },
          { displayName: '负数回退父级', model: 'm5', timeoutCooldownMs: -10 },
          { displayName: '布尔回退父级', model: 'm6', timeoutCooldownMs: false },
          { displayName: 'NaN回退父级', model: 'm7', timeoutCooldownMs: NaN },
        ],
      },
      api: {
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test',
        cooldownMs: 180000,
        timeoutCooldownMs: '   ',
        routes: [
          { displayName: 'API1', model: 'a1' },
          { displayName: 'API2', model: 'a2', timeoutCooldownMs: 12000 },
        ],
      },
    },
  });
  assert.equal(cdConf.cli.cooldownMs, 180000, '空白 cooldownMs 应回退默认 180000 而非 0');
  assert.equal(cdConf.cli.routes[0].timeoutCooldownMs, 25000);
  assert.equal(cdConf.cli.routes[1].timeoutCooldownMs, null, '子路由空白串应重置为自动超时冷却');
  assert.equal(cdConf.cli.routes[2].timeoutCooldownMs, null, '子路由 null 应重置为自动超时冷却');
  assert.equal(cdConf.cli.routes[3].timeoutCooldownMs, 0);
  assert.equal(cdConf.cli.routes[4].timeoutCooldownMs, 25000, '非法负数子路由应回退父级 timeoutCooldownMs');
  assert.equal(cdConf.cli.routes[5].timeoutCooldownMs, 25000, '非法布尔子路由应回退父级 timeoutCooldownMs');
  assert.equal(cdConf.cli.routes[6].timeoutCooldownMs, 25000, '非法 NaN 子路由应回退父级 timeoutCooldownMs');
  assert.equal(cdConf.api.timeoutCooldownMs, null, '父级空白 timeoutCooldownMs 应回退 null（自动）而非 0');
  assert.equal(cdConf.api.routes[0].timeoutCooldownMs, null);
  assert.equal(cdConf.api.routes[1].timeoutCooldownMs, 12000);

  // timeoutCooldownMs 不应超过 cooldownMs；非法 cooldownMs / timeoutCooldownMs 应安全回退；配额误含 timeout 走完整冷却
  assert.equal(computeRouteCooldownMs({ cooldownMs: 10000, timeoutCooldownMs: 30000 }, new Error('请求超时')), 10_000);
  assert.equal(computeRouteCooldownMs({ cooldownMs: 180000, timeoutCooldownMs: 250000 }, new Error('请求超时')), 180_000);
  for (const badCd of ['', '   ', null, undefined, false, true, -100, NaN]) {
    assert.equal(computeRouteCooldownMs({ cooldownMs: badCd }, new Error('HTTP 502')), 180_000);
    assert.equal(computeRouteCooldownMs({ cooldownMs: badCd }, new Error('请求超时')), 30_000);
  }
  for (const badTCd of ['', '   ', null, undefined, false, true, -1, NaN]) {
    assert.equal(computeRouteCooldownMs({ cooldownMs: 180000, timeoutCooldownMs: badTCd }, new Error('请求超时')), 30_000);
  }
  assert.equal(
    computeRouteCooldownMs({ cooldownMs: 180000, timeoutCooldownMs: 0 }, new Error('Third-party quota reached (timeout)')),
    180_000,
    '配额错误即使带 timeout 字样也不应走短冷却或 0 冷却',
  );

  // 5. Poller 短冷却 Math.ceil（不显示 0s）与冷却过期后清理 routeCooldowns
  const shortLogs = [];
  const shortBaseLog = captureLogger();
  const shortSpyLogger = {
    ...shortBaseLog,
    warn: (m) => {
      shortLogs.push(m);
      shortBaseLog.warn(m);
    },
  };
  const cfgShort = {
    ...baseConfig(),
    translate: {
      provider: 'cli',
      cli: {
        preset: 'agy',
        command: 'agy',
        model: 'gemini-helium-low',
        displayName: '短冷CLI',
        retries: 0,
        cooldownMs: 180000,
        timeoutCooldownMs: 500,
      },
      api: {
        displayName: '兜底API',
        model: 'api-m',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test',
      },
    },
  };
  let shortCliCalls = 0;
  const pollerShort = new Poller({
    cfg: cfgShort,
    qq: null,
    store: null,
    logger: shortSpyLogger,
    runCli: async () => {
      shortCliCalls += 1;
      throw new Error('Agent CLI 调用超时（90s）');
    },
    request: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      const isPromo = body.messages[0].content.includes('PROMO');
      return { status: 200, data: { choices: [{ message: { content: isPromo ? 'OK' : 'API 兜底译文' } }] } };
    },
  });
  await pollerShort.translateBody(cfgShort, '短冷却测试1', 's1');
  assert.ok(
    shortLogs.some((m) => m.includes('本路由冷却 1s')),
    `500ms 短冷却应向上取整记录为 1s 而非 0s，实际日志：${shortLogs.join(' | ')}`,
  );
  assert.equal(pollerShort.routeCooldowns.size, 1);

  // 冷却期内 checkPromo 应跳过 CLI 直达 API
  const promoRes = await pollerShort.checkPromo(cfgShort, '普通推文');
  assert.equal(promoRes.promo, false);
  assert.equal(shortCliCalls, 1, '冷却期内推广判定应跳过 CLI');

  // 模拟冷却已过期，并把 timeoutCooldownMs 改为 0 后再次超时：应重新尝试 CLI 且清理旧冷却记录
  const [routeKey] = pollerShort.routeCooldowns.keys();
  pollerShort.routeCooldowns.set(routeKey, Date.now() - 10);
  const cfgZeroAfter = {
    ...cfgShort,
    translate: {
      ...cfgShort.translate,
      cli: { ...cfgShort.translate.cli, timeoutCooldownMs: 0 },
    },
  };
  await pollerShort.translateBody(cfgZeroAfter, '过期后测试2', 's2');
  assert.equal(shortCliCalls, 2, '冷却过期后应重新尝试 CLI');
  assert.equal(pollerShort.routeCooldowns.has(routeKey), false, '过期且新冷却为 0 时不应残留旧冷却记录');
});

test('formatNoticeMarkdown 与 QQClient 提示消息默认 Markdown 发送及纯文本兜底', async () => {
  // 1. 单行提示：带键值冒号只加粗前缀，带括号内冒号不误拆，普通单行整体加粗，多码元 emoji 精确匹配
  assert.equal(
    formatNoticeMarkdown('✅ 已开启翻译，当前路由：主模（Agent CLI）→X自动翻译'),
    '**✅ 已开启翻译，当前路由**：主模（Agent CLI）→X自动翻译',
  );
  assert.equal(
    formatNoticeMarkdown('⚠️ 未获取到推文（ID：123456），可能已删除或 ID 有误'),
    '**⚠️ 未获取到推文（ID：123456），可能已删除或 ID 有误**',
  );
  assert.equal(
    formatNoticeMarkdown('⚠️ 视频因内容违规无法发送'),
    '**⚠️ 视频因内容违规无法发送**',
  );
  assert.equal(
    formatNoticeMarkdown('⚠️ ：内容'),
    '**⚠️ ：内容**',
    '冒号前只有空白时不应生成非法 **⚠️ **',
  );
  assert.equal(
    formatNoticeMarkdown('ℹ️ 提示 ：内容'),
    '**ℹ️ 提示**：内容',
    '冒号前的尾随空格应裁掉避免破坏加粗闭合',
  );
  assert.equal(
    formatNoticeMarkdown(`ℹ️ ${'甲'.repeat(27)}：值`),
    `**ℹ️ ${'甲'.repeat(27)}**：值`,
    '多码元 emoji 不应吞掉前缀长度预算',
  );
  assert.equal(
    formatNoticeMarkdown('🔥 提示：测试'),
    '**🔥 提示：测试**',
    '非白名单 emoji 不应借高代理项误命中键值拆分',
  );
  assert.equal(
    formatNoticeMarkdown('⚠️ 路径失败 C:\\', null),
    '**⚠️ 路径失败 C:\\\u200B**',
    '末尾反斜杠不应转义闭合 **，且 opts=null 安全',
  );

  // 1.5 截断不超上限且不留未闭合 **
  const longSingle = formatNoticeMarkdown(`⚠️ ${'很长的内容'.repeat(10)}`, { maxChars: 20 });
  assert.ok(longSingle.length <= 20, `截断后不应超 maxChars，实际 ${longSingle.length}`);
  assert.equal((longSingle.match(/\*\*/g) || []).length % 2, 0, '单行截断不应留未闭合 **');
  assert.ok(longSingle.endsWith('…**'));
  const longHeading = formatNoticeMarkdown('🚨 告警：一个非常非常长的故障标题\n原因：test', { maxChars: 24 });
  assert.ok(longHeading.length <= 24);
  assert.equal((longHeading.match(/\*\*/g) || []).length % 2, 0, '标题截断不应留未闭合 **');

  // 2. 多行状态列表、告警键值行、引用提示块与危险 Markdown/HTML/链接/~~~ 代码围栏转义
  const statusMd = formatNoticeMarkdown(
    formatItemStatus({
      kindName: '回复',
      verb: '回复',
      subs: ['acc1', 'acc2'],
      names: { acc1: '账号一', acc2: '账号二' },
      flags: { acc1: true, acc2: false },
    }),
  );
  assert.match(statusMd, /^### \*\*ℹ️ 当前已订阅的「回复」转发状态：\*\*/);
  assert.match(statusMd, /\n- ✅ acc1 · 账号一\n- 🔕 acc2 · 账号二\n/);
  assert.match(statusMd, /\n> \*\*用法\*\*：\/回复 <账号> 开\|关\n> \/回复 开\|关（批量）$/);

  const safeMd = formatNoticeMarkdown(
    '🚨 告警：异常 *星号*\n时间：2026-12-25 12:00:00\n原因：失败 <openid> [点我](https://evil.example)\n可用账号：\n---\n# 伪造标题\n~~~js\nconst a = 1;\n~~~\n提示：同类告警 60 分钟内不再重复发送',
  );
  assert.match(safeMd, /^### 🚨 告警：异常 \*星号\*/);
  assert.match(safeMd, /- \*\*时间\*\*：2026-12-25 12:00:00/);
  assert.match(safeMd, /- \*\*原因\*\*：失败 <\u200Bopenid> \[点我\]\u200B\(https:\/\/evil\.example\)/);
  assert.match(safeMd, /- \*\*可用账号\*\*：/);
  assert.match(safeMd, /\n\u200B---\n\u200B# 伪造标题\n\u200B~~~js\nconst a = 1;\n\u200B~~~\n/);
  assert.match(safeMd, /\n> \*\*提示\*\*：同类告警 60 分钟内不再重复发送$/);

  // 3. QQClient.sendGroupReply / sendGroupNotice：默认发 msg_type=2，40034005 去点重试，失败自动回退 msg_type=0 并保留 msg_id/msg_seq
  const calls = [];
  let mdMode = 'ok';
  let txtMode = 'ok';
  const qq = new QQClient(baseConfig(), captureLogger());
  qq.sendGroupMarkdown = async (group, content, extra) => {
    calls.push({ kind: 'markdown', group, content, extra });
    if (mdMode === 'url40034005' && /[a-z0-9]\.[a-z0-9]/i.test(content)) {
      throw Object.assign(new Error('不允许发送URL'), { code: 40034005 });
    }
    if (mdMode === 'fail') throw new Error('markdown unavailable');
    if (mdMode === 'perm') throw Object.assign(new Error('no proactive permission'), { code: 40034105 });
    if (mdMode === 'rate') throw Object.assign(new Error('rate limit'), { code: 22009 });
    return { id: 'md-1' };
  };
  qq.sendGroupText = async (group, content, extra) => {
    calls.push({ kind: 'text', group, content, extra });
    if (txtMode === 'url40034005' && /[a-z0-9]\.[a-z0-9]/i.test(content)) {
      throw Object.assign(new Error('不允许发送URL'), { code: 40034005 });
    }
    return { id: 'txt-1' };
  };

  const rOk = await qq.sendGroupReply('G1', 'ℹ️ 暂未抓取到推文，请稍后再试', 'M1', 1);
  assert.equal(rOk.styleUsed, 'markdown');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, 'markdown');
  assert.equal(calls[0].content, '**ℹ️ 暂未抓取到推文，请稍后再试**');
  assert.deepEqual(calls[0].extra, { msg_id: 'M1', msg_seq: 1 });

  // Markdown 遇 40034005 时先去点重发 Markdown
  mdMode = 'url40034005';
  const rUrlMd = await qq.sendGroupReply('G1', '❌ 拉取最新推文失败：connect 127.0.0.1 访问 https://api.fxtwitter.com 超时', 'M1b', 1);
  assert.equal(rUrlMd.styleUsed, 'markdown');
  assert.match(calls[calls.length - 1].content, /127·0·0·1/);
  assert.match(calls[calls.length - 1].content, /api·fxtwitter·com/);

  mdMode = 'fail';
  txtMode = 'url40034005';
  const rFallback = await qq.sendGroupReply('G1', '⚠️ 找不到账号「https://x.com/foo」\n可用账号：a1、a2', 'M2', 2);
  assert.equal(rFallback.styleUsed, 'text');
  assert.equal(calls[calls.length - 1].kind, 'text');
  assert.match(calls[calls.length - 1].content, /x·com\/foo/);
  assert.deepEqual(calls[calls.length - 1].extra, { msg_id: 'M2', msg_seq: 2 });

  // opts.markdown = false 时直走纯文本，opts = null 不崩
  txtMode = 'ok';
  const rPlainOpt = await qq.sendGroupNotice('G1', 'ℹ️ 纯文本直发', {}, { markdown: false });
  assert.equal(rPlainOpt.styleUsed, 'text');
  mdMode = 'ok';
  const rNullOpts = await qq.sendGroupNotice('G1', 'ℹ️ 空选项测试', {}, null);
  assert.equal(rNullOpts.styleUsed, 'markdown');

  // 40034105 / 22009 应直接透传，不无谓回退纯文本
  mdMode = 'perm';
  const beforePerm = calls.length;
  await assert.rejects(
    () => qq.sendGroupNotice('G1', '⚠️ 测试权限透传'),
    (err) => err.code === 40034105,
  );
  assert.equal(calls.length, beforePerm + 1, '40034105 不应再多打一次 sendGroupText');

  mdMode = 'rate';
  await assert.rejects(
    () => qq.sendGroupNotice('G1', '⚠️ 测试频控透传'),
    (err) => err.code === 22009,
  );
  assert.equal(calls.length, beforePerm + 2, '22009 不应再多打一次 sendGroupText');
});

test('AdminAlerter 默认 Markdown 发送、40034005 脱敏重试与纯文本兜底', async () => {
  const sent = [];
  let mdBehavior = 'ok';
  let txtBehavior = 'ok';
  const dualQq = {
    sendGroupMarkdown: async (target, content) => {
      if (mdBehavior === 'url40034005' && /[a-z0-9]\.[a-z0-9]/i.test(content)) {
        throw Object.assign(new Error('不允许发送URL'), { code: 40034005 });
      }
      if (mdBehavior === 'down') throw new Error('markdown api 500');
      if (mdBehavior === 'perm40034105') throw Object.assign(new Error('no proactive msg'), { code: 40034105 });
      sent.push({ kind: 'markdown', target, content });
    },
    sendGroupText: async (target, content) => {
      if (txtBehavior === 'url40034005' && /[a-z0-9]\.[a-z0-9]/i.test(content)) {
        throw Object.assign(new Error('不允许发送URL'), { code: 40034005 });
      }
      sent.push({ kind: 'text', target, content });
    },
  };
  const alerter = new AdminAlerter({
    cfg: { alert: { enabled: true, targets: ['c2c:ADMIN1'], cooldownMinutes: 0, notifyRecovery: true } },
    qq: dualQq,
    logger: captureLogger(),
  });

  // 1. 默认走 Markdown 卡片，恢复通知同样默认 Markdown
  const r1 = await alerter.notify('md_ok', {
    title: '全部账号拉取连续失败',
    lines: ['连续失败：3 轮', '原因：read ECONNRESET', '建议：检查本地代理'],
  });
  assert.equal(r1.sent, 1);
  assert.equal(sent[0].kind, 'markdown');
  assert.match(sent[0].content, /^### \*\*🚨 告警：全部账号拉取连续失败\*\*/);
  assert.match(sent[0].content, /- \*\*连续失败\*\*：3 轮/);
  assert.match(sent[0].content, /> \*\*建议\*\*：检查本地代理/);

  const rec = await alerter.resolve('md_ok', { detail: '已恢复正常拉取' });
  assert.equal(rec.sent, 1);
  assert.equal(sent[1].kind, 'markdown');
  assert.match(sent[1].content, /^### \*\*✅ 恢复：全部账号拉取连续失败\*\*/);

  // 2. Markdown 遇 40034005 时先去点重发 Markdown，仍保留 Markdown 格式
  mdBehavior = 'url40034005';
  const r2 = await alerter.notify('md_url', {
    title: '接口报错',
    lines: ['原因：代理 127.0.0.1 访问 https://m.x.com/v1 超时'],
  });
  assert.equal(r2.sent, 1);
  assert.equal(sent[2].kind, 'markdown');
  assert.match(sent[2].content, /127·0·0·1/);
  assert.match(sent[2].content, /m·x·com/);

  // 3. Markdown 不可用时自动回退纯文本，纯文本遇 40034005 时同样去点重发
  mdBehavior = 'down';
  txtBehavior = 'url40034005';
  const r3 = await alerter.notify('md_fallback', {
    title: '回退测试',
    lines: ['原因：请求 https://api.example.com/v1 失败'],
  });
  assert.equal(r3.sent, 1);
  assert.equal(sent[3].kind, 'text');
  assert.match(sent[3].content, /^🚨 告警：回退测试/);
  assert.match(sent[3].content, /api·example·com/);

  // 4. Markdown 报 40034105（缺主动权限）时直接记录失败，不再无谓尝试纯文本
  mdBehavior = 'perm40034105';
  txtBehavior = 'ok';
  const before = sent.length;
  const r4 = await alerter.notify('md_perm', { title: '权限测试', lines: ['原因：test'] });
  assert.equal(r4.sent, 0);
  assert.equal(sent.length, before);

  // 5. 多目标隔离：目标 1 报 40034105 不影响目标 2 正常送达，且无域名可脱敏时不重复发相同 Markdown
  let noDotMdAttempts = 0;
  const multiSent = [];
  const multiAlerter = new AdminAlerter({
    cfg: { alert: { enabled: true, targets: ['GROUP_DENIED', 'c2c:ADMIN2'], cooldownMinutes: 0 } },
    qq: {
      sendGroupMarkdown: async (target, content) => {
        if (target === 'GROUP_DENIED') {
          throw Object.assign(new Error('no proactive msg'), { code: 40034105 });
        }
        multiSent.push({ kind: 'markdown', target, content });
      },
      sendGroupText: async (target, content) => {
        multiSent.push({ kind: 'text', target, content });
      },
    },
    logger: captureLogger(),
  });
  const rMulti = await multiAlerter.notify('multi_iso', { title: '多目标测试', lines: ['原因：ok'] });
  assert.equal(rMulti.sent, 1);
  assert.equal(multiSent.length, 1);
  assert.equal(multiSent[0].target, 'c2c:ADMIN2');
  assert.equal(multiSent[0].kind, 'markdown');

  const noDotAlerter = new AdminAlerter({
    cfg: { alert: { enabled: true, targets: ['c2c:ADMIN1'], cooldownMinutes: 0 } },
    qq: {
      sendGroupMarkdown: async () => {
        noDotMdAttempts += 1;
        throw Object.assign(new Error('不允许发送URL'), { code: 40034005 });
      },
      sendGroupText: async (target, content) => {
        multiSent.push({ kind: 'text', target, content });
      },
    },
    logger: captureLogger(),
  });
  const rNoDot = await noDotAlerter.notify('nodot', { title: '纯中文告警', lines: ['原因：无域名文本'] });
  assert.equal(rNoDot.sent, 1);
  assert.equal(noDotMdAttempts, 1, '无域名可脱敏时不应重复发送完全相同的 Markdown');
});
