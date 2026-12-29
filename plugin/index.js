/**
 * Deep Connect — Host half.
 *
 * One plugin, two jobs:
 *
 *   1. Advertise this machine's conversations to the cloud relay and keep the
 *      index current, so every other DSH install signed in to the same DeepSeek
 *      account can see what exists here.
 *   2. Serve the browser half over one same-origin route, and answer a peer's
 *      requests for a conversation body or for a prompt to be run.
 *
 * Self-contained on purpose: no dependency beyond `node:` builtins and the
 * services `ctx` already provides. The plugin is symlinked into a profile and
 * Node resolves its realpath, so a bare `import` of any DSH package would fail
 * (`ws`, `dsh-atomic-write`, everything). The two ways in are `ctx.<service>`
 * and `globalThis.WebSocket`, and this file uses exactly those.
 *
 * The account is the ONLY login (v5.5.0+): no passphrase, invite token or user
 * key is accepted. It is read here, on the Host, because the browser is never
 * allowed to see it:
 *   - `ctx.deepseekAccount.getDeviceIdentity()/getProfile()` give the account's
 *     stable user id, and its watch stream follows sign-in / sign-out live.
 *   - `channelFor(userId)` hashes it into the bucket the relay routes on.
 *   - `deriveKeyPbkdf2(userId)` gives the frame key, derived locally per device.
 * The relay therefore learns a hash and nothing else; the raw id, the token and
 * every conversation byte stay on the machines.
 *
 * @module @local/dsh-deep-connect
 */
import { RelayClient } from './host/relay.js';
import { DeepConnectStore } from './host/store.js';
import { SessionAdapter } from './host/sessions.js';
import { createInheritedSession } from './host/inherit.js';
import { RelayStation, adoptStation, openTunnel, parseStationLink, stationLink, findCloudflared, lanAddress } from './host/station.js';
import { MobileGateway } from './host/mobile.js';
import { AccountDiscovery, DEFAULT_DISCOVERY_URL, rankStationCandidates } from './host/discovery.js';
import { detectDeviceModel } from './host/device.js';
import { PLUGIN_VERSION, MIN_VERSION, compareVersion } from './host/version.js';
import { httpsGetJson, httpsDownload, curlGet } from './host/net.js';
import { spawn } from 'node:child_process';
import { cp, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { channelFor, deriveKey, deriveKeyPbkdf2, fingerprint, frameId, PROTOCOL_VERSION } from './host/crypto.js';

export const name = 'deep-connect';
export { PLUGIN_VERSION, MIN_VERSION, compareVersion };

/** GitHub repository the updater asks about. */
const UPDATE_REPO = 'zengpu987-ctrl/dsh-deep-connect';
/** Check at most this often unless the user asks explicitly. */
const UPDATE_INTERVAL_MS = 6 * 3600 * 1000;

/**
 * Every service this plugin reads directly. `sessionQuery` and
 * `sessionPersistence` are deliberately NOT declared: `sessionQuery` is the
 * preferred reader but a deployment may compose only the persistence backend,
 * and a required dependency that is absent would leave the whole plugin
 * PENDING forever. The adapter probes both through `ctx.get` and reports which
 * one it found.
 */
export const inject = ['deepseekAccount'];

/** Route the browser half calls. Must stay below `/api` and match client.js. */
const API_PATH = '/api/deep-connect/api';
/** How long a browser-issued prompt waits for the owning device to accept it. */
const PROMPT_TIMEOUT_MS = 25_000;
/** Payload kinds carried inside an encrypted envelope. */
const KIND = {
  index: 'index',
  history: 'history',
  prompt: 'prompt',
  export: 'export',
  task: 'task',
  ping: 'ping',
};

/** Largest raw event export one envelope may carry, comfortably below the relay's 16 MB frame cap. */
const MAX_EXPORT_BYTES = 12 * 1024 * 1024;
/** Wait this long for peers to announce before offering our own relay station. */
const AUTO_HOST_GRACE_MS = 6_000;
/** How often a LAN-only station retries getting a public tunnel (quick tunnels are rate limited). */
const AUTO_PUBLIC_RETRY_MS = 120_000;
/** How often stale discovery entries are pruned and the relay election is re-run. */
const AUTO_RECONCILE_MS = 5_000;

/** The highest semver tag in a GitHub tags payload, or ''. */
export function pickLatestVersion(tags) {
  const versions = Array.isArray(tags)
    ? tags
        .map((tag) => String(tag?.name ?? '').replace(/^v/i, ''))
        .filter((name) => /^\d+\.\d+\.\d+$/.test(name))
    : [];
  versions.sort((left, right) => compareVersion(right, left));
  return versions[0] ?? '';
}

/**
 * @param {object} ctx - the Host plugin context.
 * @param {object} config - the Loader row's config.
 */
export function apply(ctx, config) {
  const root = String(config?.root ?? 'deep-connect');
  /** A Loader-row relayUrl pins this deployment (tests, VPS operators) and disables auto discovery. */
  const pinnedRelay = String(config?.relayUrl ?? '').trim() !== '';
  const settings = {
    relayUrl: String(config?.relayUrl ?? ''),
    token: String(config?.token ?? ''),
    deviceName: String(config?.deviceName ?? ''),
    // v3 station mode: an invite link is the only thing a human copies.
    stationUrl: String(config?.stationUrl ?? ''),
    stationToken: String(config?.stationToken ?? ''),
    stationRole: config?.stationRole === 'host' ? 'host' : config?.stationRole === 'join' ? 'join' : '',
    // v3.0.2: whether this machine shares conversation bodies (and allows
    // inheritance) with the station. The index stays visible either way.
    shareMemory: config?.shareMemory !== false,
    // V5.5: the signed-in DeepSeek account always decides the room. A Loader-row
    // relayUrl only pins the transport endpoint (tests and VPS operators).
    autoAccount: pinnedRelay ? false : config?.autoAccount !== false,
    discoveryUrl: String(config?.discoveryUrl ?? ''),
    // Whether peers may send prompts / commands into this machine. Account-only
    // discovery makes "same account" the trust boundary, but a user can still
    // switch remote assistance off on a machine they do not want controlled.
    allowRemote: config?.allowRemote !== false,
    // v4: phone access over a QR code, and one-click self-update.
    mobileEnabled: config?.mobileEnabled === true,
    mobileToken: String(config?.mobileToken ?? ''),
    // A tunnel for the phone page costs one more cloudflared; tests turn it off.
    mobileTunnel: config?.mobileTunnel !== false,
    autoConnect: config?.autoConnect !== false,
    autoIndex: config?.autoIndex !== false,
    indexIntervalMs: Math.max(5000, Number(config?.indexIntervalMs ?? 15000)),
    historyLimitEvents: Math.max(200, Number(config?.historyLimitEvents ?? 20_000)),
    // Auto-pull every peer conversation body the moment a peer appears, instead
    // of waiting for a human to click each row. On by default: the point of the
    // plugin is that the other machine's work is already here.
    autoSyncHistory: config?.autoSyncHistory !== false,
    maxSyncSessions: Math.max(1, Number(config?.maxSyncSessions ?? 300)),
    syncDelayMs: Math.max(0, Number(config?.syncDelayMs ?? 40)),
    // Not a user-facing setting: it exists so a test can shorten the liveness
    // probe without shipping a different code path.
    heartbeatMs: Math.max(1000, Number(config?.heartbeatMs ?? 20_000)),
  };

  const log = (level, message) => {
    const method = typeof ctx.logger?.[level] === 'function' ? ctx.logger[level].bind(ctx.logger) : ctx.logger?.info?.bind(ctx.logger);
    method?.(`[deep-connect] ${message}`);
  };

  const store = new DeepConnectStore(root, { log, defaultName: settings.deviceName });
  const sessions = new SessionAdapter(ctx, { log });
  /** When the joined station first looked down, for the reconnect nudge. */
  let joinDownSince = 0;

  /** In-memory runtime state; nothing here is secret enough to need encryption at rest beyond the key itself. */
  const state = {
    key: undefined,
    /** The exact string the current key was derived from (station token, passphrase or account id). */
    keySecret: '',
    /** Which secret the current key came from: 'station' | 'account' | 'passphrase' | undefined. */
    keySource: undefined,
    /** The account id the current key was derived from, so a sign-out is noticed. */
    accountId: undefined,
    accountName: '',
    /** Whether a DSH account is currently signed in and driving DeepConnect. */
    signedIn: false,
    /** DSH account subscription (sign-in / sign-out / account switch). */
    accountWatching: false,
    accountWatchAbort: undefined,
    /** @type {RelayClient|undefined} */
    relay: undefined,
    /** This machine's own last-built index rows. */
    localIndex: [],
    lastIndexAt: 0,
    lastIndexError: '',
    /** Pending peer-conversation pulls; serialized so a burst cannot swamp the relay. */
    syncQueue: [],
    /** `"deviceId\u0000sessionId"` for pulls already queued or running. */
    syncPending: new Set(),
    syncRunning: false,
    /** Per-session sync bookkeeping for the panel: key -> {at, ok, error}. */
    syncState: new Map(),
    syncedAt: 0,
    /** A station this machine is currently hosting (v3/V5). */
    station: undefined,
    stationError: '',
    stationAdopted: false,
    /** V5 same-account discovery and election. */
    discovery: undefined,
    /** deviceId -> latest presence heard on the discovery topic. */
    presences: new Map(),
    discoveryStartedAt: 0,
    autoRelayKey: '',
    autoHostTimer: undefined,
    autoHostStarting: false,
    selfCanHost: false,
    selfModel: '',
    selfPlatform: '',
    autoHostCooldownUntil: 0,
    lastAutoHostAttemptAt: 0,
    /** Phone gateway: `{ gateway, tunnel, url, error }`. */
    mobile: undefined,
    /** deviceId -> whether that peer shares conversation bodies. */
    peerShareMemory: new Map(),
    /** deviceId -> whether that peer accepts remote prompts / commands. */
    peerAllowRemote: new Map(),
    updateInfo: undefined,
    updateCheckedAt: 0,
    nextUpdateCheckAt: 0,
    started: false,
  };

  /* --------------------------- identity and key --------------------------- */

  /**
   * Read the signed-in DSH account id.
   *
   * The local login identity is tried first because it needs no network and
   * reflects a fresh DSH sign-in immediately (desktop or terminal). `getState`
   * is consulted first so an offline cached identity can never keep DeepConnect
   * signed in after DSH signed out. `getProfile` remains the fallback for older
   * hosts and the only source of the display name.
   * @returns {Promise<string|undefined>}
   */
  async function readAccountId() {
    try {
      const account = ctx.get?.('deepseekAccount');
      if (account === undefined) return undefined;
      const snapshot = typeof account.getState === 'function' ? await account.getState().catch(() => undefined) : undefined;
      if (snapshot !== undefined && snapshot?.status === 'signed-out') {
        state.accountName = '';
        return undefined;
      }
      if (typeof account.getDeviceIdentity === 'function') {
        try {
          const identity = await account.getDeviceIdentity();
          const id = identity?.userId;
          if (typeof id === 'string' && id !== '') {
            if (state.accountName === '') {
              try {
                const outcome = await account.getProfile({
                  version: '0.1.0',
                  locale: 'zh-CN',
                  timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
                });
                if (outcome !== null && outcome !== undefined && outcome.status === 'ready') {
                  state.accountName = typeof outcome.value?.name === 'string' ? outcome.value.name : '';
                }
              } catch {
                /* the display name is optional */
              }
            }
            return id;
          }
        } catch {
          /* fall through to the profile query */
        }
      }
      const outcome = await account.getProfile({
        version: '0.1.0',
        locale: 'zh-CN',
        timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
      });
      if (outcome !== null && outcome !== undefined && outcome.status === 'ready') {
        const id = outcome.value?.id;
        state.accountName = typeof outcome.value?.name === 'string' ? outcome.value.name : '';
        if (typeof id === 'string' && id !== '') return id;
      }
      if (typeof account.getPlatformSession === 'function') {
        try {
          const session = await account.getPlatformSession();
          const id = session?.userId;
          if (typeof id === 'string' && id !== '') return id;
        } catch {
          /* signed out / unavailable */
        }
      }
      state.accountName = '';
      return undefined;
    } catch (error) {
      log('warn', `读取账号信息失败：${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  /**
   * Establish the frame key from the signed-in DSH account.
   *
   * v5.5: the DeepSeek account is the ONLY login. There is no passphrase, no
   * invite token and no user-entered key — two devices signed in to the same
   * account derive the same key locally. The key is derived once per account
   * and cached; PBKDF2 is deliberately slow and must never run per frame.
   * @returns {Promise<{ok: boolean, reason?: string}>}
   */
  async function establishKey() {
    const accountId = await readAccountId();
    if (accountId === undefined) {
      state.key = undefined;
      state.keySource = undefined;
      state.keySecret = '';
      state.accountId = undefined;
      state.signedIn = false;
      return { ok: false, reason: 'signed-out' };
    }
    if (state.keySource === 'account' && state.accountId === accountId && state.key !== undefined) {
      state.signedIn = true;
      return { ok: true };
    }
    state.accountId = accountId;
    state.key = await deriveKeyPbkdf2(accountId);
    state.keySecret = accountId;
    state.keySource = 'account';
    state.signedIn = true;
    log('info', `已用 DeepSeek 账号自动登录 DeepConnect（本机派生密钥，指纹 ${fingerprint(state.key)}）`);
    return { ok: true };
  }

  /* ------------------ DSH account login IS DeepConnect login ------------------ */

  let accountReconcileTimer;
  let accountReconcileRunning = false;
  let accountReconcileQueued = false;

  /** Coalesce bursty account updates (snapshot + credentials-changed) into one reconcile. */
  function scheduleAccountReconcile(delay = 200) {
    if (accountReconcileTimer !== undefined) return;
    accountReconcileTimer = setTimeout(() => {
      accountReconcileTimer = undefined;
      void reconcileAccount().catch((error) => log('warn', `账号登录状态同步失败：${error instanceof Error ? error.message : String(error)}`));
    }, delay);
    accountReconcileTimer.unref?.();
  }

  /** Re-derive from the current DSH account and move the live links to that room. */
  async function reconcileAccount() {
    if (accountReconcileRunning) {
      accountReconcileQueued = true;
      return;
    }
    accountReconcileRunning = true;
    try {
      do {
        accountReconcileQueued = false;
        const before = state.keySource === 'account' && state.key !== undefined ? state.keySecret : '';
        const established = await establishKey();
        await applyAccountChange(before, established);
      } while (accountReconcileQueued);
    } finally {
      accountReconcileRunning = false;
    }
  }

  /** Move discovery + relay + roster when the signed-in account changed. */
  async function applyAccountChange(beforeSecret, established) {
    const afterSecret = established.ok && state.key !== undefined ? state.keySecret : '';
    if (beforeSecret === afterSecret) return;
    const nowSignedIn = afterSecret !== '';
    log('info', nowSignedIn ? '已检测到 DeepSeek 账号登录：自动加入 DeepConnect' : 'DeepSeek 账号已退出：停止 DeepConnect 连接');
    stopDiscovery();
    state.autoRelayKey = '';
    state.presences.clear();
    state.autoHostStarting = false;
    // Never show the previous account's devices or sessions under a new account.
    await store.setPeers([]).catch(() => undefined);
    if (!nowSignedIn) {
      state.relay?.stop();
      if (settings.autoAccount) {
        settings.relayUrl = '';
        settings.token = '';
      }
      return;
    }
    if (settings.autoAccount) {
      settings.relayUrl = '';
      settings.token = '';
      state.relay?.restart({ relayUrl: '', token: '', secret: state.keySecret, key: state.key, deviceName: settings.deviceName });
      startDiscovery();
    } else {
      state.relay?.restart({ relayUrl: settings.relayUrl, token: settings.token, secret: state.keySecret, key: state.key, deviceName: settings.deviceName });
    }
    state.lastIndexAt = 0;
    void publishIndex({ force: true }).catch(() => undefined);
  }

  /** Follow DSH sign-in / sign-out / account switch without a Harness restart. */
  function startAccountWatch() {
    if (state.accountWatching === true) return;
    state.accountWatching = true;
    const account = ctx.get?.('deepseekAccount');
    if (account !== undefined && typeof account.watch === 'function') {
      const controller = new AbortController();
      state.accountWatchAbort = controller;
      void (async () => {
        try {
          for await (const _update of account.watch(controller.signal, true)) {
            if (controller.signal.aborted) break;
            scheduleAccountReconcile(120);
          }
        } catch (error) {
          if (!controller.signal.aborted) log('debug', `DeepSeek 账号监听中断：${error instanceof Error ? error.message : String(error)}`);
        }
      })();
    }
    const refresh = () => scheduleAccountReconcile(150);
    ctx.on?.('deepseek-account/signed-out', refresh);
    ctx.on?.('deepseek-account/session-expired', refresh);
    // A sign-in performed in another process (for example the DSH terminal CLI)
    // updates the shared credential store; re-read the account when it changes.
    ctx.on?.('credentials/record-updated', () => scheduleAccountReconcile(300));
  }

  /* ------------------------------ outgoing ------------------------------ */

  /** Seal and send one payload to a peer, or to the whole channel. */
  async function sendTo(to, payload) {
    const relay = state.relay;
    if (relay === undefined || state.key === undefined) return { delivered: false, reason: 'not-ready' };
    return relay.send(to, payload);
  }

  /** Ask one peer for something and wait for the correlated answer. */
  async function askPeer(deviceId, payload, timeoutMs = PROMPT_TIMEOUT_MS) {
    const relay = state.relay;
    if (relay === undefined || state.key === undefined) return undefined;
    // A request/response exchange is worth nothing on a dead link, so prove the
    // link works before spending the caller's timeout on it.
    if (!(await relay.waitForLiveness(Math.min(8000, timeoutMs)))) {
      return undefined;
    }
    const id = frameId('q');
    // The envelope id doubles as the correlation id, and it travels INSIDE the
    // encrypted payload so the answering side can address its reply without
    // having to trust (or even see) anything the relay added.
    const result = await relay.send(deviceId, { ...payload, requestId: id }, { id, waitForReply: true, timeoutMs });
    // `reply` is the relay's envelope shape `{ from, payload }`; callers want the
    // decrypted payload, and conflating the two is exactly how a peer answer
    // silently becomes an empty cache entry.
    return result.reply?.payload;
  }

  /* ------------------------------- the index ------------------------------- */

  /** Strip an index row down to what actually crosses the wire. */
  function toWireEntry(entry, ownerId, ownerName) {
    const row = {
      ownerId,
      ownerName,
      sessionId: entry.sessionId,
      title: entry.title,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      eventCount: entry.eventCount,
      userPrompts: entry.userPrompts,
      tasks: entry.tasks,
      live: entry.live === true,
      isRemote: ownerId !== store.getIdentity().deviceId,
    };
    if (typeof entry.cwd === 'string' && entry.cwd !== '') row.cwd = entry.cwd;
    return row;
  }

  /**
   * This machine's Workspaces, in the shape the asking machine needs to offer a
   * picker. A command sent from a peer lands in one of these, so the list has to
   * cross the wire with the index rather than be guessed from a session row.
   */
  function localWorkspaces() {
    const registry = ctx.get?.('workspaceRegistry');
    const list = registry?.list?.() ?? [];
    const rows = [];
    for (const workspace of list) {
      const id = String(workspace?.id ?? '');
      const path = String(workspace?.path ?? '');
      if (id === '' || path === '') continue;
      rows.push({ id, path, title: String(workspace?.title ?? path) });
    }
    return rows;
  }

  /** This machine's default directory, which is the fallback "workspace". */
  function localDefaultDirectory() {
    const directory = ctx.get?.('workingDirectory')?.defaultDirectory;
    return typeof directory === 'string' && directory.startsWith('/') ? directory : '';
  }

  /** This machine's current default model selection, in wire shape. */
  function localModelSelection() {
    try {
      return normalizeModelSelection(ctx.get?.('agentDefaultModel')?.currentSelection?.());
    } catch {
      return undefined;
    }
  }

  /**
   * Rebuild this machine's index and broadcast it.
   * @param {{ force?: boolean }} [options] - `force` skips the throttle.
   */
  async function publishIndex(options = {}) {
    if (!sessions.available) {
      state.lastIndexError = '这个部署没有挂载会话存储（sessionQuery / sessionPersistence 都不可用）';
      return;
    }
    const now = Date.now();
    if (options.force !== true && now - state.lastIndexAt < settings.indexIntervalMs) return;
    state.lastIndexAt = now;
    try {
      const entries = await sessions.buildIndex({ limit: 300 });
      const identity = store.getIdentity();
      state.localIndex = entries.map((entry) => toWireEntry(entry, identity.deviceId, identity.name));
      state.lastIndexError = '';
      log('debug', `索引已更新：${state.localIndex.length} 条会话`);
      const defaultWorkspacePath = localDefaultDirectory();
      const model = localModelSelection();
      await sendTo('*', {
        kind: KIND.index,
        deviceId: identity.deviceId,
        deviceName: identity.name,
        at: now,
        shareMemory: settings.shareMemory === true,
        allowRemote: settings.allowRemote !== false,
        deviceModel: state.selfModel || identity.model || '',
        platform: state.selfPlatform || identity.platform || '',
        entries: state.localIndex,
        // "发布命令" needs to name a workspace of THIS machine and the model
        // strength the sender chose, so both travel with the index.
        workspaces: localWorkspaces(),
        ...(defaultWorkspacePath === '' ? {} : { defaultWorkspacePath }),
        ...(model === undefined ? {} : { model }),
      });
    } catch (error) {
      state.lastIndexError = error instanceof Error ? error.message : String(error);
      log('warn', `建立索引失败：${state.lastIndexError}`);
    }
  }

  /* --------------------------- incoming frames --------------------------- */

  /** Record a peer index and refresh the roster view. */
  async function acceptIndex(from, payload) {
    const workspaces = Array.isArray(payload.workspaces)
      ? payload.workspaces
        .map((workspace) => ({
          id: String(workspace?.id ?? ''),
          path: String(workspace?.path ?? ''),
          title: String(workspace?.title ?? ''),
        }))
        .filter((workspace) => workspace.id !== '' && workspace.path !== '')
      : [];
    const document = {
      version: PROTOCOL_VERSION,
      deviceId: from,
      deviceName: typeof payload.deviceName === 'string' ? payload.deviceName : from.slice(0, 8),
      at: Number(payload.at ?? Date.now()),
      shareMemory: payload.shareMemory !== false,
      allowRemote: payload.allowRemote !== false,
      deviceModel: typeof payload.deviceModel === 'string' ? payload.deviceModel : '',
      platform: typeof payload.platform === 'string' ? payload.platform : '',
      entries: Array.isArray(payload.entries) ? payload.entries : [],
      workspaces,
      defaultWorkspacePath: typeof payload.defaultWorkspacePath === 'string' ? payload.defaultWorkspacePath : '',
      ...(normalizeModelSelection(payload.model) === undefined ? {} : { model: normalizeModelSelection(payload.model) }),
    };
    await store.setRemoteIndex(from, document);
    state.peerShareMemory.set(from, document.shareMemory !== false);
    state.peerAllowRemote.set(from, document.allowRemote !== false);
    log('debug', `收到 ${document.deviceName} 的索引：${document.entries.length} 条`);
    queuePeerSync(from, document.entries);
  }

  /* --------------------------- full-history sync --------------------------- */

  /** One queue key per (device, session) pair. */
  function syncKey(deviceId, sessionId) {
    return `${deviceId}\u0000${sessionId}`;
  }

  /**
   * Queue every conversation in a peer index that we do not already hold.
   *
   * This is what makes "两端出现彼此设备以后立即同步所有任务对话" true: the index
   * says what exists, and this pulls every body — not just the ones a human
   * happened to click. A cached copy whose (eventCount, updatedAt) still match
   * the index row is skipped, so a healthy corpus costs no traffic.
   */
  function queuePeerSync(deviceId, entries) {
    if (!settings.autoSyncHistory) return;
    let queued = 0;
    for (const entry of entries.slice(0, settings.maxSyncSessions)) {
      const sessionId = String(entry?.sessionId ?? '');
      if (sessionId === '') continue;
      const key = syncKey(deviceId, sessionId);
      if (state.syncPending.has(key)) continue;
      state.syncPending.add(key);
      state.syncQueue.push({
        key,
        deviceId,
        sessionId,
        eventCount: Number(entry.eventCount ?? 0),
        updatedAt: Number(entry.updatedAt ?? 0),
      });
      queued += 1;
    }
    if (queued > 0) {
      log('debug', `排队拉取 ${deviceId.slice(0, 12)} 的 ${queued} 条会话正文`);
      void runSyncQueue();
    }
  }

  /** Drain the sync queue one conversation at a time. */
  async function runSyncQueue() {
    if (state.syncRunning) return;
    state.syncRunning = true;
    try {
      while (state.syncQueue.length > 0) {
        if (!state.started || state.relay?.connected !== true) break;
        const job = state.syncQueue.shift();
        try {
          const cached = await store.getHistory(job.deviceId, job.sessionId);
          const fresh =
            cached !== undefined &&
            Number(cached.eventCount ?? 0) === job.eventCount &&
            Number(cached.updatedAt ?? 0) === job.updatedAt;
          if (fresh) {
            state.syncState.set(job.key, { at: Date.now(), ok: true, cached: true });
            continue;
          }
          const reply = await askPeer(job.deviceId, { need: KIND.history, sessionId: job.sessionId }, 30_000);
          if (reply === undefined || reply.error !== undefined) {
            state.syncState.set(job.key, { at: Date.now(), ok: false, error: reply?.error ?? 'no-answer' });
            continue;
          }
          await acceptIndexHistory(job.deviceId, reply);
          state.syncState.set(job.key, { at: Date.now(), ok: true });
        } catch (error) {
          state.syncState.set(job.key, {
            at: Date.now(),
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        } finally {
          state.syncPending.delete(job.key);
        }
        if (settings.syncDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, settings.syncDelayMs));
      }
    } finally {
      state.syncRunning = false;
      state.syncedAt = Date.now();
    }
  }

  /**
   * Pull everything missing from the indices already on disk.
   *
   * The roster event only fires on a change, so a restart (or a fresh panel
   * mount) needs this pass to re-queue the conversations a previous run had not
   * finished copying.
   */
  async function syncFromCachedIndices() {
    const identity = store.getIdentity();
    for (const peer of store.getPeers()) {
      if (peer.deviceId === identity.deviceId || peer.online !== true) continue;
      const document = await store.getRemoteIndex(peer.deviceId).catch(() => undefined);
      if (document !== undefined) {
        state.peerShareMemory.set(peer.deviceId, document.shareMemory !== false);
        state.peerAllowRemote.set(peer.deviceId, document.allowRemote !== false);
        queuePeerSync(peer.deviceId, document.entries ?? []);
      }
    }
  }

  /** Answer a peer's request for one conversation body. */
  async function serveHistory(from, payload, requestId) {
    const sessionId = String(payload?.sessionId ?? '');
    if (sessionId === '') return;
    if (!settings.shareMemory) {
      await state.relay?.reply(from, requestId, { kind: KIND.history, sessionId, error: 'memory-sharing-off' });
      return;
    }
    const exported = await sessions.exportTranscript(sessionId);
    if (exported === undefined) {
      await state.relay?.reply(from, requestId, { kind: KIND.history, sessionId, error: 'not-found' });
      return;
    }
    await state.relay?.reply(from, requestId, {
      kind: KIND.history,
      sessionId,
      deviceId: store.getIdentity().deviceId,
      title: exported.title,
      eventCount: exported.eventCount,
      truncated: exported.truncated,
      tasks: exported.tasks,
      transcript: exported.transcript,
      updatedAt: exported.updatedAt,
      fetchedAt: Date.now(),
    });
  }

  /**
   * Answer a peer's request for one session's RAW event log.
   *
   * This is the payload "继承" needs: a transcript is for reading, but a local
   * copy that can be resumed has to carry the events themselves.
   */
  async function serveExport(from, payload, requestId) {
    const sessionId = String(payload?.sessionId ?? '');
    if (sessionId === '') return;
    if (!settings.shareMemory) {
      await state.relay?.reply(from, requestId, { kind: KIND.export, sessionId, error: 'memory-sharing-off' });
      return;
    }
    const read = await sessions.readEvents(sessionId);
    if (read === undefined) {
      await state.relay?.reply(from, requestId, { kind: KIND.export, sessionId, error: 'not-found' });
      return;
    }
    const events = read.events.map((event) => {
      /** @type {Record<string, unknown>} */
      const row = { type: event.type, seq: event.seq, time: event.time, data: event.data };
      if (event.ignorable === true) row.ignorable = true;
      if (event.surfaceOp !== undefined) row.surfaceOp = event.surfaceOp;
      if (Array.isArray(event.sourceEventSeqs)) row.sourceEventSeqs = event.sourceEventSeqs;
      return row;
    });
    const bytes = Buffer.byteLength(JSON.stringify(events), 'utf8');
    if (bytes > MAX_EXPORT_BYTES) {
      await state.relay?.reply(from, requestId, {
        kind: KIND.export,
        sessionId,
        error: 'too-large',
        bytes,
        limit: MAX_EXPORT_BYTES,
      });
      return;
    }
    await state.relay?.reply(from, requestId, {
      kind: KIND.export,
      sessionId,
      deviceId: store.getIdentity().deviceId,
      title: read.title,
      eventCount: events.length,
      inheritedEventCount: read.inheritedEventCount,
      header: read.header,
      events,
      fetchedAt: Date.now(),
    });
  }

  /**
   * Turn one peer's raw failure into something a human can act on.
   *
   * A stock 4.0.4 receiver cannot admit any prompt (it calls the Host Remote
   * without the AbortSignal), so the fix has to be on BOTH machines. Saying so
   * beats echoing a JavaScript TypeError and leaving the operator guessing.
   */
  function explainPeerFailure(reason) {
    const text = String(reason ?? '');
    if (text === 'remote-control-off') return '对端关闭了「允许远程协助」，请在对端设置里打开后再试';
    if (text === 'memory-sharing-off') return '对端关闭了「记忆共享」，无法读取或继承它的对话正文';
    if (text.includes('throwIfAborted')) {
      return `${text}（对端插件低于 4.0.5：它调用 Host 时缺 AbortSignal。把本机这版 plugin/ 同步到对端并重启）`;
    }
    return text;
  }

  /**
   * A Host Remote method is `(request, signal)`: the transport always supplies
   * the AbortSignal, so the implementation dereferences it unconditionally
   * (`signal.throwIfAborted()`). A direct in-process call is NOT that transport,
   * so it has to supply one itself — without this, every prompt a peer sends
   * dies on `Cannot read properties of undefined (reading 'throwIfAborted')`
   * before a single message is admitted.
   */
  function promptSignal() {
    return new AbortController().signal;
  }

  /**
   * Run a prompt locally, on behalf of a peer.
   *
   * This is what "continue the conversation from the other machine" means here,
   * and it is deliberately the *only* way it happens: the device that owns a
   * session remains its single writer, so the append-only log never forks. The
   * peer sends text, this machine admits it through the same path the local UI
   * uses (`ctx.sessionController.prompt`), and the peer sees the result when it
   * next reads the history.
   */
  async function servePrompt(from, payload, requestId) {
    const sessionId = String(payload?.sessionId ?? '');
    const text = String(payload?.text ?? '').trim();
    const mode = payload?.mode === 'steer' ? 'steer' : 'queue';
    if (settings.allowRemote !== true) {
      await state.relay?.reply(from, requestId, { kind: KIND.prompt, sessionId, accepted: false, reason: 'remote-control-off' });
      return;
    }
    if (sessionId === '' || text === '') {
      await state.relay?.reply(from, requestId, { kind: KIND.prompt, sessionId, accepted: false, reason: 'bad-request' });
      return;
    }
    const controller = ctx.get?.('sessionController');
    if (controller === undefined || typeof controller.prompt !== 'function') {
      await state.relay?.reply(from, requestId, { kind: KIND.prompt, sessionId, accepted: false, reason: 'controller-unavailable' });
      return;
    }
    try {
      await controller.prompt(
        {
          requestId: `dc-${frameId('r')}`,
          sessionId,
          mode,
          content: [{ type: 'text', text }],
        },
        promptSignal(),
      );
      log('info', `已接受来自 ${from.slice(0, 12)} 的${mode === 'steer' ? '插话' : '消息'}，写入会话 ${sessionId}`);
      await state.relay?.reply(from, requestId, { kind: KIND.prompt, sessionId, accepted: true, mode });
      // The prompt changed this machine's index; broadcast it soon so the peer's
      // list view reflects the new activity without waiting a full interval.
      state.lastIndexAt = 0;
      setTimeout(() => void publishIndex(), 500).unref?.();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log('warn', `执行对端消息失败：${message}`);
      await state.relay?.reply(from, requestId, { kind: KIND.prompt, sessionId, accepted: false, reason: message });
    }
  }

  /**
   * Accept one model selection from the asking machine, or `undefined`.
   *
   * "模型强度由本机决定" means the machine a human is typing on owns the choice:
   * a peer's default must never quietly replace it. Anything malformed is
   * dropped here rather than handed to `selectModel`.
   */
  function normalizeModelSelection(value) {
    if (value === null || typeof value !== 'object') return undefined;
    const provider = typeof value.provider === 'string' ? value.provider.trim() : '';
    const model = typeof value.model === 'string' ? value.model.trim() : '';
    if (provider === '' || model === '') return undefined;
    const reasoningEffort = typeof value.reasoningEffort === 'string' && value.reasoningEffort.trim() !== ''
      ? value.reasoningEffort.trim()
      : undefined;
    return { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
  }

  /**
   * The latest user text inside an exported conversation, or `''`.
   *
   * "接力到本机" replays a task here, so it needs the task itself: the last
   * thing the human asked for. Reading it from the copied events keeps the
   * promise independent of any cached index row.
   */
  function lastUserText(events) {
    if (!Array.isArray(events)) return '';
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type !== 'user/message') continue;
      const content = event?.data?.content;
      if (!Array.isArray(content)) continue;
      const text = content
        .filter((part) => part?.type === 'text')
        .map((part) => String(part.text ?? ''))
        .join('')
        .trim();
      if (text !== '') return text;
    }
    return '';
  }

  /**
   * Run a command on this machine on behalf of a peer.
   *
   * Unlike the per-session prompt, this may start a NEW session: "发命令给另一台
   * 的 DSH，在另一台上做" is a request to work here, not to continue a specific
   * conversation. The asking machine names the workspace it wants the work to
   * land in (its idea of THIS machine's workspace list) and the model strength
   * it wants used; both are applied here before the prompt is admitted.
   */
  async function serveTask(from, payload, requestId) {
    const text = String(payload?.text ?? '').trim();
    if (settings.allowRemote !== true) {
      await state.relay?.reply(from, requestId, { kind: KIND.task, accepted: false, reason: 'remote-control-off' });
      return;
    }
    const controller = ctx.get?.('sessionController');
    const makeSession = controller?.create;
    const prompt = controller?.prompt;
    const selectModel = controller?.selectModel;
    if (text === '' || typeof prompt !== 'function') {
      await state.relay?.reply(from, requestId, { kind: KIND.task, accepted: false, reason: 'controller-unavailable' });
      return;
    }
    const workspaceId = typeof payload?.workspaceId === 'string' && payload.workspaceId !== ''
      ? payload.workspaceId
      : undefined;
    const cwd = typeof payload?.cwd === 'string' && payload.cwd.startsWith('/') ? payload.cwd : undefined;
    const requestedModel = normalizeModelSelection(payload?.model);
    try {
      let sessionId = String(payload?.sessionId ?? '');
      if (sessionId === '') {
        if (typeof makeSession !== 'function') {
          await state.relay?.reply(from, requestId, { kind: KIND.task, accepted: false, reason: 'create-unavailable' });
          return;
        }
        // `workspaceId` wins over `cwd`: only a workspace attaches the new
        // session to the peer's sidebar, which is what "在那台机子的工作区里干活"
        // means. No location at all is still the peer's default directory.
        const created = await makeSession.call(
          controller,
          workspaceId !== undefined ? { workspaceId } : cwd !== undefined ? { cwd } : {},
        );
        sessionId = String(created?.sessionId ?? '');
      }
      if (sessionId === '') {
        await state.relay?.reply(from, requestId, { kind: KIND.task, accepted: false, reason: 'create-failed' });
        return;
      }
      let appliedModel;
      if (requestedModel !== undefined) {
        if (typeof selectModel !== 'function') {
          throw new Error('这个部署没有 sessionController.selectModel，无法按对端指定的模型强度执行');
        }
        const applied = await selectModel.call(controller, { sessionId, ...requestedModel });
        appliedModel = normalizeModelSelection(applied?.selected) ?? requestedModel;
      }
      await prompt.call(
        controller,
        {
          requestId: `dc-${frameId('r')}`,
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text }],
        },
        promptSignal(),
      );
      log('info', `已接受来自 ${from.slice(0, 12)} 的任务，写入会话 ${sessionId}`);
      state.lastIndexAt = 0;
      setTimeout(() => void publishIndex(), 500).unref?.();
      await state.relay?.reply(from, requestId, {
        kind: KIND.task,
        sessionId,
        accepted: true,
        ...(workspaceId === undefined ? {} : { workspaceId }),
        ...(cwd === undefined ? {} : { cwd }),
        ...(appliedModel === undefined ? {} : { model: appliedModel }),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log('warn', `执行对端任务失败：${message}`);
      await state.relay?.reply(from, requestId, { kind: KIND.task, accepted: false, reason: message });
    }
  }

  /** Dispatch one decrypted envelope. */
  async function onFrame({ from, payload }) {
    const kind = payload?.kind;
    if (kind === KIND.index) {
      await acceptIndex(from, payload);
      return;
    }
    if (kind === KIND.history) {
      await acceptIndexHistory(from, payload);
      return;
    }
    // A request carries the envelope id in `payload.requestId`; answers are
    // correlated by the relay client, so a request is the only case that needs
    // an explicit reply here.
    const requestId = typeof payload?.requestId === 'string' ? payload.requestId : undefined;
    if (requestId === undefined) return;
    if (payload?.need === KIND.history) await serveHistory(from, payload, requestId);
    else if (payload?.need === KIND.export) await serveExport(from, payload, requestId);
    else if (payload?.need === KIND.task) await serveTask(from, payload, requestId);
    else if (payload?.need === KIND.prompt) await servePrompt(from, payload, requestId);
  }

  /** A peer pushed a conversation body; keep the copy for offline reading. */
  async function acceptIndexHistory(from, payload) {
    const sessionId = String(payload?.sessionId ?? '');
    if (sessionId === '') return;
    await store.putHistory(from, sessionId, {
      version: PROTOCOL_VERSION,
      deviceId: from,
      sessionId,
      title: payload.title ?? '',
      eventCount: Number(payload.eventCount ?? 0),
      truncated: payload.truncated === true,
      tasks: payload.tasks,
      transcript: Array.isArray(payload.transcript) ? payload.transcript : [],
      // The peer's own activity time, so the sync queue can tell "unchanged" from
      // "grew" without moving the body again.
      updatedAt: Number(payload.updatedAt ?? 0),
      fetchedAt: Number(payload.fetchedAt ?? Date.now()),
    });
    log('debug', `已缓存 ${from.slice(0, 12)} 的会话 ${sessionId}`);
  }

  /* ------------------------------- browser API ------------------------------- */

  /** Merge this machine's rows with every peer's cached rows. */
  async function allRows() {
    const identity = store.getIdentity();
    const rows = state.localIndex.map((entry) => ({ ...entry, ownerId: identity.deviceId, ownerName: identity.name, isRemote: false }));
    const peers = store.getPeers();
    for (const peer of peers) {
      if (peer.deviceId === identity.deviceId) continue;
      const document = await store.getRemoteIndex(peer.deviceId);
      if (document === undefined) continue;
      for (const entry of document.entries ?? []) {
        const sessionId = String(entry.sessionId ?? '');
        rows.push({
          ...entry,
          ownerId: peer.deviceId,
          ownerName: document.deviceName ?? peer.name ?? peer.deviceId.slice(0, 8),
          isRemote: true,
          // Whether the full body is already on this disk: the panel shows it,
          // and it is the honest answer to "已同步了吗".
          hasCopy: sessionId === '' ? false : await store.hasHistory(peer.deviceId, sessionId),
        });
      }
    }
    return rows.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  }

  /* ------------------------------ stations (v3) ------------------------------ */

  /** The panel's view of the station this machine is hosting or joined. */
  function stationView() {
    const live = state.station?.describe();
    const url = settings.stationUrl;
    const token = settings.stationToken;
    return {
      role: settings.stationRole,
      url,
      token,
      link: url !== '' && token !== '' ? stationLink(url, token) : '',
      running: live?.running === true,
      adopted: live?.adopted === true,
      public: live?.public === true,
      lanUrl: live?.lanUrl ?? '',
      startedAt: Number(live?.startedAt ?? 0),
      error: state.stationError !== '' ? state.stationError : (live?.error ?? ''),
    };
  }

  /** Re-derive the key and restart the relay link after a station change. */
  async function applyStationConfig() {
    await establishKey();
    state.relay?.restart({
      key: state.key,
      relayUrl: settings.relayUrl,
      token: settings.token,
      secret: state.keySecret,
      deviceName: settings.deviceName,
    });
  }

  /** Generate a station on this machine and join it. */
  async function createStation(preferPublic) {
    const cloudflared = await findCloudflared();
    if (cloudflared === undefined) {
      state.stationError = '没有找到 cloudflared：中继站只会在同一局域网内可加入';
    } else {
      state.stationError = '';
    }
    if (state.station === undefined) state.station = new RelayStation({ root, log });
    const result = await state.station.start({ preferPublic: preferPublic && cloudflared !== undefined });
    settings.stationUrl = result.baseUrl;
    settings.stationToken = result.token;
    settings.stationRole = 'host';
    // The host dials its own relay over loopback; `stationUrl` (the link) keeps
    // the shareable address for everyone else.
    settings.relayUrl = result.localUrl !== '' ? result.localUrl : result.baseUrl;
    settings.token = result.token;
    await store.setConfig({
      stationUrl: settings.stationUrl,
      stationToken: settings.stationToken,
      stationRole: 'host',
      relayUrl: settings.relayUrl,
      token: settings.token,
    });
    await applyStationConfig();
    log('info', `中继站已建立（${result.public ? '公网' : '局域网'}）：${result.baseUrl}`);
    return { ...result, link: stationLink(result.baseUrl, result.token) };
  }

  /** Join a station another machine generated. */
  async function joinStation(linkText) {
    const parsed = parseStationLink(linkText);
    await state.station?.stop().catch(() => undefined);
    state.station = undefined;
    state.stationError = '';
    settings.stationUrl = parsed.baseUrl;
    settings.stationToken = parsed.token;
    settings.stationRole = 'join';
    settings.relayUrl = parsed.baseUrl;
    settings.token = parsed.token;
    await store.setConfig({
      stationUrl: settings.stationUrl,
      stationToken: settings.stationToken,
      stationRole: 'join',
      relayUrl: settings.relayUrl,
      token: settings.token,
    });
    await applyStationConfig();
    log('info', `已加入中继站：${parsed.baseUrl}`);
    return { baseUrl: parsed.baseUrl, role: 'join' };
  }

  /** Stop hosting and forget the station. */
  async function stopStation() {
    await state.station?.stop().catch(() => undefined);
    state.station = undefined;
    state.stationError = '';
    settings.stationUrl = '';
    settings.stationToken = '';
    settings.stationRole = '';
    settings.relayUrl = '';
    settings.token = '';
    await store.setConfig({ stationUrl: '', stationToken: '', stationRole: '', relayUrl: '', token: '' });
    await applyStationConfig();
  }

  /* ---------------------- V5 same-account discovery ---------------------- */

  /**
   * What this device announces to the account's discovery topic.
   *
   * `station` is offered while this machine is actually hosting one. A public
   * station is preferred by every peer; a LAN-only station stays advertised so
   * same-network devices still connect when a public tunnel is unavailable.
   */
  function presencePayload() {
    const identity = store.getIdentity();
    const live = state.station?.describe?.();
    const station = live?.running === true && live?.baseUrl && live?.token
      ? {
          url: live.baseUrl,
          token: live.token,
          public: live.public === true,
          startedAt: Number(live.startedAt ?? 0),
        }
      : null;
    const now = Date.now();
    return {
      deviceId: identity.deviceId,
      name: settings.deviceName.trim() !== ''
        ? settings.deviceName
        : (identity.name !== '' ? identity.name : identity.deviceId.slice(0, 12)),
      model: state.selfModel || identity.model || '',
      platform: state.selfPlatform || identity.platform || '',
      addedAt: identity.createdAt,
      canHost: state.selfCanHost === true && now >= Number(state.autoHostCooldownUntil ?? 0),
      station,
      allowRemote: settings.allowRemote !== false,
    };
  }

  /** Start the account discovery loop once the account key exists. */
  function startDiscovery() {
    if (settings.autoAccount !== true || state.key === undefined) return;
    if (state.discovery !== undefined) return;
    const endpoint = settings.discoveryUrl.trim() !== '' ? settings.discoveryUrl.trim() : DEFAULT_DISCOVERY_URL;
    if (endpoint === 'off' || endpoint === 'none') return;
    state.discoveryStartedAt = Date.now();
    state.discovery = new AccountDiscovery({
      endpoint,
      channel: channelFor(state.keySecret),
      key: state.key,
      deviceId: store.getIdentity().deviceId,
      version: PLUGIN_VERSION,
      getPresence: presencePayload,
      onPresence: (presence) => {
        state.presences.set(presence.deviceId, presence);
        void reconcileAutoRelay().catch((error) => log('warn', `自动互联选主失败：${error instanceof Error ? error.message : String(error)}`));
      },
      log,
    });
    state.discovery.start();
    log('info', `同账号自动互联已启动：${endpoint}`);
    setTimeout(() => {
      void reconcileAutoRelay().catch((error) => log('warn', `自动互联重新选主失败：${error instanceof Error ? error.message : String(error)}`));
      state.discovery?.refresh();
    }, AUTO_HOST_GRACE_MS).unref?.();
  }

  /** Stop discovery (when the user switches back to a manual station or signs out). */
  function stopDiscovery() {
    state.discovery?.stop();
    state.discovery = undefined;
    state.presences.clear();
    state.discoveryStartedAt = 0;
  }

  /** Point the relay client at one endpoint, restarting only when it actually changed. */
  async function ensureAutoRelay(url, token, role) {
    const nextUrl = String(url ?? '');
    const nextToken = String(token ?? '');
    const nextRole = role === 'host' || role === 'join' ? role : '';
    const key = `${nextUrl}\u0000${nextToken}`;
    if (key === state.autoRelayKey) return;
    state.autoRelayKey = key;
    settings.relayUrl = nextUrl;
    settings.token = nextToken;
    settings.stationRole = nextRole;
    state.relay?.restart({
      key: state.key,
      relayUrl: nextUrl,
      token: nextToken,
      secret: state.keySecret,
      deviceName: settings.deviceName,
    });
    state.lastIndexAt = 0;
    log('info', nextUrl === '' ? '自动互联：正在等待可用的中继站' : `自动互联：${nextRole === 'host' ? '本机托管' : '已连接'} ${nextUrl}`);
    if (nextUrl !== '') {
      setTimeout(() => {
        if (state.relay?.connected === true) void publishIndex({ force: true }).catch(() => undefined);
      }, 1500).unref?.();
    }
  }

  /**
   * Elect one relay station for the account.
   *
   * Public stations beat LAN-only stations so remote devices can join; among
   * equally reachable stations the one alive longest wins. While the room has
   * no public station, the lowest device id that can host (cloudflared present)
   * starts one or upgrades its LAN station in place.
   */
  async function reconcileAutoRelay() {
    if (settings.autoAccount !== true || state.key === undefined) return;
    const now = Date.now();
    const self = presencePayload();
    const selfId = self.deviceId;
    const peers = state.discovery?.getPresences(now) ?? [];
    // Same account + same wire protocol is enough; the plugin build version does
    // not split the room.
    const all = [self, ...peers.filter((presence) => presence.deviceId !== selfId && (presence.proto === undefined || presence.proto === PROTOCOL_VERSION))];
    const candidates = rankStationCandidates(all);
    if (candidates.length > 0) {
      const chosen = candidates[0];
      if (chosen.deviceId === selfId) {
        const live = state.station?.describe?.();
        if (live?.running === true) {
          await ensureAutoRelay(live.localUrl !== '' ? live.localUrl : live.baseUrl, live.token, 'host');
        }
      } else {
        await ensureAutoRelay(chosen.station.url, chosen.station.token, 'join');
      }
    } else {
      // No station yet. Clear a dead endpoint so the panel honestly says "waiting".
      await ensureAutoRelay('', '', '');
    }
    // If the room still has no public station, the designated host starts a
    // station, or upgrades the LAN station it already runs.
    const hasPublic = candidates.some((candidate) => candidate.station?.public === true);
    const canHost = all
      .filter((presence) => presence.canHost === true)
      .sort((left, right) => String(left.deviceId).localeCompare(String(right.deviceId)));
    const designated = canHost[0];
    if (
      !hasPublic
      && designated !== undefined
      && designated.deviceId === selfId
      && state.selfCanHost === true
      && now - state.discoveryStartedAt >= AUTO_HOST_GRACE_MS
      && state.autoHostStarting !== true
      && now >= Number(state.autoHostCooldownUntil ?? 0)
      && now - Number(state.lastAutoHostAttemptAt ?? 0) > AUTO_PUBLIC_RETRY_MS
    ) {
      state.lastAutoHostAttemptAt = now;
      if (state.station?.describe?.().running === true) void upgradeAutoStation();
      else void startAutoStation();
    }
  }

  /** Start this machine's public station as the account's elected relay. */
  async function startAutoStation() {
    if (state.autoHostStarting === true) return;
    state.autoHostStarting = true;
    try {
      const result = await createStation(true);
      if (result.public !== true) {
        // Keep the LAN relay alive: devices on the same network can still meet,
        // and a later retry upgrades it in place once the tunnel works.
        state.stationError = '自动互联：公网隧道暂不可用，已保持局域网中继，稍后自动重试';
        log('warn', state.stationError);
        state.autoHostCooldownUntil = Date.now() + AUTO_PUBLIC_RETRY_MS;
      } else {
        state.stationError = '';
        log('info', `自动互联：本机已托管公网中继站 ${result.baseUrl}`);
      }
      state.discovery?.refresh();
      await reconcileAutoRelay().catch(() => undefined);
    } catch (error) {
      state.autoHostCooldownUntil = Date.now() + AUTO_PUBLIC_RETRY_MS;
      state.stationError = `自动互联：建立中继站失败 ${error instanceof Error ? error.message : String(error)}`;
      log('warn', state.stationError);
      await state.station?.stop().catch(() => undefined);
      state.station = undefined;
      state.discovery?.refresh();
    } finally {
      state.autoHostStarting = false;
    }
  }

  /** Give the running LAN station a public tunnel without restarting its relay. */
  async function upgradeAutoStation() {
    if (state.autoHostStarting === true) return;
    const station = state.station;
    if (station === undefined) {
      await startAutoStation();
      return;
    }
    state.autoHostStarting = true;
    try {
      const ok = await station.retryTunnel().catch(() => false);
      if (ok) {
        state.stationError = '';
        const view = station.describe();
        settings.stationUrl = view.baseUrl;
        await store.setConfig({ stationUrl: view.baseUrl }).catch(() => undefined);
        log('info', `自动互联：局域网中继已升级为公网中继站 ${view.baseUrl}`);
        state.discovery?.refresh();
      } else {
        state.stationError = '自动互联：公网隧道暂不可用，已保持局域网中继，稍后自动重试';
        state.autoHostCooldownUntil = Date.now() + AUTO_PUBLIC_RETRY_MS;
      }
      await reconcileAutoRelay().catch(() => undefined);
    } catch (error) {
      state.autoHostCooldownUntil = Date.now() + AUTO_PUBLIC_RETRY_MS;
      state.stationError = `自动互联：公网隧道重试失败 ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      state.autoHostStarting = false;
    }
  }

  /* ------------------------------ self-update ------------------------------ */

  /* compareVersion lives at module scope so the update logic is testable. */

  /**
   * Ask GitHub (and jsDelivr) for the newest version.
   *
   * Three transports, because the network this runs on is the whole problem:
   *   1. `node:https` direct — ignores proxy env, which is what breaks fetch;
   *   2. jsDelivr's package API — a different host entirely;
   *   3. curl — honours the proxy if the machine genuinely needs one.
   * A failed check never throws and never pushes the next attempt six hours out.
   */
  async function checkUpdate(force) {
    const persisted = store.getConfig();
    const now = Date.now();
    if (!force && state.updateInfo !== undefined && now < state.nextUpdateCheckAt) return state.updateInfo;
    const info = {
      current: PLUGIN_VERSION,
      latest: '',
      outdated: false,
      url: '',
      command: '',
      checkedAt: now,
      error: '',
      transport: '',
    };
    const attempts = [
      // Every source is consulted, and the HIGHEST version wins. Stopping at the
      // first success would let a stale CDN edge hide a release that another
      // source already knows about.
      ['jsdelivr', async () => {
        const body = await httpsGetJson(`https://data.jsdelivr.com/v1/packages/gh/${UPDATE_REPO}`, { timeoutMs: 12_000 });
        return (body?.versions ?? []).map((entry) => ({ name: entry?.version }));
      }],
      ['github', async () => httpsGetJson(`https://api.github.com/repos/${UPDATE_REPO}/tags?per_page=50`, { headers: { accept: 'application/vnd.github+json' }, timeoutMs: 12_000 })],
      ['raw', async () => {
        const body = await httpsGetJson(`https://raw.githubusercontent.com/${UPDATE_REPO}/main/plugin/package.json`, { timeoutMs: 12_000 });
        return body?.version === undefined ? [] : [{ name: body.version }];
      }],
      ['curl', async () => JSON.parse((await curlGet(`https://api.github.com/repos/${UPDATE_REPO}/tags?per_page=50`, { timeoutMs: 15_000 })).toString('utf8'))],
      ['fetch', async () => {
        const response = await fetch(`https://api.github.com/repos/${UPDATE_REPO}/tags?per_page=50`, {
          headers: { accept: 'application/vnd.github+json', 'user-agent': `dsh-deep-connect/${PLUGIN_VERSION}` },
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
      }],
    ];
    const errors = [];
    const transports = [];
    let latest = '';
    // Sequential on purpose: this runs at most every ten minutes and the first
    // source usually answers, so serial keeps the log readable.
    for (const [transport, attempt] of attempts) {
      try {
        const body = await attempt();
        const list = Array.isArray(body) ? body : Array.isArray(body?.versions) ? body.versions.map((entry) => ({ name: entry?.version })) : [];
        const candidate = pickLatestVersion(list);
        if (candidate === '') throw new Error('响应里没有可识别的版本号');
        transports.push(transport);
        if (latest === '' || compareVersion(candidate, latest) > 0) latest = candidate;
      } catch (error) {
        errors.push(`${transport}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    info.latest = latest;
    info.transport = transports.join('+');
    info.url = latest === '' ? '' : `https://github.com/${UPDATE_REPO}/releases/tag/v${latest}`;
    info.outdated = latest !== '' && compareVersion(latest, PLUGIN_VERSION) > 0;
    info.command = latest === ''
      ? ''
      : `curl -fsSL https://cdn.jsdelivr.net/gh/${UPDATE_REPO}@v${latest}/install.sh | bash`;
    if (latest === '') {
      info.error = errors.join(' · ').slice(0, 400);
      // Retry in ten minutes, not six hours: a flaky proxy must not hide updates.
      state.nextUpdateCheckAt = Date.now() + 10 * 60_000;
      state.updateInfo = info;
      state.updateCheckedAt = Date.now();
      log('warn', `检查更新失败（10 分钟后重试）：${info.error}`);
      return info;
    }
    state.updateInfo = info;
    state.updateCheckedAt = Date.now();
    state.nextUpdateCheckAt = Date.now() + UPDATE_INTERVAL_MS;
    await store.setConfig({ lastUpdateCheckAt: state.updateCheckedAt, latestVersion: info.latest }).catch(() => undefined);
    log('info', `检查更新完成（${info.transport}）：最新 v${info.latest}，当前 v${PLUGIN_VERSION}`);
    return info;
  }

  /**
   * Download and install the latest release in place.
   *
   * This is the "check and update" button: no copy-paste, no terminal. Files are
   * replaced under the running plugin; Node keeps the already-imported modules,
   * so the NEW code takes effect after Harness restarts, which the panel states.
   */
  async function applyUpdate() {
    const info = await checkUpdate(true);
    if (info.error !== '') throw badRequest(`检查更新失败：${info.error}`);
    if (info.latest === '' || compareVersion(info.latest, PLUGIN_VERSION) <= 0) {
      return { updated: false, version: PLUGIN_VERSION, latest: info.latest, restartRequired: false };
    }
    const work = join(root, 'update');
    await rm(work, { recursive: true, force: true });
    await mkdir(work, { recursive: true });
    const archive = join(work, 'repo.tgz');
    const routes = [
      `https://codeload.github.com/${UPDATE_REPO}/tar.gz/refs/tags/v${info.latest}`,
      `https://ghproxy.net/https://github.com/${UPDATE_REPO}/archive/refs/tags/v${info.latest}.tar.gz`,
      `https://gh-proxy.com/https://github.com/${UPDATE_REPO}/archive/refs/tags/v${info.latest}.tar.gz`,
    ];
    const downloadErrors = [];
    for (const route of routes) {
      try {
        const bytes = await httpsDownload(route, archive, { timeoutMs: 180_000 });
        if (bytes > 1024) break;
        throw new Error(`包只有 ${bytes} 字节`);
      } catch (error) {
        downloadErrors.push(`${route.split('/')[2]}: ${error instanceof Error ? error.message : String(error)}`);
        await rm(archive, { force: true }).catch(() => undefined);
      }
    }
    if (!(await stat(archive).then(() => true).catch(() => false))) {
      // Last resort: curl with the host's proxy configuration.
      try {
        const bytes = await curlGet(routes[0], { timeoutMs: 180_000, maxBytes: 64 * 1024 * 1024 });
        await writeFile(archive, bytes);
      } catch (error) {
        throw badRequest(`下载 v${info.latest} 失败：${downloadErrors.join(' · ')} · curl: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    await new Promise((resolve, reject) => {
      const child = spawn('tar', ['-xzf', archive, '-C', work], { stdio: 'ignore' });
      child.on('error', reject);
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`tar 退出码 ${code}`))));
    });
    const entries = await readdir(work, { withFileTypes: true });
    const extracted = entries.find((entry) => entry.isDirectory() && entry.name.startsWith('dsh-deep-connect-'));
    if (extracted === undefined) throw badRequest('更新包内容不完整（没有找到 dsh-deep-connect-*）');
    const source = join(work, extracted.name);
    const pluginDir = dirname(fileURLToPath(import.meta.url));
    const repoRoot = dirname(pluginDir);
    await cp(join(source, 'plugin'), pluginDir, { recursive: true, force: true });
    await cp(join(source, 'relay'), join(repoRoot, 'relay'), { recursive: true, force: true }).catch(() => undefined);
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
    log('info', `已更新到 v${info.latest}，重启 Harness 后生效`);
    return { updated: true, version: info.latest, restartRequired: true };
  }

  /* ------------------------------ phone gateway ------------------------------ */

  /** Ensure a stable token for the phone page (persisted, so the QR survives). */
  async function mobileToken() {
    if (settings.mobileToken === '') {
      const { randomBytes } = await import('node:crypto');
      settings.mobileToken = randomBytes(24).toString('base64url');
      await store.setConfig({ mobileToken: settings.mobileToken }).catch(() => undefined);
    }
    return settings.mobileToken;
  }

  /** Start the phone page, with a public tunnel when cloudflared exists. */
  async function enableMobile() {
    if (state.mobile?.gateway !== undefined) return mobileView();
    const token = await mobileToken();
    const gateway = new MobileGateway({
      token,
      log,
      onList: async () => {
        const view = await buildListView();
        return {
          self: { deviceId: view.self.deviceId, name: view.self.name },
          devices: [
            { deviceId: view.self.deviceId, name: view.self.name, online: true, isSelf: true, sessionCount: view.stats.local, shareMemory: view.self.shareMemory },
            ...view.peers.map((peer) => ({ deviceId: peer.deviceId, name: peer.name, online: peer.online, isSelf: false, sessionCount: peer.sessionCount, shareMemory: peer.shareMemory })),
          ],
          sessions: view.sessions.slice(0, 40).map((row) => ({
            sessionId: row.sessionId,
            ownerId: row.ownerId,
            ownerName: row.ownerName,
            title: row.title,
            eventCount: row.eventCount,
            live: row.live === true,
            tasks: row.tasks,
          })),
        };
      },
      onCommand: async (body) => {
        try {
          const action = String(body?.action ?? '');
          if (action === 'task') {
            const deviceId = String(body.deviceId ?? '');
            const text = String(body.text ?? '').trim();
            if (!deviceId || !text) return { ok: false, error: 'deviceId and text are required' };
            const reply = await command({ action: 'task-run', deviceId, text });
            return { ok: true, sessionId: reply.sessionId };
          }
          if (action === 'prompt') {
            const deviceId = String(body.deviceId ?? '');
            const sessionId = String(body.sessionId ?? '');
            const text = String(body.text ?? '').trim();
            const reply = await command({ action: 'prompt', deviceId, sessionId, text, mode: 'queue' });
            return { ok: true, deliveredTo: reply.deliveredTo };
          }
          return { ok: false, error: 'unknown action' };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    });
    await gateway.start();
    let tunnel;
    if (settings.mobileTunnel) {
      try {
        tunnel = await openTunnel(gateway.origin, { log });
      } catch {
        tunnel = undefined;
      }
    }
    if (tunnel !== undefined) gateway.expose(tunnel.publicUrl);
    state.mobile = { gateway, tunnel, error: '' };
    settings.mobileEnabled = true;
    await store.setConfig({ mobileEnabled: true, mobileToken: token }).catch(() => undefined);
    return mobileView();
  }

  /** Stop the phone page. */
  async function disableMobile() {
    const current = state.mobile;
    state.mobile = undefined;
    settings.mobileEnabled = false;
    await store.setConfig({ mobileEnabled: false }).catch(() => undefined);
    try {
      current?.tunnel?.close?.();
    } catch {
      /* gone */
    }
    await current?.gateway?.stop().catch(() => undefined);
    return mobileView();
  }

  /** The panel's view of phone access. */
  function mobileView() {
    const gateway = state.mobile?.gateway;
    const lan = lanAddress();
    const url = gateway === undefined || gateway.port === 0
      ? ''
      : gateway.link(lan === undefined ? '' : `http://${lan}:${gateway.port}`);
    return {
      enabled: settings.mobileEnabled === true && gateway !== undefined,
      url,
      public: gateway?.publicUrl !== undefined && gateway.publicUrl !== '',
      lan: lan === undefined ? '' : `http://${lan}:${gateway?.port ?? 0}`,
      error: state.mobile?.error ?? '',
    };
  }

  /** The panel's read model. */
  async function buildListView() {
    const identity = store.getIdentity();
    const relay = state.relay?.describe() ?? { connected: false, state: 'idle', relayUrl: '', channelShort: '', httpMode: false };
    const rows = await allRows();
    const roster = store.getPeers().filter((peer) => peer.deviceId !== identity.deviceId);
    const peers = await Promise.all(roster.map(async (peer) => {
      // The peer's Workspaces and model strength come from its own index; a
      // device that never published one simply offers no picker.
      const document = await store.getRemoteIndex(peer.deviceId).catch(() => undefined);
      const workspaces = Array.isArray(document?.workspaces) ? document.workspaces : [];
      return {
        deviceId: peer.deviceId,
        name: peer.name ?? peer.deviceId.slice(0, 8),
        online: peer.online === true,
        lastSeen: Number(peer.lastSeen ?? 0),
        fingerprint: '',
        sessionCount: rows.filter((row) => row.ownerId === peer.deviceId).length,
        shareMemory: state.peerShareMemory.get(peer.deviceId) !== false,
        allowRemote: state.peerAllowRemote.get(peer.deviceId) !== false,
        deviceModel: typeof document?.deviceModel === 'string' && document.deviceModel !== '' ? document.deviceModel : '',
        platform: typeof document?.platform === 'string' ? document.platform : '',
        addedAt: Number(peer.addedAt ?? 0),
        workspaces,
        defaultWorkspacePath: typeof document?.defaultWorkspacePath === 'string' ? document.defaultWorkspacePath : '',
        // `model` stays the model-strength selection (the command picker reads it);
        // `deviceModel` is the hardware label shown in the device list.
        model: normalizeModelSelection(document?.model),
      };
    }));
    const memory = store.memoryUsage();
    const discovery = state.discovery?.describe() ?? {
      enabled: settings.autoAccount === true,
      endpoint: settings.discoveryUrl !== '' ? settings.discoveryUrl : DEFAULT_DISCOVERY_URL,
      topic: '',
      connected: false,
      error: '',
      peers: 0,
      startedAt: 0,
      lastPublishAt: 0,
      lastMessageAt: 0,
    };
    return {
      self: {
        deviceId: identity.deviceId,
        name: identity.name !== '' ? identity.name : `未命名设备 ${identity.deviceId.slice(4, 10)}`,
        deviceModel: state.selfModel || identity.model || '',
        platform: state.selfPlatform || identity.platform || '',
        addedAt: Number(identity.createdAt ?? 0),
        fingerprint: state.key === undefined ? '' : fingerprint(state.key),
        channelShort: relay.channelShort,
        relayUrl: relay.relayUrl,
        connected: relay.connected,
        state: relay.state,
        lastError: relay.lastError ?? '',
        keySource: state.keySource,
        signedIn: state.key !== undefined,
        accountName: state.accountName,
        outbox: relay.outbox ?? 0,
        httpMode: relay.httpMode === true,
        shareMemory: settings.shareMemory === true,
        allowRemote: settings.allowRemote !== false,
        autoAccount: settings.autoAccount === true,
        discoveryUrl: settings.discoveryUrl,
        memoryLimitBytes: memory.limitBytes,
        memoryUsedBytes: memory.bytes,
        canHost: state.selfCanHost === true,
        workspaces: localWorkspaces(),
        defaultWorkspacePath: localDefaultDirectory(),
      },
      peers,
      sessions: rows,
      version: PLUGIN_VERSION,
      minVersion: MIN_VERSION,
      protocol: PROTOCOL_VERSION,
      edition: 'Pro',
      codename: 'Insik',
      station: stationView(),
      discovery,
      mobile: mobileView(),
      update: state.updateInfo ?? {
        current: PLUGIN_VERSION,
        latest: '',
        outdated: false,
        url: '',
        command: '',
        checkedAt: Number(store.getConfig().lastUpdateCheckAt ?? 0),
        error: '',
      },
      stats: {
        local: rows.filter((row) => row.isRemote !== true).length,
        remote: rows.filter((row) => row.isRemote === true).length,
        peers: peers.length,
        onlinePeers: peers.filter((peer) => peer.online).length,
        // Auto-sync progress, so the panel can state it instead of implying it.
        remoteWithCopy: rows.filter((row) => row.isRemote === true && row.hasCopy === true).length,
        syncQueued: state.syncQueue.length,
        syncRunning: state.syncRunning === true,
        syncedAt: state.syncedAt,
        memoryUsedBytes: memory.bytes,
        memoryLimitBytes: memory.limitBytes,
        memorySessions: memory.sessions,
      },
      sessionsAvailable: sessions.available,
      degraded: sessions.degraded,
      lastIndexAt: state.lastIndexAt,
      lastIndexError: state.lastIndexError,
    };
  }

  /**
   * One browser action.
   * @param {object} body - the decoded request body.
   */
  /**
   * The models this machine can route right now, for the "模型强度由本机决定"
   * picker. Cached briefly so opening the panel does not re-resolve every
   * provider on each poll.
   */
  async function buildModelCatalog() {
    const now = Date.now();
    if (state.modelCatalog !== undefined && now - state.modelCatalog.at < 60_000) return state.modelCatalog.value;
    const controller = ctx.get?.('sessionController');
    let value;
    if (typeof controller?.modelCatalog === 'function') {
      try {
        value = await controller.modelCatalog();
      } catch (error) {
        value = {
          default: localModelSelection() ?? null,
          routableProviders: [],
          groups: [],
          failures: [{ id: 'catalog', name: '目录', message: error instanceof Error ? error.message : String(error) }],
        };
      }
    } else {
      value = { default: localModelSelection() ?? null, routableProviders: [], groups: [], failures: [] };
    }
    state.modelCatalog = { at: now, value };
    return value;
  }

  async function command(body) {
    const action = String(body?.action ?? '');
    // A build older than the floor may only read the list (so the panel can
    // render the sealed screen) and update itself.
    if (compareVersion(PLUGIN_VERSION, MIN_VERSION) < 0 && !['list', 'update-check', 'update-install'].includes(action)) {
      throw badRequest(`此版本（v${PLUGIN_VERSION}）已封停，请升级到 v${MIN_VERSION} 或更高版本`);
    }
    if (action === 'list') return buildListView();

    if (action === 'model-catalog') return buildModelCatalog();

    if (action === 'configure') {
      const patch = {};
      for (const key of ['relayUrl', 'token', 'deviceName', 'discoveryUrl']) {
        if (typeof body[key] === 'string') patch[key] = body[key];
      }
      for (const key of ['autoConnect', 'autoIndex', 'shareMemory', 'allowRemote']) {
        if (typeof body[key] === 'boolean') patch[key] = body[key];
      }
      const beforeSecret = state.keySource === 'account' && state.key !== undefined ? state.keySecret : '';
      const merged = await store.setConfig(patch);
      // `merged` is the PERSISTED config; a Loader-provided relayUrl (the normal
      // deployment) is not persisted, so copying it wholesale would erase the
      // live connection. Only take a value that is actually set.
      for (const key of ['relayUrl', 'token', 'stationUrl', 'stationToken', 'stationRole', 'deviceName']) {
        // An explicit patch (even '') wins; otherwise only a non-empty persisted
        // value is adopted, so a Loader-provided relayUrl survives.
        if (typeof patch[key] === 'string') settings[key] = patch[key];
        else if (typeof merged[key] === 'string' && merged[key] !== '') settings[key] = merged[key];
      }
      settings.autoConnect = merged.autoConnect;
      settings.autoIndex = merged.autoIndex;
      settings.indexIntervalMs = merged.indexIntervalMs;
      settings.historyLimitEvents = merged.historyLimitEvents;
      settings.shareMemory = merged.shareMemory;
      // v5.5: the DSH account is always the login; only a pinned Loader relay
      // replaces automatic relay election.
      settings.autoAccount = pinnedRelay ? false : true;
      if (patch.discoveryUrl !== undefined || merged.discoveryUrl !== '') settings.discoveryUrl = merged.discoveryUrl;
      settings.allowRemote = merged.allowRemote;
      if (patch.deviceName !== undefined) {
        settings.deviceName = patch.deviceName;
      }
      // Follow the DSH account: a sign-in / sign-out / account switch moves the
      // room before the socket is restarted.
      const established = await establishKey();
      await applyAccountChange(beforeSecret, established);
      if (established.ok) {
        if (settings.autoAccount) {
          if (patch.discoveryUrl !== undefined) {
            stopDiscovery();
            startDiscovery();
          } else {
            state.discovery?.refresh();
            void reconcileAutoRelay().catch(() => undefined);
          }
        }
        state.relay?.restart({
          relayUrl: settings.relayUrl,
          token: settings.token,
          secret: state.keySecret,
          key: state.key,
          deviceName: settings.deviceName,
        });
      }
      // A memory-sharing or remote-assistance change must reach peers promptly:
      // they gate their inherit/body/prompt requests on the flags carried by the index.
      state.lastIndexAt = 0;
      void publishIndex({ force: true }).catch(() => undefined);
      state.discovery?.refresh();
      if (!established.ok && established.reason === 'signed-out') {
        log('warn', '尚未登录 DeepSeek 账号：在 DSH 登录后会自动加入 DeepConnect');
      }
      return buildListView();
    }

    if (action === 'reconnect') {
      const before = state.keySource === 'account' && state.key !== undefined ? state.keySecret : '';
      const established = await establishKey();
      await applyAccountChange(before, established);
      if (!established.ok && established.reason === 'signed-out') {
        return { ok: true, warning: 'signed-out' };
      }
      if (settings.autoAccount) {
        state.autoRelayKey = '';
        stopDiscovery();
        state.relay?.restart({
          relayUrl: '',
          token: '',
          secret: state.keySecret,
          key: state.key,
          deviceName: settings.deviceName,
        });
        startDiscovery();
      } else {
        state.relay?.restart({ key: state.key, relayUrl: settings.relayUrl, token: settings.token, secret: state.keySecret, deviceName: settings.deviceName });
      }
      return { ok: true };
    }

    if (action === 'history') {
      const deviceId = String(body.deviceId ?? '');
      const sessionId = String(body.sessionId ?? '');
      if (deviceId === '' || sessionId === '') throw badRequest('deviceId and sessionId are required');
      const local = store.getIdentity().deviceId;
      if (deviceId === local) {
        const exported = await sessions.exportTranscript(sessionId);
        if (exported === undefined) throw notFound(`session ${sessionId} is not readable on this machine`);
        return {
          sessionId,
          deviceId,
          title: exported.title,
          transcript: exported.transcript,
          eventCount: exported.eventCount,
          tasks: exported.tasks,
          fetchedAt: Date.now(),
          fromCache: false,
        };
      }
      const peer = store.getPeers().find((entry) => entry.deviceId === deviceId);
      const online = peer !== undefined && peer.online === true && state.relay?.connected === true;
      let cached = await store.getHistory(deviceId, sessionId);
      if (online) {
        // Cache first: the background sync already pulled every body, so opening
        // one must not depend on a live round trip. A copy is only re-fetched
        // when its (eventCount, updatedAt) no longer match the peer's index row.
        const document = await store.getRemoteIndex(deviceId);
        const row = (document?.entries ?? []).find((entry) => String(entry.sessionId) === sessionId);
        const upToDate =
          cached !== undefined &&
          row !== undefined &&
          Number(cached.eventCount ?? 0) === Number(row.eventCount ?? 0) &&
          Number(cached.updatedAt ?? 0) === Number(row.updatedAt ?? 0);
        // A live reader asks for a fresh copy every couple of seconds; the index
        // may lag a full interval, so the cache comparison is skipped then.
        if (body.fresh === true || !upToDate) {
          const reply = await askPeer(deviceId, { need: KIND.history, sessionId });
          if (reply !== undefined && reply.error === undefined) {
            await acceptIndexHistory(deviceId, reply);
            cached = await store.getHistory(deviceId, sessionId);
          }
        }
      }
      if (cached === undefined) {
        throw notFound(online ? '对端没有应答，请稍后重试' : '对端设备离线，且本地没有这份对话的副本');
      }
      return {
        sessionId,
        deviceId,
        title: cached.title ?? '',
        transcript: Array.isArray(cached.transcript) ? cached.transcript : [],
        eventCount: Number(cached.eventCount ?? 0),
        tasks: cached.tasks,
        fetchedAt: Number(cached.fetchedAt ?? 0),
        fromCache: true,
      };
    }

    if (action === 'prompt') {
      const deviceId = String(body.deviceId ?? '');
      const sessionId = String(body.sessionId ?? '');
      const text = String(body.text ?? '').trim();
      const mode = body.mode === 'steer' ? 'steer' : 'queue';
      if (deviceId === '' || sessionId === '' || text === '') throw badRequest('deviceId, sessionId and text are required');
      const local = store.getIdentity().deviceId;
      if (deviceId === local) throw badRequest('请在本机 DSH 界面里直接继续这条对话；Deep Connect 只替代远端输入');
      const peer = store.getPeers().find((entry) => entry.deviceId === deviceId);
      if (peer === undefined || peer.online !== true || state.relay?.connected !== true) {
        throw notFound('对端设备当前不在线，无法继续这条对话');
      }
      if (state.peerAllowRemote.get(deviceId) === false) throw badRequest('对端已关闭远程协助，无法向它发送消息');
      const reply = await askPeer(deviceId, { need: KIND.prompt, sessionId, text, mode });
      if (reply === undefined) throw notFound('对端没有在超时时间内确认，请稍后重试');
      if (reply.accepted !== true) throw badRequest(`对端拒绝执行：${explainPeerFailure(reply.reason ?? 'unknown')}`);
      // The peer states which delivery it actually admitted: a steer that landed
      // mid-turn must never be reported as an ordinary queued message.
      return { accepted: true, deliveredTo: deviceId, mode: reply.mode === 'steer' ? 'steer' : 'queue' };
    }

    if (action === 'inherit') {
      const deviceId = String(body.deviceId ?? '');
      const sessionId = String(body.sessionId ?? '');
      if (deviceId === '' || sessionId === '') throw badRequest('deviceId and sessionId are required');
      const local = store.getIdentity().deviceId;
      if (deviceId === local) throw badRequest('这条会话已经在本机，不需要继承');
      const peer = store.getPeers().find((entry) => entry.deviceId === deviceId);
      if (peer === undefined || peer.online !== true || state.relay?.connected !== true) {
        throw notFound('对端设备当前不在线，无法继承这条会话；等它上线后再试');
      }
      const persistence = ctx.get?.('sessionPersistence');
      if (persistence === undefined) {
        throw badRequest('这个部署没有挂载可写的会话存储（sessionPersistence），无法在本机落地继承的会话');
      }
      const reply = await askPeer(deviceId, { need: KIND.export, sessionId }, 90_000);
      if (reply === undefined) throw notFound('对端没有在超时时间内返回会话事件，请稍后重试');
      if (reply.error === 'too-large') {
        throw badRequest(`这条会话的原始事件有 ${Number(reply.bytes ?? 0)} 字节，超过单次传输上限 ${MAX_EXPORT_BYTES} 字节`);
      }
      if (reply.error !== undefined) throw notFound(`对端无法导出这条会话：${String(reply.error)}`);
      const workspaceId = typeof body.workspaceId === 'string' && body.workspaceId.trim() !== '' ? body.workspaceId.trim() : '';
      const created = await createInheritedSession({ persistence, ctx, payload: reply, workspaceId, log });
      // The new session is local, so the panel's merged view must be rebuilt for
      // it to show up without waiting for the next index tick.
      state.lastIndexAt = 0;
      setTimeout(() => void publishIndex({ force: true }), 300).unref?.();
      // "接力到本机" is not a copy: the task must actually RUN here. Copying the
      // history leaves an idle transcript; admitting one prompt into the new
      // local session is what makes this machine do the work with its own model
      // and tools.
      const task = lastUserText(reply.events);
      let ran = false;
      let runError = '';
      if (body.run !== false) {
        const controller = ctx.get?.('sessionController');
        if (typeof controller?.prompt === 'function') {
          const directive = task === ''
            ? '接力到本机：这条会话现在由本机接着执行。请把上面的任务在本机完整跑一遍并给出最终结果。'
            : `接力到本机：这条任务现在由本机执行，请在本机把它完整跑一遍并给出最终结果（不要只复述前面的对话，也不要假设对端还会继续做）。\n\n原任务：\n${task}`;
          try {
            await controller.prompt(
              {
                requestId: `dc-${frameId('r')}`,
                sessionId: created.sessionId,
                mode: 'queue',
                content: [{ type: 'text', text: directive }],
              },
              promptSignal(),
            );
            ran = true;
            state.lastIndexAt = 0;
          } catch (error) {
            runError = error instanceof Error ? error.message : String(error);
            log('warn', `接力到本机已落地会话 ${created.sessionId}，但启动本机执行失败：${runError}`);
          }
        } else {
          runError = '这个部署没有 sessionController，无法在本机启动执行';
        }
      }
      return {
        sessionId: created.sessionId,
        sourceSessionId: sessionId,
        sourceDeviceId: deviceId,
        title: typeof reply.title === 'string' ? reply.title : '',
        eventCount: created.eventCount,
        cwd: created.cwd,
        workspaceId: created.workspaceId ?? workspaceId,
        ran,
        task,
        runError,
      };
    }

    if (action === 'task-run') {
      const deviceId = String(body.deviceId ?? '');
      const text = String(body.text ?? '').trim();
      if (deviceId === '' || text === '') throw badRequest('deviceId and text are required');
      if (deviceId === store.getIdentity().deviceId) throw badRequest('这台就是本机，请直接在 DSH 里执行');
      const peer = store.getPeers().find((entry) => entry.deviceId === deviceId);
      if (peer === undefined || peer.online !== true || state.relay?.connected !== true) {
        throw notFound('对端设备当前不在线，无法下发任务');
      }
      if (state.peerAllowRemote.get(deviceId) === false) throw badRequest('对端已关闭远程协助，无法向它下发命令');
      // The asking machine picks the target's workspace and the model strength;
      // both are forwarded verbatim so the peer cannot quietly substitute its
      // own defaults.
      const workspaceId = typeof body.workspaceId === 'string' && body.workspaceId !== '' ? body.workspaceId : undefined;
      const cwd = typeof body.cwd === 'string' && body.cwd.startsWith('/') ? body.cwd : undefined;
      const model = normalizeModelSelection(body.model);
      const reply = await askPeer(deviceId, {
        need: KIND.task,
        text,
        ...(workspaceId === undefined ? {} : { workspaceId }),
        ...(cwd === undefined ? {} : { cwd }),
        ...(model === undefined ? {} : { model }),
      }, 60_000);
      if (reply === undefined) throw notFound('对端没有在超时时间内确认，请稍后重试');
      if (reply.accepted !== true) throw badRequest(`对端拒绝执行：${explainPeerFailure(reply.reason ?? 'unknown')}`);
      return {
        accepted: true,
        sessionId: String(reply.sessionId ?? ''),
        deviceId,
        workspaceId: typeof reply.workspaceId === 'string' ? reply.workspaceId : '',
        model: normalizeModelSelection(reply.model) ?? model,
      };
    }

    if (action === 'station-create') {
      const station = await createStation(body.public !== false);
      return { station, view: await buildListView() };
    }

    if (action === 'station-join') {
      const station = await joinStation(String(body.link ?? ''));
      return { station, view: await buildListView() };
    }

    if (action === 'station-stop') {
      await stopStation();
      return buildListView();
    }

    if (action === 'mobile-enable') {
      const mobile = await enableMobile();
      return { mobile, view: await buildListView() };
    }

    if (action === 'mobile-disable') {
      const mobile = await disableMobile();
      return { mobile, view: await buildListView() };
    }

    if (action === 'update-check') {
      return checkUpdate(body.force === true);
    }

    if (action === 'update-install') {
      return applyUpdate();
    }

    if (action === 'forget-peer') {
      const deviceId = String(body.deviceId ?? '');
      if (deviceId === '') throw badRequest('deviceId is required');
      await store.dropPeerHistory(deviceId);
      return buildListView();
    }

    throw badRequest(`unknown action "${action}"`);
  }

  /** Build the error shapes the browser half already knows how to render. */
  function badRequest(message) {
    const error = new Error(message);
    error.code = 'bad-request';
    return error;
  }
  function notFound(message) {
    const error = new Error(message);
    error.code = 'not-found';
    return error;
  }

  /* -------------------------------- lifecycle -------------------------------- */

  ctx.inject(['connection'], (connectionCtx) => {
    connectionCtx.effect(
      () =>
        connectionCtx.connection.fetch.register({
          path: API_PATH,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: async (request) => {
            let body;
            try {
              body = await request.json();
            } catch {
              return Response.json({ ok: false, error: { code: 'bad-request', message: 'body is not JSON' } }, { status: 400 });
            }
            try {
              return Response.json({ ok: true, value: await command(body) });
            } catch (error) {
              const code = error?.code ?? 'internal';
              const status = code === 'bad-request' ? 400 : code === 'not-found' ? 404 : 500;
              const message = error instanceof Error ? error.message : String(error);
              log('warn', `处理浏览器请求失败：${message}`);
              return Response.json({ ok: false, error: { code, message } }, { status });
            }
          },
        }),
      'deep-connect: browser API route',
    );
  });

  /* Index on every committed append, throttled. This is the only hook that sees
   * a conversation change the moment it happens; `publishIndex` decides whether
   * enough time has passed to be worth a broadcast. */
  ctx.inject(['sessions'], (sessionCtx) => {
    sessionCtx.effect(
      () =>
        sessionCtx.on('session/event', () => {
          if (!state.started || !settings.autoIndex) return;
          // A listener must never throw into the session append path, and must
          // never do its work inline.
          void publishIndex().catch((error) => log('warn', `索引更新失败：${error instanceof Error ? error.message : String(error)}`));
        }),
      'deep-connect: session append trigger',
    );
  });

  ctx.effect(() => {
    void (async () => {
      await store.load().catch((e) => { throw new Error("store.load: " + e.message); });
      const persisted = store.getConfig();
      // V5.5: the signed-in DeepSeek account is always the login. A Loader-row
      // relayUrl pins only the transport endpoint (tests / VPS operators) and
      // turns automatic relay election off.
      settings.autoAccount = pinnedRelay ? false : true;
      settings.discoveryUrl = settings.discoveryUrl || persisted.discoveryUrl || '';
      settings.allowRemote = config?.allowRemote !== undefined ? config.allowRemote !== false : persisted.allowRemote !== false;
      settings.shareMemory = persisted.shareMemory;
      // Device model is detected once and persisted on the identity so the
      // device list can show a real machine name before this device is seen.
      try {
        const detected = await detectDeviceModel();
        state.selfModel = detected.model;
        state.selfPlatform = detected.platform;
        await store.setIdentityProfile(detected).catch(() => undefined);
      } catch {
        state.selfModel = store.getIdentity().model;
        state.selfPlatform = store.getIdentity().platform;
      }
      state.selfCanHost = (await findCloudflared()) !== undefined;

      if (settings.autoAccount) {
        // Auto mode ignores persisted manual station endpoints: the election
        // selects a relay from the account's discovery announcements instead.
        settings.stationUrl = settings.stationUrl || persisted.stationUrl;
        settings.stationToken = settings.stationToken || persisted.stationToken;
        settings.stationRole = settings.stationRole || persisted.stationRole;
        settings.relayUrl = '';
        settings.token = '';
        // If a previous process crashed and left a public station behind, keep
        // it instead of asking Cloudflare for another quick tunnel on every
        // reload. A LAN-only remnant is stopped so the election can retry.
        const adopted = await adoptStation({ root, log }).catch(() => undefined);
        if (adopted !== undefined) {
          if (adopted.baseUrl !== '') {
            state.station = adopted;
            state.stationAdopted = true;
            settings.stationRole = 'host';
            settings.stationUrl = adopted.baseUrl;
            settings.stationToken = adopted.token;
            log('info', `自动互联：接续了上次的${adopted.public === true ? '公开' : '局域网'}中继站 ${adopted.baseUrl}`);
          } else {
            await adopted.stop().catch(() => undefined);
          }
        }
      } else {
        // A pinned relay (tests / self-hosted VPS) is the only transport; the
        // account still decides the room, so no invite token or station link
        // ever stands in for the login.
        settings.relayUrl = String(config?.relayUrl ?? settings.relayUrl ?? persisted.relayUrl ?? '');
        settings.token = String(config?.token ?? settings.token ?? persisted.token ?? '');
      }
      settings.deviceName = settings.deviceName || persisted.deviceName || '';
      settings.autoConnect = persisted.autoConnect;
      settings.autoIndex = persisted.autoIndex;
      settings.indexIntervalMs = persisted.indexIntervalMs;
      settings.historyLimitEvents = persisted.historyLimitEvents;
      const established = await establishKey();
      if (!established.ok && established.reason === 'signed-out') {
        log('warn', '尚未登录 DeepSeek 账号：Deep Connect 已就绪，在 DSH 登录后会自动加入，无需密钥');
      }
      const relay = new RelayClient({
        store,
        key: state.key,
        heartbeatMs: settings.heartbeatMs,
        secret: state.keySecret,
        token: settings.token,
        relayUrl: settings.relayUrl,
        deviceName: settings.deviceName,
        deviceId: store.getIdentity().deviceId,
        log,
        onFrame,
        onRoster: async (devices) => {
          const identity = store.getIdentity();
          await store.setPeers(
            devices
              .filter((device) => device.id !== identity.deviceId)
              .map((device) => ({
                deviceId: String(device.id),
                name: typeof device.name === 'string' && device.name !== '' ? device.name : String(device.id).slice(0, 8),
                online: device.online === true,
                lastSeen: Number(device.lastSeen ?? Date.now()),
              })),
          );
          // A peer that just came online may already have a cached index from
          // before it went away; pull whatever is missing without waiting for
          // its next broadcast.
          for (const device of devices) {
            if (device.id === identity.deviceId || device.online !== true) continue;
            const document = await store.getRemoteIndex(String(device.id)).catch(() => undefined);
            if (document !== undefined) {
              state.peerShareMemory.set(String(device.id), document.shareMemory !== false);
              state.peerAllowRemote.set(String(device.id), document.allowRemote !== false);
              queuePeerSync(String(device.id), document.entries ?? []);
            }
          }
        },
        onState: () => {
          /* The panel polls `list`, so connection state needs no separate push. */
        },
      });
      state.relay = relay;
      state.started = true;
      // Follow DSH sign-in / sign-out / account switch for the rest of the run.
      startAccountWatch();
      if (established.ok) {
        // A device that just joined has no idea who else is here; say hello with
        // the current index so the newcomer sees this machine immediately.
        relay.start();
      } else {
        relay.stop();
      }
      if (settings.autoAccount && established.ok) startDiscovery();
      if (settings.autoIndex && sessions.available) {
        await publishIndex({ force: true });
      }
      // Give the roster a moment to arrive, then drain whatever the previous
      // run left unfinished.
      setTimeout(() => {
        void syncFromCachedIndices().catch((error) =>
          log('warn', `补同步失败：${error instanceof Error ? error.message : String(error)}`),
        );
      }, 1_500).unref?.();
      ctx.interval(() => {
        void publishIndex();
      }, settings.indexIntervalMs);
      // V5: prune stale discovery entries and re-run the relay election.
      ctx.interval(() => {
        if (settings.autoAccount) {
          void reconcileAutoRelay().catch((error) => log('warn', `自动互联巡检失败：${error instanceof Error ? error.message : String(error)}`));
        }
      }, AUTO_RECONCILE_MS);
      // v3: ask GitHub once in the background. A failure is silent here; the
      // panel still shows the checked timestamp and "无法检查更新" when asked.
      setTimeout(() => {
        void checkUpdate(false).catch(() => undefined);
      }, 5_000).unref?.();
      ctx.interval(() => {
        void checkUpdate(false).catch(() => undefined);
      }, 30 * 60_000);
      // Stability loop: keep the hosted relay alive in place, and pull a joined
      // machine out of the exponential backoff if the link has been down a while.
      ctx.interval(() => {
        void (async () => {
          if (settings.stationRole === 'host' && state.station !== undefined) {
            const ok = await state.station.ensureRelay().catch(() => false);
            if (!ok) state.stationError = '中继站无响应，正在同一端口重试…';
            else if (typeof state.stationError === 'string' && state.stationError.includes('重试')) state.stationError = '';
          }
          if (settings.stationRole === 'join' && state.relay !== undefined) {
            if (state.relay.connected === true) {
              joinDownSince = 0;
            } else if (joinDownSince === 0) {
              joinDownSince = Date.now();
            } else if (Date.now() - joinDownSince > 90_000) {
              log('info', '已断开超过 90 秒，强制重连一次中继站');
              state.relay.nudge();
              joinDownSince = Date.now();
            }
          }
        })();
      }, 20_000);
      if (settings.mobileEnabled) {
        setTimeout(() => {
          void enableMobile().catch((error) => log('warn', `手机管理页启动失败：${error instanceof Error ? error.message : String(error)}`));
        }, 4_000).unref?.();
      }
    })().catch((error) => log('warn', `Deep Connect 启动失败：${error instanceof Error ? error.message : String(error)}`));
    return () => {
      state.started = false;
      state.accountWatching = false;
      try {
        state.accountWatchAbort?.abort();
      } catch {
        /* already aborted */
      }
      state.accountWatchAbort = undefined;
      if (accountReconcileTimer !== undefined) {
        clearTimeout(accountReconcileTimer);
        accountReconcileTimer = undefined;
      }
      stopDiscovery();
      state.relay?.stop();
      state.relay = undefined;
      void state.station?.stop().catch(() => undefined);
      state.station = undefined;
      try {
        state.mobile?.tunnel?.close?.();
      } catch {
        /* gone */
      }
      void state.mobile?.gateway?.stop().catch(() => undefined);
      state.mobile = undefined;
    };
  }, 'deep-connect: relay lifecycle');

  /* Exposed for the offline test harness: it drives a real plugin instance with
   * a stub context and asserts on these, which is the only way to test this
   * half without booting the whole Harness. */
  return { command, publishIndex, store, sessions, state, buildListView, queuePeerSync, runSyncQueue, serveExport, compareVersion, checkUpdate, applyUpdate, enableMobile, disableMobile };
}
