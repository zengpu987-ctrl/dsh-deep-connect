/**
 * Deep Connect — same-account discovery (V5).
 *
 * A relay endpoint is needed before two devices can exchange frames, and the
 * V5.5 promise is that signing in to the same DSH account and installing the
 * plugin is enough. That means the devices must find each other without a
 * pasted invite link, a passphrase or any user-entered key.
 *
 * Discovery uses a public, unauthenticated publish/subscribe topic (ntfy.sh by
 * default). Every message is sealed with the account-derived key, so the
 * service sees a random topic, a time and ciphertext; it cannot read names,
 * models, station URLs or tokens. Announcements are short-lived (20 s) and are
 * ignored by the receiver when they do not speak the same wire protocol. The
 * plugin version is informational only, so patch releases stay in one room.
 *
 * The module is deliberately transport-only. It never decides which relay to
 * use; it just tells the Host which same-version devices are currently
 * announcing themselves and what station (if any) each one offers.
 *
 * @module dsh-deep-connect/discovery
 */
import { open as openFrame, seal } from './crypto.js';
import { PLUGIN_VERSION } from './version.js';
import { PROTOCOL_VERSION } from './crypto.js';

export const DEFAULT_DISCOVERY_URL = 'https://ntfy.sh';
/** Announcements refresh at this interval; a peer missing for longer is stale. */
export const DISCOVERY_PUBLISH_MS = 20_000;
export const DISCOVERY_STALE_MS = 90_000;
const REQUEST_TIMEOUT_MS = 8_000;
const RETRY_MIN_MS = 1_500;
const RETRY_MAX_MS = 30_000;
const MAX_PRESENCES = 128;
const TOPIC_LABEL = 'dsh-dc';

/**
 * Order the devices that offer a relay for the account room.
 *
 * A publicly reachable station is always preferred (every same-account device
 * can join it, even across networks). Among equally reachable stations the one
 * alive longest wins, so an existing healthy room is stable. LAN-only stations
 * remain as a fallback so devices on the same network still connect while a
 * public tunnel is unavailable or rate limited.
 */
export function rankStationCandidates(presences) {
  return (Array.isArray(presences) ? presences : [])
    .filter((presence) => presence !== null && typeof presence === 'object' && presence.station !== null && presence.station !== undefined)
    .sort((left, right) => (
      Number(right.station?.public === true) - Number(left.station?.public === true)
      || Number(left.station?.startedAt ?? 0) - Number(right.station?.startedAt ?? 0)
      || String(left.deviceId).localeCompare(String(right.deviceId))
    ));
}

/**
 * Topic name for one account channel and one wire protocol.
 *
 * The account alone decides the room; the protocol keeps incompatible wire
 * versions apart. The plugin version is deliberately NOT in the topic: two
 * builds that speak the same protocol are the same DeepConnect.
 */
export function discoveryTopic(channel, protocol = PROTOCOL_VERSION) {
  const safeProtocol = String(protocol).replace(/[^0-9a-z]/gi, '-');
  return `${TOPIC_LABEL}-p${safeProtocol}-${String(channel).slice(0, 32)}`;
}

/**
 * The same-account finder.
 */
export class AccountDiscovery {
  /**
   * @param {object} options
   * @param {string} options.endpoint - publishing service origin (default ntfy.sh).
   * @param {string} options.channel - channel hash derived from the account key.
   * @param {Uint8Array} options.key - account-derived frame key.
   * @param {string} options.deviceId - this device's stable id.
   * @param {string} [options.version] - plugin version (defaults to PLUGIN_VERSION).
   * @param {number} [options.protocol] - wire protocol (defaults to PROTOCOL_VERSION).
   * @param {Function} options.getPresence - returns the fields to announce right now.
   * @param {Function} [options.onPresence] - called with each fresh, valid peer presence.
   * @param {Function} [options.log] - level/message logger.
   */
  constructor(options) {
    this.endpoint = String(options.endpoint ?? DEFAULT_DISCOVERY_URL).trim().replace(/\/+$/, '');
    this.channel = String(options.channel ?? '');
    this.key = options.key;
    this.deviceId = String(options.deviceId ?? '');
    this.version = String(options.version ?? PLUGIN_VERSION);
    this.protocol = Number(options.protocol ?? PROTOCOL_VERSION);
    this.getPresence = options.getPresence ?? (() => ({}));
    this.onPresence = options.onPresence ?? (() => {});
    this.log = options.log ?? (() => {});
    this.topic = discoveryTopic(this.channel, this.protocol);

    /** deviceId -> { ...presence, receivedAt } for devices we have heard from. */
    this.presences = new Map();
    this.connected = false;
    this.error = '';
    this.lastPublishAt = 0;
    this.lastMessageAt = 0;
    this.startedAt = 0;
    this.publishCount = 0;
    this.closed = true;
    this.publishTimer = undefined;
    this.retryTimer = undefined;
    this.subAbort = undefined;
    this.backoff = RETRY_MIN_MS;
    this.publishing = false;
  }

  /** A compact status for the panel. */
  describe() {
    return {
      enabled: !this.closed,
      endpoint: this.endpoint,
      topic: this.topic,
      connected: this.connected,
      error: this.error,
      peers: this.presences.size,
      startedAt: this.startedAt,
      lastPublishAt: this.lastPublishAt,
      lastMessageAt: this.lastMessageAt,
    };
  }

  /** Begin listening and announcing. Safe to call twice. */
  start() {
    if (!this.closed) return;
    if (!(this.key instanceof Uint8Array) || this.key.length === 0 || this.endpoint === '' || this.topic === '') {
      this.error = '自动互联未就绪：缺少账号密钥或发现地址';
      return;
    }
    this.closed = false;
    this.startedAt = Date.now();
    this.backoff = RETRY_MIN_MS;
    void this.#publish();
    this.publishTimer = setInterval(() => void this.#publish(), DISCOVERY_PUBLISH_MS);
    this.publishTimer.unref?.();
    void this.#subscribeLoop();
  }

  /** Stop all timers and the live subscription. */
  stop() {
    this.closed = true;
    if (this.publishTimer !== undefined) {
      clearInterval(this.publishTimer);
      this.publishTimer = undefined;
    }
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    try {
      this.subAbort?.abort();
    } catch {
      /* already aborted */
    }
    this.subAbort = undefined;
    this.connected = false;
  }

  /** Publish the current presence immediately (used when our station changes). */
  refresh() {
    if (this.closed) return;
    void this.#publish();
  }

  /** Fresh peer presences, oldest announcement first by device id. */
  getPresences(now = Date.now()) {
    const out = [];
    for (const [deviceId, presence] of [...this.presences]) {
      if (now - Number(presence.receivedAt ?? 0) > DISCOVERY_STALE_MS) {
        this.presences.delete(deviceId);
        continue;
      }
      out.push(presence);
    }
    return out;
  }

  /** Read the presence object to send, without letting a broken callback stop discovery. */
  #buildPresence() {
    const base = this.getPresence() ?? {};
    return {
      ...base,
      v: this.version,
      proto: this.protocol,
      from: this.deviceId,
      at: Date.now(),
    };
  }

  /** Seal and POST one presence. Errors are logged and retried by the next tick. */
  async #publish() {
    if (this.closed || this.publishing) return;
    this.publishing = true;
    try {
      const presence = this.#buildPresence();
      const body = seal(this.key, { id: 'discovery', from: this.deviceId, to: '*' }, presence);
      const payload = JSON.stringify({ v: this.version, from: this.deviceId, d: body });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      timer.unref?.();
      try {
        const response = await fetch(`${this.endpoint}/${this.topic}`, {
          method: 'POST',
          headers: { 'content-type': 'text/plain', 'cache': 'no' },
          body: payload,
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        this.lastPublishAt = Date.now();
        this.publishCount += 1;
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.error !== message) this.log('warn', `自动互联广播失败：${message}`);
      this.error = message;
    } finally {
      this.publishing = false;
    }
  }

  /** Keep one streaming subscription alive, reconnecting with backoff. */
  async #subscribeLoop() {
    if (this.closed) return;
    const controller = new AbortController();
    this.subAbort = controller;
    try {
      const response = await fetch(`${this.endpoint}/${this.topic}/json`, {
        headers: { accept: 'application/x-ndjson', 'cache': 'no' },
        signal: controller.signal,
      });
      if (!response.ok || response.body === null) throw new Error(`HTTP ${response.status}`);
      this.connected = true;
      this.error = '';
      this.backoff = RETRY_MIN_MS;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const newline = buffer.indexOf('\n');
          if (newline < 0) break;
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line !== '') this.#onLine(line);
        }
        if (buffer.length > 512 * 1024) buffer = buffer.slice(-64 * 1024);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const message = error instanceof Error ? error.message : String(error);
        if (this.error !== message) this.log('warn', `自动互联监听中断：${message}`);
        this.error = message;
      }
    } finally {
      this.connected = false;
      if (this.subAbort === controller) this.subAbort = undefined;
      if (!this.closed) {
        const delay = this.backoff;
        this.backoff = Math.min(RETRY_MAX_MS, this.backoff * 2);
        this.retryTimer = setTimeout(() => {
          this.retryTimer = undefined;
          void this.#subscribeLoop();
        }, delay);
        this.retryTimer.unref?.();
      }
    }
  }

  /** Handle one line of the ntfy JSON stream. */
  #onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message?.event === 'open') {
      this.connected = true;
      return;
    }
    if (message?.event !== 'message') return;
    this.lastMessageAt = Date.now();
    this.#handleMessage(message.message, message.time);
  }

  /** Open one announcement, ignoring duplicates, wrong versions and stale cache entries. */
  #handleMessage(raw, serverTimeSeconds) {
    let outer;
    try {
      outer = JSON.parse(String(raw ?? ''));
    } catch {
      return;
    }
    const from = typeof outer?.from === 'string' ? outer.from : '';
    if (from === '' || from === this.deviceId) return;
    if (typeof outer?.d !== 'string') return;
    const payload = openFrame(this.key, { id: 'discovery', from, to: '*' }, outer.d);
    if (payload === undefined || typeof payload !== 'object') return;
    if (payload.from !== from || payload.proto !== this.protocol) return;
    const now = Date.now();
    const serverAt = Number(serverTimeSeconds);
    const sentAt = Number(payload.at ?? 0);
    const effectiveAt = Number.isFinite(serverAt) && serverAt > 0 ? serverAt * 1000 : sentAt;
    if (now - effectiveAt > DISCOVERY_STALE_MS) return;
    if (platformFutureSkew(effectiveAt, now)) return;

    const presence = {
      deviceId: String(payload.deviceId ?? from),
      name: typeof payload.name === 'string' ? payload.name : '',
      model: typeof payload.model === 'string' ? payload.model : '',
      platform: typeof payload.platform === 'string' ? payload.platform : '',
      addedAt: Number(payload.addedAt ?? 0),
      canHost: payload.canHost === true,
      station: normalizeStation(payload.station),
      allowRemote: payload.allowRemote !== false,
      v: typeof payload.v === 'string' ? payload.v : '',
      proto: this.protocol,
      at: sentAt,
      receivedAt: now,
    };
    if (presence.deviceId !== from) return;
    this.presences.set(from, presence);
    if (this.presences.size > MAX_PRESENCES) {
      const oldest = [...this.presences.entries()].sort((a, b) => Number(a[1].receivedAt) - Number(b[1].receivedAt))[0];
      if (oldest !== undefined) this.presences.delete(oldest[0]);
    }
    try {
      const result = this.onPresence(presence);
      if (result !== undefined && typeof result.catch === 'function') result.catch(() => undefined);
    } catch {
      /* a consumer failure must not kill the subscription */
    }
  }
}

/** Keep a sane upper bound on clock-skewed future announcements. */
function platformFutureSkew(effectiveAt, now) {
  return Number.isFinite(effectiveAt) && effectiveAt - now > 10 * 60_000;
}

/** Only a complete station is useful for discovery. */
function normalizeStation(value) {
  if (value === null || typeof value !== 'object') return null;
  const url = typeof value.url === 'string' ? value.url.trim() : '';
  const token = typeof value.token === 'string' ? value.token.trim() : '';
  if (url === '' || token === '') return null;
  return {
    url,
    token,
    public: value.public !== false,
    startedAt: Number(value.startedAt ?? 0),
  };
}
