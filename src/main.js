#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { readFileSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { formatTweet } from './format.js';
import {
  DEFAULT_COMMANDS,
  extractCommandArg,
  matchKeyword,
  normalizeCommand,
  parseItemToggle,
  formatItemStatus,
  parseTweetId,
  resolveAccount,
} from './commands.js';
import { fetchTweetDetail, resolveRepost } from './fx.js';
import { GroupWatcher } from './gateway.js';
import { request } from './http.js';
import { Poller } from './poller.js';
import { QQClient } from './qq.js';
import { Store } from './store.js';
import { AdminAlerter } from './alert.js';
import { formatRouteChain, translateConfig } from './translate.js';
import { createLogger, readJson, sleep, targetLabel, truncate } from './util.js';
import { XCookieClient, extractTimelineItems } from './xgraphql.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_PATH = process.env.X2QQ_CONFIG || join(ROOT, 'config.json');

const DEFAULTS = {
  logLevel: 'info',
  watchGroups: true,
  stateFile: 'state.json',
  qq: {
    appId: '',
    appSecret: '',
    apiBase: 'https://api.sgroup.qq.com',
    tokenBase: 'https://bots.qq.com',
  },
  x: {
    handle: '',
    displayName: '',
    provider: 'xcookie',
    file: '',
    includeReplies: false,
    includeRetweets: false,
    maxAgeHours: 24,
  },
  forward: {
    intervalSec: 300,
    intervalJitterSec: 60,
    accountStaggerSec: 3,
    includeLink: true,
    compact: true,
    maxChars: 1200,
    maxMarkdownChars: 4000,
    style: 'markdown',
    arkTemplate: 24,
    maxPerRun: 5,
    maxPushAgeHours: 6,
    sendImages: true,
    maxImages: 6,
    // imageMode: inline = 图内嵌进卡片（走素材库，100 张上限）
    //            message = 图单独发（不占配额，图不会失效）
    //            auto = 素材库还宽裕就内嵌，快满了自动降级成单独发（默认）
    imageMode: 'auto',
    mediaInlineUntil: 92,
    headerCacheHours: 12,
    avatarCacheHours: 168,
    mediaCacheHours: 6,
    mediaPruneAt: 90,
    mediaKeep: 60,
    // 图片用 X 上的原图（?name=orig）而不是默认的压缩版；图更大、更清晰，也占更多带宽
    originalImage: false,
    // 视频按「码率 × 时长」估算体积，挑装得下的最高画质。
    // 官方软限 30MB（超了会被降级成「文件」、不能直接播放），硬限 200MB。
    maxVideoMB: 30,
    // 单条推文最多转发的视频段数（含引用/回复里的视频）；0 = 不限制
    maxVideos: 2,
    // 同一会话内，同一个视频在这个小时数内已转发过就不再重复发送；0 = 关闭去重
    videoDedupeHours: 6,
    // 正文里超过这么多字符的链接，改成「域名/…」的 Markdown 跳转链接；0 = 不处理
    longUrlChars: 25,
    perMinute: 15,
    perDay: 200,
    timeZone: 'Asia/Shanghai',
  },
  net: { proxy: '' },
  // 翻译与推广判定：支持 provider = 'cli' / 'api' / 'auto' / 'x'，支持单通道及跨通道多模型路由
  translate: {
    provider: 'x',
    routes: [],
    cli: {
      displayName: '',
      preset: 'agy',
      command: 'agy',
      model: '',
      effort: '',
      args: [],
      outputFormat: 'json',
      timeoutMs: 90000,
      retries: 1,
      cooldownMs: 180000,
      timeoutCooldownMs: null,
      useProxy: true,
      proxy: '',
      routes: [],
    },
    api: {
      displayName: '',
      model: '',
      baseUrl: '',
      apiKey: '',
      timeoutMs: 30000,
      retries: 0,
      cooldownMs: 180000,
      timeoutCooldownMs: null,
      routes: [],
    },
  },
  // 重大事故管理员 QQ 告警：targets 配管理员私聊（c2c:<openid>）或告警群 openid；留空即关闭
  alert: {
    enabled: true,
    targets: [],
    cooldownMinutes: 60,
    fetchFailThreshold: 3,
    gatewayFailThreshold: 5,
    notifyRecovery: true,
  },
  commands: DEFAULT_COMMANDS,
};

function mergeConfig(base, override) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [key, value] of Object.entries(override || {})) {
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      base[key] &&
      typeof base[key] === 'object' &&
      !Array.isArray(base[key])
    ) {
      out[key] = mergeConfig(base[key], value);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

async function loadConfig() {
  const raw = await readJson(CONFIG_PATH, null);
  if (!raw) throw new Error(`找不到配置文件: ${CONFIG_PATH}（可从 config.example.json 复制）`);
  const cfg = mergeConfig(DEFAULTS, raw);
  if (!cfg.qq.appId || !cfg.qq.appSecret) {
    throw new Error('config.qq.appId / config.qq.appSecret 未填写');
  }
  if (process.env.X2QQ_PROXY) cfg.net.proxy = process.env.X2QQ_PROXY;
  cfg.assetsDir = resolve(ROOT, 'assets');
  if (cfg.forward.verifiedBadge !== false && !cfg.forward.verifiedBadgePath) {
    cfg.forward.verifiedBadgePath = join(cfg.assetsDir, 'verified.png');
  }
  cfg.statePath = resolve(ROOT, cfg.stateFile);
  return cfg;
}

async function buildContext() {
  const cfg = await loadConfig();
  // 按天分文件：常驻进程跨天会自动写到新的日期文件
  const logger = createLogger(cfg.logLevel, {
    file: () => {
      const d = new Date();
      const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
        d.getDate(),
      ).padStart(2, '0')}`;
      return join(ROOT, 'logs', `run-${day}.log`);
    },
  });
  const dedupeHours = Number(cfg.forward?.videoDedupeHours ?? 6);
  const store = new Store(cfg.statePath, {
    sentVideoRetentionMs: Number.isFinite(dedupeHours) && dedupeHours > 0 ? dedupeHours * 3600_000 : 0,
  });
  await store.load();

  // 账号表：没配 accounts 时用 x 作为唯一账号
  if (!Array.isArray(cfg.accounts) || !cfg.accounts.length) {
    cfg.accounts = [{ key: 'default', ...cfg.x }];
  }
  // 老数据迁移：已开启但没有账号订阅的群，默认订阅第一个账号。
  // 只有真的迁移过才写盘 —— CLI 每次启动都无谓重写 state.json，
  // 会盖掉守护进程还没来得及保存的改动。
  let migrated = false;
  for (const g of store.listGroups()) {
    if (!Array.isArray(g.accounts)) {
      g.accounts = g.enabled !== false ? [cfg.accounts[0].key] : [];
      migrated = true;
    }
  }
  if (migrated) await store.save();

  const qq = new QQClient(cfg, logger);
  const alerter = new AdminAlerter({ cfg, qq, logger });
  const poller = new Poller({ cfg, qq, store, logger, request, alerter });
  return { cfg, logger, store, qq, poller, alerter };
}

function printGroups(store, logger) {
  const groups = store.listGroups();
  if (!groups.length) {
    logger.warn('暂无已登记会话，请在群里 @ 机器人发送「/订阅」开启推送');
    return;
  }
  logger.info(`已登记 ${groups.length} 个会话：`);
  for (const g of groups) {
    const flag = g.enabled ? '推送:开' : '推送:关';
    const subs = Array.isArray(g.accounts) && g.accounts.length ? g.accounts.join(',') : '（无订阅）';
    console.log(`  - ${g.openid}  ${flag}  订阅=${subs}  source=${g.source}`);
  }
}

async function cmdDoctor() {
  const { cfg, logger, store, qq, poller } = await buildContext();
  let ok = true;

  process.stdout.write('\n[1/3] 检查 QQ 凭据 ... ');
  try {
    const token = await qq.token(true);
    console.log(`OK (token ${truncate(token, 8)}…, 有效期约 1 小时)`);
  } catch (err) {
    ok = false;
    console.log(`失败: ${err.message}`);
  }

  process.stdout.write('[2/3] 检查推文源 ... ');
  try {
    const collected = await poller.collectTweets();
    console.log(`OK，拿到 ${collected.length} 条候选推文`);
    for (const { tweet } of collected.slice(-3)) {
      console.log(`      · ${truncate(tweet.text || '(无正文)', 70)}`);
      console.log(`        ${tweet.link}`);
    }
  } catch (err) {
    ok = false;
    console.log(`失败: ${err.message}`);
    console.log('      检查 config.json：');
    console.log('        1) net.xCookie 是否填了浏览器里的 auth_token（建议连同 ct0）');
    console.log('        2) accounts[].userId 是否是数字 ID（可用 xprobe 自动查）');
    console.log('        3) net.proxy 是否能出网访问 x.com（默认 127.0.0.1:17899）');
  }

  process.stdout.write('[3/3] 检查群名单 ... ');
  const groups = store.listGroups();
  console.log(groups.length ? `OK，${groups.length} 个群` : '为空（需要先 @ 一次机器人）');
  if (groups.length) printGroups(store, logger);


  console.log('');
  if (ok) logger.info('基础检查通过，下一步运行 node src/main.js run 常驻并在群里 @ 机器人发送「/订阅」');
  else logger.error('检查未通过，请按上面的错误修复配置');
  return ok ? 0 : 1;
}

/**
 * 「最新」指令：只发一条推文，且必须是 Markdown 卡片（走被动回复通道）。
 * - /最新        取本会话已订阅账号里最新的一条
 * - /最新 <账号>  取指定账号最新的一条（不要求已订阅）
 */
async function replyLatest({ cfg, qq, poller, store, logger, openid, msgId, accountKey = '' }) {
  if (!msgId) return;

  try {
    let account = null;
    if (accountKey) {
      account = resolveAccount(cfg.accounts, accountKey);
      if (!account) {
        const keys = (cfg.accounts || []).map((a) => a.key).join('、');
        await qq.sendGroupReply(openid, `⚠️ 找不到账号「${accountKey}」\n可用账号：${keys}`, msgId, 1);
        return;
      }
    }

    // 没有指定账号时，只在本会话已订阅的账号里找
    const keys = account ? [account.key] : store.subscribedAccounts(openid);
    const candidates = (cfg.accounts || []).filter((a) => keys.includes(a.key));
    if (!candidates.length) {
      await qq.sendGroupReply(
        openid,
        '⚠️ 本会话还没订阅任何账号，请先发「/订阅 <账号>」或使用「/最新 <账号>」',
        msgId,
        1,
      );
      return;
    }

    let latestPick = null;
    for (const acc of candidates) {
      const collected = await poller.collectTweets(acc).catch(() => []);
      for (const item of collected) {
        const t = item.tweet.published?.getTime() || 0;
        if (!latestPick || t > latestPick.time) latestPick = { account: acc, tweet: item.tweet, time: t };
      }
    }

    if (!latestPick) {
      await qq.sendGroupReply(openid, 'ℹ️ 暂未抓取到推文，请稍后再试', msgId, 1);
      return;
    }

    const r = await poller.sendTweetToGroup(latestPick.account, latestPick.tweet, openid, {
      replyTo: { msgId, seq: 1 },
    });
    if (r?.errors?.length) logger.warn(`${targetLabel(openid)} /最新 部分失败：${r.errors.join('；')}`);
    if (!r?.text) {
      const errText = (r?.errors?.join('；') || '未知错误').replace(/\r?\n+/g, '；');
      await qq
        .sendGroupReply(openid, `❌ 最新推文发送失败：${errText}`, msgId, 2)
        .catch(() => {});
    }
    logger.info(
      `${targetLabel(openid)} 拉取最新推文：[${latestPick.account.handle || latestPick.account.key}] ${latestPick.tweet.link}`,
    );
  } catch (err) {
    logger.warn(`拉取最新推文失败：${err.message}`);
    try {
      const errText = String(err?.message || err || '未知错误').replace(/\r?\n+/g, '；');
      await qq.sendGroupReply(openid, `❌ 拉取最新推文失败：${errText}`, msgId, 1);
    } catch {
      /* ignore */
    }
  }
}

/**
 * 「/转推 <推文id>」：把指定 id 的推文立刻发到本会话。
 * 不受订阅状态限制，也不需要这条推文是「新的」。
 */
async function replyTweet({ cfg, qq, poller, logger, openid, msgId, arg }) {
  if (!msgId) return;

  const id = parseTweetId(arg);
  if (!id) {
    await qq
      .sendGroupReply(
        openid,
        'ℹ️ 用法：/转推 <推文 ID 或链接>\n示例：/转推 2115790539924918461\n说明：推文 ID 即链接中 status/ 后的数字',
        msgId,
        1,
      )
      .catch(() => {});
    return;
  }

  try {
    const detail = await fetchTweetDetail(id);
    if (!detail) {
      await qq
        .sendGroupReply(openid, `⚠️ 未获取到推文（ID：${id}），可能已删除或 ID 有误`, msgId, 1)
        .catch(() => {});
      return;
    }

    const accounts = cfg.accounts || [];
    if (!accounts.length) {
      await qq.sendGroupReply(openid, '⚠️ 尚未配置任何 X 账号，请先检查配置文件', msgId, 1).catch(() => {});
      return;
    }

    const authorHandle = String(detail.screenName || '').toLowerCase();
    const reposter = detail.repostedBy?.screenName || '';
    // 转推时以「谁转的」为准：卡片抬头、头像、样式都跟着转发的人
    const handle = (reposter || authorHandle).toLowerCase();
    const known = accounts.find((a) => String(a.handle || '').toLowerCase() === handle);
    // 账号没配过时，借用第一个账号的样式，但 handle / userId / 名字 / 头像必须用推文自己那一位
    const resolvedHandle = reposter || detail.screenName || '';
    const account =
      known ||
      {
        ...accounts[0],
        key: handle || accounts[0].key,
        handle: resolvedHandle,
        userId: '',
        displayName: (reposter ? detail.repostedBy.name : detail.author) || accounts[0].displayName,
        avatarUrl:
          (reposter ? detail.repostedBy.avatarUrl : detail.authorAvatar) || accounts[0].avatarUrl,
      };

    // 属于已配账号的推文：用账号自己的源拿原始对象，转推 / 回复的语义才完整
    let tweet = null;
    if (known) {
      const collected = await poller.collectTweets(known).catch(() => []);
      tweet =
        collected.find(
          ({ tweet: t }) => String(t.link || '').includes(id) || String(t.id || '').endsWith(id),
        )?.tweet || null;
    }
    if (!tweet) {
      tweet = {
        id: detail.id,
        text: detail.text,
        link: detail.url,
        author: detail.author || '',
        verified: detail.authorVerified === true,
        // 转推时不知道「转帖时间」，留空就不会显示「转帖于 …」
        published: !reposter && detail.createdAt ? new Date(detail.createdAt) : undefined,
        images: (detail.photos || []).map((p) => p.url),
        isReply: Boolean(detail.replyToStatusId),
        isRetweet: Boolean(reposter),
        title: reposter ? `RT by @${reposter}` : '',
        replyTo: detail.replyTo || '',
        replyToStatusId: detail.replyToStatusId || '',
      };
    }

    const r = await poller.sendTweetToGroup(account, tweet, openid, {
      replyTo: { msgId, seq: 1 },
    });
    if (r?.errors?.length) logger.warn(`${targetLabel(openid)} /转推 部分失败：${r.errors.join('；')}`);
    if (!r?.text) {
      const errText = (r?.errors?.join('；') || '未知错误').replace(/\r?\n+/g, '；');
      await qq
        .sendGroupReply(openid, `❌ 转推发送失败：${errText}`, msgId, 2)
        .catch(() => {});
    }
    logger.info(`${targetLabel(openid)} 手动转推：[${account.handle || account.key}] ${id}`);
  } catch (err) {
    logger.warn(`手动转推失败：${err.message}`);
    try {
      const errText = String(err?.message || err || '未知错误').replace(/\r?\n+/g, '；');
      await qq.sendGroupReply(openid, `❌ 转推失败：${errText}`, msgId, 1);
    } catch {
      /* ignore */
    }
  }
}

/** 建群事件监听：入群只登记，@ 机器人发指令才开启推送。 */
function createWatcher({ cfg, logger, store, qq, poller, alerter }) {
  const commands = cfg.commands || {};
  const enableWords = commands.enable || [];
  const disableWords = commands.disable || [];
  const latestWords = commands.latest || [];
  const retweetWords = commands.retweet || [];

  return new GroupWatcher({
    cfg,
    logger,
    getToken: () => qq.token(),
    onStable: () => {
      alerter
        ?.resolve('gateway_disconnected', {
          title: 'QQ 网关事件监听已恢复',
          detail: '群/私聊指令监听已恢复稳定连接',
        })
        .catch(() => {});
    },
    onDisconnect: (streak, err) => {
      if (alerter && streak >= alerter.config.gatewayFailThreshold) {
        alerter
          .notify('gateway_disconnected', {
            title: 'QQ 网关监听持续中断',
            lines: [
              `连续中断：${streak} 次`,
              `原因：${err.message}`,
              '说明：聊天指令暂不可用，后台仍会继续重连',
            ],
          })
          .catch(() => {});
      }
    },
    onAdd: async (openid, meta) => {
      const added = store.addGroup(openid, { ...meta, enabled: false });
      await store.save();
      logger.info(
        added
          ? `机器人入群，已登记（未开启推送）：${targetLabel(openid)}`
          : `已在名单：${targetLabel(openid)}`,
      );
    },
    onRemove: async (openid) => {
      if (store.removeGroup(openid)) {
        await store.save();
        logger.info(`已移除：${targetLabel(openid)}`);
      }
    },
    onMessage: async (openid, msg) => {
      const norm = normalizeCommand(msg.content);

      // 「/回复 aimi 关」「/转贴 aimi 关」按账号控制；
      // 「/回复 开」「/转贴 关」不带账号时作用于本会话全部已订阅账号
      const kindCmd = parseItemToggle(norm);
      if (kindCmd) {
        logger.info(`收到指令（${targetLabel(openid)}）：${JSON.stringify(msg.content)}`);
        const { kind, kindName, account, toggle, bulk, wantOn } = kindCmd;
        const verb = kindName;
        const target = account ? resolveAccount(cfg.accounts, account) : null;
        const group = store.getGroup(openid);
        const subs = (group?.accounts || []).filter((key) =>
          cfg.accounts.some((a) => a.key === key),
        );

        let replyText;
        if (bulk) {
          if (!subs.length) {
            replyText = `⚠️ 本会话还没订阅任何账号，请先发「/订阅 <账号>」，再使用「/${verb} ${toggle}」`;
          } else {
            for (const key of subs) store.setItemFlag(openid, key, kind, wantOn);
            await store.save();
            replyText = wantOn
              ? `✅ 已开启全部 ${subs.length} 个已订阅账号的「${kindName}」转发：${subs.join('、')}`
              : `🔕 已关闭全部 ${subs.length} 个已订阅账号的「${kindName}」转发：${subs.join('、')}`;
            const subHandles = subs.map((key) => cfg.accounts.find((a) => a.key === key)?.handle || key);
            logger.info(
              `${targetLabel(openid)} 全部已订阅账号 ${kindName}转发 → ${wantOn ? '开' : '关'}（${subHandles.join('，')}）`,
            );
          }
        } else if (target && toggle) {
          store.setItemFlag(openid, target.key, kind, wantOn);
          await store.save();
          replyText = wantOn
            ? `✅ 已开启 ${target.key}（${target.displayName}）的「${kindName}」转发`
            : `🔕 已关闭 ${target.key}（${target.displayName}）的「${kindName}」转发`;
          logger.info(
            `${targetLabel(openid)} [${target.handle || target.key}] ${kindName}转发 → ${wantOn ? '开' : '关'}`,
          );
        } else {
          // 只列本会话已订阅的账号，没订阅的不显示
          const names = {};
          const flags = {};
          for (const key of subs) {
            names[key] = cfg.accounts.find((a) => a.key === key)?.displayName || key;
            flags[key] = store.getItemFlags(openid, key)[kind];
          }
          replyText = formatItemStatus({ kindName, verb, subs, names, flags });
        }

        if (commands.reply !== false && msg.msgId) {
          qq.sendGroupReply(openid, replyText, msg.msgId).catch((err) =>
            logger.warn(`指令回复失败：${err.message}`),
          );
        }
        return;
      }

      // 「/翻译 开」「/翻译 关」是群级开关，先单独处理
      const trMatch = norm.match(/^\/?翻译(?:\s+(开|开启|启用|on|关|关闭|停用|off))?$/);
      if (trMatch) {
        logger.info(`收到指令（${targetLabel(openid)}）：${JSON.stringify(msg.content)}`);
        const arg = trMatch[1] || '';
        const wantOn = ['开', '开启', '启用', 'on'].includes(arg);
        const wantOff = ['关', '关闭', '停用', 'off'].includes(arg);
        let replyText;
        if (wantOn || wantOff) {
          store.setTranslate(openid, wantOn);
          await store.save();
          const tConf = translateConfig(cfg);
          const providerDesc = formatRouteChain(tConf);
          replyText = wantOn
            ? `✅ 已开启翻译，当前路由：${providerDesc}`
            : '🔕 已关闭翻译，之后推送的推文将保留原文';
          logger.info(`${targetLabel(openid)} 翻译开关 → ${wantOn ? '开' : '关'}`);
        } else {
          const here = String(openid).startsWith('c2c:') ? '本会话' : '本群';
          replyText = store.isTranslateOn(openid)
            ? `ℹ️ ${here}翻译：已开启（发「/翻译 关」关闭）`
            : `ℹ️ ${here}翻译：已关闭（发「/翻译 开」开启）`;
        }
        if (commands.reply !== false && msg.msgId) {
          qq.sendGroupReply(openid, replyText, msg.msgId).catch((err) =>
            logger.warn(`指令回复失败：${err.message}`),
          );
        }
        return;
      }

      // 「/推广 开」「/推广 关」：关掉后新推会先让大模型判断是不是推广内容
      const promoMatch = norm.match(/^\/?推广(?:\s+(开|开启|启用|on|关|关闭|停用|off))?$/);
      if (promoMatch) {
        logger.info(`收到指令（${targetLabel(openid)}）：${JSON.stringify(msg.content)}`);
        const arg = promoMatch[1] || '';
        const wantOn = ['开', '开启', '启用', 'on'].includes(arg);
        const wantOff = ['关', '关闭', '停用', 'off'].includes(arg);
        let replyText;
        if (wantOn || wantOff) {
          store.setPromo(openid, wantOn);
          await store.save();
          replyText = wantOn
            ? '✅ 已开启推广内容转发，之后不再过滤推广推文'
            : '🔕 已关闭推广内容转发，之后推送前会先进行推广判定\n提示：需配置 translate.provider 为 cli / api / auto，否则自动跳过判定';
          logger.info(`${targetLabel(openid)} 推广转发 → ${wantOn ? '开' : '关'}`);
        } else {
          const here = String(openid).startsWith('c2c:') ? '本会话' : '本群';
          replyText = store.isPromoOn(openid)
            ? `ℹ️ ${here}推广内容转发：已开启（照常转发；发「/推广 关」开启过滤）`
            : `ℹ️ ${here}推广内容转发：已关闭（自动过滤推广；发「/推广 开」恢复转发）`;
        }
        if (commands.reply !== false && msg.msgId) {
          qq.sendGroupReply(openid, replyText, msg.msgId).catch((err) =>
            logger.warn(`指令回复失败：${err.message}`),
          );
        }
        return;
      }

      // 「/转推 <推文id>」：立刻把这条推文发出来（不看订阅、不看新旧）
      if (matchKeyword(msg.content, retweetWords)) {
        logger.info(`收到指令（${targetLabel(openid)}）：${JSON.stringify(msg.content)}`);
        await replyTweet({
          cfg,
          qq,
          poller,
          logger,
          openid,
          msgId: msg.msgId,
          arg: extractCommandArg(msg.content, retweetWords) || '',
        });
        return;
      }

      const enable = matchKeyword(msg.content, enableWords);
      const disable = matchKeyword(msg.content, disableWords);
      const latest = matchKeyword(msg.content, latestWords);

      // 大群开了「全量消息」会收到每条聊天，只在命中指令时打 info 日志
      if (enable || disable || latest) {
        logger.info(`收到指令（${targetLabel(openid)}）：${JSON.stringify(msg.content)}`);
      } else {
        logger.debug(`收到消息（${targetLabel(openid)}）：${JSON.stringify(msg.content)}`);
      }

      if (!enable && !disable && !latest) {
        // 普通 @：只登记，不改变订阅
        if (store.addGroup(openid, { source: 'at' })) await store.save();
        return;
      }

      if (latest && !enable && !disable) {
        const arg = extractCommandArg(msg.content, latestWords) || '';
        await replyLatest({
          cfg,
          qq,
          poller,
          store,
          logger,
          openid,
          msgId: msg.msgId,
          accountKey: arg.trim(),
        });
        return;
      }

      const accounts = cfg.accounts || [];
      const arg = extractCommandArg(msg.content, enable ? enableWords : disableWords);
      const account = resolveAccount(accounts, arg);
      store.addGroup(openid, { source: 'command' });

      if (!arg) {
        const subs = store.subscribedAccounts(openid);
        const list = accounts
          .map(
            (a) =>
              `${subs.includes(a.key) ? '✅' : '▫️'} ${a.key} · ${a.displayName} (@${a.handle})`,
          )
          .join('\n');
        await store.save();
        if (msg.msgId) {
          qq.sendGroupReply(openid, `ℹ️ 用法：/${enable ? '订阅' : '退订'} <账号>\n${list}`, msg.msgId).catch(() => {});
        }
        return;
      }

      if (!account) {
        await store.save();
        if (msg.msgId) {
          qq.sendGroupReply(
            openid,
            `⚠️ 找不到账号「${arg}」\n可用账号：${accounts.map((a) => a.key).join('、')}`,
            msg.msgId,
          ).catch(() => {});
        }
        return;
      }

      store.setAccountSub(openid, account.key, enable);
      if (enable) {
        store.setEnabled(openid, true);
        // 新订阅默认开启「回复」和「转贴」转发
        store.setItemFlag(openid, account.key, 'replies', true);
        store.setItemFlag(openid, account.key, 'retweets', true);
      }
      await store.save();
      logger.info(
        `${targetLabel(openid)} ${enable ? '订阅' : '退订'} [${account.handle || account.key}]（${account.displayName}）`,
      );

      let greet = null;
      if (enable && poller) {
        try {
          greet = await poller.subscribeGreet(account, openid);
          if (greet.delivered) {
            logger.info(`已向 ${targetLabel(openid)} 推送 [${account.handle || account.key}] 的最新一条推文`);
          } else {
            logger.info(
              `[${account.handle || account.key}] 订阅欢迎推文未能送达，已把 ${greet.total} 条历史标记为已读`,
            );
          }
        } catch (err) {
          logger.warn(`订阅欢迎推送失败（不影响后续推送）：${err.message}`);
        }
      }

      const isC2C = String(openid).startsWith('c2c:');

      if (commands.reply !== false && msg.msgId) {
        let hint = '';
        if (enable && !String(openid).startsWith('c2c:')) {
          // 群聊才需要检查「主动推送消息」权限；私聊没有这个限制
          let needHint = true;
          try {
            const state = await qq.api('GET', `/v2/groups/${openid}/bot_state`);
            needHint = state?.allow_proactive_msg !== true;
          } catch {
            needHint = true;
          }
          if (needHint) {
            hint =
              '\n\n⚠️ 本群尚未给机器人开启「主动推送消息」，开启前无法接收自动推送' +
              '\n请群主在手机 QQ → 本群 → 设置 → 群机器人 → 该机器人 → 设置权限中开启「主动推送消息」';
          }
        }
        const greetLine = greet
          ? greet.delivered
            ? `\n📌 已推送该账号最新一条推文到${isC2C ? '这里' : '本群'}`
            : '\n⚠️ 最新推文暂未送达，请留意下方权限提示或日志'
          : '';
        const text = enable
          ? `✅ 已订阅 ${account.displayName}\n有新推文时会推送到${isC2C ? '这里' : '本群'}；发「/退订 ${account.key}」可取消${greetLine}${hint}`
          : `🔕 已退订 ${account.displayName}`;
        qq.sendGroupReply(openid, text, msg.msgId).catch((err) =>
          logger.warn(`指令回复失败：${err.message}`),
        );
      }
    },
  });
}

async function cmdWatch() {
  const { cfg, logger, store, qq, poller, alerter } = await buildContext();
  const watcher = createWatcher({ cfg, logger, store, qq, poller, alerter });

  watcher.start();
  const words = (cfg.commands?.enable || []).join(' / ');
  logger.info(`正在监听群与私聊事件，在群里 @ 机器人发送「${words}」即可开启推送（Ctrl+C 退出）`);
  await new Promise((resolvePromise) => {
    process.on('SIGINT', () => {
      watcher.stop();
      resolvePromise();
    });
  });
  logger.info('已停止监听');
  return 0;
}

async function cmdOnce(args) {
  const { cfg, logger, store, qq, poller } = await buildContext();
  const seed = args.includes('--seed');
  const dryRun = args.includes('--dry-run');
  if (dryRun) logger.info('dry-run 模式：只打印，不发送');
  const result = await poller.tick({ seed, dryRun });
  logger.info(`本轮结果：${JSON.stringify(result)}`);
  return 0;
}

/** 单实例锁：避免 DSH 里跑一份、计划任务又跑一份，两边抢同一个网关会话。 */
async function acquireSingleInstance(logger) {
  const lockPath = join(ROOT, '.run.lock');
  try {
    const prev = JSON.parse(await readFile(lockPath, 'utf8'));
    if (prev?.pid) {
      try {
        process.kill(prev.pid, 0);
        logger.error(`已有实例在运行（pid=${prev.pid}，启动于 ${prev.startedAt}），本进程退出`);
        return null;
      } catch (err) {
        // 只有 ESRCH（找不到进程）才算旧进程已死。
        // EPERM 恰恰说明进程**还在**，只是当前进程没权限发信号
        // （例如守护进程以管理员身份启动、或跑在别的沙箱里），
        // 以前这里 catch 掉全部错误，会误判成「已死」而启动第二个实例。
        if (err.code === 'EPERM') {
          logger.error(
            `已有实例在运行（pid=${prev.pid}，启动于 ${prev.startedAt}），本进程无权限确认但进程存在，本进程退出`,
          );
          return null;
        }
        if (err.code !== 'ESRCH') {
          logger.warn(`判断旧实例状态失败（${err.code || err.message}），假定仍在运行`);
          return null;
        }
        /* ESRCH：旧进程确实不在了，接管锁 */
      }
    }
  } catch {
    /* 没有锁文件 */
  }

  const payload = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
  await writeFile(lockPath, payload, 'utf8');
  const release = () => {
    try {
      // 只在锁文件仍属于当前进程时才删，避免误删新实例的锁
      const cur = JSON.parse(readFileSync(lockPath, 'utf8'));
      if (cur?.pid === process.pid) unlinkSync(lockPath);
    } catch {
      /* ignore */
    }
  };
  process.on('exit', release);
  return release;
}

async function cmdRun() {
  const { cfg, logger, store, qq, poller, alerter } = await buildContext();

  const release = await acquireSingleInstance(logger);
  if (!release) return 2;

  const tConf = translateConfig(cfg);
  if (tConf.provider !== 'x') {
    logger.info(`翻译与推广模型路由：${formatRouteChain(tConf)}`);
  }
  if (alerter.enabled) {
    logger.info(`管理员告警已启用：${alerter.describe()}`);
  }

  let watcher = null;
  if (cfg.watchGroups) {
    watcher = createWatcher({ cfg, logger, store, qq, poller, alerter });
    watcher.start();
  }

  const shutdown = () => {
    watcher?.stop();
    release();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  // 未捕获致命异常时尽量先给管理员发一条告警再退出（最多等 5 秒避免卡死）
  let fatalHandling = false;
  const handleFatal = async (kind, err) => {
    if (fatalHandling) return;
    fatalHandling = true;
    const msg = err instanceof Error ? err.message : String(err || '未知异常');
    logger.error(`进程发生未捕获异常（${kind}）：${msg}`);
    if (err instanceof Error && err.stack) logger.error(err.stack);
    try {
      await Promise.race([
        alerter.notify('fatal_error', {
          title: `进程发生致命异常（${kind}）`,
          lines: [`原因：${msg}`, '说明：进程即将退出，若通过 start.cmd 启动将在 5 秒后自动重启'],
          force: true,
        }),
        sleep(5000),
      ]);
    } catch {
      /* ignore */
    }
    watcher?.stop();
    release();
    process.exit(1);
  };
  process.on('uncaughtException', (err) => {
    handleFatal('uncaughtException', err);
  });
  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason || '未知 Promise 拒绝');
    logger.error(`未处理的 Promise 异常：${msg}`);
    if (reason instanceof Error && reason.stack) logger.error(reason.stack);
    alerter
      .notify('unhandled_rejection', {
        title: '进程发生未处理的异步异常',
        lines: [`原因：${msg}`, '说明：请检查运行日志确认服务状态'],
      })
      .catch(() => {});
  });

  // 只对「还没有任何已读记录」的账号做 seed：
  // 全新安装、或刚加的账号，先把存量标记为已读，避免把历史推文当成新推补发。
  for (const account of cfg.accounts) {
    const key = account.key || account.handle || 'default';
    const hasSeen = store.seen.some((k) => String(k).startsWith(`${key}|`));
    if (!hasSeen) {
      try {
        await poller.tickAccount(account, { seed: true });
      } catch (err) {
        logger.warn(`[${account.handle || key}] 初始化已读失败：${err.message}`);
      }
    }
  }
  try {
    const n = await poller.primeRecent(10);
    if (n) logger.info(`已预热最近 ${n} 条推文`);
  } catch (err) {
    logger.warn(`预热最近推文失败：${err.message}`);
  }
  await poller.runLoop();
  return 0;
}


async function cmdProbe(args) {
  const { cfg, logger } = await buildContext();
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    const value = args[i + 1];
    if (flag === '--provider' && value) cfg.x.provider = value;
    else if (flag === '--proxy' && value) cfg.net.proxy = value;
    else if (flag === '--cookie' && value) cfg.net.xCookie = value;
    else if (flag === '--handle' && value) cfg.x.handle = value;
  }

  logger.info(`探测配置：provider=${cfg.x.provider}，proxy=${cfg.net.proxy || '无'}，handle=@${cfg.x.handle}`);
  const poller = new Poller({ cfg, qq: null, store: null, logger, request });
  const collected = await poller.collectTweets();
  logger.info(`解析到 ${collected.length} 条有效推文（已按转推/回复/时效过滤）`);
  for (const { tweet } of collected.slice(-5).reverse()) {
    console.log(`\n--- ${tweet.published ? tweet.published.toISOString() : '无时间'} ---`);
    console.log(tweet.text || '(无正文)');
    console.log(tweet.link);
    if (tweet.images.length) console.log(`图片: ${tweet.images[0]}`);
  }
  return 0;
}

async function cmdSendTest(args) {
  const { cfg, logger, store, qq, poller } = await buildContext();
  const accIdx = args.indexOf('--account');
  const account = resolveAccount(cfg.accounts, accIdx >= 0 ? args[accIdx + 1] : '') || cfg.accounts[0];
  cfg.x = { ...cfg.x, ...account };
  const idx = args.indexOf('--group');
  const only = idx >= 0 ? args[idx + 1] : null;
  const groups = store.listEnabledGroups().filter((g) => !only || g.openid === only);
  if (!groups.length) {
    logger.error(
      only ? `群 ${only} 不在已开启名单里（先 groups enable）` : '没有已开启推送的群：先在群里 @ 机器人发送「订阅」',
    );
    return 1;
  }

  const collected = await poller.collectTweets(account);
  if (!collected.length) {
    logger.error('推文源里没有可用推文');
    return 1;
  }
  const pick = args.includes('--oldest')
    ? collected[0]
    : (() => {
        const idx = args.indexOf('--id');
        const id = idx >= 0 ? args[idx + 1] : null;
        if (id) {
          const hit = collected.find((c) => (c.tweet.link || '').includes(id));
          if (!hit) throw new Error(`推文源里找不到 id=${id} 的推文`);
          return hit;
        }
        return collected[collected.length - 1];
      })();
  const statusId = (pick.tweet.link || '').match(/status\/(\d+)/)?.[1] || pick.tweet.id;
  const media = await fetchTweetDetail(statusId).catch(() => null);
  const { displayTweet, repost } = resolveRepost(pick.tweet, media, cfg);

  const text = formatTweet(displayTweet, cfg);

  console.log(`\n=== 试发到 ${groups.length} 个群 ===\n${text}\n`);
  if (displayTweet.images.length) console.log(`图片: ${displayTweet.images[0]}\n`);
  if (repost) console.log(`转推自 ${repost.name}，原推 ${displayTweet.link}\n`);

  let ok = 0;
  for (const group of groups) {
    try {
      // 统一走 poller 的发送路径，头像/引用/转推/回复上下文都不会漏
      const result = await poller.sendTweetToGroup(account, pick.tweet, group.openid);
      console.log(
        `群 ${group.openid}: 文本=${result.text ? '成功' : '失败'}` +
          `(${result.styleUsed || (result.markdown ? 'markdown' : 'text')}) 图片=${result.images}` +
          (result.errors.length ? ` 错误=${result.errors.join('; ')}` : ''),
      );
      if (result.text) ok += 1;
    } catch (err) {
      const hint =
        err.code === 40034105
          ? '（主动消息无权限：请群主在手机 QQ 中给该机器人开启「主动推送消息」权限）'
          : '';
      console.log(`群 ${group.openid}: 发送失败 ${err.message}${hint}`);
    }
  }
  console.log(`\n完成：${ok}/${groups.length} 个群成功`);
  return ok === groups.length ? 0 : 1;
}

async function cmdSendTweet(args) {
  const { cfg, logger, store, qq, poller } = await buildContext();
  const accIdx = args.indexOf('--account');
  const account = resolveAccount(cfg.accounts, accIdx >= 0 ? args[accIdx + 1] : '') || cfg.accounts[0];
  cfg.x = { ...cfg.x, ...account };
  const url = args.find((a) => /x\.com|twitter\.com/.test(a));
  if (!url) {
    logger.error('用法：node src/main.js send-tweet <推文链接> [--group <openid>]');
    return 1;
  }
  const statusId = url.match(/status\/(\d+)/)?.[1];
  if (!statusId) {
    logger.error('链接里没有 status id');
    return 1;
  }

  const detail = await fetchTweetDetail(statusId);
  if (!detail) {
    logger.error(`fxtwitter 拉取失败：${statusId}`);
    return 1;
  }

  const tweet = {
    id: detail.id,
    text: detail.text,
    link: detail.url,
    author: detail.author || account.displayName || '',
    verified: detail.authorVerified === true,
    published: detail.createdAt ? new Date(detail.createdAt) : undefined,
    images: detail.photos.map((p) => p.url),
    isReply: Boolean(detail.replyToStatusId),
    isRetweet: false,
    replyTo: detail.replyTo || '',
    replyToStatusId: detail.replyToStatusId || '',
  };

  const idx = args.indexOf('--group');
  const only = idx >= 0 ? args[idx + 1] : null;
  const groups = store.listEnabledGroups().filter((g) => !only || g.openid === only);
  if (!groups.length) {
    logger.error('没有已开启推送的群');
    return 1;
  }

  const text = formatTweet(tweet, cfg);
  console.log(`\n=== 发送单条推文到 ${groups.length} 个群 ===\n${text}\n`);
  console.log(
    `图片 ${detail.photos.length} 张，视频 ${detail.videos.length} 个，引用 ${detail.quote ? 1 : 0} 条`,
  );

  let ok = 0;
  for (const group of groups) {
    try {
      const result = await poller.sendTweetToGroup(account, tweet, group.openid);
      console.log(
        `群 ${group.openid}: ${result.text ? '成功' : '失败'}` +
          `(${result.styleUsed || (result.markdown ? 'markdown' : 'text')})` +
          ` 图片=${result.images} 视频=${result.videos || 0}` +
          (result.errors.length ? ` 错误=${result.errors.join('; ')}` : ''),
      );
      if (result.text) ok += 1;
    } catch (err) {
      console.log(`群 ${group.openid}: 失败 ${err.message}`);
    }
  }
  console.log(`\n完成：${ok}/${groups.length} 个群成功`);
  return ok === groups.length ? 0 : 1;
}

/** 验证 X cookie 是否可用：解析 queryId → 查 userId → 拉时间线，打印最新几条。 */
async function cmdXprobe() {
  const cfg = await loadConfig();
  const logger = createLogger(cfg.logLevel);
  const client = new XCookieClient(cfg, {
    request,
    logger,
    stateFile: `${cfg.statePath}.xgraphql.json`,
  });

  if (!client.enabled) {
    logger.error('没有配置 net.xCookie（浏览器里的 auth_token）');
    return 1;
  }
  logger.info(
    `X Cookie：auth_token ${client.cookie.authToken ? '已读取' : '缺失'}${client.cookie.ct0 ? ' + ct0' : '（无 ct0）'}`,
  );

  await client.ensureQueryIds();
  logger.info(
    `queryId：UserTweets=${client.queryIds.UserTweets} UserByScreenName=${client.queryIds.UserByScreenName}`,
  );

  for (const account of cfg.accounts) {
    const handle = String(account.handle || '').replace(/^@/, '');
    try {
      const userId = account.userId || (await client.userId(handle));
      const json = await client.userTweets(userId, 10);
      const items = extractTimelineItems(json, handle);
      if (!items.length) {
        logger.warn(`[${account.handle || account.key}] 时间线为空`);
        continue;
      }
      items.sort((a, b) => new Date(a.published) - new Date(b.published));
      logger.info(`[${account.handle || account.key}] 拉到 ${items.length} 条，最新 3 条：`);
      for (const it of items.slice(-3)) {
        console.log(`  ${it.published}  ${it.link}`);
        console.log(`    ${(it.text || '').slice(0, 50).replace(/\n/g, ' ')}`);
      }
    } catch (err) {
      logger.error(`[${account.handle || account.key}] 失败：${err.message}`);
    }
  }
  return 0;
}

async function cmdStatus() {
  const { store } = await buildContext();
  const h = store.health;
  const rel = (iso) => {
    if (!iso) return '';
    const minutes = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
    if (minutes < 1) return '刚刚';
    if (minutes < 60) return `${minutes} 分钟前`;
    return `${Math.floor(minutes / 60)} 小时前`;
  };
  const fmt = (iso) =>
    iso
      ? `${new Date(iso).toLocaleString('zh-CN', { hour12: false })}（${rel(iso)}）`
      : '—';

  console.log('\n=== 服务状态 ===');
  console.log(`  轮询轮次 : ${h.rounds}`);
  console.log(`  上次轮询 : ${fmt(h.lastPollAt)}`);
  console.log(`  上次成功 : ${fmt(h.lastSuccessAt)}`);
  console.log(`  连续失败 : ${h.consecutiveFailures} 次`);
  console.log(`  累计     : 推送 ${h.sent} 条 / 失败 ${h.failed} 条`);
  if (h.lastError) console.log(`  最近错误 : ${h.lastError}`);

  const accounts = Object.entries(h.accounts || {});
  if (accounts.length) {
    console.log('  账号明细 :');
    for (const [key, v] of accounts) {
      console.log(
        `    ${key.padEnd(6)} 推送 ${String(v.sent).padStart(3)}  失败 ${String(v.failed).padStart(3)}  上次成功 ${fmt(v.lastSuccessAt)}`,
      );
    }
  }

  const groups = store.listGroups();
  console.log(`  群聊     : ${groups.length} 个（开启 ${groups.filter((g) => g.enabled !== false).length}）`);
  console.log('');
  return 0;
}

/**
 * 守护进程是否在跑。命中时返回它的 pid 或描述。
 * 注意 EPERM 也算「在跑」：只有 ESRCH 才是真的没有这个进程。
 */
async function runningInstancePid() {
  try {
    const prev = JSON.parse(await readFile(join(ROOT, '.run.lock'), 'utf8'));
    if (!prev?.pid) return null;
    try {
      process.kill(prev.pid, 0);
      return prev.pid;
    } catch (err) {
      return err.code === 'ESRCH' ? null : prev.pid;
    }
  } catch {
    return null;
  }
}

async function cmdGroups(args) {
  const { store, logger } = await buildContext();
  const [action, openid] = args;

  // 守护进程持有一份自己的 state.json 副本，它下一次保存会把这里的改动盖掉。
  // 与其让用户以为改成功了、实际被覆盖，不如直接说清楚。
  const daemonPid = await runningInstancePid();
  if (daemonPid && ['add', 'enable', 'disable', 'remove'].includes(action)) {
    logger.warn(
      `检测到常驻进程正在运行（pid=${daemonPid}）：命令行修改的会话状态可能被其下次保存覆盖，请先停止常驻进程再执行或在聊天中用指令修改`,
    );
  }
  if (action === 'add' && openid) {
    store.addGroup(openid, { source: 'manual', enabled: true });
    await store.save();
    logger.info(`已手动添加并开启推送：${targetLabel(openid)}`);
  } else if (action === 'enable' && openid) {
    store.addGroup(openid, { source: 'manual' });
    store.setEnabled(openid, true);
    await store.save();
    logger.info(`已开启推送：${targetLabel(openid)}`);
  } else if (action === 'disable' && openid) {
    store.setEnabled(openid, false);
    await store.save();
    logger.info(`已关闭推送：${targetLabel(openid)}`);
  } else if (action === 'remove' && openid) {
    const removed = store.removeGroup(openid);
    await store.save();
    logger.info(removed ? `已移除：${targetLabel(openid)}` : '该群不在名单里');
  }
  printGroups(store, logger);
  return 0;
}

/** 素材库状态：张数、缓存过期情况；`--clean` 会把库回收到 mediaKeep 以下。 */
async function cmdMedia(args = []) {
  const { cfg, qq } = await buildContext();
  await qq.loadMediaCache();
  const keep = cfg.forward.mediaKeep ?? 60;

  if (args.includes('--clean')) {
    const deleted = await drainMedia(qq, keep);
    console.log(`素材回收完成：共删除 ${deleted} 张旧素材（目标 ≤ ${keep} 张）`);
  }

  const images = await qq.listAllMedia().catch(() => []);
  const total = Number(qq.mediaTotalCache?.total || images.length);
  console.log(`素材库: ${total} / 100 张（cursor 翻页取到 ${images.length} 条）`);
  const ttl = cfg.forward.mediaCacheHours ?? 6;
  const pruneThreshold = cfg.forward.mediaPruneAt ?? 90;
  console.log(
    `素材缓存有效期: ${ttl}h   回收阈值: ${pruneThreshold} 张` +
      `（回收时从最旧的开始删，删到 ${keep} 张为止；已发消息的图不受影响）`,
  );
  const mode = cfg.forward.imageMode || (cfg.forward.markdownImage ? 'inline' : 'message');
  const until = cfg.forward.mediaInlineUntil ?? 92;
  console.log(
    `图片模式: ${mode}` +
      (mode === 'auto'
        ? `（素材库 < ${until} 张时内嵌进卡片，否则改成单独发图片消息）`
        : mode === 'inline'
          ? '（内嵌进卡片，受 100 张素材上限影响）'
          : '（单独发图片消息，不占素材配额）'),
  );
  const ts = images.map((i) => Number(i.created_at || 0)).filter(Boolean).sort((a, b) => a - b);
  if (ts.length) {
    const fmt = (s) => new Date(s * 1000).toLocaleString('zh-CN', { timeZone: cfg.forward.timeZone });
    console.log(`库内素材: ${fmt(ts[0])} ～ ${fmt(ts[ts.length - 1])}（共 ${ts.length} 条）`);
  }
  const entries = [...qq.mediaCache.values()];
  const ttlMs = qq.mediaCacheTtlMs;
  const expired = entries.filter((e) => !ttlMs || Date.now() - Number(e.at || 0) > ttlMs).length;
  console.log(`本地缓存: ${entries.length} 条，其中已过期 ${expired} 条（过期的下次会自动重传）`);
  if (total >= 90) {
    console.log(
      '提示: 素材库快满了（上限 100 张）。可以运行 `node src/main.js media --clean` 回收旧素材。',
    );
  }
  return 0;
}

/** 反复回收，直到库内张数降到 keep 以下。 */
async function drainMedia(qq, keep, maxRounds = 10) {
  let deleted = 0;
  for (let round = 0; round < maxRounds; round += 1) {
    const total = await qq.mediaTotal({ maxAgeMs: 0 }).catch(() => 0);
    if (total <= keep) break;
    const freed = await qq.pruneMediaIfNeeded({ force: true });
    if (!freed) break;
    deleted += freed;
  }
  return deleted;
}

/** 发送一条测试告警，验证管理员 QQ 目标能否正常收到消息。 */
async function cmdAlertTest() {
  const { logger, alerter } = await buildContext();
  if (!alerter.enabled) {
    logger.error('管理员告警未启用：请在 config.json 中配置 alert.targets（如 ["c2c:<openid>"]）且确保 alert.enabled 不为 false');
    return 1;
  }
  const res = await alerter.notify('manual_test', {
    title: '管理员告警通道测试',
    lines: ['说明：这是一条测试告警，重大事故通知通道工作正常'],
    force: true,
  });
  const total = alerter.config.targets.length;
  if (res.sent === total) {
    logger.info(`测试告警发送成功（送达 ${res.sent}/${total}）`);
    return 0;
  }
  if (res.sent > 0) {
    logger.warn(`测试告警部分成功（送达 ${res.sent}/${total}）：${res.errors?.join('；') || '未知错误'}`);
    return 1;
  }
  logger.error(`测试告警发送失败：${res.errors?.join('；') || '未知错误'}`);
  return 1;
}

function usage() {
  console.log(`x2qq — 把 X 账号的推文转发到 QQ 群

用法:
  node src/main.js doctor            体检：凭据 / 推文源 / 群名单
  node src/main.js watch             只监听群事件，自动登记机器人所在的群
  node src/main.js once [--seed]     跑一轮（--seed 把现有推文标记为已读）
  node src/main.js once --dry-run    跑一轮但不发送
  node src/main.js xprobe            验证 X cookie 并打印每个账号最新推文
  node src/main.js media             素材库状态（张数 / 缓存 / 回收阈值）
  node src/main.js media --clean     回收素材到 mediaKeep 以下（图片又发不出去时用）
  node src/main.js send-test [--oldest] [--id <推文id>]
                                     把最新（或指定）一条推文试发到已开启的群
  node src/main.js send-tweet <推文链接> [--group <openid>]
                                     按链接发送单条推文（含多图/视频）
  node src/main.js alert-test        向已配置的管理员 QQ 会话发送一条测试告警
  node src/main.js run               常驻：监听群 + 轮询推文 + 推送
  node src/main.js groups [add|enable|disable|remove <group_openid>]

配置文件: ${CONFIG_PATH}
`);
}

const [command = 'help', ...rest] = process.argv.slice(2);

try {
  let code = 0;
  switch (command) {
    case 'doctor':
      code = await cmdDoctor();
      break;
    case 'watch':
      code = await cmdWatch();
      break;
    case 'once':
      code = await cmdOnce(rest);
      break;
    case 'run':
      code = await cmdRun();
      break;
    case 'status':
      code = await cmdStatus();
      break;
    case 'xprobe':
      code = await cmdXprobe();
      break;
    case 'media':
      code = await cmdMedia(rest);
      break;
    case 'groups':
      code = await cmdGroups(rest);
      break;
    case 'probe':
      code = await cmdProbe(rest);
      break;
    case 'send-test':
      code = await cmdSendTest(rest);
      break;
    case 'send-tweet':
      code = await cmdSendTweet(rest);
      break;
    case 'alert-test':
      code = await cmdAlertTest();
      break;
    default:
      usage();
      break;
  }
  process.exit(code);
} catch (err) {
  console.error(`\n执行失败: ${err.message}`);
  if (process.env.X2QQ_DEBUG) console.error(err.stack);
  process.exit(1);
}

