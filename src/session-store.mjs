// 单通道 FIFO 任务队列、24h 消息去重表与出站引用指纹注册表（所有持久化数据在落盘前均完成脱敏）。

import { clonePlain, newFrameReqId, scrubSecrets } from './sanitize.mjs';

export const DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;
export const QUOTE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const QUOTE_MAX_ENTRIES = 160;

export class TaskQueue {
  #controllers = new Map();

  constructor({
    channelId,
    concurrency = 1,
    now = () => Date.now(),
    onPersist = null,
    idFactory = null,
  } = {}) {
    this.channelId = channelId;
    this.concurrency = Math.max(1, Number(concurrency) || 1);
    this.now = now;
    this.onPersist = onPersist;
    this.idFactory = idFactory ?? (() => newFrameReqId('task'));
    this.tasks = [];
  }

  get pendingCount() {
    return this.tasks.filter((t) => t.status === 'pending').length;
  }

  get activeCount() {
    return this.tasks.filter((t) => t.status === 'running').length;
  }

  enqueue({
    text,
    chatTarget,
    chatKind = 'single',
    senderId = '',
    senderName = '',
    msgId = '',
    callbackReqId = '',
    streamId = '',
    quoted = null,
    stateless = false,
  }) {
    const ahead = this.tasks.length;
    const nowTs = this.now();
    const taskId = this.idFactory();
    const task = {
      id: taskId,
      channelId: this.channelId,
      text: String(text ?? ''),
      chatTarget: String(chatTarget ?? ''),
      chatKind: chatKind === 'group' ? 'group' : 'single',
      senderId: String(senderId ?? ''),
      senderName: String(senderName ?? ''),
      msgId: String(msgId ?? ''),
      callbackReqId: String(callbackReqId ?? ''),
      streamId: String(streamId || `st_${taskId}`),
      streamOpen: Boolean(callbackReqId),
      quoted: quoted ? clonePlain(quoted) : null,
      stateless: Boolean(stateless),
      status: 'pending',
      createdAt: nowTs,
      startedAt: 0,
      heartbeatAt: nowTs,
    };
    this.tasks.push(task);
    this.#save();
    return { task, ahead };
  }

  takeRunnable() {
    const available = Math.max(0, this.concurrency - this.activeCount);
    if (available <= 0) return [];
    // 同一 chatTarget 若已有 running 任务，保持 pending 串行执行，避免同一会话在队列层并发抢占
    const busyChats = new Set(
      this.tasks.filter((t) => t.status === 'running').map((t) => t.chatTarget),
    );
    const chosen = [];
    for (const t of this.tasks) {
      if (chosen.length >= available) break;
      if (t.status !== 'pending') continue;
      if (busyChats.has(t.chatTarget)) continue;
      busyChats.add(t.chatTarget);
      chosen.push(t);
    }
    return chosen;
  }

  markRunning(taskId) {
    const t = this.find(taskId);
    if (!t) return null;
    const ts = this.now();
    t.status = 'running';
    t.startedAt = ts;
    t.heartbeatAt = ts;
    this.#save();
    return t;
  }

  touch(taskId) {
    const t = this.find(taskId);
    if (!t) return;
    t.heartbeatAt = this.now();
  }

  find(taskId) {
    return this.tasks.find((t) => t.id === taskId) || null;
  }

  registerController(taskId, controller) {
    if (!taskId || !controller) return;
    this.#controllers.set(taskId, controller);
  }

  complete(taskId) {
    this.#controllers.delete(taskId);
    const idx = this.tasks.findIndex((t) => t.id === taskId);
    if (idx < 0) return null;
    const [removed] = this.tasks.splice(idx, 1);
    this.#save();
    return removed;
  }

  cancelChatTasks(chatTarget, { senderId = '', isOwner = false } = {}) {
    const target = String(chatTarget ?? '').trim();
    const uid = String(senderId ?? '').trim();
    if (!target) return { running: [], pending: [], deniedOtherSender: false };

    const running = [];
    const pending = [];
    const kept = [];
    let deniedOtherSender = false;

    for (const t of this.tasks) {
      if (t.chatTarget !== target) {
        kept.push(t);
        continue;
      }
      const canCancel = t.chatKind !== 'group' || isOwner || !uid || !t.senderId || t.senderId === uid;
      if (!canCancel) {
        deniedOtherSender = true;
        kept.push(t);
        continue;
      }
      const ctrl = this.#controllers.get(t.id);
      this.#controllers.delete(t.id);
      if (ctrl) {
        try { ctrl.abort(); } catch { /* ignore */ }
      }
      if (t.status === 'running') running.push(t);
      else pending.push(t);
    }

    if (running.length > 0 || pending.length > 0) {
      this.tasks = kept;
      this.#save();
    }
    return { running, pending, deniedOtherSender };
  }

  cancelTasksBySenders(senderIds) {
    const dropSet = new Set(
      [...(senderIds || [])].map((u) => String(u ?? '').trim()).filter(Boolean),
    );
    if (dropSet.size === 0) return { running: [], pending: [] };

    const running = [];
    const pending = [];
    const kept = [];

    for (const t of this.tasks) {
      const targetSingleUid = typeof t.chatTarget === 'string' && t.chatTarget.startsWith('single:')
        ? t.chatTarget.slice(7)
        : '';
      const matched = (t.senderId && dropSet.has(t.senderId))
        || (targetSingleUid && dropSet.has(targetSingleUid));
      if (!matched) {
        kept.push(t);
        continue;
      }
      const ctrl = this.#controllers.get(t.id);
      this.#controllers.delete(t.id);
      if (ctrl) {
        try { ctrl.abort('user_revoked'); } catch { /* ignore */ }
      }
      if (t.status === 'running') running.push(t);
      else pending.push(t);
    }

    if (running.length > 0 || pending.length > 0) {
      this.tasks = kept;
      this.#save();
    }
    return { running, pending };
  }

  abortInFlight(reason = 'plugin_stop') {
    let abortedCount = 0;
    for (const ctrl of this.#controllers.values()) {
      abortedCount += 1;
      try { ctrl.abort(reason); } catch { /* ignore */ }
    }
    this.#controllers.clear();
    return abortedCount;
  }

  clearAll() {
    const dropped = [...this.tasks];
    for (const ctrl of this.#controllers.values()) {
      try { ctrl.abort(); } catch { /* ignore */ }
    }
    this.#controllers.clear();
    this.tasks = [];
    this.#save();
    return dropped;
  }

  expiredTasks(timeoutMs) {
    const limit = Math.max(5000, Number(timeoutMs) || 900_000);
    const nowTs = this.now();
    return this.tasks.filter((t) => {
      if (t.status !== 'running') return false;
      const anchor = Number(t.heartbeatAt || t.startedAt || t.createdAt || 0);
      return anchor > 0 && (nowTs - anchor) > limit;
    });
  }

  restore(rawTasks = []) {
    const pendingToResume = [];
    const interruptedChats = [];
    if (Array.isArray(rawTasks)) {
      for (const row of rawTasks) {
        if (!row || typeof row !== 'object' || !row.id) continue;
        if (row.status === 'running') {
          if (row.chatTarget) interruptedChats.push(String(row.chatTarget));
          continue;
        }
        pendingToResume.push({
          ...row,
          status: 'pending',
          streamOpen: false, // 重启后原回调 req_id 已不可再走流式气泡，自动降级为主动推送
        });
      }
    }
    this.tasks = pendingToResume;
    this.#save();
    return { resumed: pendingToResume.length, interruptedChats: [...new Set(interruptedChats)] };
  }

  #save() {
    if (typeof this.onPersist === 'function') {
      try { Promise.resolve(this.onPersist(clonePlain(this.tasks))).catch(() => {}); } catch { /* ignore */ }
    }
  }
}

export class MessageDeduplicator {
  constructor({ ttlMs = DEDUPE_TTL_MS, maxEntries = 500, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.seen = new Map();
  }

  acceptOnce(msgId) {
    const key = String(msgId ?? '').trim();
    if (!key) return true;
    this.prune();
    if (this.seen.has(key)) return false;
    this.seen.set(key, this.now());
    if (this.seen.size > this.maxEntries) {
      const dropCount = this.seen.size - this.maxEntries;
      let i = 0;
      for (const k of this.seen.keys()) {
        if (i++ >= dropCount) break;
        this.seen.delete(k);
      }
    }
    return true;
  }

  prune() {
    const nowTs = this.now();
    for (const [k, ts] of this.seen.entries()) {
      if (nowTs - ts > this.ttlMs) this.seen.delete(k);
    }
  }

  exportRows() {
    this.prune();
    return [...this.seen.entries()];
  }

  restoreRows(rows = []) {
    if (!Array.isArray(rows)) return;
    const nowTs = this.now();
    for (const pair of rows) {
      if (Array.isArray(pair) && typeof pair[0] === 'string' && Number.isFinite(pair[1])) {
        if (nowTs - pair[1] <= this.ttlMs) this.seen.set(pair[0], pair[1]);
      }
    }
  }
}

function normalizeQuoteLine(str) {
  return String(str ?? '')
    .replace(/[`*_>#~-]/g, ' ')
    .replace(/(?:\.{2,}|…)+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export class QuoteRegistry {
  constructor({
    now = () => Date.now(),
    getSecrets = () => [],
    onPersist = null,
  } = {}) {
    this.now = now;
    this.getSecrets = getSecrets;
    this.onPersist = onPersist;
    this.records = [];
  }

  recordOutbound({ text, chatTarget, taskTag = '' }) {
    const cleanText = scrubSecrets(String(text ?? '').trim(), this.getSecrets());
    if (!cleanText) return;
    const norm = normalizeQuoteLine(cleanText);
    if (!norm) return;
    const nowTs = this.now();
    this.records.push({
      chatTarget: String(chatTarget ?? ''),
      taskTag: scrubSecrets(String(taskTag ?? '').trim(), this.getSecrets()).slice(0, 80),
      snippet: cleanText.slice(0, 400),
      fingerprint: norm.slice(0, 180),
      at: nowTs,
    });
    this.#prune(nowTs);
    this.#save();
  }

  matchInboundQuote(body, chatTarget) {
    const quoteObj = body?.quote || body?.quoted_msg || body?.msg_quote || null;
    if (!quoteObj || typeof quoteObj !== 'object') return null;

    const rawQuoted = String(
      quoteObj?.text?.content
      ?? quoteObj?.markdown?.content
      ?? quoteObj?.content
      ?? '',
    ).trim();
    if (!rawQuoted) return null;

    const needle = normalizeQuoteLine(rawQuoted).slice(0, 120);
    let matchedTag = '';
    if (needle) {
      const needleSlice = needle.slice(0, 48);
      for (let i = this.records.length - 1; i >= 0; i--) {
        const rec = this.records[i];
        if (rec.chatTarget && chatTarget && rec.chatTarget !== chatTarget) continue;
        const fp = String(rec.fingerprint || '');
        if (!fp) continue;
        const isExact = fp === needle;
        const isLongFuzzy = !isExact
          && fp.length >= 14
          && needleSlice.length >= 14
          && (fp.includes(needleSlice) || needle.includes(fp.slice(0, 48)));
        if (isExact || isLongFuzzy) {
          matchedTag = rec.taskTag || '';
          break;
        }
      }
    }

    return {
      text: rawQuoted.slice(0, 800),
      taskTag: matchedTag,
    };
  }

  restore(rows = []) {
    if (!Array.isArray(rows)) return;
    const nowTs = this.now();
    const secrets = this.getSecrets();
    this.records = rows
      .filter((r) => r && typeof r === 'object' && typeof r.fingerprint === 'string')
      .filter((r) => !r.at || (nowTs - Number(r.at)) <= QUOTE_TTL_MS)
      .slice(-QUOTE_MAX_ENTRIES)
      .map((r) => ({
        chatTarget: String(r.chatTarget || ''),
        taskTag: scrubSecrets(String(r.taskTag || ''), secrets).slice(0, 80),
        snippet: scrubSecrets(String(r.snippet || ''), secrets).slice(0, 400),
        fingerprint: normalizeQuoteLine(scrubSecrets(String(r.fingerprint || ''), secrets)).slice(0, 180),
        at: Number(r.at || nowTs),
      }));
  }

  exportRows() {
    return clonePlain(this.records);
  }

  #prune(nowTs) {
    this.records = this.records
      .filter((r) => (nowTs - r.at) <= QUOTE_TTL_MS)
      .slice(-QUOTE_MAX_ENTRIES);
  }

  #save() {
    if (typeof this.onPersist === 'function') {
      try { Promise.resolve(this.onPersist(this.records)).catch(() => {}); } catch { /* ignore */ }
    }
  }
}
