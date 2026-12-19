/*! Copyright (c) 2026 youning86 and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

/** 具身中枢协议 v1：平台无关的表演帧、设备事件与命令类型。零第三方依赖。 */

export const PROTOCOL_VERSION = 1 as const;

/** 12 维连续情绪/体感向量，与 dsh_girl 的 L1/L3 状态对齐。 */
export const STATE_DIMENSIONS = [
  "energy",
  "valence",
  "arousal",
  "focus",
  "warmth",
  "curiosity",
  "shyness",
  "fatigue",
  "blush",
  "posture",
  "thermal",
  "gazeX",
] as const;
export type StateDimension = (typeof STATE_DIMENSIONS)[number];
export type StateVector = Record<StateDimension, number>;
export type StatePatch = Partial<StateVector>;

export const EMOTIONS = ["neutral", "happy", "shy", "curious", "sleepy", "angry", "sad", "surprised"] as const;
export type Emotion = (typeof EMOTIONS)[number];

export const POSES = ["idle", "alert", "rest", "lean", "tilt"] as const;
export type Pose = (typeof POSES)[number];

export const INTENTS = ["idle", "listen", "speak", "think", "work", "greet", "play"] as const;
export type Intent = (typeof INTENTS)[number];

/**
 * 语义动作通道：皮套编译成骨骼/参数，硬件编译成舵机/灯效。
 * 允许扩展自定义通道名，但建议先在这里登记。
 */
export const MOTION_CHANNELS = [
  "head.nod",
  "head.tilt",
  "head.shake",
  "body.sway",
  "body.bounce",
  "arm.wave",
  "tail.wag",
  "ear.perk",
  "gaze.shift",
] as const;
export type KnownMotionChannel = (typeof MOTION_CHANNELS)[number];
export type MotionChannel = KnownMotionChannel | (string & {});
export type Easing = "linear" | "ease-in" | "ease-out" | "ease-in-out";

export type MotionCue = {
  channel: MotionChannel;
  /** -1..1，方向/幅度；各适配器按能力缩放并限幅。 */
  amount: number;
  durationMs: number;
  delayMs?: number;
  easing?: Easing;
};

export type VisemeCue = { atMs: number; value: number };

export type SpeechCue = {
  text: string;
  audioUrl?: string;
  durationMs?: number;
  visemes?: VisemeCue[];
};

export type Gaze = { x: number; y: number };

/** 中枢广播给所有身体的唯一帧格式。 */
export type PerformanceFrame = {
  protocol: typeof PROTOCOL_VERSION;
  seq: number;
  at: number;
  state: {
    vector: StateVector;
    emotion: Emotion;
    pose: Pose;
    intent: Intent;
  };
  motion: MotionCue[];
  speech?: SpeechCue;
  gaze: Gaze;
};

export const DEVICE_EVENT_KINDS = ["touch", "temperature", "button", "presence", "say", "sensor", "custom"] as const;
export type DeviceEventKind = (typeof DEVICE_EVENT_KINDS)[number];

export type DeviceEvent = {
  deviceId: string;
  kind: DeviceEventKind;
  at?: number;
  payload?: Record<string, unknown>;
};

export type DeviceCommandInput = {
  id?: string;
  deviceId: string;
  action: string;
  args?: Record<string, unknown>;
  confirmed?: boolean;
  issuedAt?: number;
};

/** 中枢规范化并完成策略校验后的命令。 */
export type DispatchedCommand = {
  id: string;
  deviceId: string;
  action: string;
  args?: Record<string, unknown>;
  confirmed: boolean;
  issuedAt: number;
};

export const NEUTRAL_VECTOR: StateVector = {
  energy: 0.6,
  valence: 0.55,
  arousal: 0.5,
  focus: 0.5,
  warmth: 0.5,
  curiosity: 0.5,
  shyness: 0.2,
  fatigue: 0.15,
  blush: 0.1,
  posture: 0.5,
  thermal: 0.5,
  gazeX: 0.5,
};

const CONTROL = /[\u0000-\u001f\u007f]/;
const EASINGS: readonly string[] = ["linear", "ease-in", "ease-out", "ease-in-out"];
const MAX_PAYLOAD_BYTES = 8192;
const MAX_MOTION_CUES = 64;

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function clamp01(value: number): number {
  return clamp(value, 0, 1);
}

/** 状态维度保留 4 位小数，避免浮点误差在 JSON/测试/渲染端扩散。 */
export function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 清洗平台标识/动作名：非空、无空白与控制字符、限长。 */
export function cleanToken(value: unknown, max = 200): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || CONTROL.test(trimmed) || /\s/.test(trimmed)) return null;
  return trimmed;
}

/** 清洗状态向量：缺失或非法维度回退到 fallback，合法值收敛到 [0,1]。 */
export function sanitizeVector(value: unknown, fallback: StateVector = NEUTRAL_VECTOR): StateVector {
  const source = isRecord(value) ? value : {};
  const out = {} as StateVector;
  for (const dim of STATE_DIMENSIONS) {
    const raw = source[dim];
    const n = typeof raw === "number" && Number.isFinite(raw) ? raw : fallback[dim];
    out[dim] = round4(clamp01(n));
  }
  return out;
}

/** 在现有向量上叠加增量（增量本身限幅在 [-1,1]，结果仍收敛到 [0,1]）。 */
export function applyDelta(vector: StateVector, delta: StatePatch): StateVector {
  const out = { ...vector };
  for (const dim of STATE_DIMENSIONS) {
    const raw = delta[dim];
    if (typeof raw === "number" && Number.isFinite(raw)) out[dim] = round4(clamp01(out[dim] + clamp(raw, -1, 1)));
  }
  return out;
}

/** 最多 8 KiB 的浅层 JSON 安全载荷；非法/超限返回 undefined。 */
export function sanitizePayload(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string" || serialized.length > MAX_PAYLOAD_BYTES) return undefined;
    const parsed: unknown = JSON.parse(serialized);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function sanitizeMotionCues(value: unknown): MotionCue[] {
  if (!Array.isArray(value)) return [];
  const out: MotionCue[] = [];
  for (const item of value) {
    if (out.length >= MAX_MOTION_CUES) break;
    if (!isRecord(item)) continue;
    const channel = typeof item.channel === "string" ? item.channel.trim() : "";
    if (!channel || channel.length > 64 || CONTROL.test(channel)) continue;
    const rawAmount = typeof item.amount === "number" && Number.isFinite(item.amount) ? item.amount : 0;
    const rawDuration = typeof item.durationMs === "number" && Number.isFinite(item.durationMs) ? item.durationMs : 600;
    const cue: MotionCue = {
      channel,
      amount: clamp(rawAmount, -1, 1),
      durationMs: Math.round(clamp(rawDuration, 50, 10_000)),
    };
    if (typeof item.delayMs === "number" && Number.isFinite(item.delayMs) && item.delayMs > 0) {
      cue.delayMs = Math.round(clamp(item.delayMs, 0, 5000));
    }
    if (typeof item.easing === "string" && EASINGS.includes(item.easing)) {
      cue.easing = item.easing as Easing;
    }
    out.push(cue);
  }
  return out;
}

export function sanitizeSpeech(value: unknown): SpeechCue | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.text !== "string") return undefined;
  const text = value.text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 2000);
  if (!text) return undefined;
  const speech: SpeechCue = { text };
  if (typeof value.audioUrl === "string" && value.audioUrl.trim()) speech.audioUrl = value.audioUrl.trim().slice(0, 2000);
  if (typeof value.durationMs === "number" && Number.isFinite(value.durationMs) && value.durationMs > 0) {
    speech.durationMs = Math.round(clamp(value.durationMs, 1, 600_000));
  }
  if (Array.isArray(value.visemes)) {
    const visemes: VisemeCue[] = [];
    for (const item of value.visemes) {
      if (visemes.length >= 2000) break;
      if (!isRecord(item)) continue;
      if (typeof item.atMs !== "number" || !Number.isFinite(item.atMs)) continue;
      if (typeof item.value !== "number" || !Number.isFinite(item.value)) continue;
      visemes.push({ atMs: Math.round(clamp(item.atMs, 0, 600_000)), value: clamp01(item.value) });
    }
    if (visemes.length) speech.visemes = visemes.sort((a, b) => a.atMs - b.atMs);
  }
  return speech;
}

export function sanitizeDeviceEvent(value: unknown): DeviceEvent | null {
  if (!isRecord(value)) return null;
  const deviceId = cleanToken(value.deviceId, 200);
  if (!deviceId) return null;
  if (typeof value.kind !== "string" || !(DEVICE_EVENT_KINDS as readonly string[]).includes(value.kind)) return null;
  const event: DeviceEvent = { deviceId, kind: value.kind as DeviceEventKind };
  if (typeof value.at === "number" && Number.isFinite(value.at) && value.at > 0) event.at = value.at;
  const payload = sanitizePayload(value.payload);
  if (payload) event.payload = payload;
  return event;
}

function parseEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** 从连续向量投影情绪（仅用于对外广播，数值通道才是事实源）。 */
export function projectEmotion(v: StateVector): Emotion {
  if (v.fatigue >= 0.7) return "sleepy";
  if (v.valence <= 0.3 && v.arousal >= 0.6) return "angry";
  if (v.valence <= 0.35) return "sad";
  if (v.shyness >= 0.65 && v.warmth >= 0.5) return "shy";
  if (v.curiosity >= 0.7 && v.arousal >= 0.45) return "curious";
  if (v.valence >= 0.62 && v.arousal >= 0.5) return "happy";
  if (v.arousal >= 0.78 && v.valence >= 0.45) return "surprised";
  return "neutral";
}

export function projectPose(v: StateVector): Pose {
  if (v.fatigue >= 0.7) return "rest";
  if (v.energy >= 0.65 && v.focus >= 0.5) return "alert";
  if (v.shyness >= 0.65) return "tilt";
  if (v.curiosity >= 0.65) return "lean";
  return "idle";
}

export function projectIntent(v: StateVector): Intent {
  if (v.focus >= 0.65 && v.energy >= 0.5) return "work";
  if (v.curiosity >= 0.7) return "play";
  if (v.valence >= 0.62 && v.warmth >= 0.6) return "greet";
  return "idle";
}

export function projectGaze(v: StateVector): Gaze {
  return { x: clamp((v.gazeX - 0.5) * 2, -1, 1), y: 0 };
}

export type FrameSource = {
  seq: number;
  at: number;
  vector: StateVector;
  motion?: unknown;
  speech?: unknown;
  gaze?: { x?: unknown; y?: unknown };
  emotion?: unknown;
  pose?: unknown;
  intent?: unknown;
};

export function createFrame(source: FrameSource): PerformanceFrame {
  const vector = sanitizeVector(source.vector);
  const gaze = projectGaze(vector);
  if (isRecord(source.gaze)) {
    if (typeof source.gaze.x === "number" && Number.isFinite(source.gaze.x)) gaze.x = clamp(source.gaze.x, -1, 1);
    if (typeof source.gaze.y === "number" && Number.isFinite(source.gaze.y)) gaze.y = clamp(source.gaze.y, -1, 1);
  }
  const frame: PerformanceFrame = {
    protocol: PROTOCOL_VERSION,
    seq: source.seq,
    at: source.at,
    state: {
      vector,
      emotion: parseEnum(source.emotion, EMOTIONS, projectEmotion(vector)),
      pose: parseEnum(source.pose, POSES, projectPose(vector)),
      intent: parseEnum(source.intent, INTENTS, projectIntent(vector)),
    },
    motion: sanitizeMotionCues(source.motion),
    gaze,
  };
  const speech = sanitizeSpeech(source.speech);
  if (speech) frame.speech = speech;
  return frame;
}

export type DeviceEventEffect = "touch" | "temperature" | "button" | "presence" | "say" | "none";

/** 设备事件 → 情绪向量变化（纯函数、有界）。这是物理反馈进入 L1 的默认桥。 */
export function applyDeviceEvent(vector: StateVector, event: DeviceEvent): StateVector {
  const delta: StatePatch = {};
  switch (event.kind) {
    case "touch":
      delta.warmth = 0.08;
      delta.valence = 0.08;
      delta.arousal = 0.05;
      delta.blush = 0.04;
      break;
    case "temperature": {
      const value = typeof event.payload?.value === "number" && Number.isFinite(event.payload.value) ? event.payload.value : null;
      if (value !== null) {
        if (value >= 35) {
          delta.thermal = 0.15;
          delta.fatigue = 0.05;
          delta.energy = -0.04;
        } else if (value <= 15) {
          delta.thermal = -0.1;
          delta.energy = 0.03;
        }
      }
      break;
    }
    case "button":
      delta.arousal = 0.08;
      delta.energy = 0.05;
      break;
    case "presence":
      if (event.payload?.present === false) {
        delta.curiosity = -0.05;
        delta.warmth = -0.05;
        delta.arousal = -0.03;
      } else {
        delta.curiosity = 0.08;
        delta.warmth = 0.08;
        delta.valence = 0.04;
        delta.energy = 0.04;
      }
      break;
    case "say":
      delta.warmth = 0.02;
      break;
    default:
      break;
  }
  return applyDelta(vector, delta);
}
