/*! Copyright (c) 2026 youning86 and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EmbodiedHub, type FrameListener, type HubAdapter } from "../src/hub.ts";
import { MockAvatarAdapter, MockIotAdapter, MockTwinAdapter } from "../src/mock.ts";
import { NEUTRAL_VECTOR, type PerformanceFrame } from "../src/protocol.ts";

function makeHub() {
  let clock = 1000;
  const hub = new EmbodiedHub({
    now: () => clock,
    heartbeatTimeoutMs: 5000,
    policy: { allowed: ["light.*", "lock.*", "scene.*"], requireConfirm: ["lock.*"], maxCommandsPerMinute: 2 },
  });
  return {
    hub,
    now: () => clock,
    advance(ms: number) {
      clock += ms;
    },
  };
}

test("注册适配器、能力汇总与重复 id 拒绝", async () => {
  const { hub } = makeHub();
  const avatar = new MockAvatarAdapter("avatar.console", ["expression", "lipsync"]);
  const twin = new MockTwinAdapter("twin.desk", ["desk-whale"], ["led", "servo"]);
  const iot = new MockIotAdapter("iot.home", ["lamp", "door"], ["light", "lock"]);
  const offAvatar = hub.registerAdapter(avatar);
  hub.registerAdapter(twin);
  hub.registerAdapter(iot);
  assert.throws(() => hub.registerAdapter(new MockAvatarAdapter("avatar.console")), /重复/);
  assert.throws(() => hub.registerAdapter({ id: "x", kind: "nope" as never }), /不支持/);
  assert.throws(() => hub.registerAdapter({ id: " ", kind: "avatar" }), /不能为空/);

  const caps = hub.capabilities();
  assert.deepEqual(caps.avatar, [{ id: "avatar.console", online: true, caps: ["expression", "lipsync"] }]);
  assert.deepEqual(caps.twin.map((x) => x.id), ["twin.desk"]);
  assert.deepEqual(caps.iot.map((x) => x.id), ["iot.home"]);
  assert.deepEqual(hub.adapters().find((x) => x.id === "iot.home"), {
    id: "iot.home",
    kind: "iot",
    caps: ["light", "lock"],
    devices: ["lamp", "door"],
    online: true,
    lastSeen: 1000,
  });

  offAvatar();
  assert.equal(hub.adapters().some((x) => x.id === "avatar.console"), false);
  assert.equal(hub.unregisterAdapter("twin.desk"), true);
  assert.equal(hub.unregisterAdapter("twin.desk"), false);
});

test("publish 广播帧给适配器与订阅者，序号递增", async () => {
  const { hub } = makeHub();
  const avatar = new MockAvatarAdapter("avatar.console");
  const twin = new MockTwinAdapter("twin.desk");
  hub.registerAdapter(avatar);
  hub.registerAdapter(twin);
  const seen: PerformanceFrame[] = [];
  const unsubscribe = hub.subscribe((frame) => {
    seen.push(frame);
  });

  assert.equal(hub.frame(), undefined);
  assert.equal(hub.seq, 0);

  const first = await hub.publish({
    motion: [{ channel: "head.nod", amount: 2, durationMs: 600 }],
    speech: { text: "  我在。  " },
  });
  assert.equal(first.protocol, 1);
  assert.equal(first.seq, 1);
  assert.equal(first.at, 1000);
  assert.equal(first.state.emotion, "neutral");
  assert.deepEqual(first.motion, [{ channel: "head.nod", amount: 1, durationMs: 600 }]);
  assert.deepEqual(first.speech, { text: "我在。" });
  assert.equal(avatar.frames.length, 1);
  assert.equal(twin.frames[0], first);
  assert.equal(seen[0], first);
  assert.equal(hub.frame(), first);

  const second = await hub.publish();
  assert.equal(second.seq, 2);
  assert.equal("speech" in second, false);
  assert.equal(avatar.frames.length, 2);

  unsubscribe();
  await hub.publish();
  assert.equal(seen.length, 2);
  assert.deepEqual(hub.status().adapters.map((a) => a.id), ["avatar.console", "twin.desk"]);
  assert.equal(hub.status().seq, 3);
});

test("ingest 设备事件驱动状态并广播；say 变成语音", async () => {
  const { hub } = makeHub();
  const twin = new MockTwinAdapter("twin.desk");
  const avatar = new MockAvatarAdapter("avatar.console");
  hub.registerAdapter(twin);
  hub.registerAdapter(avatar);

  const touch = await hub.ingest({ deviceId: "desk-whale", kind: "touch", payload: { part: "head" } });
  assert.equal(touch.ok, true);
  assert.ok(touch.ok);
  assert.equal(touch.seq, 1);
  assert.equal(touch.state.valence, 0.63);
  assert.equal(touch.state.warmth, 0.58);
  assert.equal(touch.emotion, "happy");
  assert.equal(avatar.frames[0].state.emotion, "happy");
  assert.equal(hub.state().valence, 0.63);
  assert.equal(hub.frame()?.seq, 1);

  const say = await hub.ingest({ deviceId: "desk-whale", kind: "say", payload: { text: "  主人回来啦  " } });
  assert.ok(say.ok);
  assert.equal(say.seq, 2);
  assert.equal(avatar.frames[1].speech?.text, "主人回来啦");
  assert.equal(avatar.frames[1].state.vector.warmth, 0.6);

  const before = hub.seq;
  const invalid = await hub.ingest({ deviceId: "", kind: "touch" });
  assert.deepEqual(invalid, { ok: false, reason: "invalid_event" });
  const unknownKind = await hub.ingest({ deviceId: "desk-whale", kind: "boom" });
  assert.deepEqual(unknownKind, { ok: false, reason: "invalid_event" });
  assert.equal(hub.seq, before);
});

test("adjustState 叠加增量、限幅与投影", async () => {
  const { hub } = makeHub();
  const frame = await hub.adjustState(
    { valence: 0.2, energy: 0.15 },
    { speech: { text: "开心" }, motion: [{ channel: "tail.wag", amount: 0.6, durationMs: 800 }] },
  );
  assert.equal(frame.state.vector.valence, 0.75);
  assert.equal(frame.state.vector.energy, 0.75);
  assert.equal(frame.state.emotion, "happy");
  assert.equal(frame.speech?.text, "开心");
  assert.equal(frame.motion[0].channel, "tail.wag");

  const clamped = await hub.adjustState({ energy: 99, fatigue: -99 });
  assert.equal(clamped.state.vector.energy, 1);
  assert.equal(clamped.state.vector.fatigue, 0);
  assert.deepEqual(hub.state(), clamped.state.vector);
});

test("心跳与看门狗：超时离线、恢复上线并通知", async () => {
  const { hub, advance } = makeHub();
  const avatar = new MockAvatarAdapter("avatar.console");
  const twin = new MockTwinAdapter("twin.desk");
  hub.registerAdapter(avatar);
  hub.registerAdapter(twin);

  assert.equal(hub.heartbeat("ghost"), false);
  advance(5000);
  assert.deepEqual(hub.tick(), []);
  assert.equal(hub.adapters().find((a) => a.id === "twin.desk")?.online, true);

  advance(1);
  assert.deepEqual(hub.tick().sort(), ["avatar.console", "twin.desk"]);
  assert.deepEqual(hub.tick(), []);
  assert.equal(hub.adapters().find((a) => a.id === "twin.desk")?.online, false);
  assert.deepEqual(avatar.notices, [
    { kind: "adapter.offline", adapterId: "avatar.console", at: 6001 },
    { kind: "adapter.offline", adapterId: "twin.desk", at: 6001 },
  ]);

  assert.equal(hub.heartbeat("twin.desk", 7000), true);
  const twinView = hub.adapters().find((a) => a.id === "twin.desk");
  assert.equal(twinView?.online, true);
  assert.equal(twinView?.lastSeen, 7000);
  assert.deepEqual(twin.notices, [
    { kind: "adapter.offline", adapterId: "avatar.console", at: 6001 },
    { kind: "adapter.offline", adapterId: "twin.desk", at: 6001 },
    { kind: "adapter.online", adapterId: "twin.desk", at: 7000 },
  ]);
  assert.equal(hub.heartbeat("twin.desk"), true);
  assert.equal(twin.notices.length, 3);
});

test("适配器异常隔离：onFrame 抛错不影响其他适配器，只累计 errors", async () => {
  const { hub } = makeHub();
  const bad: HubAdapter = {
    id: "avatar.bad",
    kind: "avatar",
    onFrame() {
      throw new Error("boom");
    },
  };
  const good = new MockAvatarAdapter("avatar.good");
  hub.registerAdapter(bad);
  hub.registerAdapter(good);
  const frame = await hub.publish();
  assert.equal(good.frames[0], frame);
  assert.equal(hub.errors, 1);

  hub.subscribe(() => {
    throw new Error("listener boom");
  });
  const still = await hub.publish();
  assert.equal(good.frames[1], still);
  assert.equal(hub.errors, 3);
});

test("IoT 命令：白名单、确认、路由、限频与失败处理", async () => {
  const { hub, advance } = makeHub();
  const iot = new MockIotAdapter("iot.home", ["lamp", "door"]);
  const other = new MockIotAdapter("iot.other", ["fan"]);
  const twin = new MockTwinAdapter("twin.desk", ["lamp"]);
  hub.registerAdapter(iot);
  hub.registerAdapter(other);
  hub.registerAdapter(twin);

  assert.deepEqual(await hub.dispatchCommand({ action: "light.set" }), {
    ok: false,
    reason: "invalid_command",
  });
  assert.deepEqual(await hub.dispatchCommand({ deviceId: "lamp", action: "gas.open" }), {
    ok: false,
    reason: "not_allowed",
  });
  assert.deepEqual(await hub.dispatchCommand({ deviceId: "door", action: "lock.unlock" }), {
    ok: false,
    reason: "confirmation_required",
  });
  assert.equal(iot.commands.length, 0);

  const unlocked = await hub.dispatchCommand({
    deviceId: "door",
    action: "lock.unlock",
    confirmed: true,
    args: { reason: "回家" },
  });
  assert.ok(unlocked.ok);
  assert.equal(unlocked.id, "cmd-1");
  assert.deepEqual(unlocked.adapters, ["iot.home"]);
  assert.deepEqual(unlocked.command, {
    id: "cmd-1",
    deviceId: "door",
    action: "lock.unlock",
    confirmed: true,
    issuedAt: 1000,
    args: { reason: "回家" },
  });
  assert.equal(iot.commands.length, 1);
  assert.equal(other.commands.length, 0);
  assert.equal(twin.frames.length, 0);
  assert.deepEqual(iot.notices, [
    { kind: "command.result", adapterId: "iot.home", commandId: "cmd-1", ok: true },
  ]);

  const light = await hub.dispatchCommand({
    id: "light-1",
    deviceId: "lamp",
    action: "light.set",
    args: { brightness: 0.6 },
  });
  assert.ok(light.ok);
  assert.equal(light.id, "light-1");
  assert.equal(light.command.issuedAt, 1000);

  advance(60_000);
  const scene = await hub.dispatchCommand({ deviceId: "lamp", action: "scene.morning" });
  assert.ok(scene.ok);
  assert.equal(scene.id, "cmd-2");

  // 同一设备 1 分钟窗口内已有 1 条（scene），第 2 条仍放行
  const secondLight = await hub.dispatchCommand({ deviceId: "lamp", action: "light.set" });
  assert.ok(secondLight.ok);
  assert.equal(secondLight.id, "cmd-3");

  // 第 3 条触发限频（maxCommandsPerMinute=2）
  assert.deepEqual(await hub.dispatchCommand({ deviceId: "lamp", action: "light.set" }), {
    ok: false,
    reason: "rate_limited",
  });

  const noAdapter = await hub.dispatchCommand({ deviceId: "kitchen", action: "light.set" });
  assert.deepEqual(noAdapter, { ok: false, reason: "no_adapter" });

  // 离线设备不再接收命令
  advance(6000);
  hub.tick();
  assert.deepEqual(await hub.dispatchCommand({ deviceId: "lamp", action: "light.set" }), {
    ok: false,
    reason: "no_adapter",
  });
});

test("IoT 适配器抛错：返回 adapter_error 并广播失败通知", async () => {
  const { hub } = makeHub();
  const failing: HubAdapter = {
    id: "iot.fail",
    kind: "iot",
    devices: ["lamp"],
    onCommand() {
      throw new Error("device offline");
    },
    onNotice(notice) {
      notices.push(notice);
    },
  };
  const notices: unknown[] = [];
  hub.registerAdapter(failing);
  const result = await hub.dispatchCommand({ deviceId: "lamp", action: "light.set" });
  assert.deepEqual(result, { ok: false, reason: "adapter_error", id: "cmd-1" });
  assert.equal(hub.errors, 1);
  assert.deepEqual(notices, [
    { kind: "command.result", adapterId: "iot.fail", commandId: "cmd-1", ok: false, reason: "device offline" },
  ]);
});

test("通配设备所有权：iot 适配器 devices 含 * 可接收任意设备命令", async () => {
  const { hub } = makeHub();
  const wildcard = new MockIotAdapter("iot.bridge", ["*"]);
  hub.registerAdapter(wildcard);
  const result = await hub.dispatchCommand({ deviceId: "bedroom.fan", action: "light.set", args: { on: true } });
  assert.ok(result.ok);
  assert.deepEqual(result.adapters, ["iot.bridge"]);
  assert.equal(wildcard.commands[0].deviceId, "bedroom.fan");
  assert.deepEqual(wildcard.commands[0].args, { on: true });
});

test("status 摘要与初始状态覆盖", () => {
  const hub = new EmbodiedHub({
    now: () => 42,
    initial: { valence: 0.7, arousal: 0.6, energy: 0.8 },
  });
  const status = hub.status();
  assert.equal(status.protocol, 1);
  assert.equal(status.seq, 0);
  assert.equal(status.emotion, "happy");
  assert.equal(status.errors, 0);
  assert.equal(status.vector.energy, 0.8);
  assert.equal(status.vector.focus, NEUTRAL_VECTOR.focus);
  assert.deepEqual(hub.policy.allowed, []);
  assert.equal(hub.policy.maxCommandsPerMinute, 60);
});
