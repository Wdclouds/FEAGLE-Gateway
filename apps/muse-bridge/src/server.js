import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import {
  classifyPrivateCommand,
  generateConfirmCode,
  isGroupForbiddenCommand,
  parseBindCommand,
  parseConfirmCommand,
} from './policy.js';
import { redactText, safeLog } from './redact.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function extractOneBotEventContent(event, store) {
  const segments = Array.isArray(event.message) ? event.message : [];
  const textParts = [];
  const mediaPaths = [];
  let hasImage = false;
  let hasVoice = false;
  let hasFile = false;
  let isAtBot = false;
  let replyToId = null;
  const selfId = String(event.self_id || '');

  for (const seg of segments) {
    if (!seg || typeof seg !== 'object') continue;
    const type = seg.type;
    const data = seg.data || {};
    if (type === 'text') {
      textParts.push(String(data.text || ''));
    } else if (type === 'at') {
      const qq = String(data.qq || data.user_id || '');
      if (qq && (qq === selfId || qq === 'all')) {
        isAtBot = true;
      }
    } else if (type === 'reply' && data.id) {
      replyToId = String(data.id);
    } else if (type === 'image') {
      hasImage = true;
      const fileVal = String(data.file || data.url || '');
      if (fileVal.startsWith('base64://')) {
        const saved = store.persistMedia('image', { base64: fileVal });
        if (saved) mediaPaths.push(saved);
      } else if (fileVal && !/^https?:\/\//i.test(fileVal)) {
        const saved = store.persistMedia('image', { localPath: fileVal });
        if (saved) mediaPaths.push(saved);
      }
    } else if (type === 'record') {
      hasVoice = true;
      const fileVal = String(data.file || '');
      if (fileVal.startsWith('base64://')) {
        const saved = store.persistMedia('voice', { base64: fileVal, filename: data.name || '' });
        if (saved) mediaPaths.push(saved);
      } else if (fileVal && !/^https?:\/\//i.test(fileVal)) {
        const saved = store.persistMedia('voice', { localPath: fileVal, filename: data.name || '' });
        if (saved) mediaPaths.push(saved);
      }
    } else if (type === 'file') {
      hasFile = true;
      const fileVal = String(data.file || '');
      const filename = String(data.name || '');
      if (fileVal.startsWith('base64://')) {
        const saved = store.persistMedia('file', { base64: fileVal, filename });
        if (saved) mediaPaths.push(saved);
      } else if (fileVal && !/^https?:\/\//i.test(fileVal)) {
        const saved = store.persistMedia('file', { localPath: fileVal, filename });
        if (saved) mediaPaths.push(saved);
      }
    }
  }

  let text = textParts.join('').trim();
  if (!text && typeof event.raw_message === 'string') {
    text = event.raw_message.replace(/\[CQ:[^\]]+\]/g, '').trim();
  }
  if (!isAtBot && typeof event.raw_message === 'string' && selfId) {
    if (event.raw_message.includes(`[CQ:at,qq=${selfId}]`)) {
      isAtBot = true;
    }
  }

  const kinds = [];
  if (text) kinds.push('text');
  if (hasImage) kinds.push('image');
  if (hasVoice) kinds.push('voice');
  if (hasFile) kinds.push('file');
  const messageType = kinds.length > 1 ? 'mixed' : (kinds[0] || 'text');

  return { text, mediaPaths, messageType, isAtBot, replyToId };
}

export class MuseBridgeServer {
  constructor({
    store,
    ownerConfig,
    wsHost = '127.0.0.1',
    wsPort = 6199,
    wsPath = '/ws',
    hookApiHost = '127.0.0.1',
    hookApiPort = 6198,
    minReplyDelayMs = 400,
    maxReplyDelayMs = 1200,
    outboxPollMs = 400,
    confirmTtlMs = 120_000,
    debounceMs = 2500,
    onInboxReady = null,
  }) {
    // 安全红线：强制仅绑定本机回环地址，禁止暴露到局域网或公网
    if (wsHost !== '127.0.0.1' && wsHost !== 'localhost') {
      throw new Error(`MuseBridge refuses non-loopback wsHost: ${wsHost}`);
    }
    if (hookApiHost !== '127.0.0.1' && hookApiHost !== 'localhost') {
      throw new Error(`MuseBridge refuses non-loopback hookApiHost: ${hookApiHost}`);
    }

    this.store = store;
    this.ownerConfig = ownerConfig;
    this.wsHost = '127.0.0.1';
    this.wsPort = wsPort;
    this.wsPath = wsPath;
    this.hookApiHost = '127.0.0.1';
    this.hookApiPort = hookApiPort;
    this.minReplyDelayMs = minReplyDelayMs;
    this.maxReplyDelayMs = maxReplyDelayMs;
    this.outboxPollMs = outboxPollMs;
    this.confirmTtlMs = confirmTtlMs;
    this.debounceMs = Math.max(0, Number(debounceMs) || 0);
    this.onInboxReady = onInboxReady;

    this.wsHttpServer = null;
    this.wss = null;
    this.hookHttpServer = null;
    this.activeSocket = null;
    this.pendingActions = new Map();
    this.chatQueues = new Map();
    this.debounceBuffers = new Map();
    this.outboxTimer = null;
    this.flushingOutbox = false;
  }

  async start() {
    // 1. OneBot v11 反向 WebSocket 服务端 (127.0.0.1:6199/ws)
    this.wsHttpServer = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          service: 'muse-bridge',
          onebotConnected: this.isOneBotConnected(),
          owner: this.ownerConfig.publicSnapshot(),
          stats: this.store.stats(),
        }));
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    this.wss = new WebSocketServer({ server: this.wsHttpServer, path: this.wsPath });
    this.wss.on('connection', (socket, req) => {
      const selfId = req.headers['x-self-id'] || 'unknown';
      safeLog('INFO', `OneBot v11 client connected (self_id=${selfId})`);
      this.activeSocket = socket;

      socket.on('message', (raw) => {
        void this.handleOneBotPacket(raw);
      });
      socket.on('close', () => {
        if (this.activeSocket === socket) {
          this.activeSocket = null;
        }
        safeLog('WARN', 'OneBot v11 client disconnected');
      });
      socket.on('error', (err) => {
        safeLog('ERROR', `OneBot v11 socket error: ${err.message}`);
      });
    });

    await new Promise((resolve, reject) => {
      this.wsHttpServer.once('error', reject);
      this.wsHttpServer.listen(this.wsPort, this.wsHost, () => {
        this.wsHttpServer.off('error', reject);
        resolve();
      });
    });

    // 2. 本地 Muse Hook HTTP API (仅 127.0.0.1:6198，供 Muse 侧钩子轮询认领与写回回复)
    if (this.hookApiPort >= 0) {
      this.hookHttpServer = http.createServer((req, res) => this.handleHookApi(req, res));
      await new Promise((resolve, reject) => {
        this.hookHttpServer.once('error', reject);
        this.hookHttpServer.listen(this.hookApiPort, this.hookApiHost, () => {
          this.hookHttpServer.off('error', reject);
          resolve();
        });
      });
    }

    // 3. 出站队列轮询器
    this.outboxTimer = setInterval(() => {
      void this.flushOutbox();
    }, this.outboxPollMs);
    this.outboxTimer.unref?.();

    const actualWsPort = this.wsHttpServer.address().port;
    const actualHookPort = this.hookHttpServer?.address()?.port;
    safeLog('INFO', `OneBot v11 Reverse WS listening on ws://127.0.0.1:${actualWsPort}${this.wsPath}`);
    if (actualHookPort) {
      safeLog('INFO', `Local Muse Hook API listening on http://127.0.0.1:${actualHookPort}`);
    }
    if (!this.ownerConfig.getOwnerUserId()) {
      safeLog('WARN', `Owner not bound yet! Send "/bind ${this.ownerConfig.getBindCode()}" from your WeChat private chat to bind.`);
    }
  }

  async stop() {
    for (const buf of this.debounceBuffers.values()) {
      clearTimeout(buf.timer);
    }
    this.debounceBuffers.clear();
    if (this.outboxTimer) clearInterval(this.outboxTimer);
    this.outboxTimer = null;
    for (const pending of this.pendingActions.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('MuseBridge stopping'));
    }
    this.pendingActions.clear();
    if (this.activeSocket) {
      try { this.activeSocket.close(); } catch {}
      this.activeSocket = null;
    }
    if (this.wss) {
      await new Promise((r) => this.wss.close(() => r()));
      this.wss = null;
    }
    if (this.wsHttpServer) {
      await new Promise((r) => this.wsHttpServer.close(() => r()));
      this.wsHttpServer = null;
    }
    if (this.hookHttpServer) {
      await new Promise((r) => this.hookHttpServer.close(() => r()));
      this.hookHttpServer = null;
    }
  }

  isOneBotConnected() {
    return this.activeSocket?.readyState === WebSocket.OPEN;
  }

  getPorts() {
    return {
      wsPort: this.wsHttpServer?.address()?.port || this.wsPort,
      hookApiPort: this.hookHttpServer?.address()?.port || this.hookApiPort,
    };
  }

  async handleOneBotPacket(raw) {
    let pkt;
    try {
      pkt = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }

    // Action response (echo matching)
    if (pkt.echo && this.pendingActions.has(pkt.echo)) {
      const pending = this.pendingActions.get(pkt.echo);
      this.pendingActions.delete(pkt.echo);
      clearTimeout(pending.timer);
      if (pkt.status === 'ok' || pkt.retcode === 0) {
        pending.resolve(pkt);
      } else {
        pending.reject(new Error(pkt.message || pkt.wording || `OneBot action failed (${pkt.retcode})`));
      }
      return;
    }

    // Inbound message event
    if (pkt.post_type === 'message') {
      await this.handleInboundMessage(pkt);
    }
  }

  async handleInboundMessage(event) {
    const messageType = event.message_type; // 'private' | 'group'
    const senderId = String(event.user_id || '');
    const senderName = String(event.sender?.card || event.sender?.nickname || senderId);
    const rawMessageId = event.message_id ? String(event.message_id) : null;
    const {
      text,
      mediaPaths,
      messageType: contentType,
      isAtBot,
      replyToId,
    } = extractOneBotEventContent(event, this.store);

    if (messageType === 'private') {
      await this.handlePrivateMessage({
        chatId: senderId,
        senderId,
        senderName,
        contentType,
        text,
        mediaPaths,
        replyToId,
        rawMessageId,
      });
    } else if (messageType === 'group') {
      const groupId = String(event.group_id || '');
      await this.handleGroupMessage({
        chatId: groupId,
        senderId,
        senderName,
        contentType,
        text,
        mediaPaths,
        replyToId,
        rawMessageId,
        isAtBot,
      });
    }
  }

  async handlePrivateMessage({
    chatId,
    senderId,
    senderName,
    contentType,
    text,
    mediaPaths,
    replyToId,
    rawMessageId,
  }) {
    // 1. 首次绑定流程：/bind MUSE-XXXX-XXXX
    const bindCode = parseBindCommand(text);
    if (bindCode) {
      const res = this.ownerConfig.tryBind(senderId, senderName, bindCode);
      if (res.ok) {
        this.store.audit('INFO', 'owner_bound', {
          chatId,
          senderId,
          summary: `Owner bound successfully: ${senderName} (${senderId})`,
        });
        this.store.enqueueReply({
          chatId,
          chatType: 'private',
          replyToMessageId: rawMessageId,
          text: `主人绑定成功！已将当前微信号 (${senderName}) 设为唯一授权主人。`,
        });
        void this.flushOutbox();
      } else {
        this.store.audit('WARN', 'owner_bind_failed', {
          chatId,
          senderId,
          summary: `Bind attempt rejected (${res.reason})`,
        });
      }
      return;
    }

    // 2. 陌生人私聊默认丢弃并记录审计 + 待批名单
    if (!this.ownerConfig.isOwner(senderId)) {
      this.ownerConfig.recordUnknownSender(senderId, senderName);
      this.store.insertInboxEvent({
        chatId,
        chatType: 'private',
        senderId,
        senderName,
        messageType: contentType,
        text: redactText(text),
        mediaPaths,
        replyToId,
        rawMessageId,
        isAtBot: false,
        commandTier: 'dropped',
        status: 'dropped',
      });
      this.store.audit('WARN', 'stranger_dropped', {
        chatId,
        senderId,
        summary: `Dropped private message from non-owner ${senderName} (${senderId}): ${text.slice(0, 80)}`,
      });
      safeLog('WARN', `Dropped stranger private message from ${senderId}`);
      return;
    }

    // 3. 主人二次确认回复（确认 <CODE> / 取消 <CODE>）
    const confirmCmd = parseConfirmCommand(text);
    if (confirmCmd) {
      const resolved = this.ownerConfig.isOwner(senderId)
        ? this.store.resolveConfirmation(senderId, confirmCmd)
        : null;
      if (resolved) {
        if (resolved.expired) {
          this.store.enqueueReply({
            chatId,
            chatType: 'private',
            replyToMessageId: rawMessageId,
            text: `确认码 ${resolved.confirmCode} 已过期，该执行指令已自动取消。`,
          });
        } else if (resolved.decision === 'approve') {
          this.store.audit('INFO', 'exec_approved', {
            chatId,
            senderId,
            summary: `Owner approved exec ${resolved.confirmCode}: ${resolved.actionSummary}`,
          });
          this.store.enqueueReply({
            chatId,
            chatType: 'private',
            replyToMessageId: rawMessageId,
            text: `已确认执行 (${resolved.confirmCode})，指令已进入 Muse 执行队列。`,
          });
        } else {
          this.store.audit('INFO', 'exec_denied', {
            chatId,
            senderId,
            summary: `Owner cancelled exec ${resolved.confirmCode}: ${resolved.actionSummary}`,
          });
          this.store.enqueueReply({
            chatId,
            chatType: 'private',
            replyToMessageId: rawMessageId,
            text: `已取消执行 (${resolved.confirmCode})。`,
          });
        }
        void this.flushOutbox();
        return;
      }
    }

    // 4. 私聊指令分级：查询类直接入队，执行类需主人确认
    const tier = classifyPrivateCommand(text);
    if (tier === 'exec') {
      const confirmCode = generateConfirmCode();
      const evt = this.store.insertInboxEvent({
        chatId,
        chatType: 'private',
        senderId,
        senderName,
        messageType: contentType,
        text,
        mediaPaths,
        replyToId,
        rawMessageId,
        isAtBot: false,
        commandTier: 'exec',
        status: 'awaiting_confirm',
      });
      this.store.createConfirmation({
        confirmCode,
        eventId: evt.eventId,
        chatId,
        senderId,
        actionSummary: text,
        ttlMs: this.confirmTtlMs,
      });
      this.store.audit('WARN', 'exec_awaiting_confirm', {
        chatId,
        senderId,
        summary: `Exec command requires confirmation (${confirmCode}): ${text.slice(0, 120)}`,
      });
      this.store.enqueueReply({
        chatId,
        chatType: 'private',
        replyToMessageId: rawMessageId,
        text: `检测到执行类指令，为保障本机安全请二次确认：\n指令：${redactText(text).slice(0, 120)}\n请回复「确认 ${confirmCode}」放行，或回复「取消 ${confirmCode}」中止（2分钟内有效）。`,
      });
      void this.flushOutbox();
      return;
    }

    // 查询类消息经 2.5s 连发合并窗口后写入收件箱，供 Muse / 中转推送
    this.enqueueCoalescedInbox({
      chatId,
      chatType: 'private',
      senderId,
      senderName,
      messageType: contentType,
      text,
      mediaPaths,
      replyToId,
      rawMessageId,
      isAtBot: false,
      commandTier: 'query',
    });
    safeLog('INFO', `Private query buffered from owner ${senderId}: ${text.slice(0, 80)}`);
  }

  enqueueCoalescedInbox(item) {
    const commit = (merged) => {
      this.store.insertInboxEvent({
        ...merged,
        status: 'pending',
      });
      this.onInboxReady?.();
    };

    if (this.debounceMs <= 0) {
      commit(item);
      return;
    }

    const key = `${item.chatType}:${item.chatId}:${item.senderId}`;
    const existing = this.debounceBuffers.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      if (item.text) {
        existing.payload.text = existing.payload.text
          ? `${existing.payload.text}\n${item.text}`
          : item.text;
      }
      if (item.mediaPaths?.length) {
        existing.payload.mediaPaths = [...existing.payload.mediaPaths, ...item.mediaPaths];
        existing.payload.messageType = existing.payload.text ? 'mixed' : 'image';
      }
      if (item.rawMessageId) existing.payload.rawMessageId = item.rawMessageId;
      if (item.replyToId) existing.payload.replyToId = item.replyToId;
      existing.timer = setTimeout(() => {
        this.debounceBuffers.delete(key);
        commit(existing.payload);
      }, this.debounceMs);
      existing.timer.unref?.();
      return;
    }

    const entry = {
      payload: { ...item, mediaPaths: [...(item.mediaPaths || [])] },
      timer: null,
    };
    entry.timer = setTimeout(() => {
      this.debounceBuffers.delete(key);
      commit(entry.payload);
    }, this.debounceMs);
    entry.timer.unref?.();
    this.debounceBuffers.set(key, entry);
  }

  async handleGroupMessage({
    chatId,
    senderId,
    senderName,
    contentType,
    text,
    mediaPaths,
    replyToId,
    rawMessageId,
    isAtBot,
  }) {
    // 1. 群聊默认只读观测；未 @ 唤醒仅记录为 observe（不触发执行/回复）
    if (!isAtBot) {
      this.store.insertInboxEvent({
        chatId,
        chatType: 'group',
        senderId,
        senderName,
        messageType: contentType,
        text,
        mediaPaths,
        replyToId,
        rawMessageId,
        isAtBot: false,
        commandTier: 'observe',
        status: 'done',
      });
      return;
    }

    // 2. 群聊 @ 唤醒：绝对禁止 Shell 与文件操作（即便是主人也不允许在群聊触发）
    if (isGroupForbiddenCommand(text)) {
      this.store.insertInboxEvent({
        chatId,
        chatType: 'group',
        senderId,
        senderName,
        messageType: contentType,
        text: redactText(text),
        mediaPaths,
        replyToId,
        rawMessageId,
        isAtBot: true,
        commandTier: 'rejected',
        status: 'rejected',
      });
      this.store.audit('WARN', 'group_shell_rejected', {
        chatId,
        senderId,
        summary: `Rejected forbidden group shell/file command from ${senderName} (${senderId}): ${text.slice(0, 100)}`,
      });
      this.store.enqueueReply({
        chatId,
        chatType: 'group',
        replyToMessageId: rawMessageId,
        text: '安全策略限制：群聊环境禁止执行 Shell 命令或文件操作，请私聊处理。',
      });
      void this.flushOutbox();
      return;
    }

    // 3. 群聊 @ 唤醒的普通查询消息：经连发合并窗口写入收件箱（强制只读，由下游标注 readonly=true）
    this.enqueueCoalescedInbox({
      chatId,
      chatType: 'group',
      senderId,
      senderName,
      messageType: contentType,
      text,
      mediaPaths,
      replyToId,
      rawMessageId,
      isAtBot: true,
      commandTier: 'query',
    });
    safeLog('INFO', `Group @mention buffered (group=${chatId}, sender=${senderId}): ${text.slice(0, 80)}`);
  }

  async sendOneBotAction(action, params, timeoutMs = 30_000) {
    if (!this.isOneBotConnected()) {
      throw new Error('OneBot v11 client not connected');
    }
    const echo = randomUUID();
    const payload = { action, params, echo };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingActions.delete(echo);
        reject(new Error(`OneBot action ${action} timed out`));
      }, timeoutMs);
      timer.unref?.();
      this.pendingActions.set(echo, { resolve, reject, timer });
      this.activeSocket.send(JSON.stringify(payload), (err) => {
        if (err) {
          clearTimeout(timer);
          this.pendingActions.delete(echo);
          reject(err);
        }
      });
    });
  }

  enqueueChatSend(chatKey, fn) {
    const prev = this.chatQueues.get(chatKey) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.chatQueues.set(chatKey, next);
    return next;
  }

  async dispatchReplyRow(row) {
    // 群聊延迟交由 Bridge 侧 groupJitter 统一控制，此处置 0ms 避免双重延迟
    if (row.chat_type !== 'group') {
      const jitter = this.minReplyDelayMs + Math.floor(
        Math.random() * Math.max(0, this.maxReplyDelayMs - this.minReplyDelayMs + 1),
      );
      if (jitter > 0) await sleep(jitter);
    }

    const segments = [];
    if (row.reply_to_message_id) {
      segments.push({ type: 'reply', data: { id: String(row.reply_to_message_id) } });
    }
    if (row.text) {
      segments.push({ type: 'text', data: { text: row.text } });
    }
    if (row.image_path) {
      segments.push({ type: 'image', data: { file: row.image_path } });
    }

    if (row.chat_type === 'group') {
      await this.sendOneBotAction('send_group_msg', {
        group_id: Number(row.chat_id),
        message: segments,
      });
    } else {
      await this.sendOneBotAction('send_private_msg', {
        user_id: Number(row.chat_id),
        message: segments,
      });
    }
  }

  async flushOutbox() {
    if (this.flushingOutbox || !this.isOneBotConnected()) return;
    this.flushingOutbox = true;
    try {
      const rows = this.store.listPendingReplies(20);
      for (const row of rows) {
        await this.enqueueChatSend(`${row.chat_type}:${row.chat_id}`, async () => {
          try {
            await this.dispatchReplyRow(row);
            this.store.markReplyStatus(row.id, 'sent');
          } catch (err) {
            this.store.markReplyStatus(row.id, 'failed', err.message);
            safeLog('ERROR', `Outbox reply #${row.id} failed: ${err.message}`);
          }
        });
      }
    } finally {
      this.flushingOutbox = false;
    }
  }

  handleHookApi(req, res) {
    const json = (code, body) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };

    const url = new URL(req.url || '/', 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname === '/health') {
      return json(200, {
        ok: true,
        onebotConnected: this.isOneBotConnected(),
        owner: this.ownerConfig.publicSnapshot(),
        stats: this.store.stats(),
      });
    }

    // 除 /health 外，校验本机 Token（可选：无 header 时拒绝，防本机其他不可信页面 CSRF）
    const auth = String(req.headers.authorization || '');
    const expected = `Bearer ${this.ownerConfig.data.localApiToken}`;
    if (auth !== expected) {
      return json(401, { error: 'unauthorized' });
    }

    if (req.method === 'POST' && url.pathname === '/inbox/claim') {
      const workerId = url.searchParams.get('worker') || 'muse-hook';
      const evt = this.store.claimNextPending(workerId);
      return json(200, { ok: true, event: evt });
    }

    if (req.method === 'GET' && url.pathname === '/inbox') {
      const status = url.searchParams.get('status') || null;
      const limit = Math.min(100, Number(url.searchParams.get('limit') || 30));
      return json(200, { ok: true, events: this.store.listInboxEvents({ status, limit }) });
    }

    if (req.method === 'POST' && url.pathname === '/outbox/reply') {
      let raw = '';
      req.on('data', (c) => { raw += c; if (raw.length > 512 * 1024) req.destroy(); });
      req.on('end', () => {
        try {
          const body = JSON.parse(raw || '{}');
          if (!body.chatId || (!body.text && !body.imagePath)) {
            return json(400, { error: 'chatId and (text or imagePath) required' });
          }
          if (body.filePath || body.voicePath) {
            return json(400, {
              error: 'unsupported_outbound_media',
              detail: '当前微信 Android Hook 仅支持发送文本与图片(OutboundImageStore)，文件和语音仅支持接收落盘。',
            });
          }
          const replyId = this.store.enqueueReply({
            chatId: body.chatId,
            chatType: body.chatType || 'private',
            replyToMessageId: body.replyToMessageId || null,
            text: body.text || '',
            imagePath: body.imagePath || null,
          });
          if (body.completeEventId) {
            this.store.completeInboxEvent(body.completeEventId, 'done');
          }
          void this.flushOutbox();
          return json(202, { ok: true, replyId });
        } catch {
          return json(400, { error: 'invalid_json' });
        }
      });
      return;
    }

    return json(404, { error: 'not_found' });
  }
}
