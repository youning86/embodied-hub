/*! Copyright (c) 2026 youning86 and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

/**
 * 具身中枢核心：
 * - 持有唯一一份 12 维情绪状态；
 * - 把状态 + 语义动作 + 语音打成 PerformanceFrame 广播给所有适配器；
 * - 接收设备事件（触摸/温度/按键/在座/语音）并驱动状态；
 * - 按最小权限策略把 IoT 命令路由给在线设备适配器；
 * - 心跳/离线看门狗：适配器超时未心跳标记离线并广播通知。
 */
import {
  applyDelta,
  applyDeviceEvent,
  createFrame,
  NEUTRAL_VECTOR,
  PROTOCOL_VERSION,
  sanitizeDeviceEvent,
  sanitizeVector,
  type DeviceCommandInput,
  type DeviceEvent,
  type DispatchedCommand,
  type Emotion,
  type Gaze,
  type Intent,
  type MotionCue,
  type PerformanceFrame,
  type Pose,
  type SpeechCue,
  type StatePatch,
  type StateVector,
} from "./protocol.ts";
import {
  deviceMatches,
  evaluateIotPolicy,
  sanitizePolicy,
  validateCommand,
  type IotPolicy,
  type PolicyVerdict,
} from "./policy.ts";

export const ADAPTER_KINDS = ["avatar", "twin", "iot"] as const;
export type AdapterKind = (typeof ADAPTER_KINDS)[number];

export type HubNotice =
  | { kind: "adapter.online"; adapterId: string; at: number }
  | { kind: "adapter.offline"; adapterId: string; at: number }
  | { kind: "command.result"; adapterId: string; commandId: string; ok: boolean; reason?: string };

/** 适配器契约：头像(avatar)、物理孪生(twin)、IoT(iot) 都只依赖中枢广播的帧与少量回调。 */
export type HubAdapter = {
  readonly id: string;
  readonly kind: AdapterKind;
  /** 能力声明（如 expression / lipsync / wardrobe / servo / led）。 */
  readonly caps?: readonly string[];
  /** 仅 iot 适配器使用：负责的 deviceId 列表；"*" 表示全部。 */
  readonly devices?: readonly string[];
  onFrame?(frame: PerformanceFrame): void | Promise<void>;
  onNotice?(notice: HubNotice): void | Promise<void>;
  onCommand?(command: DispatchedCommand): void | Promise<void>;
};

export type FrameInput = {
  motion?: readonly MotionCue[] | unknown;
  speech?: SpeechCue | null;
  gaze?: { x?: number; y?: number };
  emotion?: Emotion;
  pose?: Pose;
  intent?: Intent;
};

export type HubOptions = {
  now?: () => number;
  heartbeatTimeoutMs?: number;
  initial?: StatePatch;
  policy?: Partial<IotPolicy>;
};

export type IngestResult =
  | { ok: true; seq: number; state: StateVector; emotion: Emotion }
  | { ok: false; reason: "invalid_event" };

export type DispatchResult =
  | { ok: true; id: string; adapters: string[]; command: DispatchedCommand }
  | {
      ok: false;
      reason:
        | "invalid_command"
        | "not_allowed"
        | "confirmation_required"
        | "rate_limited"
        | "no_adapter"
        | "adapter_error";
      id?: string;
    };

export type AdapterView = {
  id: string;
  kind: AdapterKind;
  caps: string[];
  devices: string[];
  online: boolean;
  lastSeen: number;
};

export type FrameListener = (frame: PerformanceFrame) => void | Promise<void>;

type AdapterEntry = {
  adapter: HubAdapter;
  caps: string[];
  devices: string[];
  online: boolean;
  lastSeen: number;
};

const DEFAULT_HEARTBEAT_TIMEOUT_MS = 15_000;
const RATE_WINDOW_MS = 60_000;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class EmbodiedHub {
  readonly #adapters = new Map<string, AdapterEntry>();
  readonly #listeners = new Set<FrameListener>();
  readonly #commandTimes = new Map<string, number[]>();
  readonly #now: () => number;
  readonly #heartbeatTimeoutMs: number;
  readonly #policy: Required<IotPolicy>;
  #vector: StateVector;
  #seq = 0;
  #lastFrame: PerformanceFrame | undefined;
  #commandCounter = 0;
  #errors = 0;

  constructor(options: HubOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
    const timeout = Number(options.heartbeatTimeoutMs);
    this.#heartbeatTimeoutMs = Number.isFinite(timeout) && timeout >= 1000 ? timeout : DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.#vector = options.initial ? sanitizeVector({ ...NEUTRAL_VECTOR, ...options.initial }) : { ...NEUTRAL_VECTOR };
    this.#policy = sanitizePolicy(options.policy ?? {});
  }

  get policy(): Required<IotPolicy> {
    return { ...this.#policy, allowed: [...this.#policy.allowed], requireConfirm: [...this.#policy.requireConfirm] };
  }

  get errors(): number {
    return this.#errors;
  }

  get heartbeatTimeoutMs(): number {
    return this.#heartbeatTimeoutMs;
  }

  get seq(): number {
    return this.#seq;
  }

  /** 当前状态向量副本。 */
  state(): StateVector {
    return { ...this.#vector };
  }

  /** 最近一次广播的帧。 */
  frame(): PerformanceFrame | undefined {
    return this.#lastFrame;
  }

  adapters(): AdapterView[] {
    return [...this.#adapters.values()].map((entry) => ({
      id: entry.adapter.id,
      kind: entry.adapter.kind,
      caps: [...entry.caps],
      devices: [...entry.devices],
      online: entry.online,
      lastSeen: entry.lastSeen,
    }));
  }

  capabilities(): Record<AdapterKind, Array<{ id: string; online: boolean; caps: string[] }>> {
    const out: Record<AdapterKind, Array<{ id: string; online: boolean; caps: string[] }>> = {
      avatar: [],
      twin: [],
      iot: [],
    };
    for (const entry of this.#adapters.values()) {
      out[entry.adapter.kind].push({ id: entry.adapter.id, online: entry.online, caps: [...entry.caps] });
    }
    return out;
  }

  /** 注册适配器；返回注销函数。id 重复会抛错。 */
  registerAdapter(adapter: HubAdapter): () => void {
    if (!adapter || typeof adapter !== "object") throw new Error("adapter 必须是对象");
    if (typeof adapter.id !== "string" || !adapter.id.trim()) throw new Error("adapter.id 不能为空");
    if (!(ADAPTER_KINDS as readonly string[]).includes(adapter.kind)) throw new Error(`不支持的 adapter.kind：${String(adapter.kind)}`);
    const id = adapter.id.trim();
    if (this.#adapters.has(id)) throw new Error(`适配器 id 重复：${id}`);
    const entry: AdapterEntry = {
      adapter,
      caps: Array.isArray(adapter.caps) ? adapter.caps.filter((cap): cap is string => typeof cap === "string" && cap.trim() !== "").map((cap) => cap.trim()) : [],
      devices: Array.isArray(adapter.devices) ? adapter.devices.filter((device): device is string => typeof device === "string" && device.trim() !== "").map((device) => device.trim()) : [],
      online: true,
      lastSeen: this.#now(),
    };
    this.#adapters.set(id, entry);
    return () => {
      if (this.#adapters.get(id) === entry) this.#adapters.delete(id);
    };
  }

  unregisterAdapter(id: string): boolean {
    return this.#adapters.delete(id);
  }

  /** 订阅中枢广播帧（传输层用，如 WebSocket/SSE）。 */
  subscribe(listener: FrameListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** 构造并广播下一帧。适配器异常不会中断广播，只累计 errors。 */
  async publish(input: FrameInput = {}): Promise<PerformanceFrame> {
    const at = this.#now();
    const seq = ++this.#seq;
    const frame = createFrame({
      seq,
      at,
      vector: this.#vector,
      motion: input.motion,
      speech: input.speech === null ? undefined : input.speech,
      gaze: input.gaze,
      emotion: input.emotion,
      pose: input.pose,
      intent: input.intent,
    });
    this.#lastFrame = frame;
    for (const listener of [...this.#listeners]) {
      try {
        const returned = listener(frame);
        if (returned && typeof (returned as PromiseLike<void>).then === "function") {
          void Promise.resolve(returned).catch(() => {
            this.#errors += 1;
          });
        }
      } catch {
        this.#errors += 1;
      }
    }
    await Promise.all(
      [...this.#adapters.values()].map(async (entry) => {
        try {
          await entry.adapter.onFrame?.(frame);
        } catch {
          this.#errors += 1;
        }
      }),
    );
    return frame;
  }

  /** 在状态向量上叠加增量并广播一帧（LLM 相对偏移 / 交互反馈都走这里）。 */
  async adjustState(delta: StatePatch, input: FrameInput = {}): Promise<PerformanceFrame> {
    this.#vector = applyDelta(this.#vector, delta);
    return this.publish(input);
  }

  /** 接收硬件/IoT 事件：更新状态并广播；say 事件同时变成语音帧。 */
  async ingest(raw: unknown): Promise<IngestResult> {
    const event = sanitizeDeviceEvent(raw);
    if (!event) return { ok: false, reason: "invalid_event" };
    const stamped: DeviceEvent = { ...event, at: event.at ?? this.#now() };
    this.#vector = applyDeviceEvent(this.#vector, stamped);
    let speech: SpeechCue | undefined;
    if (stamped.kind === "say" && typeof stamped.payload?.text === "string" && stamped.payload.text.trim()) {
      speech = { text: stamped.payload.text };
    }
    const frame = await this.publish(speech ? { speech } : {});
    return { ok: true, seq: frame.seq, state: frame.state.vector, emotion: frame.state.emotion };
  }

  /** 适配器心跳：刷新 lastSeen；若之前离线则恢复并广播 adapter.online。 */
  heartbeat(adapterId: string, at?: number): boolean {
    const entry = this.#adapters.get(adapterId);
    if (!entry) return false;
    const ts = typeof at === "number" && Number.isFinite(at) ? at : this.#now();
    entry.lastSeen = ts;
    if (!entry.online) {
      entry.online = true;
      this.#notifyAll({ kind: "adapter.online", adapterId, at: ts });
    }
    return true;
  }

  /** 看门狗：超时未心跳的适配器标记离线并广播 adapter.offline，返回本次新离线的 id。 */
  tick(now?: number): string[] {
    const ts = typeof now === "number" && Number.isFinite(now) ? now : this.#now();
    const offline: string[] = [];
    for (const [id, entry] of this.#adapters) {
      if (entry.online && ts - entry.lastSeen > this.#heartbeatTimeoutMs) {
        entry.online = false;
        offline.push(id);
        this.#notifyAll({ kind: "adapter.offline", adapterId: id, at: ts });
      }
    }
    return offline;
  }

  /** 下发 IoT 命令：规范化 → 策略 → 目标在线适配器 → 限频 → 调用 onCommand。 */
  async dispatchCommand(raw: unknown): Promise<DispatchResult> {
    const command = validateCommand(raw);
    if (!command) return { ok: false, reason: "invalid_command" };
    const verdict: PolicyVerdict = evaluateIotPolicy(command, this.#policy);
    if (!verdict.ok) return { ok: false, reason: verdict.reason };

    const targets = [...this.#adapters.values()].filter(
      (entry) => entry.adapter.kind === "iot" && entry.online && deviceMatches(entry.devices, command.deviceId),
    );
    if (targets.length === 0) return { ok: false, reason: "no_adapter" };

    const now = this.#now();
    const limit = this.#policy.maxCommandsPerMinute;
    if (limit > 0) {
      const recent = (this.#commandTimes.get(command.deviceId) ?? []).filter((stamp) => now - stamp < RATE_WINDOW_MS);
      if (recent.length >= limit) {
        this.#commandTimes.set(command.deviceId, recent);
        return { ok: false, reason: "rate_limited" };
      }
      recent.push(now);
      this.#commandTimes.set(command.deviceId, recent);
    }

    const id = command.id ?? `cmd-${++this.#commandCounter}`;
    const dispatched: DispatchedCommand = {
      id,
      deviceId: command.deviceId,
      action: command.action,
      confirmed: command.confirmed,
      issuedAt: now,
      ...(command.args ? { args: command.args } : {}),
    };
    const delivered: string[] = [];
    for (const entry of targets) {
      if (typeof entry.adapter.onCommand !== "function") continue;
      try {
        await entry.adapter.onCommand(dispatched);
        delivered.push(entry.adapter.id);
        this.#notifyEntry(entry, {
          kind: "command.result",
          adapterId: entry.adapter.id,
          commandId: id,
          ok: true,
        });
      } catch (error) {
        this.#errors += 1;
        this.#notifyEntry(entry, {
          kind: "command.result",
          adapterId: entry.adapter.id,
          commandId: id,
          ok: false,
          reason: errorText(error),
        });
      }
    }
    if (delivered.length === 0) return { ok: false, reason: "adapter_error", id };
    return { ok: true, id, adapters: delivered, command: dispatched };
  }

  /** 状态摘要（调试/健康检查）。 */
  status(): {
    protocol: typeof PROTOCOL_VERSION;
    seq: number;
    vector: StateVector;
    emotion: Emotion;
    adapters: AdapterView[];
    errors: number;
  } {
    const vector = this.state();
    return {
      protocol: PROTOCOL_VERSION,
      seq: this.#seq,
      vector,
      emotion: this.#lastFrame?.state.emotion ?? createFrame({ seq: this.#seq, at: this.#now(), vector }).state.emotion,
      adapters: this.adapters(),
      errors: this.#errors,
    };
  }

  #notifyAll(notice: HubNotice): void {
    for (const entry of this.#adapters.values()) this.#notifyEntry(entry, notice);
  }

  #notifyEntry(entry: AdapterEntry, notice: HubNotice): void {
    try {
      const returned = entry.adapter.onNotice?.(notice);
      if (returned && typeof (returned as PromiseLike<void>).then === "function") {
        void Promise.resolve(returned).catch(() => {
          this.#errors += 1;
        });
      }
    } catch {
      this.#errors += 1;
    }
  }
}

export type { DeviceCommandInput, Gaze };
