import WebSocket from 'ws';

const HEARTBEAT_INTERVAL_MS = 15_000;
const RECONNECT_MIN_DELAY_MS = 1_000;
const RECONNECT_MAX_DELAY_MS = 30_000;
const MAX_CONNECTION_WAITERS = 200;

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function ok(data, echo) {
  return { status: 'ok', retcode: 0, data, echo };
}

function failed(message, echo, retcode = 100) {
  return {
    status: 'failed',
    retcode,
    data: null,
    message,
    wording: message,
    echo,
  };
}

export function extractMessageParts(message) {
  const segments = typeof message === 'string'
    ? parseMessageSegments(message)
    : (Array.isArray(message) ? message : []);
  const images = [];
  let replyId = null;
  const textSegments = [];

  for (const segment of segments) {
    if (!segment) continue;
    const type = segment.type;
    const data = segment.data || {};
    if (type === 'image' && (data.file || data.url)) {
      images.push(String(data.file || data.url));
    } else if (type === 'reply' && data.id) {
      replyId = String(data.id);
    } else {
      textSegments.push(segment);
    }
  }

  return {
    text: formatSegmentsToText(textSegments),
    images,
    replyId,
  };
}

export function extractPlainText(message) {
  if (typeof message === 'string') {
    // 递归解析字符串中的 CQ 码（如 [CQ:at,qq=123] [CQ:reply,id=456] 文本）
    const segments = parseMessageSegments(message);
    return formatSegmentsToText(segments);
  }
  if (!Array.isArray(message)) return '';
  return formatSegmentsToText(message);
}

export function formatSegmentsToText(segments) {
  if (!Array.isArray(segments)) return '';
  const parts = [];
  for (const segment of segments) {
    if (!segment) continue;
    const type = segment.type;
    const data = segment.data || {};
    if (type === 'text') {
      parts.push(String(data.text || ''));
    } else if (type === 'at') {
      const qq = data.qq || data.user_id;
      if (qq && qq !== 'all') {
        parts.push(`@${qq} `);
      } else if (qq === 'all') {
        parts.push('@全体成员 ');
      }
    } else if (type === 'face') {
      parts.push(`[表情:${data.id || ''}]`);
    } else if (type === 'image') {
      parts.push('[图片]');
    } else if (type === 'record') {
      parts.push('[语音]');
    } else if (type === 'video') {
      parts.push('[视频]');
    } else if (type === 'file') {
      parts.push(`[文件: ${data.name || data.file || '附件'}]`);
    } else if (type === 'reply') {
      // 引用回复段，在文本中通常有前置原消息或者后续内容
    } else if (type === 'share') {
      parts.push(`[链接: ${data.title || ''}] ${data.url || ''}`);
    } else if (type === 'json' || type === 'xml') {
      parts.push('[卡片消息]');
    }
  }
  return parts.join('').trim();
}

export function parseMessageSegments(text) {
  if (!text || typeof text !== 'string') return [{ type: 'text', data: { text: '' } }];
  const cqRegex = /\[CQ:([a-z_-]+)(?:,([^\]]+))?\]/gi;
  const segments = [];
  let lastIndex = 0;
  let match;

  while ((match = cqRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({
        type: 'text',
        data: { text: text.slice(lastIndex, match.index) }
      });
    }

    const type = match[1];
    const rawParams = match[2] || '';
    const data = {};

    if (rawParams) {
      for (const pair of rawParams.split(',')) {
        const eqIdx = pair.indexOf('=');
        if (eqIdx !== -1) {
          const k = pair.slice(0, eqIdx).trim();
          const v = pair.slice(eqIdx + 1).trim();
          data[k] = v;
        }
      }
    }

    segments.push({ type, data });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    segments.push({
      type: 'text',
      data: { text: text.slice(lastIndex) }
    });
  }

  return segments.length > 0 ? segments : [{ type: 'text', data: { text } }];
}

export class OneBotClient {
  constructor({
    state,
    idMap,
    wechat,
    selfId = wechat.selfId,
    isSleeping,
    maxInFlight = positiveInteger(process.env.BOT_MAX_INFLIGHT, 3),
    maxInFlightPerUser = positiveInteger(process.env.BOT_MAX_INFLIGHT_PER_USER, 1),
    requestTimeoutMs = positiveInteger(process.env.BOT_REQUEST_TIMEOUT_MS, 180_000),
    connectionWaitMs = positiveInteger(process.env.BOT_CONNECTION_WAIT_MS, 45_000),
  }) {
    this.state = state;
    this.idMap = idMap;
    this.wechat = wechat;
    this.selfId = selfId;
    this.isSleeping = isSleeping;
    this.ws = null;
    this.stopping = false;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.maxInFlight = maxInFlight;
    this.maxInFlightPerUser = maxInFlightPerUser;
    this.requestTimeoutMs = requestTimeoutMs;
    this.connectionWaitMs = connectionWaitMs;
    this.nextPendingId = 1;
    this.pendingRequests = new Map();
    this.pendingByUser = new Map();
    this.connectionWaiters = new Set();
    this.reconnectAttempts = 0;
    this.isAlive = false;
  }

  calculateReconnectDelay() {
    const exponential = Math.min(
      RECONNECT_MAX_DELAY_MS,
      RECONNECT_MIN_DELAY_MS * (2 ** Math.min(this.reconnectAttempts, 5)),
    );
    // Full Jitter: 引入随机扰动防止惊群效应
    return Math.floor(Math.random() * exponential) + RECONNECT_MIN_DELAY_MS;
  }

  start() {
    this.connect();
  }

  connect() {
    if (this.stopping || !this.selfId) {
      const delay = this.calculateReconnectDelay();
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
      this.reconnectTimer.unref();
      return;
    }

    this.state.patch('onebot', {
      status: 'CONNECTING',
      detail: '连接 ws://127.0.0.1:6199/ws',
    });

    this.ws = new WebSocket(
      process.env.ONEBOT_WS_URL || 'ws://127.0.0.1:6199/ws',
      {
        headers: {
          'X-Self-ID': String(this.selfId),
          'X-Client-Role': 'Universal',
        },
      },
    );

    this.ws.on('open', () => {
      this.isAlive = true;
      this.reconnectAttempts = 0;
      this.state.patch('onebot', {
        status: 'CONNECTED',
        detail: 'AstrBot aiocqhttp 已连接',
      });
      this.resolveConnectionWaiters();
      this.sendEvent({
        time: Math.floor(Date.now() / 1000),
        self_id: this.selfId,
        post_type: 'meta_event',
        meta_event_type: 'lifecycle',
        sub_type: 'connect',
      });
      this.startHeartbeat();
    });

    this.ws.on('pong', () => {
      this.isAlive = true;
    });

    this.ws.on('message', (data) => {
      void this.handleAction(data);
    });

    this.ws.on('error', (error) => {
      this.state.patch('onebot', {
        status: 'ERROR',
        detail: error.message,
      });
    });

    this.ws.on('close', () => {
      this.isAlive = false;
      this.stopHeartbeat();
      this.clearPendingRequests();
      if (this.stopping) return;
      const delay = this.calculateReconnectDelay();
      this.reconnectAttempts++;
      const reconnects = this.state.onebot.reconnects + 1;
      this.state.patch('onebot', {
        status: 'DISCONNECTED',
        reconnects,
        detail: `连接断开，${Math.round(delay / 1000)} 秒后重连 (第 ${this.reconnectAttempts} 次)`,
      });
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
      this.reconnectTimer.unref();
    });
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.isAlive = true;
    const heartbeat = () => {
      if (this.ws?.readyState !== WebSocket.OPEN || !this.selfId) return;
      if (!this.isAlive) {
        console.log('[OneBot] Half-open connection detected, terminating socket forcefully');
        this.ws.terminate();
        return;
      }
      this.isAlive = false;
      try {
        this.ws.ping();
      } catch {
        // ping error handled by termination on next tick
      }
      const now = new Date().toISOString();
      this.sendEvent({
        time: Math.floor(Date.now() / 1000),
        self_id: this.selfId,
        post_type: 'meta_event',
        meta_event_type: 'heartbeat',
        status: {
          online: this.wechat.loggedIn,
          good: this.wechat.loggedIn && !this.isSleeping(),
        },
        interval: HEARTBEAT_INTERVAL_MS,
      });
      this.state.patch('onebot', { lastHeartbeatAt: now });
    };
    heartbeat();
    this.heartbeatTimer = setInterval(heartbeat, HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref();
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  sendEvent(event) {
    if (this.ws?.readyState !== WebSocket.OPEN) {
      throw new Error('OneBot WebSocket 未连接');
    }
    this.ws.send(JSON.stringify(event));
  }

  async sendPrivateText({ userId, nickname, text, wechatMessageId }) {
    await this.waitForConnection();
    if (this.ws?.readyState !== WebSocket.OPEN) {
      throw new Error('AstrBot OneBot WebSocket 未连接');
    }
    const pendingId = this.reserveRequest(userId);
    const event = {
      time: Math.floor(Date.now() / 1000),
      self_id: this.selfId,
      post_type: 'message',
      message_type: 'private',
      sub_type: 'friend',
      message_id: 0,
      user_id: userId,
      message: parseMessageSegments(text),
      raw_message: text,
      font: 0,
      sender: {
        user_id: userId,
        nickname,
        sex: 'unknown',
        age: 0,
      },
    };
    try {
      const messageId = this.idMap.storeMessage(wechatMessageId, event);
      event.message_id = messageId;
      this.idMap.updateMessage(messageId, event);
      this.sendEvent(event);
      this.state.increment('forwarded');
      this.releaseRequest(pendingId);
    } catch (error) {
      this.releaseRequest(pendingId);
      throw error;
    }
    return pendingId;
  }

  async sendGroupText({
    groupId,
    groupName,
    userId,
    nickname,
    text,
    wechatMessageId,
    imageBase64,
  }) {
    await this.waitForConnection();
    if (this.ws?.readyState !== WebSocket.OPEN) {
      throw new Error('AstrBot OneBot WebSocket 未连接');
    }
    const pendingKey = `group:${groupId}`;
    const pendingId = this.reserveRequest(pendingKey);
    const segments = [{ type: 'at', data: { qq: String(this.selfId) } }];
    if (typeof imageBase64 === 'string' && imageBase64.length > 0) {
      // 引用图片 + 文字组合：AstrBot 原生多模态（image + text 同消息）
      segments.push({
        type: 'image',
        data: { file: `base64://${imageBase64}` },
      });
    }
    segments.push(...parseMessageSegments(text));
    const event = {
      time: Math.floor(Date.now() / 1000),
      self_id: this.selfId,
      post_type: 'message',
      message_type: 'group',
      sub_type: 'normal',
      message_id: 0,
      group_id: Number(groupId),
      user_id: Number(userId),
      message: segments,
      raw_message: `[CQ:at,qq=${this.selfId}] ${text}`,
      font: 0,
      sender: {
        user_id: Number(userId),
        nickname,
        card: nickname,
        sex: 'unknown',
        age: 0,
        area: '',
        level: '',
        role: 'member',
        title: '',
      },
      anonymous: null,
      group_name: groupName,
    };
    try {
      const messageId = this.idMap.storeMessage(wechatMessageId, event);
      event.message_id = messageId;
      this.idMap.updateMessage(messageId, event);
      this.sendEvent(event);
      this.state.increment('forwarded');
      // agent→AstrBot 是单向消息推送（非 action 请求），发送即完成，
      // 立即释放 pending 防止高频消息时队列堆积（reserveRequest 满拒发）。
      this.releaseRequest(pendingId);
    } catch (error) {
      this.releaseRequest(pendingId);
      throw error;
    }
    return pendingId;
  }

  async sendPrivateImage({
    userId,
    nickname,
    imageBase64,
    wechatMessageId,
  }) {
    await this.waitForConnection();
    if (this.ws?.readyState !== WebSocket.OPEN) {
      throw new Error('AstrBot OneBot WebSocket 未连接');
    }
    const pendingId = this.reserveRequest(userId);
    const event = {
      time: Math.floor(Date.now() / 1000),
      self_id: this.selfId,
      post_type: 'message',
      message_type: 'private',
      sub_type: 'friend',
      message_id: 0,
      user_id: userId,
      message: [{ type: 'image', data: { file: `base64://${imageBase64}` } }],
      raw_message: '[CQ:image]',
      font: 0,
      sender: {
        user_id: userId,
        nickname,
        sex: 'unknown',
        age: 0,
      },
    };
    try {
      const messageId = this.idMap.storeMessage(wechatMessageId, event);
      event.message_id = messageId;
      this.idMap.updateMessage(messageId, event);
      this.sendEvent(event);
      this.state.increment('forwarded');
      this.releaseRequest(pendingId);
    } catch (error) {
      this.releaseRequest(pendingId);
      throw error;
    }
    return pendingId;
  }

  async sendGroupImage({
    groupId,
    groupName,
    userId,
    nickname,
    imageBase64,
    wechatMessageId,
  }) {
    await this.waitForConnection();
    if (this.ws?.readyState !== WebSocket.OPEN) {
      throw new Error('AstrBot OneBot WebSocket 未连接');
    }
    const pendingKey = `group:${groupId}`;
    const pendingId = this.reserveRequest(pendingKey);
    const event = {
      time: Math.floor(Date.now() / 1000),
      self_id: this.selfId,
      post_type: 'message',
      message_type: 'group',
      sub_type: 'normal',
      message_id: 0,
      group_id: Number(groupId),
      user_id: Number(userId),
      message: [{ type: 'image', data: { file: `base64://${imageBase64}` } }],
      raw_message: '[CQ:image]',
      font: 0,
      sender: {
        user_id: Number(userId),
        nickname,
        card: nickname,
        sex: 'unknown',
        age: 0,
        area: '',
        level: '',
        role: 'member',
        title: '',
      },
      anonymous: null,
      group_name: groupName,
    };
    try {
      const messageId = this.idMap.storeMessage(wechatMessageId, event);
      event.message_id = messageId;
      this.idMap.updateMessage(messageId, event);
      this.sendEvent(event);
      this.state.increment('forwarded');
      this.releaseRequest(pendingId);
    } catch (error) {
      this.releaseRequest(pendingId);
      throw error;
    }
    return pendingId;
  }

  async sendNotice(noticeData) {
    await this.waitForConnection();
    if (this.ws?.readyState !== WebSocket.OPEN) {
      throw new Error('AstrBot OneBot WebSocket 未连接');
    }
    const event = {
      time: Math.floor(Date.now() / 1000),
      self_id: Number(this.selfId),
      post_type: 'notice',
      ...noticeData,
    };
    this.sendEvent(event);
    this.state.increment('forwarded');
  }

  waitForConnection() {
    if (this.ws?.readyState === WebSocket.OPEN) return Promise.resolve();
    if (this.stopping) {
      const error = new Error('OneBot client is stopping');
      error.code = 'UPSTREAM_UNAVAILABLE';
      return Promise.reject(error);
    }
    if (this.connectionWaiters.size >= MAX_CONNECTION_WAITERS) {
      const error = new Error(`OneBot 连接等待队列已满 (${MAX_CONNECTION_WAITERS})，已丢弃请求`);
      error.code = 'UPSTREAM_BUSY';
      return Promise.reject(error);
    }

    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: null,
      };
      waiter.timer = setTimeout(() => {
        this.connectionWaiters.delete(waiter);
        const error = new Error('AstrBot OneBot WebSocket connection timed out');
        error.code = 'UPSTREAM_UNAVAILABLE';
        reject(error);
      }, this.connectionWaitMs);
      waiter.timer.unref();
      this.connectionWaiters.add(waiter);
    });
  }

  resolveConnectionWaiters() {
    for (const waiter of this.connectionWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
    this.connectionWaiters.clear();
  }

  rejectConnectionWaiters(message = 'OneBot client stopped') {
    for (const waiter of this.connectionWaiters) {
      clearTimeout(waiter.timer);
      const error = new Error(message);
      error.code = 'UPSTREAM_UNAVAILABLE';
      waiter.reject(error);
    }
    this.connectionWaiters.clear();
  }

  reserveRequest(userId) {
    const normalizedUserId = String(userId);
    const userPending = this.pendingByUser.get(normalizedUserId) || new Set();
    if (
      this.pendingRequests.size >= this.maxInFlight
      || userPending.size >= this.maxInFlightPerUser
    ) {
      const error = new Error('AstrBot 当前处理队列已满，请稍后再试');
      error.code = 'UPSTREAM_BUSY';
      throw error;
    }

    const id = this.nextPendingId++;
    const timer = setTimeout(() => this.releaseRequest(id), this.requestTimeoutMs);
    timer.unref();
    this.pendingRequests.set(id, {
      id,
      userId: normalizedUserId,
      createdAt: Date.now(),
      timer,
    });
    userPending.add(id);
    this.pendingByUser.set(normalizedUserId, userPending);
    this.state.patch('onebot', { inFlight: this.pendingRequests.size });
    return id;
  }

  releaseRequest(id) {
    const pending = this.pendingRequests.get(id);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pendingRequests.delete(id);
    const userPending = this.pendingByUser.get(pending.userId);
    userPending?.delete(id);
    if (!userPending?.size) this.pendingByUser.delete(pending.userId);
    this.state.patch('onebot', { inFlight: this.pendingRequests.size });
    return true;
  }

  releaseOldestForUser(userId) {
    const ids = this.pendingByUser.get(String(userId));
    const id = ids?.values().next().value;
    return id === undefined ? false : this.releaseRequest(id);
  }

  clearPendingRequests() {
    for (const pending of this.pendingRequests.values()) clearTimeout(pending.timer);
    this.pendingRequests.clear();
    this.pendingByUser.clear();
    if (this.state.onebot.inFlight !== 0) this.state.patch('onebot', { inFlight: 0 });
  }

  async handleAction(rawData) {
    let request;
    try {
      request = JSON.parse(rawData.toString());
    } catch {
      return;
    }
    if (!request?.action) return;

    console.log(`[OneBot] action=${request.action} params=${JSON.stringify(request.params || {}).slice(0, 300)}`);

    const { action, params = {}, echo } = request;
    let response;
    try {
      switch (action) {
        case 'send_private_msg': {
          this.releaseOldestForUser(params.user_id);
          if (this.isSleeping()) {
            response = failed('机器人处于定时休眠时段', echo, 1403);
            break;
          }
          const { text, images, replyId } = extractMessageParts(params.message);
          if (!text && images.length === 0) {
            response = failed('私聊消息内容不能为空', echo, 1404);
            break;
          }
          let finalText = text;
          if (replyId && finalText) {
            const quoted = this.idMap.message(replyId);
            const quotedText = quoted?.raw_message ? String(quoted.raw_message).slice(0, 60) : '';
            if (quotedText) finalText = `「引用: ${quotedText}」\n${finalText}`;
          }
          let result = null;
          if (finalText) {
            result = await this.wechat.sendText(params.user_id, finalText);
          }
          for (const imgFile of images) {
            if (typeof this.wechat.sendImage === 'function') {
              result = await this.wechat.sendImage(params.user_id, imgFile, true);
            }
          }
          response = ok({
            message_id: Number(result?.MsgID || result?.MsgId || Date.now() % 2_000_000_000),
          }, echo);
          break;
        }
        case 'send_group_msg': {
          this.releaseOldestForUser(`group:${params.group_id}`);
          if (this.isSleeping()) {
            response = failed('机器人处于定时休眠时段', echo, 1403);
            break;
          }
          const { text, images, replyId } = extractMessageParts(params.message);
          if (!text && images.length === 0) {
            response = failed('群聊回复内容不能为空', echo, 1404);
            break;
          }
          let finalText = text;
          if (replyId && finalText) {
            const quoted = this.idMap.message(replyId);
            const quotedText = quoted?.raw_message ? String(quoted.raw_message).slice(0, 60) : '';
            if (quotedText) finalText = `「引用: ${quotedText}」\n${finalText}`;
          }
          let result = null;
          if (finalText) {
            result = await this.wechat.sendGroupText(params.group_id, finalText);
          }
          for (const imgFile of images) {
            if (typeof this.wechat.sendGroupImage === 'function') {
              result = await this.wechat.sendGroupImage(params.group_id, imgFile, true);
            }
          }
          response = ok({
            message_id: Number(result?.MsgID || result?.MsgId || Date.now() % 2_000_000_000),
          }, echo);
          break;
        }
        case 'send_msg': {
          const messageType = params.message_type
            || (params.group_id ? 'group' : 'private');
          const { text, images, replyId } = extractMessageParts(params.message);
          if (!text && images.length === 0) {
            response = failed(messageType === 'group' ? '群聊回复内容不能为空' : '私聊消息内容不能为空', echo, 1404);
            break;
          }
          let finalText = text;
          if (replyId && finalText) {
            const quoted = this.idMap.message(replyId);
            const quotedText = quoted?.raw_message ? String(quoted.raw_message).slice(0, 60) : '';
            if (quotedText) finalText = `「引用: ${quotedText}」\n${finalText}`;
          }
          let result = null;
          if (messageType === 'group') {
            this.releaseOldestForUser(`group:${params.group_id}`);
            if (finalText) result = await this.wechat.sendGroupText(params.group_id, finalText);
            for (const imgFile of images) {
              if (typeof this.wechat.sendGroupImage === 'function') {
                result = await this.wechat.sendGroupImage(params.group_id, imgFile, true);
              }
            }
          } else {
            this.releaseOldestForUser(params.user_id);
            if (finalText) result = await this.wechat.sendText(params.user_id, finalText);
            for (const imgFile of images) {
              if (typeof this.wechat.sendImage === 'function') {
                result = await this.wechat.sendImage(params.user_id, imgFile, true);
              }
            }
          }
          response = ok({
            message_id: Number(result?.MsgID || result?.MsgId || Date.now() % 2_000_000_000),
          }, echo);
          break;
        }
        case 'get_login_info':
          response = ok({
            user_id: this.selfId,
            nickname: this.state.wechat.account || 'WeChat',
          }, echo);
          break;
        case 'get_status':
          response = ok({
            online: this.wechat.loggedIn,
            good: this.wechat.loggedIn && !this.isSleeping(),
          }, echo);
          break;
        case 'get_version_info':
          response = ok({
            app_name: 'feagle-wechat-onebot',
            app_version: '0.4.0',
            protocol_version: 'v11',
          }, echo);
          break;
        case 'get_stranger_info': {
          const contact = this.idMap.contact(params.user_id);
          response = contact
            ? ok({
              user_id: Number(contact.onebot_id),
              nickname: contact.nickname || '微信用户',
              sex: 'unknown',
              age: 0,
            }, echo)
            : failed('未找到用户', echo, 1404);
          break;
        }
        case 'get_friend_list':
          response = ok(this.idMap.contacts('user').map((contact) => ({
            user_id: Number(contact.onebot_id),
            nickname: contact.nickname || '微信用户',
            remark: '',
          })), echo);
          break;
        case 'get_group_list':
          response = ok(this.idMap.contacts('group').map((group) => ({
            group_id: Number(group.onebot_id),
            group_name: group.nickname || '微信群',
            member_count: 0,
            max_member_count: 0,
          })), echo);
          break;
        case 'get_group_info': {
          const group = this.idMap.contact(params.group_id);
          response = group
            ? ok({
              group_id: Number(group.onebot_id),
              group_name: group.nickname || '微信群',
              member_count: 0,
              max_member_count: 0,
            }, echo)
            : failed('未找到群聊', echo, 1404);
          break;
        }
        case 'get_group_member_info': {
          const member = this.idMap.contact(params.user_id);
          response = member
            ? ok({
              group_id: Number(params.group_id),
              user_id: Number(member.onebot_id),
              nickname: member.nickname || '群成员',
              card: member.nickname || '群成员',
              sex: 'unknown',
              age: 0,
              area: '',
              join_time: 0,
              last_sent_time: 0,
              level: '',
              role: 'member',
              unfriendly: false,
              title: '',
              title_expire_time: 0,
              card_changeable: false,
            }, echo)
            : failed('未找到群成员', echo, 1404);
          break;
        }
        case 'get_msg': {
          const event = this.idMap.message(params.message_id);
          response = event
            ? ok(event, echo)
            : failed('未找到消息', echo, 1404);
          break;
        }
        case 'delete_msg': {
          // OneBot v11 撤回消息接口
          const messageId = params.message_id;
          const event = this.idMap.message(messageId);
          if (!event) {
            response = failed('未找到该消息', echo, 1404);
            break;
          }
          // 撤回支持占位并返回成功
          response = ok({}, echo);
          break;
        }
        default:
          response = failed(`首期暂不支持 OneBot action: ${action}`, echo, 1404);
      }
    } catch (error) {
      const expectedSafetyRejection = [
        'GROUP-POLICY-BLOCKED',
        'GROUP-FUSED',
        'GROUP_REPLY_COOLDOWN',
        'GROUP_REPLY_TOO_LONG',
      ].includes(error?.code);
      if (!expectedSafetyRejection) this.state.addError(`onebot-action:${action}`, error);
      console.log(`[OneBot] action error (${action}):`, error?.stack || String(error));
      response = failed(error.message || String(error), echo);
    }

    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(response));
    }
  }

  stop() {
    this.stopping = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.stopHeartbeat();
    this.clearPendingRequests();
    this.rejectConnectionWaiters();
    this.ws?.close();
  }
}
