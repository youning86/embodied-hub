/*! Copyright (c) 2026 youning86 and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

/** IoT 命令策略：默认最小权限（全部拒绝），危险动作默认要求确认。 */
import { cleanToken, sanitizePayload } from "./protocol.ts";

export type IotPolicy = {
  /** 允许的动作模式：精确匹配（light.set）或前缀通配（light.*、*）。 */
  allowed: readonly string[];
  /** 必须 confirmed=true 才放行的动作模式；默认锁/燃气/阀门类。 */
  requireConfirm?: readonly string[];
  /** 每设备每分钟最多下发多少条已放行命令；0 关闭限频。 */
  maxCommandsPerMinute?: number;
};

export const DEFAULT_IOT_POLICY: IotPolicy = {
  allowed: [],
  requireConfirm: ["lock.*", "gas.*", "valve.*"],
  maxCommandsPerMinute: 60,
};

export const MAX_COMMAND_ARGS_BYTES = 8192;

export type ValidatedCommand = {
  deviceId: string;
  action: string;
  args?: Record<string, unknown>;
  confirmed: boolean;
  id?: string;
};

export type PolicyVerdict =
  | { ok: true }
  | { ok: false; reason: "not_allowed" | "confirmation_required" };

const ACTION_RE = /^[A-Za-z][A-Za-z0-9_.:-]*$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_PATTERNS = 100;

function cleanPatterns(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (out.length >= MAX_PATTERNS) break;
    if (typeof item !== "string") continue;
    const pattern = item.trim();
    if (!pattern || pattern.length > 120 || CONTROL.test(pattern) || /\s/.test(pattern)) continue;
    if (!out.includes(pattern)) out.push(pattern);
  }
  return out;
}

export function sanitizePolicy(raw: unknown): Required<IotPolicy> {
  const source = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const allowed = "allowed" in source ? cleanPatterns(source.allowed) : [...DEFAULT_IOT_POLICY.allowed];
  const requireConfirm = "requireConfirm" in source
    ? cleanPatterns(source.requireConfirm)
    : [...(DEFAULT_IOT_POLICY.requireConfirm ?? [])];
  const rawMax = source.maxCommandsPerMinute;
  const max = typeof rawMax === "number" && Number.isFinite(rawMax)
    ? Math.max(0, Math.min(6000, Math.floor(rawMax)))
    : (DEFAULT_IOT_POLICY.maxCommandsPerMinute ?? 60);
  return { allowed, requireConfirm, maxCommandsPerMinute: max };
}

export function validateCommand(raw: unknown): ValidatedCommand | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const deviceId = cleanToken(source.deviceId, 200);
  const action = cleanToken(source.action, 120);
  if (!deviceId || !action || !ACTION_RE.test(action)) return null;
  const command: ValidatedCommand = { deviceId, action, confirmed: source.confirmed === true };
  if (source.args !== undefined) {
    const args = sanitizePayload(source.args);
    if (!args) return null;
    command.args = args;
  }
  if (source.id !== undefined) {
    const id = cleanToken(source.id, 120);
    if (!id) return null;
    command.id = id;
  }
  return command;
}

export function actionMatches(pattern: string, action: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith(".*")) return action.startsWith(pattern.slice(0, -1));
  return pattern === action;
}

export function evaluateIotPolicy(command: ValidatedCommand, policy: IotPolicy): PolicyVerdict {
  if (!policy.allowed.some((pattern) => actionMatches(pattern, command.action))) {
    return { ok: false, reason: "not_allowed" };
  }
  const guarded = (policy.requireConfirm ?? []).some((pattern) => actionMatches(pattern, command.action));
  if (guarded && !command.confirmed) return { ok: false, reason: "confirmation_required" };
  return { ok: true };
}

export function deviceMatches(devices: readonly string[] | undefined, deviceId: string): boolean {
  if (!devices || devices.length === 0) return false;
  return devices.includes("*") || devices.includes(deviceId);
}
