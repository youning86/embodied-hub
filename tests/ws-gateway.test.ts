/*! Copyright (c) 2026 youning86 and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { EmbodiedHub } from "../src/hub.ts";
import { HubWsGateway } from "../src/ws-server.ts";
import type { PerformanceFrame } from "../src/protocol.ts";

type Wire = Record<string, any>;

type Collector = {
  messages: Wire[];
  next: (predicate: (message: Wire) => boolean, timeoutMs?: number) => Promise<Wire>;
};

function collect(ws: WebSocket): Collector {
  const messages: Wire[] = [];
  const consumed = new Set<number>();
  const waiters = new Set<{
    predicate: (message: Wire) => boolean;
    resolve: (message: Wire) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  const flush = () => {
    for (const waiter of [...waiters]) {
      const index = messages.findIndex((message, i) => !consumed.has(i) && waiter.predicate(message));
      if (index < 0) continue;
      consumed.add(index);
      waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(messages[index]);
    }
  };
  ws.on("message", (data) => {
    try {
      messages.push(JSON.parse(String(data)) as Wire);
    } catch {
      messages.push({ raw: String(data) });
    }
    flush();
  });
  const next = (predicate: (message: Wire) => boolean, timeoutMs = 3000): Promise<Wire> =>
    new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          waiters.delete(waiter);
          reject(new Error("等待 WS 消息超时；已收到：" + JSON.stringify(messages)));
        }, timeoutMs),
      };
      waiters.add(waiter);
      flush();
    });
  return { messages, next };
}

function openClient(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

function send(ws: WebSocket, message: unknown): void {
  ws.send(JSON.stringify(message));
}

function closed(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    ws.once("close", (code, reason) => resolve({ code, reason: String(reason) }));
  });
}

async function until(condition: () => boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("等待条件超时");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function setup(options: { token?: string; commandTimeoutMs?: number } = {}) {
  let clock = 1000;
  const hub = new EmbodiedHub({
    now: () => clock,
    heartbeatTimeoutMs: 1000,
    policy: { allowed: ["light.*", "lock.*"], requireConfirm: ["lock.*"], maxCommandsPerMinute: 30 },
  });
  const gateway = new HubWsGateway({
    hub,
    port: 0,
    host: "127.0.0.1",
    token: options.token ?? "hub-secret",
    watchdogIntervalMs: 0,
    helloTimeoutMs: 500,
    commandTimeoutMs: options.commandTimeoutMs ?? 500,
    now: () => clock,
    onLog: () => {},
  });
  const address = await gateway.start();
  return {
    hub,
    gateway,
    url: address.url,
    now: () => clock,
    advance(ms: number) {
      clock += ms;
    },
    async cleanup() {
      await gateway.close();
    },
  };
}

async function join(url: string, hello: Record<string, unknown>) {
  const ws = await openClient(url);
  const collector = collect(ws);
  send(ws, { type: "hello", protocol: 1, token: "hub-secret", ...hello });
  const ack = await collector.next((message) => message.type === "hello-ack");
  return { ws, collector, ack };
}

test("WS 握手：token/协议/重复实体/未 hello 均被拒绝", async () => {
  const env = await setup();
  try {
    // 1. token 错误
    const badToken = await openClient(env.url);
    const badTokenClose = closed(badToken);
    const c1 = collect(badToken);
    send(badToken, { type: "hello", protocol: 1, role: "avatar", entityId: "avatar.bad", token: "wrong" });
    const err1 = await c1.next((m) => m.type === "error");
    assert.equal(err1.error, "unauthorized");
    assert.equal((await badTokenClose).code, 4003);

    // 2. 协议版本不支持
    const badProto = await openClient(env.url);
    const badProtoClose = closed(badProto);
    const c2 = collect(badProto);
    send(badProto, { type: "hello", protocol: 99, role: "avatar", entityId: "avatar.future", token: "hub-secret" });
    const err2 = await c2.next((m) => m.type === "error");
    assert.equal(err2.error, "unsupported_protocol");
    assert.equal((await badProtoClose).code, 4001);

    // 3. 未 hello 直接发别的消息
    const noHello = await openClient(env.url);
    const noHelloClose = closed(noHello);
    const c3 = collect(noHello);
    send(noHello, { type: "ping" });
    const err3 = await c3.next((m) => m.type === "error");
    assert.equal(err3.error, "hello_required");
    assert.equal((await noHelloClose).code, 4000);

    // 4. 正常 avatar 接入
    const avatar = await join(env.url, {
      role: "avatar",
      entityId: "avatar.test",
      caps: ["model", "expression", "lipsync"],
      name: "桌面皮套",
    });
    assert.equal(avatar.ack.server, "embodied-hub");
    assert.equal(avatar.ack.entityId, "avatar.test");
    assert.equal(avatar.ack.role, "avatar");
    assert.equal(avatar.ack.heartbeatTimeoutMs, 1000);
    assert.deepEqual(env.hub.capabilities().avatar, [
      { id: "avatar.test", online: true, caps: ["model", "expression", "lipsync"] },
    ]);

    // 5. 重复 entityId
    const duplicate = await openClient(env.url);
    const duplicateClose = closed(duplicate);
    const c5 = collect(duplicate);
    send(duplicate, { type: "hello", protocol: 1, role: "avatar", entityId: "avatar.test", token: "hub-secret" });
    const err5 = await c5.next((m) => m.type === "error");
    assert.equal(err5.error, "duplicate_entity");
    assert.equal((await duplicateClose).code, 4009);

    // 6. 断开后实体注销
    avatar.ws.close();
    await until(() => env.hub.adapters().length === 0);
    assert.deepEqual(env.hub.adapters(), []);
  } finally {
    await env.cleanup();
  }
});

test("WS 实体：表演帧广播、事件/语音、ping 与看门狗离线恢复", async () => {
  const env = await setup();
  const clients: WebSocket[] = [];
  try {
    const avatar = await join(env.url, { role: "avatar", entityId: "avatar.desk", caps: ["model", "expression"] });
    const twin = await join(env.url, {
      role: "twin",
      entityId: "twin.whale",
      caps: ["led", "servo", "touch"],
      devices: ["desk-whale"],
    });
    clients.push(avatar.ws, twin.ws);

    // 广播表演帧（avatar + twin 都收到）
    const framePromise = env.hub.publish({
      motion: [{ channel: "head.nod", amount: 0.5, durationMs: 600 }],
      speech: { text: "我在。" },
    });
    const [avatarFrameMsg, twinFrameMsg] = await Promise.all([
      avatar.collector.next((m) => m.type === "frame"),
      twin.collector.next((m) => m.type === "frame"),
    ]);
    const frame = (await framePromise) as PerformanceFrame;
    assert.equal(avatarFrameMsg.frame.seq, 1);
    assert.equal(twinFrameMsg.frame.seq, 1);
    assert.equal(avatarFrameMsg.frame.speech.text, "我在。");
    assert.equal(avatarFrameMsg.frame.state.emotion, "neutral");
    assert.deepEqual(avatarFrameMsg.frame.motion, [{ channel: "head.nod", amount: 0.5, durationMs: 600 }]);
    assert.deepEqual(avatarFrameMsg.frame, frame);

    // 物理孪生上报触摸（省略 deviceId → 取第一个设备 desk-whale）
    send(twin.ws, { type: "event", event: { kind: "touch", payload: { part: "head" } } });
    const [twinAck, avatarTouchFrame, twinTouchFrame] = await Promise.all([
      twin.collector.next((m) => m.type === "ack"),
      avatar.collector.next((m) => m.type === "frame" && m.frame.seq === 2),
      twin.collector.next((m) => m.type === "frame" && m.frame.seq === 2),
    ]);
    assert.equal(twinAck.ok, true);
    assert.equal(twinAck.seq, 2);
    assert.equal(avatarTouchFrame.frame.state.emotion, "happy");
    assert.equal(twinTouchFrame.frame.state.vector.valence, 0.63);
    assert.equal(env.hub.state().warmth, 0.58);

    // 非法事件：只回 ack，不广播
    send(twin.ws, { type: "event", event: { kind: "boom" } });
    const badAck = await twin.collector.next((m) => m.type === "ack" && m.ok === false);
    assert.equal(badAck.error, "invalid_event");
    assert.equal(env.hub.seq, 2);

    // ping / pong
    send(twin.ws, { type: "ping", at: 123 });
    const pong = await twin.collector.next((m) => m.type === "pong");
    assert.equal(pong.echo, 123);
    assert.equal(pong.at, 1000);

    // 看门狗：两个实体 1000ms 内没心跳 → 离线通知
    env.advance(1001);
    const offlineIds = env.gateway.sweep().sort();
    assert.deepEqual(offlineIds, ["avatar.desk", "twin.whale"]);
    const offlineNotice = await twin.collector.next(
      (m) => m.type === "notice" && m.notice.kind === "adapter.offline" && m.notice.adapterId === "twin.whale",
    );
    assert.equal(offlineNotice.notice.at, 2001);
    assert.equal(env.hub.adapters().find((a) => a.id === "twin.whale")?.online, false);

    // ping 刷新心跳 → 恢复在线并广播 notice
    send(twin.ws, { type: "ping" });
    await twin.collector.next((m) => m.type === "pong");
    const onlineNotice = await avatar.collector.next(
      (m) => m.type === "notice" && m.notice.kind === "adapter.online" && m.notice.adapterId === "twin.whale",
    );
    assert.equal(onlineNotice.notice.at, 2001);
    assert.equal(env.hub.adapters().find((a) => a.id === "twin.whale")?.online, true);

    // 后接入的虚拟实体立即拿到最近一帧
    const late = await join(env.url, { role: "avatar", entityId: "avatar.late", caps: ["model"] });
    clients.push(late.ws);
    const lateFrame = await late.collector.next((m) => m.type === "frame");
    assert.equal(lateFrame.frame.seq, 2);
    assert.equal(lateFrame.frame.state.emotion, "happy");
  } finally {
    for (const ws of clients) ws.close();
    await env.cleanup();
  }
});

test("WS ha-bridge：命令下发/确认回执/失败/超时与设备匹配", async () => {
  const env = await setup({ commandTimeoutMs: 150 });
  const clients: WebSocket[] = [];
  try {
    const avatar = await join(env.url, { role: "avatar", entityId: "avatar.desk" });
    const bridge = await join(env.url, {
      role: "ha-bridge",
      entityId: "ha.home",
      caps: ["light", "lock", "sensor"],
      devices: ["light.living_room", "lock.front_door"],
    });
    clients.push(avatar.ws, bridge.ws);
    assert.equal(env.hub.adapters().find((a) => a.id === "ha.home")?.kind, "iot");

    // 命令白名单拒绝：bridge 不应收到 command
    const denied = await env.hub.dispatchCommand({ deviceId: "light.living_room", action: "gas.open" });
    assert.deepEqual(denied, { ok: false, reason: "not_allowed" });
    assert.equal(bridge.collector.messages.filter((m) => m.type === "command").length, 0);

    // 危险动作未确认
    const needConfirm = await env.hub.dispatchCommand({ deviceId: "lock.front_door", action: "lock.unlock" });
    assert.deepEqual(needConfirm, { ok: false, reason: "confirmation_required" });
    assert.equal(bridge.collector.messages.filter((m) => m.type === "command").length, 0);

    // 灯光命令 → bridge 收到 command 并回 command-result ok
    const lightDispatch = env.hub.dispatchCommand({
      deviceId: "light.living_room",
      action: "light.turn_on",
      args: { brightness: 180 },
    });
    const command1 = await bridge.collector.next((m) => m.type === "command");
    assert.equal(command1.command.id, "cmd-1");
    assert.equal(command1.command.action, "light.turn_on");
    assert.deepEqual(command1.command.args, { brightness: 180 });
    send(bridge.ws, { type: "command-result", id: "cmd-1", ok: true });
    const result1 = await lightDispatch;
    assert.ok(result1.ok);
    assert.equal(result1.id, "cmd-1");
    assert.deepEqual(result1.adapters, ["ha.home"]);
    const notice1 = await bridge.collector.next(
      (m) => m.type === "notice" && m.notice.kind === "command.result" && m.notice.commandId === "cmd-1",
    );
    assert.equal(notice1.notice.ok, true);
    assert.equal(avatar.collector.messages.filter((m) => m.type === "command").length, 0);

    // bridge 执行失败（ok=false + detail）
    const lockDispatch = env.hub.dispatchCommand({
      deviceId: "lock.front_door",
      action: "lock.unlock",
      confirmed: true,
    });
    const command2 = await bridge.collector.next((m) => m.type === "command" && m.command.id === "cmd-2");
    assert.equal(command2.command.confirmed, true);
    send(bridge.ws, { type: "command-result", id: "cmd-2", ok: false, detail: "Home Assistant 调用失败：boom" });
    const result2 = await lockDispatch;
    assert.deepEqual(result2, { ok: false, reason: "adapter_error", id: "cmd-2" });
    assert.equal(env.hub.errors, 1);
    const notice2 = await bridge.collector.next(
      (m) => m.type === "notice" && m.notice.kind === "command.result" && m.notice.commandId === "cmd-2",
    );
    assert.equal(notice2.notice.ok, false);
    assert.equal(notice2.notice.reason, "Home Assistant 调用失败：boom");

    // bridge 不回执 → 超时失败
    const timeoutDispatch = env.hub.dispatchCommand({ deviceId: "light.living_room", action: "light.turn_off" });
    const command3 = await bridge.collector.next((m) => m.type === "command" && m.command.id === "cmd-3");
    assert.equal(command3.command.action, "light.turn_off");
    const result3 = await timeoutDispatch;
    assert.deepEqual(result3, { ok: false, reason: "adapter_error", id: "cmd-3" });
    assert.equal(env.hub.errors, 2);

    // 未知设备不在 bridge devices 列表 → no_adapter，不下发
    const noAdapter = await env.hub.dispatchCommand({ deviceId: "light.unknown", action: "light.turn_on" });
    assert.deepEqual(noAdapter, { ok: false, reason: "no_adapter" });

    // 未知 command-result id → 错误提示
    send(bridge.ws, { type: "command-result", id: "ghost", ok: true });
    const unknownCommand = await bridge.collector.next((m) => m.type === "error" && m.error === "unknown_command");
    assert.match(unknownCommand.detail, /ghost/);
  } finally {
    for (const ws of clients) ws.close();
    await env.cleanup();
  }
});
