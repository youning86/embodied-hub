/*! Copyright (c) 2026 youning86 and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { WebSocketServer, WebSocket } from "ws";
import { EmbodiedHub } from "../src/hub.ts";
import { HubWsGateway } from "../src/ws-server.ts";
import {
  DEFAULT_HA_DOMAINS,
  HaBridge,
  isHaEntityAllowed,
  mapHaStateChange,
  normalizeHaWsUrl,
  type HaState,
} from "../src/ha-bridge.ts";

type Json = Record<string, any>;

test("HA 地址规范化为 /api/websocket 的 ws(s) URL", () => {
  assert.equal(normalizeHaWsUrl("http://127.0.0.1:8123"), "ws://127.0.0.1:8123/api/websocket");
  assert.equal(normalizeHaWsUrl("http://127.0.0.1:8123/"), "ws://127.0.0.1:8123/api/websocket");
  assert.equal(normalizeHaWsUrl("https://ha.example.com"), "wss://ha.example.com/api/websocket");
  assert.equal(normalizeHaWsUrl("127.0.0.1:8123"), "ws://127.0.0.1:8123/api/websocket");
  assert.equal(normalizeHaWsUrl("ws://127.0.0.1:8123/api/websocket"), "ws://127.0.0.1:8123/api/websocket");
  assert.throws(() => normalizeHaWsUrl("ftp://ha"), /必须是/);
  assert.throws(() => normalizeHaWsUrl("  "), /不能为空/);
});

test("HA 实体过滤：域、include、exclude", () => {
  assert.equal(isHaEntityAllowed("light.living_room", DEFAULT_HA_DOMAINS), true);
  assert.equal(isHaEntityAllowed("camera.entry", DEFAULT_HA_DOMAINS), false);
  assert.equal(isHaEntityAllowed("sensor.temp", ["sensor"]), true);
  assert.equal(isHaEntityAllowed("switch.fan", ["sensor"]), false);
  assert.equal(isHaEntityAllowed("light.living_room", DEFAULT_HA_DOMAINS, ["light.*"]), true);
  assert.equal(isHaEntityAllowed("switch.fan", DEFAULT_HA_DOMAINS, ["light.*"]), false);
  assert.equal(isHaEntityAllowed("light.living_room", DEFAULT_HA_DOMAINS, [], ["light.*"]), false);
  assert.equal(isHaEntityAllowed("bed_light", DEFAULT_HA_DOMAINS, undefined, ["light.living_room"]), false);
  assert.equal(isHaEntityAllowed("sensor.hidden", DEFAULT_HA_DOMAINS, undefined, ["sensor.hidden"]), false);
  assert.equal(isHaEntityAllowed("no_dot", DEFAULT_HA_DOMAINS), false);
});

test("HA state_changed → DeviceEvent 映射", () => {
  const temperature = mapHaStateChange({
    entity_id: "sensor.temperature",
    old_state: { entity_id: "sensor.temperature", state: "24.5" },
    new_state: { entity_id: "sensor.temperature", state: "38", attributes: { device_class: "temperature" } },
  });
  assert.deepEqual(temperature, {
    deviceId: "sensor.temperature",
    kind: "temperature",
    payload: { value: 38, entityId: "sensor.temperature" },
  });

  const presence = mapHaStateChange({
    entity_id: "binary_sensor.hall",
    old_state: { state: "off" },
    new_state: { state: "on", attributes: { device_class: "occupancy" } },
  });
  assert.deepEqual(presence, {
    deviceId: "binary_sensor.hall",
    kind: "presence",
    payload: { present: true, entityId: "binary_sensor.hall", deviceClass: "occupancy" },
  });

  const generic = mapHaStateChange({
    entity_id: "light.living_room",
    old_state: { state: "off" },
    new_state: { state: "on", attributes: { brightness: 180 } },
  });
  assert.deepEqual(generic, {
    deviceId: "light.living_room",
    kind: "sensor",
    payload: { entityId: "light.living_room", domain: "light", state: "on" },
  });

  // 状态值没变、缺 new_state、缺 entity_id 都跳过
  assert.equal(
    mapHaStateChange({
      entity_id: "sensor.temperature",
      old_state: { state: "38" },
      new_state: { state: "38", attributes: { device_class: "temperature" } },
    }),
    null,
  );
  assert.equal(mapHaStateChange({ entity_id: "sensor.temperature", old_state: { state: "1" }, new_state: null }), null);
  assert.equal(mapHaStateChange({ new_state: { state: "on" } }), null);
});

type FakeHaOptions = { token?: string };

class FakeHa {
  readonly #options: FakeHaOptions;
  #wss: WebSocketServer | undefined;
  #port = 0;
  readonly calls: Json[] = [];
  readonly #states: HaState[];
  failNextCall = false;
  readonly #sockets = new Set<WebSocket>();

  constructor(options: FakeHaOptions = {}) {
    this.#options = options;
    this.#states = [
      { entity_id: "light.living_room", state: "off", attributes: { friendly_name: "客厅灯" } },
      { entity_id: "switch.fan", state: "off", attributes: {} },
      { entity_id: "sensor.temperature", state: "24.5", attributes: { device_class: "temperature" } },
      { entity_id: "binary_sensor.hall", state: "off", attributes: { device_class: "occupancy" } },
      { entity_id: "media_player.tv", state: "idle", attributes: {} },
      { entity_id: "camera.entry", state: "idle", attributes: {} },
      { entity_id: "sensor.hidden", state: "1", attributes: {} },
    ];
  }

  get url(): string {
    return `http://127.0.0.1:${this.#port}`;
  }

  async start(): Promise<void> {
    this.#wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => this.#wss!.once("listening", () => resolve()));
    const address = this.#wss.address();
    this.#port = typeof address === "object" && address ? address.port : 0;
    this.#wss.on("connection", (socket) => {
      this.#sockets.add(socket);
      socket.on("close", () => this.#sockets.delete(socket));
      socket.send(JSON.stringify({ type: "auth_required", ha_version: "2026.1.0" }));
      socket.on("message", (data) => {
        let msg: Json;
        try {
          msg = JSON.parse(String(data)) as Json;
        } catch {
          return;
        }
        if (msg.type === "auth") {
          const ok = msg.access_token === (this.#options.token ?? "ha-token");
          socket.send(JSON.stringify(ok ? { type: "auth_ok", ha_version: "2026.1.0" } : { type: "auth_invalid", message: "Invalid access token" }));
          return;
        }
        if (msg.type === "get_states") {
          socket.send(JSON.stringify({ id: msg.id, type: "result", success: true, result: this.#states }));
          return;
        }
        if (msg.type === "subscribe_events") {
          socket.send(JSON.stringify({ id: msg.id, type: "result", success: true, result: null }));
          return;
        }
        if (msg.type === "call_service") {
          this.calls.push(msg);
          if (this.failNextCall) {
            this.failNextCall = false;
            socket.send(JSON.stringify({ id: msg.id, type: "result", success: false, error: { code: "home_assistant_error", message: "boom" } }));
          } else {
            socket.send(JSON.stringify({ id: msg.id, type: "result", success: true, result: { context: { id: "ctx" } } }));
          }
        }
      });
    });
  }

  pushState(entityId: string, oldState: string, newState: HaState): void {
    const payload = {
      id: 2,
      type: "event",
      event: {
        event_type: "state_changed",
        data: {
          entity_id: entityId,
          old_state: { entity_id: entityId, state: oldState },
          new_state: newState,
        },
      },
    };
    for (const socket of this.#sockets) socket.send(JSON.stringify(payload));
  }

  async stop(): Promise<void> {
    for (const socket of this.#sockets) socket.terminate();
    await new Promise<void>((resolve) => this.#wss?.close(() => resolve()) ?? resolve());
    this.#wss = undefined;
  }
}

async function until(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("等待条件超时");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("HA 桥接端到端：发现设备、状态事件入中枢、命令回 HA 并回执", async () => {
  const ha = new FakeHa();
  await ha.start();
  const hub = new EmbodiedHub({
    policy: { allowed: ["light.*", "switch.*"], requireConfirm: [], maxCommandsPerMinute: 30 },
  });
  const gateway = new HubWsGateway({
    hub,
    port: 0,
    host: "127.0.0.1",
    token: "hub-secret",
    watchdogIntervalMs: 0,
    onLog: () => {},
  });
  const address = await gateway.start();
  const logs: string[] = [];
  const bridge = new HaBridge({
    hubUrl: address.url,
    hubToken: "hub-secret",
    homeAssistantUrl: ha.url,
    token: "ha-token",
    entityId: "ha.home",
    exclude: ["sensor.hidden"],
    onLog: (message) => logs.push(message),
  });
  try {
    await bridge.start();
    await until(() => hub.adapters().some((adapter) => adapter.id === "ha.home"));

    const expectedDevices = [
      "light.living_room",
      "switch.fan",
      "sensor.temperature",
      "binary_sensor.hall",
      "media_player.tv",
    ];
    assert.deepEqual(bridge.devices, expectedDevices);
    const hubView = hub.adapters().find((adapter) => adapter.id === "ha.home");
    assert.equal(hubView?.kind, "iot");
    assert.deepEqual(hubView?.devices, expectedDevices);
    assert.equal(hubView?.online, true);

    // HA 温度变化 → 中枢情绪向量变化并广播（这里没有 avatar，仅检查向量）
    const beforeThermal = hub.state().thermal;
    ha.pushState("sensor.temperature", "24.5", {
      entity_id: "sensor.temperature",
      state: "38",
      attributes: { device_class: "temperature", unit_of_measurement: "°C" },
    });
    await until(() => hub.seq === 1);
    assert.equal(hub.state().thermal, beforeThermal + 0.15);
    assert.equal(hub.state().fatigue, 0.2);
    assert.equal(hub.state().energy, 0.56);

    // 存在传感器 → presence
    const beforeCuriosity = hub.state().curiosity;
    ha.pushState("binary_sensor.hall", "off", {
      entity_id: "binary_sensor.hall",
      state: "on",
      attributes: { device_class: "occupancy" },
    });
    await until(() => hub.seq === 2);
    assert.equal(hub.state().curiosity, beforeCuriosity + 0.08);
    assert.equal(hub.state().warmth, 0.58);

    // 非白名单域 / 被排除实体 / 未变化状态 → 不入中枢
    ha.pushState("camera.entry", "idle", { entity_id: "camera.entry", state: "streaming" });
    ha.pushState("sensor.hidden", "1", { entity_id: "sensor.hidden", state: "2" });
    ha.pushState("sensor.temperature", "38", {
      entity_id: "sensor.temperature",
      state: "38",
      attributes: { device_class: "temperature" },
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(hub.seq, 2);

    // 中枢命令 → HA call_service → command-result → dispatch 成功
    const lightResult = await hub.dispatchCommand({
      deviceId: "light.living_room",
      action: "light.turn_on",
      args: { brightness: 180, color_temp_kelvin: 2700 },
    });
    assert.ok(lightResult.ok);
    assert.equal(lightResult.id, "cmd-1");
    assert.deepEqual(lightResult.adapters, ["ha.home"]);
    assert.equal(ha.calls.length, 1);
    assert.equal(ha.calls[0].type, "call_service");
    assert.equal(ha.calls[0].domain, "light");
    assert.equal(ha.calls[0].service, "turn_on");
    assert.deepEqual(ha.calls[0].service_data, { brightness: 180, color_temp_kelvin: 2700 });
    assert.deepEqual(ha.calls[0].target, { entity_id: "light.living_room" });

    // HA 返回失败 → 中枢得到 adapter_error，桥接不崩
    ha.failNextCall = true;
    const fanResult = await hub.dispatchCommand({ deviceId: "switch.fan", action: "switch.toggle" });
    assert.deepEqual(fanResult, { ok: false, reason: "adapter_error", id: "cmd-2" });
    assert.equal(hub.errors, 1);
    assert.equal(ha.calls.length, 2);
    assert.equal(ha.calls[1].domain, "switch");
    assert.equal(ha.calls[1].service, "toggle");
    assert.equal(ha.calls[1].service_data, undefined);

    // 未发现的设备 → no_adapter，不调 HA
    const unknownResult = await hub.dispatchCommand({ deviceId: "light.unknown", action: "light.turn_on" });
    assert.deepEqual(unknownResult, { ok: false, reason: "no_adapter" });
    assert.equal(ha.calls.length, 2);
  } finally {
    await bridge.stop().catch(() => {});
    await gateway.close();
    await ha.stop();
  }
});

test("HA 桥接认证失败：start 拒绝并清理", async () => {
  const ha = new FakeHa({ token: "correct-token" });
  await ha.start();
  const hub = new EmbodiedHub();
  const gateway = new HubWsGateway({ hub, port: 0, watchdogIntervalMs: 0, onLog: () => {} });
  const address = await gateway.start();
  const bridge = new HaBridge({
    hubUrl: address.url,
    homeAssistantUrl: ha.url,
    token: "wrong-token",
    handshakeTimeoutMs: 1000,
    onLog: () => {},
  });
  try {
    await assert.rejects(bridge.start(), /认证失败|认证超时/);
    assert.equal(bridge.started, false);
    assert.equal(hub.adapters().length, 0);
    assert.deepEqual(bridge.devices, []);
  } finally {
    await bridge.stop().catch(() => {});
    await gateway.close();
    await ha.stop();
  }
});
