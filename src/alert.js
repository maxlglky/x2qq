import { formatNoticeMarkdown } from './format.js';
import { dropLoneSurrogate, targetLabel } from './util.js';

/**
 * 管理员重大事故 QQ 告警模块：
 * - 支持私聊（c2c:<openid>）或群聊（<group_openid>）作为告警接收目标，支持多个管理员；
 * - 按事件 key 独立冷却与折叠，避免单次故障引发刷屏，也避免触碰 QQ 主动消息频控；
 * - 故障恢复后自动发送一条简短恢复通知（可配置关闭）；
 * - 告警默认发纯文字 Markdown（msg_type=2，不依赖素材库），发送失败时自动回退纯文本（msg_type=0）；
 * - 对错误文案中的裸 URL 做安全脱敏，并在 QQ 拒绝 URL 时自动降级去点重发，绝不把告警异常抛回主流程。
 */

const DEFAULT_COOLDOWN_MINUTES = 60;
const FAILED_RETRY_COOLDOWN_MS = 60_000;
const DEFAULT_FETCH_FAIL_THRESHOLD = 3;
const DEFAULT_GATEWAY_FAIL_THRESHOLD = 5;
const MAX_ALERT_CHARS = 800;
const MAX_ALERT_MD_CHARS = 1200;

function parseNonNegNumber(raw, fallback) {
  if (raw === '' || raw === null || raw === undefined || typeof raw === 'boolean') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function parsePositiveInt(raw, fallback) {
  if (raw === '' || raw === null || raw === undefined || typeof raw === 'boolean') return fallback;
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

/** 读取并归一化管理员告警配置（支持 targets 数组或单个 target 字符串）。 */
export function alertConfig(cfg = {}) {
  const a = cfg.alert || {};
  const rawTargets = [];
  if (Array.isArray(a.targets)) rawTargets.push(...a.targets);
  if (typeof a.target === 'string' && a.target.trim()) rawTargets.push(a.target);
  const targets = [...new Set(rawTargets.map((t) => String(t || '').trim()).filter(Boolean))];

  const cooldownMinutes = parseNonNegNumber(a.cooldownMinutes, DEFAULT_COOLDOWN_MINUTES);
  const enabled = a.enabled !== false && targets.length > 0;
  return {
    enabled,
    targets,
    cooldownMinutes,
    cooldownMs: Math.round(cooldownMinutes * 60_000),
    fetchFailThreshold: parsePositiveInt(a.fetchFailThreshold, DEFAULT_FETCH_FAIL_THRESHOLD),
    gatewayFailThreshold: parsePositiveInt(a.gatewayFailThreshold, DEFAULT_GATEWAY_FAIL_THRESHOLD),
    notifyRecovery: a.notifyRecovery !== false,
    timeZone: cfg.forward?.timeZone || 'Asia/Shanghai',
  };
}

/** 识别 X Cookie 失效 / 鉴权被拒类错误（属于立即告警级别）。 */
export function isAuthCookieError(err) {
  const code = Number(err?.code || err?.status || 0);
  if (code === 401 || code === 403) return true;
  const msg = String(err?.message || err || '');
  // 若明确携带非 401/403 的 HTTP 状态码（如首页 502/503/429），不应误判为 Cookie 失效
  const httpMatch = msg.match(/\bHTTP\s+(\d{3})\b/i);
  if (httpMatch && httpMatch[1] !== '401' && httpMatch[1] !== '403') return false;
  return /cookie.*失效|缺少 config\.net\.xCookie|HTTP 40[13]\b|（40[13]）/.test(msg);
}

/** 识别 QQ 素材库配额满（40035007）类错误。 */
export function isMediaQuotaError(errOrText) {
  if (Number(errOrText?.code) === 40035007) return true;
  const msg = String(errOrText?.message || errOrText || '');
  return /40035007|素材.*(?:满|超限|上限|超过\s*100(?![\dM]))|超过\s*100\s*张/.test(msg);
}

/** 识别 QQ 拒绝消息含 URL 的报错（40034005）。 */
export function isUrlRejectedError(err) {
  if (Number(err?.code) === 40034005) return true;
  const msg = String(err?.message || err || '');
  return /40034005|不允许发送\s*url|url.*not allowed|链接.*不允许/i.test(msg);
}

/** 把文本里的 http(s):// 协议头去掉，避免错误日志中的接口 URL 触发 QQ 拦截。 */
export function sanitizeAlertText(text, { defangDomains = false } = {}) {
  let out = String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/https?:\/\//gi, '');
  if (defangDomains) {
    // 正向预查避免消耗右侧字符，确保单字符域名段（m.x.com）与 IPv4（127.0.0.1）全部脱敏
    out = out.replace(/([A-Za-z0-9-])\.(?=[A-Za-z0-9-])/g, '$1·');
  }
  return out.trim();
}

function formatAlertTime(date = new Date(), timeZone = 'Asia/Shanghai') {
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(date);
    const get = (t) => parts.find((p) => p.type === t)?.value || '';
    return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`;
  } catch {
    return date.toISOString().replace('T', ' ').slice(0, 19);
  }
}

function truncateAlert(text, maxChars = MAX_ALERT_CHARS) {
  const s = String(text || '');
  if (s.length <= maxChars) return s;
  return `${dropLoneSurrogate(s.slice(0, Math.max(1, maxChars - 1)))}…`;
}

export class AdminAlerter {
  constructor({ cfg = {}, qq = null, logger = null, now = () => Date.now() } = {}) {
    this.cfg = cfg;
    this.config = alertConfig(cfg);
    this.qq = qq;
    this.logger = logger;
    this.now = now;
    // key -> { alertedAt, lastAttemptOk, delivered, suppressed, title }
    this.incidents = new Map();
    // key -> { promise, suppressed }（最新在途告警，用于并发折叠）
    this.inFlight = new Map();
    // key -> Set<{ promise, suppressed }>（追踪同 key 全部在途发送，避免 force 并发覆盖后旧请求复活已清理事故）
    this.pendingSends = new Map();
  }

  /** 等待同 key 全部在途告警发送完成，确保 resolve / clear 不会与在途写入竞态。 */
  async waitInFlight(k) {
    while (true) {
      const pending = this.pendingSends.get(k);
      if (!pending || pending.size === 0) break;
      await Promise.allSettled([...pending].map((f) => f.promise));
    }
  }

  get enabled() {
    return (
      this.config.enabled &&
      (typeof this.qq?.sendGroupMarkdown === 'function' || typeof this.qq?.sendGroupText === 'function')
    );
  }

  /** 启动日志用的一行描述。 */
  describe() {
    if (!this.config.enabled) return '未启用';
    const who = this.config.targets.map((t) => targetLabel(t)).join('、');
    return `${who}（冷却 ${this.config.cooldownMinutes} 分钟，拉取连续失败 ${this.config.fetchFailThreshold} 轮触发）`;
  }

  async sendToTargets(rawMessage) {
    const mdCap = Math.min(
      MAX_ALERT_MD_CHARS,
      Number(this.cfg?.forward?.maxMarkdownChars) > 0
        ? Number(this.cfg.forward.maxMarkdownChars)
        : MAX_ALERT_MD_CHARS,
    );
    const plainBase = truncateAlert(sanitizeAlertText(rawMessage));
    const mdBase = formatNoticeMarkdown(plainBase, { maxChars: mdCap });
    let plainDefanged = null;
    let mdDefanged = null;
    const getDefanged = () => {
      if (plainDefanged === null) {
        plainDefanged = truncateAlert(sanitizeAlertText(rawMessage, { defangDomains: true }));
        mdDefanged = formatNoticeMarkdown(plainDefanged, { maxChars: mdCap });
      }
      return { plain: plainDefanged, md: mdDefanged };
    };

    const canMd = typeof this.qq?.sendGroupMarkdown === 'function';
    const canText = typeof this.qq?.sendGroupText === 'function';
    let sent = 0;
    const errors = [];

    for (const target of this.config.targets) {
      let mdErr = null;
      let urlRejected = false;

      if (canMd && mdBase) {
        try {
          await this.qq.sendGroupMarkdown(target, mdBase);
          sent += 1;
          continue;
        } catch (err) {
          mdErr = err;
          if (isUrlRejectedError(err)) {
            urlRejected = true;
            const defangedMd = getDefanged().md;
            if (defangedMd && defangedMd !== mdBase) {
              try {
                await this.qq.sendGroupMarkdown(target, defangedMd);
                sent += 1;
                continue;
              } catch (retryErr) {
                mdErr = retryErr;
              }
            }
          }
          const mdCode = Number(mdErr?.code);
          if (mdCode === 22009 || mdCode === 40034105) {
            const msg = mdErr?.message || String(mdErr);
            errors.push(`${targetLabel(target)}: ${msg}`);
            this.logger?.warn?.(`发送管理员告警失败（${targetLabel(target)}）：${msg}`);
            continue;
          }
          if (canText) {
            this.logger?.debug?.(
              `管理员告警 Markdown 发送失败（${targetLabel(target)}），回退纯文本：${mdErr?.message || mdErr}`,
            );
          }
        }
      }

      if (canText) {
        const initialPlain = urlRejected ? getDefanged().plain : plainBase;
        try {
          await this.qq.sendGroupText(target, initialPlain);
          sent += 1;
          continue;
        } catch (err) {
          if (!urlRejected && isUrlRejectedError(err)) {
            const defangedPlain = getDefanged().plain;
            if (defangedPlain && defangedPlain !== initialPlain) {
              try {
                await this.qq.sendGroupText(target, defangedPlain);
                sent += 1;
                continue;
              } catch (retryErr) {
                const retryMsg = retryErr?.message || String(retryErr);
                errors.push(`${targetLabel(target)}: ${retryMsg}`);
                this.logger?.warn?.(`发送管理员告警失败（${targetLabel(target)}）：${retryMsg}`);
                continue;
              }
            }
          }
          const errMsg = err?.message || String(err);
          errors.push(`${targetLabel(target)}: ${errMsg}`);
          this.logger?.warn?.(`发送管理员告警失败（${targetLabel(target)}）：${errMsg}`);
          continue;
        }
      }

      const fallbackErr = mdErr?.message || String(mdErr || (plainBase ? '缺少发送接口' : '告警内容为空'));
      errors.push(`${targetLabel(target)}: ${fallbackErr}`);
      this.logger?.warn?.(`发送管理员告警失败（${targetLabel(target)}）：${fallbackErr}`);
    }
    return { sent, errors };
  }

  /**
   * 触发一条重大事故告警。
   * 同一个 key 在冷却期内只发一次，期间重复触发会累计折叠次数并在下次告警或恢复时汇报。
   */
  async notify(key, { title, lines = [], cooldownMs, force = false } = {}) {
    if (!this.enabled) return { sent: 0, skipped: true };
    const k = String(key || 'general');
    const now = this.now();
    const cdMs = parseNonNegNumber(cooldownMs, this.config.cooldownMs);
    const prev = this.incidents.get(k);

    if (!force && this.inFlight.has(k)) {
      const flight = this.inFlight.get(k);
      flight.suppressed += 1;
      return { sent: 0, throttled: true, suppressed: (prev?.suppressed || 0) + flight.suppressed };
    }

    // 上次发信完全失败（sent === 0）时不锁死整段 60 分钟冷却，只做短退避，
    // 既避免同一轮内连续超时，又能等 QQ/网络恢复后尽快补发给管理员。
    const effectiveCd =
      prev && !prev.lastAttemptOk ? Math.min(cdMs, FAILED_RETRY_COOLDOWN_MS) : cdMs;
    if (!force && prev && effectiveCd > 0 && now - prev.alertedAt < effectiveCd) {
      if (prev.delivered) prev.suppressed += 1;
      return { sent: 0, throttled: true, suppressed: prev.suppressed };
    }

    const head = `🚨 告警：${title || '系统异常'}`;
    const body = [head, `时间：${formatAlertTime(new Date(now), this.config.timeZone)}`];
    for (const line of lines) {
      const s = String(line || '').trim();
      if (s) body.push(s);
    }
    if (prev?.delivered && prev.suppressed > 0) {
      body.push(`折叠：冷却期间已折叠同类异常 ${prev.suppressed} 次`);
    }
    if (!force && cdMs > 0) {
      const mins = Math.max(1, Math.round(cdMs / 60_000));
      body.push(`提示：同类告警 ${mins} 分钟内不再重复发送`);
    }

    const flight = { suppressed: 0, promise: null };
    let pending = this.pendingSends.get(k);
    if (!pending) {
      pending = new Set();
      this.pendingSends.set(k, pending);
    }
    pending.add(flight);
    this.inFlight.set(k, flight);

    const sendPromise = (async () => {
      try {
        const { sent, errors } = await this.sendToTargets(body.join('\n'));
        if (sent > 0) {
          this.incidents.set(k, {
            alertedAt: now,
            lastAttemptOk: true,
            delivered: true,
            suppressed: flight.suppressed,
            title: title || prev?.title || '系统异常',
          });
          this.logger?.info?.(`已向管理员发送告警（${title || k}，送达 ${sent}/${this.config.targets.length}）`);
        } else {
          this.incidents.set(k, {
            alertedAt: now,
            lastAttemptOk: false,
            delivered: Boolean(prev?.delivered),
            suppressed: prev?.delivered ? (prev.suppressed || 0) + flight.suppressed : 0,
            title: title || prev?.title || '系统异常',
          });
        }
        return { sent, errors };
      } finally {
        pending.delete(flight);
        if (pending.size === 0 && this.pendingSends.get(k) === pending) {
          this.pendingSends.delete(k);
        }
        if (this.inFlight.get(k) === flight) {
          if (pending.size > 0) {
            const remaining = [...pending];
            this.inFlight.set(k, remaining[remaining.length - 1]);
          } else {
            this.inFlight.delete(k);
          }
        }
      }
    })();
    flight.promise = sendPromise;
    return await sendPromise;
  }

  /**
   * 标记某类事故已恢复；若此前确实向管理员发出过告警且 notifyRecovery=true，则补发一条恢复通知。
   */
  async resolve(key, { title, detail = '' } = {}) {
    const k = String(key || 'general');
    await this.waitInFlight(k);
    const prev = this.incidents.get(k);
    if (!prev) return { sent: 0, skipped: true };
    this.incidents.delete(k);

    if (!prev.delivered || !this.config.notifyRecovery || !this.enabled) {
      return { sent: 0, skipped: true };
    }

    const now = this.now();
    const body = [
      `✅ 恢复：${title || prev.title}`,
      `时间：${formatAlertTime(new Date(now), this.config.timeZone)}`,
    ];
    if (detail) body.push(`详情：${detail}`);
    if (prev.suppressed > 0) body.push(`折叠：告警期间共折叠 ${prev.suppressed} 次`);

    const { sent, errors } = await this.sendToTargets(body.join('\n'));
    if (sent > 0) {
      this.logger?.info?.(`已向管理员发送恢复通知（${title || prev.title}，送达 ${sent}/${this.config.targets.length}）`);
    }
    return { sent, errors };
  }

  /**
   * 静默清理某类事故状态（不发送恢复通知）。
   * 适用于全站拉取故障演变为单账号独立故障等状态切换场景，避免发出误导性的「全部已恢复」。
   */
  async clear(key) {
    const k = String(key || 'general');
    await this.waitInFlight(k);
    return this.incidents.delete(k);
  }
}
