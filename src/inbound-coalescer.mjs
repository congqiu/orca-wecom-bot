/**
 * 企业微信入站突发消息保序合并与在途下载取消状态机。
 *
 * 职责边界：
 *   1. 解决企微客户端「转发图片/文件 + 给朋友留言」拆成两条独立回调时的乱序与割裂问题；
 *   2. 按 `(chatTarget, senderId)` 粒度管理合并定时器与在途下载票据（含 `AbortController`），
 *      避免群聊中成员 B 慢传大附件冻结成员 A 已就绪的文本批次；
 *   3. 消除大附件下载期间 `/stop`、`/new`、清空队列、切换 Bot/模式与移出白名单的取消盲区；
 *   4. 在网关重连或插件热重载（`disconnectChannel` / `stop`）时同步将已回执的缓冲批次降级排入持久化队列，杜绝静默丢消息。
 */

import { chatKindOf, mergeCoalescedInboundItems } from './worker-helpers.mjs';

export const INBOUND_TEXT_COALESCE_MS = 650;
export const INBOUND_MEDIA_COALESCE_MS = 1200;
export const INBOUND_PAIR_SETTLE_MS = 160;

const DEFAULT_TIMERS = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
};

export class InboundCoalescer {
  #timers;
  #getDelays;
  #onFlush;
  #onCloseStream;
  #onError;
  /** @type {Map<string, { senderId: string, items: Array<object>, timer: any }>} */
  #buffers = new Map();
  /** @type {Map<string, object>} */
  #inFlight = new Map();
  #seq = 0;

  constructor({
    timers = DEFAULT_TIMERS,
    getDelays = () => ({
      textMs: INBOUND_TEXT_COALESCE_MS,
      mediaMs: INBOUND_MEDIA_COALESCE_MS,
      pairSettleMs: INBOUND_PAIR_SETTLE_MS,
    }),
    onFlush = async () => {},
    onCloseStream = async () => {},
    onError = () => {},
  } = {}) {
    this.#timers = timers || DEFAULT_TIMERS;
    this.#getDelays = getDelays;
    this.#onFlush = onFlush;
    this.#onCloseStream = onCloseStream;
    this.#onError = onError;
  }

  /** 当前处于合并缓冲窗口中的会话批次数（用于面板待处理计数） */
  get pendingCount() {
    return this.#buffers.size;
  }

  hasBuffered(chatTarget) {
    return this.#buffers.has(String(chatTarget ?? '').trim());
  }

  inFlightCount(chatTarget, senderId = '') {
    const target = String(chatTarget ?? '').trim();
    if (!target) return 0;
    const uid = String(senderId ?? '').trim();
    let count = 0;
    for (const ticket of this.#inFlight.values()) {
      if (ticket.cancelled || ticket.chatTarget !== target) continue;
      if (uid && ticket.senderId && ticket.senderId !== uid) continue;
      count += 1;
    }
    return count;
  }

  hasBufferedOrInFlight(chatTarget) {
    const target = String(chatTarget ?? '').trim();
    if (!target) return false;
    return this.#buffers.has(target) || this.inFlightCount(target) > 0;
  }

  /** 返回所有存在缓冲批次或活跃在途下载的 `chatTarget` 集合 */
  activeTargets() {
    const out = new Set(this.#buffers.keys());
    for (const ticket of this.#inFlight.values()) {
      if (!ticket.cancelled && ticket.chatTarget) {
        out.add(ticket.chatTarget);
      }
    }
    return out;
  }

  /**
   * 登记一条刚进入入站锁 / 媒体下载流程的请求票据。
   * - 同发言人在途：暂停该发言人的合并定时器，等待同批次后续附件落盘；
   * - 群聊不同发言人到达：立即异步冲刷前一位成员已缓冲的消息，防止前序成员被慢速大文件阻塞。
   */
  beginInFlight({
    chatTarget,
    senderId = '',
    callbackReqId = '',
    preStreamPromise = null,
  } = {}) {
    const target = String(chatTarget ?? '').trim();
    const uid = String(senderId ?? '').trim();
    const reqId = String(callbackReqId ?? '').trim();
    const abortCtrl = new AbortController();
    const ticket = {
      id: `inf_${++this.#seq}`,
      chatTarget: target,
      senderId: uid,
      callbackReqId: reqId,
      abortCtrl,
      signal: abortCtrl.signal,
      preStreamId: '',
      preStreamPromise: null,
      cancelled: false,
      cancelHint: '',
      streamClosed: false,
    };

    if (preStreamPromise) {
      ticket.preStreamPromise = Promise.resolve(preStreamPromise).then(
        (sid) => {
          const cleanSid = String(sid ?? '').trim();
          ticket.preStreamId = cleanSid;
          if (ticket.cancelled && cleanSid && ticket.callbackReqId && !ticket.streamClosed) {
            ticket.streamClosed = true;
            Promise.resolve(
              this.#onCloseStream(ticket.callbackReqId, ticket.cancelHint || '⏹️ 已取消排队任务。', cleanSid),
            ).catch(() => {});
          }
          return cleanSid;
        },
        () => '',
      );
    }

    this.#inFlight.set(ticket.id, ticket);

    const waitingBatch = target ? this.#buffers.get(target) : null;
    if (waitingBatch) {
      const sameSender = !uid || !waitingBatch.senderId || waitingBatch.senderId === uid;
      if (sameSender) {
        if (waitingBatch.timer) {
          this.#timers.clearTimeout(waitingBatch.timer);
          waitingBatch.timer = null;
        }
      } else {
        this.flushTarget(target).catch((err) => this.#onError(err, target));
      }
    }

    return ticket;
  }

  /** 结束在途票据并在同发言人无剩余在途下载时恢复合并冲刷定时器 */
  endInFlight(ticket) {
    if (!ticket?.id) return;
    this.#inFlight.delete(ticket.id);
    if (ticket.chatTarget) {
      this.#scheduleFlush(ticket.chatTarget);
    }
  }

  /** 将已解析完成的入站消息推入会话合并缓冲区 */
  async push(chatTarget, item, { maxBatchSize = 8 } = {}) {
    const target = String(chatTarget ?? '').trim();
    if (!target || !item) return;
    const senderId = String(item.senderId ?? '').trim();

    const existing = this.#buffers.get(target);
    if (
      existing
      && (
        (senderId && existing.senderId && existing.senderId !== senderId)
        || existing.items.length >= maxBatchSize
      )
    ) {
      await this.flushTarget(target);
    }

    let batch = this.#buffers.get(target);
    if (!batch) {
      batch = { senderId, items: [], timer: null };
      this.#buffers.set(target, batch);
    }
    batch.items.push({
      ...item,
      senderId,
      receiptSent: Boolean(item.receiptSent),
    });

    this.#scheduleFlush(target);
  }

  #scheduleFlush(chatTarget) {
    const target = String(chatTarget ?? '').trim();
    const batch = target ? this.#buffers.get(target) : null;
    if (!batch) return;
    if (batch.timer) {
      this.#timers.clearTimeout(batch.timer);
      batch.timer = null;
    }
    if (this.inFlightCount(target, batch.senderId) > 0) {
      return;
    }

    const delays = this.#getDelays() || {};
    const textMs = Number.isFinite(delays.textMs) ? delays.textMs : INBOUND_TEXT_COALESCE_MS;
    const mediaMs = Number.isFinite(delays.mediaMs) ? delays.mediaMs : INBOUND_MEDIA_COALESCE_MS;
    const pairSettleMs = Number.isFinite(delays.pairSettleMs) ? delays.pairSettleMs : INBOUND_PAIR_SETTLE_MS;

    const hasPureMedia = batch.items.some((it) => it.msgType === 'image' || it.msgType === 'file');
    const hasUserText = batch.items.some((it) => it.msgType === 'text' || it.msgType === 'mixed' || it.msgType === 'voice');
    let delayMs = textMs;
    if (hasPureMedia && hasUserText) delayMs = pairSettleMs;
    else if (hasPureMedia) delayMs = mediaMs;

    if (delayMs <= 0) {
      this.flushTarget(target).catch((err) => this.#onError(err, target));
      return;
    }

    batch.timer = this.#timers.setTimeout(() => {
      batch.timer = null;
      this.flushTarget(target).catch((err) => this.#onError(err, target));
    }, delayMs);
    batch.timer?.unref?.();
  }

  /** 立即冲刷指定会话的合并缓冲区（保序让位给斜杠指令、卡片点击或异人发言） */
  async flushTarget(chatTarget) {
    const target = String(chatTarget ?? '').trim();
    const batch = target ? this.#buffers.get(target) : null;
    if (!batch) return false;
    if (batch.timer) {
      this.#timers.clearTimeout(batch.timer);
      batch.timer = null;
    }
    this.#buffers.delete(target);
    if (!Array.isArray(batch.items) || batch.items.length === 0) return false;

    const merged = mergeCoalescedInboundItems(batch.items);
    if (!merged.text) return false;
    await this.#onFlush(target, merged);
    return true;
  }

  async #closeTicketStream(ticket, cancelHint) {
    if (!ticket || ticket.streamClosed) return;
    if (!ticket.callbackReqId) {
      ticket.streamClosed = true;
      return;
    }
    const sid = ticket.preStreamId || (
      ticket.preStreamPromise
        ? await Promise.resolve(ticket.preStreamPromise).catch(() => '')
        : ''
    );
    if (ticket.streamClosed) return;
    ticket.streamClosed = true;
    await Promise.resolve(this.#onCloseStream(ticket.callbackReqId, cancelHint, sid)).catch(() => {});
  }

  /**
   * 按会话取消缓冲消息与活跃在途下载（支持群聊发言人隔离与创建者越权覆盖）。
   */
  async cancelByTarget(chatTarget, {
    senderId = '',
    isOwner = false,
    cancelHint = '⏹️ 已取消排队任务。',
    excludeTicketId = '',
  } = {}) {
    const target = String(chatTarget ?? '').trim();
    if (!target) {
      return {
        cancelledCount: 0,
        cancelledBufferedCount: 0,
        cancelledInFlightCount: 0,
        deniedOtherSender: false,
      };
    }

    const uid = String(senderId ?? '').trim();
    const isGroup = chatKindOf(target) === 'group';
    const canCancelSender = (itemSenderId) => (
      !isGroup || isOwner || !uid || !itemSenderId || itemSenderId === uid
    );

    let deniedOtherSender = false;
    let cancelledBufferedCount = 0;
    let cancelledInFlightCount = 0;
    const closeOps = [];

    for (const ticket of [...this.#inFlight.values()]) {
      if (ticket.cancelled || ticket.chatTarget !== target) continue;
      if (excludeTicketId && ticket.id === excludeTicketId) continue;
      if (!canCancelSender(ticket.senderId)) {
        deniedOtherSender = true;
        continue;
      }
      ticket.cancelled = true;
      ticket.cancelHint = cancelHint;
      this.#inFlight.delete(ticket.id);
      try { ticket.abortCtrl.abort(); } catch { /* ignore */ }
      cancelledInFlightCount += 1;
      closeOps.push(this.#closeTicketStream(ticket, cancelHint));
    }

    const batch = this.#buffers.get(target);
    if (batch) {
      if (!canCancelSender(batch.senderId)) {
        deniedOtherSender = true;
      } else {
        if (batch.timer) {
          this.#timers.clearTimeout(batch.timer);
          batch.timer = null;
        }
        this.#buffers.delete(target);
        cancelledBufferedCount += batch.items.length;
        for (const it of batch.items) {
          if (it.callbackReqId) {
            closeOps.push(
              Promise.resolve(this.#onCloseStream(it.callbackReqId, cancelHint, it.streamId || '')).catch(() => {}),
            );
          }
        }
      }
    }

    if (closeOps.length > 0) {
      await Promise.all(closeOps);
    }

    return {
      cancelledCount: cancelledBufferedCount + cancelledInFlightCount,
      cancelledBufferedCount,
      cancelledInFlightCount,
      deniedOtherSender,
    };
  }

  /**
   * 按被移出白名单的 `senderId` 列表取消其在单聊与群聊中的所有在途下载及合并缓冲项。
   */
  async cancelBySenders(senderIds, {
    cancelHint = '🔒 你的访问授权已被移除，当前任务已取消。',
  } = {}) {
    const dropSet = new Set(
      [...(senderIds || [])].map((u) => String(u ?? '').trim()).filter(Boolean),
    );
    if (dropSet.size === 0) return { cancelledCount: 0, affectedTargets: [] };

    const matchesRevoked = (chatTarget, senderId) => {
      if (senderId && dropSet.has(senderId)) return true;
      if (chatTarget.startsWith('single:') && dropSet.has(chatTarget.slice(7))) return true;
      return false;
    };

    let cancelledCount = 0;
    const affectedTargets = new Set();
    const closeOps = [];

    for (const ticket of [...this.#inFlight.values()]) {
      if (ticket.cancelled) continue;
      if (!matchesRevoked(ticket.chatTarget, ticket.senderId)) continue;
      ticket.cancelled = true;
      ticket.cancelHint = cancelHint;
      this.#inFlight.delete(ticket.id);
      if (ticket.chatTarget) affectedTargets.add(ticket.chatTarget);
      try { ticket.abortCtrl.abort(); } catch { /* ignore */ }
      cancelledCount += 1;
      closeOps.push(this.#closeTicketStream(ticket, cancelHint));
    }

    for (const [target, batch] of [...this.#buffers.entries()]) {
      if (!matchesRevoked(target, batch.senderId)) continue;
      if (batch.timer) {
        this.#timers.clearTimeout(batch.timer);
        batch.timer = null;
      }
      this.#buffers.delete(target);
      affectedTargets.add(target);
      cancelledCount += batch.items.length;
      for (const it of batch.items) {
        if (it.callbackReqId) {
          closeOps.push(
            Promise.resolve(this.#onCloseStream(it.callbackReqId, cancelHint, it.streamId || '')).catch(() => {}),
          );
        }
      }
    }

    if (closeOps.length > 0) {
      await Promise.all(closeOps);
    }

    return { cancelledCount, affectedTargets: [...affectedTargets] };
  }

  /**
   * 同步排空所有已缓冲批次（用于 `disconnectChannel` / `stop` 前降级转入持久化 `TaskQueue` 保底）。
   */
  drainSync(onDrainBatch) {
    let drained = 0;
    for (const [target, batch] of [...this.#buffers.entries()]) {
      if (batch.timer) {
        this.#timers.clearTimeout(batch.timer);
        batch.timer = null;
      }
      this.#buffers.delete(target);
      if (!Array.isArray(batch.items) || batch.items.length === 0) continue;
      const merged = mergeCoalescedInboundItems(batch.items);
      if (!merged.text) continue;
      drained += 1;
      if (typeof onDrainBatch === 'function') {
        onDrainBatch(target, merged);
      }
    }
    return drained;
  }

  /** 中止所有在途下载票据（用于 `stop` / `removeChannel` 停机收口） */
  abortAllInFlight() {
    for (const ticket of this.#inFlight.values()) {
      ticket.cancelled = true;
      ticket.streamClosed = true;
      try { ticket.abortCtrl.abort(); } catch { /* ignore */ }
    }
    this.#inFlight.clear();
  }

  /** 彻底丢弃缓冲与在途下载（仅用于 `removeChannel` 永久删除通道） */
  dropAll() {
    for (const batch of this.#buffers.values()) {
      if (batch?.timer) this.#timers.clearTimeout(batch.timer);
    }
    this.#buffers.clear();
    this.abortAllInFlight();
  }
}
