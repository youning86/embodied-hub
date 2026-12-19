/*! Copyright (c) 2026 youning86 and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

/**
 * Home Assistant 桥接实体：
 * - 以 WebSocket 实体（role=ha-bridge）接入具身中枢；
 * - 以 Home Assistant WebSocket API 连接 HA：读取实体列表、订阅 state_changed、执行 call_service；
 * - IoT 设备管理全部走 HA，中枢只看到统一的 DeviceEvent 与动作命令。
 */
import type { DeviceEvent } from "./protocol.ts";
import { ENTITY_PROTOCOL_VERSION, type HelloAckMessage } from "./ws-protocol.ts";

export type HaState = {
  entity_id?: string;
  state?: string;
  attributes?: Record<string, unknown> | null;
};

export type HaStateChangedData = {
  entity_id?: string;
  old_state?: HaState | null;
  new_state?: HaState | null;
};

export type HaBridgeOptions = {
  /** 中枢 WebSocket 地址，如 ws://127.0.0.1:8943 */
  hubUrl: string;
  /** Home Assistant 地址，如 http://homeassistant.local:8123 或 ws://.../api/websocket */
  homeAssistantUrl: string;
  /** Home Assistant 长期访问令牌 */
  token: string;
  /** 中枢共享 token（中枢开启 token 时必填） */
  hubToken?: string;
  /** 桥接实体在中枢中的 id，默认 ha.home */
  entityId?: string;
  /** 暴露给中枢的 HA 域，默认灯光/开关/场景/脚本/传感器/门锁/空调/媒体 */
  domains?: readonly string[];
  /** 可选：只暴露匹配的 entity_id（精确或 light.* 前缀） */
  include?: readonly string[];
  /** 可选：排除匹配的 entity_id（精确或 switch.* 前缀） */
  exclude?: readonly string[];
  /** 最多暴露多少个设备实体 */
  maxDevices?: number;
  requestTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  onLog?: (message: string) => void;
};

export const DEFAULT_HA_DOMAINS = [
  "light",
  "switch",
  "scene",
  "script",
  "sensor",
  "binary_sensor",
  "lock",
  "climate",
  "media_player",
] as const;

const PRESENCE_DEVICE_CLASSES = new Set(["occupancy", "motion", "presence", "door", "window"]);

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function domainOf(entityId: string): string {
  const index = entityId.indexOf(".");
  return index > 0 ? entityId.slice(0, index) : "";
}

export function normalizeHaWsUrl(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("Home Assistant 地址不能为空");
  const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  const url = new URL(normalized);
  if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol !== "ws:" && url.protocol !== "wss:") throw new Error("Home Assistant 地址必须是 http(s):// 或 ws(s)://");
  const pathname = url.pathname.replace(/\/+$/, "");
  if (!pathname.endsWith("/api/websocket")) url.pathname = `${pathname}/api/websocket`;
  return url.toString();
}

function matchesPattern(entityId: string, pattern: string): boolean {
  return entityId === pattern || (pattern.endsWith(".*") && entityId.startsWith(pattern.slice(0, -1)));
}

export function isHaEntityAllowed(
  entityId: string,
  domains: readonly string[] = DEFAULT_HA_DOMAINS,
  include?: readonly string[],
  exclude?: readonly string[],
): boolean {
  const domain = domainOf(entityId);
  if (!domain || !domains.includes(domain)) return false;
  if (exclude && exclude.some((pattern) => matchesPattern(entityId, pattern))) return false;
  if (include && include.length > 0 && !include.some((pattern) => matchesPattern(entityId, pattern))) return false;
  return true;
}

/** HA state_changed → 中枢 DeviceEvent；状态值未变化时返回 null 避免抖动。 */
export function mapHaStateChange(data: HaStateChangedData): DeviceEvent | null {
  const entityId = typeof data.entity_id === "string" ? data.entity_id.trim() : "";
  if (!entityId) return null;
  const next = data.new_state;
  if (!next || typeof next.state !== "string") return null;
  const prevState = data.old_state && typeof data.old_state.state === "string" ? data.old_state.state : undefined;
  if (prevState !== undefined && prevState === next.state) return null;
  const domain = domainOf(entityId);
  const attributes = next.attributes && typeof next.attributes === "object" ? next.attributes : {};
  const deviceClass = typeof attributes.device_class === "string" ? attributes.device_class : "";

  if (domain === "binary_sensor" && PRESENCE_DEVICE_CLASSES.has(deviceClass)) {
    return {
      deviceId: entityId,
      kind: "presence",
      payload: { present: next.state === "on", entityId, deviceClass },
    };
  }
  if (domain === "sensor" && deviceClass === "temperature") {
    const value = Number(next.state);
    if (Number.isFinite(value)) {
      return { deviceId: entityId, kind: "temperature", payload: { value, entityId } };
    }
  }
  return {
    deviceId: entityId,
    kind: "sensor",
    payload: { entityId, domain, state: next.state, ...(deviceClass ? { deviceClass } : {}) },
  };
}

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type HaPendingRequest = {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

const WS_OPEN = 1;

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

export class HaBridge {
  readonly #options: Required<Pick<HaBridgeOptions, "entityId" | "maxDevices" | "requestTimeoutMs" | "handshakeTimeoutMs" | "domains">> & HaBridgeOptions;
  readonly #domains: readonly string[];
  readonly #include: readonly string[];
  readonly #exclude: readonly string[];
  readonly #log: (message: string) => void;
  #ha: WebSocket | undefined;
  #hub: WebSocket | undefined;
  #started = false;
  #stopping = false;
  #devices: string[] = [];
  #haRequestId = 0;
  #haPending = new Map<number, HaPendingRequest>();
  #haAuth: Deferred<void> | undefined;
  #hubHello: Deferred<HelloAckMessage> | undefined;
  #startPromise: Promise<void> | undefined;

  constructor(options: HaBridgeOptions) {
    this.#options = {
      ...options,
      entityId: options.entityId && options.entityId.trim() ? options.entityId.trim() : "ha.home",
      maxDevices: options.maxDevices ?? 500,
      requestTimeoutMs: options.requestTimeoutMs ?? 10_000,
      handshakeTimeoutMs: options.handshakeTimeoutMs ?? 10_000,
      domains: options.domains ?? DEFAULT_HA_DOMAINS,
    };
    this.#domains = [...this.#options.domains];
    this.#include = options.include ? [...options.include] : [];
    this.#exclude = options.exclude ? [...options.exclude] : [];
    this.#log = options.onLog ?? (() => {});
  }

  get started(): boolean {
    return this.#started;
  }

  get devices(): string[] {
    return [...this.#devices];
  }

  start(): Promise<void> {
    if (this.#started) return Promise.resolve();
    if (this.#startPromise) return this.#startPromise;
    this.#stopping = false;
    this.#startPromise = this.#doStart().catch(async (error) => {
      await this.stop();
      throw error;
    });
    return this.#startPromise;
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    this.#started = false;
    this.#startPromise = undefined;
    this.#failHaPending(new Error("HA bridge stopped"));
    this.#haAuth?.reject(new Error("HA bridge stopped"));
    this.#haAuth = undefined;
    this.#hubHello?.reject(new Error("HA bridge stopped"));
    this.#hubHello = undefined;
    const ha = this.#ha;
    const hub = this.#hub;
    this.#ha = undefined;
    this.#hub = undefined;
    try {
      ha?.close();
    } catch {
      // 忽略关闭异常
    }
    try {
      hub?.close();
    } catch {
      // 忽略关闭异常
    }
    this.#devices = [];
  }

  async #doStart(): Promise<void> {
    // 1. 连接 Home Assistant 并认证
    const ha = new WebSocket(normalizeHaWsUrl(this.#options.homeAssistantUrl));
    this.#ha = ha;
    ha.addEventListener("message", (event) => this.#onHaMessage(String(event.data)));
    ha.addEventListener("close", (event) => {
      if (!this.#stopping) this.#log(`Home Assistant 连接关闭（${event.code}）`);
      this.#failHaPending(new Error("HA connection closed"));
      this.#haAuth?.reject(new Error("HA connection closed"));
    });
    ha.addEventListener("error", () => {
      this.#log("Home Assistant 连接错误");
    });

    const auth = deferred<void>();
    this.#haAuth = auth;
    const authTimer = setTimeout(() => auth.reject(new Error("Home Assistant 认证超时")), this.#options.handshakeTimeoutMs);
    authTimer.unref?.();
    try {
      await auth.promise;
    } finally {
      clearTimeout(authTimer);
      this.#haAuth = undefined;
    }
    this.#log("Home Assistant 认证成功");

    // 2. 读取实体列表并订阅状态变化
    const states = await this.#haRequest("get_states");
    const stateList = Array.isArray(states) ? (states as HaState[]) : [];
    const entityIds: string[] = [];
    for (const state of stateList) {
      if (!state || typeof state.entity_id !== "string") continue;
      const entityId = state.entity_id.trim();
      if (!isHaEntityAllowed(entityId, this.#domains, this.#include, this.#exclude)) continue;
      if (!entityIds.includes(entityId)) entityIds.push(entityId);
      if (entityIds.length >= this.#options.maxDevices) break;
    }
    this.#devices = entityIds;
    await this.#haRequest("subscribe_events", { event_type: "state_changed" });
    this.#log(`Home Assistant 已就绪：${this.#devices.length} 个设备实体`);

    // 3. 以 WebSocket 实体接入具身中枢
    const hub = new WebSocket(this.#options.hubUrl);
    this.#hub = hub;
    hub.addEventListener("message", (event) => this.#onHubMessage(String(event.data)));
    hub.addEventListener("close", (event) => {
      if (!this.#stopping) this.#log(`中枢连接关闭（${event.code}）`);
      this.#hubHello?.reject(new Error("hub connection closed"));
    });
    hub.addEventListener("error", () => {
      this.#log("中枢连接错误");
    });

    const helloAck = deferred<HelloAckMessage>();
    this.#hubHello = helloAck;
    const hubTimer = setTimeout(() => helloAck.reject(new Error("中枢握手超时")), this.#options.handshakeTimeoutMs);
    hubTimer.unref?.();
    try {
      await new Promise<void>((resolve, reject) => {
        if (hub.readyState === WS_OPEN) {
          resolve();
          return;
        }
        hub.addEventListener("open", () => resolve(), { once: true });
        hub.addEventListener("error", () => reject(new Error("无法连接中枢")), { once: true });
      });
      const hello = {
        type: "hello",
        protocol: ENTITY_PROTOCOL_VERSION,
        role: "ha-bridge",
        entityId: this.#options.entityId,
        caps: [...this.#domains],
        devices: [...this.#devices],
        ...(this.#options.hubToken ? { token: this.#options.hubToken } : {}),
      };
      if (!this.#sendJson(hub, hello)) throw new Error("发送 hello 失败");
      await helloAck.promise;
    } finally {
      clearTimeout(hubTimer);
      this.#hubHello = undefined;
    }
    this.#started = true;
    this.#log(`已作为 ${this.#options.entityId} 接入具身中枢：${this.#options.hubUrl}`);
  }

  #onHaMessage(raw: string): void {
    const msg = parseJsonObject(raw);
    if (!msg) return;
    switch (msg.type) {
      case "auth_required":
        this.#sendJson(this.#ha, { type: "auth", access_token: this.#options.token });
        return;
      case "auth_ok":
        this.#haAuth?.resolve();
        return;
      case "auth_invalid": {
        const message = typeof msg.message === "string" ? msg.message : "令牌无效";
        this.#failHaPending(new Error("Home Assistant 认证失败：" + message));
        this.#haAuth?.reject(new Error("Home Assistant 认证失败：" + message));
        return;
      }
      case "result": {
        const id = typeof msg.id === "number" ? msg.id : -1;
        const pending = this.#haPending.get(id);
        if (!pending) return;
        this.#haPending.delete(id);
        clearTimeout(pending.timer);
        if (msg.success === true) {
          pending.resolve(msg.result);
        } else {
          const err = msg.error && typeof msg.error === "object" ? (msg.error as Record<string, unknown>) : {};
          const detail = typeof err.message === "string" ? err.message : typeof err.code === "string" ? err.code : "unknown";
          pending.reject(new Error("Home Assistant 调用失败：" + detail));
        }
        return;
      }
      case "event": {
        if (msg.event && typeof msg.event === "object" && !Array.isArray(msg.event)) {
          this.#onHaEvent(msg.event as Record<string, unknown>);
        }
        return;
      }
      default:
        return;
    }
  }

  #onHaEvent(event: Record<string, unknown>): void {
    if (event.event_type !== "state_changed") return;
    const data = event.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const changed = data as HaStateChangedData;
    const entityId = typeof changed.entity_id === "string" ? changed.entity_id : "";
    if (!isHaEntityAllowed(entityId, this.#domains, this.#include, this.#exclude)) return;
    const mapped = mapHaStateChange(changed);
    if (!mapped) return;
    if (!this.#started) return;
    this.#sendJson(this.#hub, { type: "event", event: mapped });
  }

  #onHubMessage(raw: string): void {
    const msg = parseJsonObject(raw);
    if (!msg) return;
    if (!this.#started) {
      if (msg.type === "hello-ack") {
        const ack = msg as unknown as HelloAckMessage;
        if (ack.protocol !== ENTITY_PROTOCOL_VERSION) {
          this.#hubHello?.reject(new Error("中枢协议版本不匹配"));
          return;
        }
        this.#hubHello?.resolve(ack);
      } else if (msg.type === "error") {
        const detail = typeof msg.detail === "string" ? msg.detail : "";
        this.#hubHello?.reject(new Error(`中枢拒绝连接：${String(msg.error)}${detail ? "：" + detail : ""}`));
      }
      return;
    }
    if (msg.type === "command") void this.#handleHubCommand(msg.command);
  }

  async #handleHubCommand(command: unknown): Promise<void> {
    if (!command || typeof command !== "object" || Array.isArray(command)) return;
    const cmd = command as Record<string, unknown>;
    const id = typeof cmd.id === "string" ? cmd.id : "";
    if (!id) return;
    const deviceId = typeof cmd.deviceId === "string" ? cmd.deviceId : "";
    const action = typeof cmd.action === "string" ? cmd.action : "";
    try {
      const dot = action.indexOf(".");
      const domain = dot > 0 ? action.slice(0, dot) : "";
      const service = dot > 0 ? action.slice(dot + 1) : "";
      if (!deviceId || !domain || !service) throw new Error(`非法设备或动作：${deviceId} / ${action}`);
      const args = cmd.args && typeof cmd.args === "object" && !Array.isArray(cmd.args) ? (cmd.args as Record<string, unknown>) : undefined;
      await this.#haRequest("call_service", {
        domain,
        service,
        ...(args ? { service_data: args } : {}),
        target: { entity_id: deviceId },
      });
      this.#sendJson(this.#hub, { type: "command-result", id, ok: true });
    } catch (error) {
      this.#sendJson(this.#hub, { type: "command-result", id, ok: false, detail: errorText(error) });
    }
  }

  #haRequest(type: string, extra: Record<string, unknown> = {}): Promise<unknown> {
    const ha = this.#ha;
    if (!ha) return Promise.reject(new Error("Home Assistant 未连接"));
    const id = ++this.#haRequestId;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#haPending.delete(id);
        reject(new Error(`Home Assistant 请求超时：${type}`));
      }, this.#options.requestTimeoutMs);
      timer.unref?.();
      this.#haPending.set(id, { resolve, reject, timer });
      if (!this.#sendJson(ha, { id, type, ...extra })) {
        clearTimeout(timer);
        this.#haPending.delete(id);
        reject(new Error("Home Assistant 未连接"));
      }
    });
  }

  #failHaPending(error: Error): void {
    for (const [id, pending] of [...this.#haPending.entries()]) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.#haPending.delete(id);
    }
  }

  #sendJson(socket: WebSocket | undefined, payload: unknown): boolean {
    if (!socket || socket.readyState !== WS_OPEN) return false;
    try {
      socket.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }
}
