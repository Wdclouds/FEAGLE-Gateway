import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { redactText } from '../src/redact.js';
import { OwnerConfigStore } from '../src/policy.js';
import { MuseStore } from '../src/store.js';
import { MuseBridgeServer } from '../src/server.js';

function createTempEnv() {
  const dir = mkdtempSync(join(os.tmpdir(), 'muse-bridge-test-'));
  const ownerConfig = new OwnerConfigStore(join(dir, 'muse-secrets.json'));
  const store = new MuseStore({
    dbPath: join(dir, 'muse-bridge.sqlite'),
    mediaRoot: join(dir, 'media'),
  });
  return { dir, ownerConfig, store };
}

test('redactText strips sk-*, ghp_*, JWT and Bearer tokens', () => {
  const raw = 'key=sk-1234567890abcdefghij token=ghp_1234567890abcdefghij jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234567890 Bearer abcdefghijklmnopqrstuvwx';
  const clean = redactText(raw);
  assert.ok(!clean.includes('sk-1234567890'));
  assert.ok(!clean.includes('ghp_1234567890'));
  assert.ok(!clean.includes('eyJhbGciOiJIUzI1NiJ9'));
  assert.ok(!clean.includes('abcdefghijklmnopqrstuvwx'));
});

test('MuseBridge E2E: owner bind, stranger drop, private query/exec confirm, group @mention & shell deny, media & quote reply', async () => {
  const { dir, ownerConfig, store } = createTempEnv();
  const server = new MuseBridgeServer({
    store,
    ownerConfig,
    wsHost: '127.0.0.1',
    wsPort: 0,
    hookApiHost: '127.0.0.1',
    hookApiPort: 0,
    minReplyDelayMs: 5,
    maxReplyDelayMs: 15,
    outboxPollMs: 50,
    debounceMs: 0,
  });

  await server.start();
  const { wsPort, hookApiPort } = server.getPorts();
  const receivedActions = [];

  const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/ws`, {
    headers: { 'X-Self-ID': '999999', 'X-Client-Role': 'Universal' },
  });

  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  ws.on('message', (raw) => {
    const req = JSON.parse(raw.toString('utf8'));
    receivedActions.push(req);
    ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 777 }, echo: req.echo }));
  });

  const sendEvent = (evt) => ws.send(JSON.stringify(evt));
  const waitUntil = async (fn, timeoutMs = 3000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (fn()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('Timed out waiting for condition');
  };

  try {
    // 1. 陌生人在未绑定前发普通私聊 -> 丢弃并审计
    sendEvent({
      post_type: 'message',
      message_type: 'private',
      self_id: 999999,
      user_id: 20002,
      message_id: 101,
      raw_message: 'hello stranger',
      message: [{ type: 'text', data: { text: 'hello stranger' } }],
      sender: { user_id: 20002, nickname: '陌生人' },
    });
    await waitUntil(() => store.listInboxEvents({ status: 'dropped' }).length === 1);
    assert.equal(store.listInboxEvents({ status: 'pending' }).length, 0);

    // 2. 主人使用一次性绑定码完成绑定
    const code = ownerConfig.getBindCode();
    assert.match(code, /^MUSE-[A-F0-9]{4}-[A-F0-9]{4}$/);
    sendEvent({
      post_type: 'message',
      message_type: 'private',
      self_id: 999999,
      user_id: 10001,
      message_id: 102,
      raw_message: `/bind ${code}`,
      message: [{ type: 'text', data: { text: `/bind ${code}` } }],
      sender: { user_id: 10001, nickname: '主人' },
    });
    await waitUntil(() => ownerConfig.getOwnerUserId() === '10001');
    await waitUntil(() => receivedActions.some((a) => a.action === 'send_private_msg'));

    // 3. 主人私聊查询类消息 + 图片/语音/文件落盘 -> 直接入队并由 Hook API 认领与引用回复
    const tinyPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    sendEvent({
      post_type: 'message',
      message_type: 'private',
      self_id: 999999,
      user_id: 10001,
      message_id: 103,
      raw_message: '查一下今天天气',
      message: [
        { type: 'text', data: { text: '查一下今天天气' } },
        { type: 'image', data: { file: `base64://${tinyPngBase64}` } },
        { type: 'record', data: { file: `base64://${Buffer.from('voice-bytes').toString('base64')}`, name: 'note.silk' } },
        { type: 'file', data: { file: `base64://${Buffer.from('doc-bytes').toString('base64')}`, name: 'report.txt' } },
      ],
      sender: { user_id: 10001, nickname: '主人' },
    });
    await waitUntil(() => store.listInboxEvents({ status: 'pending' }).length === 1);

    const claimRes = await fetch(`http://127.0.0.1:${hookApiPort}/inbox/claim?worker=test-muse`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerConfig.data.localApiToken}` },
    });
    const claimed = await claimRes.json();
    assert.equal(claimed.ok, true);
    assert.equal(claimed.event.chatId, '10001');
    assert.equal(claimed.event.text, '查一下今天天气');
    assert.equal(claimed.event.mediaPaths.length, 3);
    for (const mp of claimed.event.mediaPaths) {
      assert.equal(existsSync(mp), true);
    }

    // 写入一条模拟回复（带引用气泡 + 图片），验证通过 OneBot 发出
    const sampleImg = join(dir, 'reply.png');
    writeFileSync(sampleImg, Buffer.from(tinyPngBase64, 'base64'));
    const replyRes = await fetch(`http://127.0.0.1:${hookApiPort}/outbox/reply`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ownerConfig.data.localApiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        chatId: '10001',
        chatType: 'private',
        replyToMessageId: '103',
        text: '今天晴转多云',
        imagePath: sampleImg,
        completeEventId: claimed.event.eventId,
      }),
    });
    assert.equal(replyRes.status, 202);
    await waitUntil(() => receivedActions.some(
      (a) => a.action === 'send_private_msg'
        && Array.isArray(a.params.message)
        && a.params.message.some((s) => s.type === 'reply' && s.data.id === '103')
        && a.params.message.some((s) => s.type === 'image' && s.data.file === sampleImg),
    ));

    // 4. 主人私聊执行类指令 -> 需要二次确认，确认后才进入 pending
    sendEvent({
      post_type: 'message',
      message_type: 'private',
      self_id: 999999,
      user_id: 10001,
      message_id: 104,
      raw_message: '帮我修改文件 README.md',
      message: [{ type: 'text', data: { text: '帮我修改文件 README.md' } }],
      sender: { user_id: 10001, nickname: '主人' },
    });
    await waitUntil(() => store.listInboxEvents({ status: 'awaiting_confirm' }).length === 1);
    const confirmPromptAction = await (async () => {
      await waitUntil(() => receivedActions.some(
        (a) => a.action === 'send_private_msg'
          && JSON.stringify(a.params.message).includes('请回复「确认 '),
      ));
      return receivedActions.find(
        (a) => a.action === 'send_private_msg'
          && JSON.stringify(a.params.message).includes('请回复「确认 '),
      );
    })();
    const matchCode = JSON.stringify(confirmPromptAction.params.message).match(/确认 ([A-F0-9]{4})/);
    assert.ok(matchCode, 'Confirmation prompt should include 4-char code');

    sendEvent({
      post_type: 'message',
      message_type: 'private',
      self_id: 999999,
      user_id: 10001,
      message_id: 105,
      raw_message: `确认 ${matchCode[1]}`,
      message: [{ type: 'text', data: { text: `确认 ${matchCode[1]}` } }],
      sender: { user_id: 10001, nickname: '主人' },
    });
    await waitUntil(() => store.listInboxEvents({ status: 'pending' }).some((e) => e.rawMessageId === '104'));

    // 5. 群聊 @ 唤醒普通查询 -> 入队
    sendEvent({
      post_type: 'message',
      message_type: 'group',
      self_id: 999999,
      group_id: 88888,
      user_id: 30003,
      message_id: 201,
      raw_message: '[CQ:at,qq=999999] 总结一下刚才的讨论',
      message: [
        { type: 'at', data: { qq: '999999' } },
        { type: 'text', data: { text: ' 总结一下刚才的讨论' } },
      ],
      sender: { user_id: 30003, nickname: '群友A' },
    });
    await waitUntil(() => store.listInboxEvents({ status: 'pending' }).some((e) => e.chatId === '88888'));

    // 6. 群聊 @ 唤醒发 Shell 指令（即便主人发）-> 强制拒绝并写审计 + 回复拒绝提示
    sendEvent({
      post_type: 'message',
      message_type: 'group',
      self_id: 999999,
      group_id: 88888,
      user_id: 10001,
      message_id: 202,
      raw_message: '[CQ:at,qq=999999] /sh whoami',
      message: [
        { type: 'at', data: { qq: '999999' } },
        { type: 'text', data: { text: ' /sh whoami' } },
      ],
      sender: { user_id: 10001, nickname: '主人' },
    });
    await waitUntil(() => store.listInboxEvents({ status: 'rejected' }).some((e) => e.rawMessageId === '202'));
    await waitUntil(() => receivedActions.some(
      (a) => a.action === 'send_group_msg'
        && a.params.group_id === 88888
        && JSON.stringify(a.params.message).includes('禁止执行 Shell'),
    ));
    const audits = store.listAuditLogs(20);
    assert.ok(audits.some((a) => a.category === 'group_shell_rejected'));
    assert.ok(audits.some((a) => a.category === 'stranger_dropped'));
  } finally {
    ws.close();
    await server.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
