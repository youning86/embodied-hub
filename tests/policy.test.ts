/*! Copyright (c) 2026 youning86 and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  actionMatches,
  DEFAULT_IOT_POLICY,
  deviceMatches,
  evaluateIotPolicy,
  sanitizePolicy,
  validateCommand,
} from "../src/policy.ts";

test("动作模式匹配", () => {
  assert.equal(actionMatches("light.set", "light.set"), true);
  assert.equal(actionMatches("light.set", "light.get"), false);
  assert.equal(actionMatches("light.*", "light.set"), true);
  assert.equal(actionMatches("light.*", "lights.set"), false);
  assert.equal(actionMatches("light.*", "light"), false);
  assert.equal(actionMatches("*", "anything.at.all"), true);
});

test("策略清洗：默认最小权限，危险动作默认需确认", () => {
  const defaults = sanitizePolicy(undefined);
  assert.deepEqual(defaults.allowed, []);
  assert.ok(defaults.requireConfirm.includes("lock.*"));
  assert.ok(defaults.requireConfirm.includes("gas.*"));
  assert.ok(defaults.requireConfirm.includes("valve.*"));
  assert.equal(defaults.maxCommandsPerMinute, 60);
  assert.deepEqual(sanitizePolicy(null), defaults);

  const custom = sanitizePolicy({
    allowed: ["light.*", "", 3, "bad pattern", "light.*", "scene.morning"],
    requireConfirm: [],
    maxCommandsPerMinute: -5,
  });
  assert.deepEqual(custom.allowed, ["light.*", "scene.morning"]);
  assert.deepEqual(custom.requireConfirm, []);
  assert.equal(custom.maxCommandsPerMinute, 0);

  const clamped = sanitizePolicy({ maxCommandsPerMinute: 999_999 });
  assert.equal(clamped.maxCommandsPerMinute, 6000);
  assert.equal(sanitizePolicy({ maxCommandsPerMinute: "x" }).maxCommandsPerMinute, 60);
});

test("validateCommand 规范化与拒绝", () => {
  const ok = validateCommand({
    id: "  cmd-a  ",
    deviceId: " lamp ",
    action: " light.set ",
    args: { brightness: 0.5 },
    confirmed: true,
  });
  assert.deepEqual(ok, {
    id: "cmd-a",
    deviceId: "lamp",
    action: "light.set",
    args: { brightness: 0.5 },
    confirmed: true,
  });
  assert.equal(validateCommand(null), null);
  assert.equal(validateCommand({ deviceId: "lamp" }), null);
  assert.equal(validateCommand({ deviceId: "", action: "light.set" }), null);
  assert.equal(validateCommand({ deviceId: "lamp", action: "light set" }), null);
  assert.equal(validateCommand({ deviceId: "lamp", action: "1light" }), null);
  assert.equal(validateCommand({ deviceId: "lamp", action: "light.set", id: "bad id" }), null);
  assert.equal(validateCommand({ deviceId: "lamp", action: "light.set", args: [1] }), null);
  assert.equal(validateCommand({ deviceId: "lamp", action: "light.set", confirmed: "yes" })?.confirmed, false);
});

test("evaluateIotPolicy：白名单、确认与默认拒绝", () => {
  const cmd = (action: string, confirmed = false) => ({
    deviceId: "lamp",
    action,
    confirmed,
  });
  assert.deepEqual(evaluateIotPolicy(cmd("light.set"), DEFAULT_IOT_POLICY), { ok: false, reason: "not_allowed" });

  const policy = { allowed: ["light.*", "lock.*"], requireConfirm: ["lock.*"] };
  assert.deepEqual(evaluateIotPolicy(cmd("light.set"), policy), { ok: true });
  assert.deepEqual(evaluateIotPolicy(cmd("gas.open"), policy), { ok: false, reason: "not_allowed" });
  assert.deepEqual(evaluateIotPolicy(cmd("lock.unlock"), policy), { ok: false, reason: "confirmation_required" });
  assert.deepEqual(evaluateIotPolicy(cmd("lock.unlock", true), policy), { ok: true });

  const strict = { allowed: ["*"], requireConfirm: ["*"] };
  assert.deepEqual(evaluateIotPolicy(cmd("light.set"), strict), { ok: false, reason: "confirmation_required" });
  assert.deepEqual(evaluateIotPolicy(cmd("light.set", true), strict), { ok: true });
});

test("deviceMatches：设备列表与通配", () => {
  assert.equal(deviceMatches(["lamp", "door"], "lamp"), true);
  assert.equal(deviceMatches(["lamp", "door"], "fan"), false);
  assert.equal(deviceMatches(["*"], "anything"), true);
  assert.equal(deviceMatches([], "lamp"), false);
  assert.equal(deviceMatches(undefined, "lamp"), false);
});
