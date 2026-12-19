/*! Copyright (c) 2026 youning86 and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

/** WebSocket 实体协议 v1 的消息类型与清洗。文字帧统一是 JSON。 */
import type { HubNotice } from "./hub.ts";
import type { DispatchedCommand, PerformanceFrame } from "./protocol.ts";

export const ENTITY_PROTOCOL_VERSION = 1 as const;

/**
 * 所有身体都是 WebSocket 实体：
 * - avatar：2D/3D 皮套，视为虚拟实体，通过 WS 接收表演帧；
 * - twin：物理孪生硬件（ESP32/舵机/灯/传感器），直连中枢 WS；
 * - ha-bridge：Home Assistant 桥接，代表整屋 IoT 设备接收命令并上报状态事件。
 */
export const ENTITY_ROLES = ["avatar", "twin", "ha-bridge"] as const;
export type EntityRole = (typeof ENTITY_ROLES)[number];

export type HelloMessage = {
  type: "hello";
  protocol: typeof ENTITY_PROTOCOL_VERSION;
  role: EntityRole;
  entityId: string;
  token?: string;
  name?: string;
  caps?: string[];
  devices?: string[];
};

export type HelloAckMessage = {
  type: "hello-ack";
  protocol: typeof ENTITY_PROTOCOL_VERSION;
  server: "embodied-hub";
  entityId: string;
  role: EntityRole;
  heartbeatTimeoutMs: number;
  at: number;
};

export type FrameMessage = { type: "frame"; frame: PerformanceFrame };
export type CommandMessage = { type: "command"; command: DispatchedCommand };
export type CommandResultMessage = { type: "command-result"; id: string; ok: boolean; detail?: string };
export type EventMessage = { type: "event"; event: Record<string, unknown> };
export type AckMessage = {
  type: "ack";
  of: "event";
  ok: boolean;
  seq?: number;
  error?: string;
  at: number;
};
export type NoticeMessage = { type: "notice"; notice: HubNotice };
export type PingMessage = { type: "ping"; at?: number };
export type PongMessage = { type: "pong"; at: number; echo?: number };
export type ErrorMessage = { type: "error"; error: string; detail?: string };
export type HeartbeatMessage = { type: "heartbeat"; at?: number };
export type HeartbeatAckMessage = { type: "heartbeat-ack"; at: number };

export type EntityToHubMessage =
  | HelloMessage
  | EventMessage
  | CommandResultMessage
  | PingMessage
  | HeartbeatMessage;

export type HubToEntityMessage =
  | HelloAckMessage
  | FrameMessage
  | CommandMessage
  | AckMessage
  | NoticeMessage
  | PongMessage
  | HeartbeatAckMessage
  | ErrorMessage;

/** WebSocket 关闭码约定（4000-4999 为应用自定义）。 */
export const WS_CLOSE_CODES = {
  badMessage: 4000,
  unsupportedProtocol: 4001,
  unauthorized: 4003,
  duplicateEntity: 4009,
  tooManyEntities: 4029,
  helloTimeout: 4008,
} as const;

export const MAX_ID_LENGTH = 200;
export const MAX_HELLO_TIMEOUT_MS = 60_000;

/** 把角色映射到中枢内部适配器类别。 */
export function entityRoleToAdapterKind(role: EntityRole): "avatar" | "twin" | "iot" {
  return role === "ha-bridge" ? "iot" : role;
}

export function isEntityRole(value: unknown): value is EntityRole {
  return typeof value === "string" && (ENTITY_ROLES as readonly string[]).includes(value);
}

export type CleanListOptions = { maxItems?: number; maxLength?: number };

/** 清洗 hello 中的 caps / devices 字符串列表（去空白、去重、限长限量）。 */
export function cleanStringList(value: unknown, options: CleanListOptions = {}): string[] {
  if (!Array.isArray(value)) return [];
  const maxItems = options.maxItems ?? 128;
  const maxLength = options.maxLength ?? MAX_ID_LENGTH;
  const out: string[] = [];
  for (const item of value) {
    if (out.length >= maxItems) break;
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > maxLength || /[\u0000-\u001f\u007f\s]/.test(trimmed)) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

/** 解析并校验实体文本帧；非对象/无 type 返回 null。 */
export function parseWireMessage(raw: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.type !== "string" || !record.type) return null;
    return record;
  } catch {
    return null;
  }
}
