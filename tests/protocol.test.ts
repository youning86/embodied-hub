/*! Copyright (c) 2026 youning86 and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  applyDelta,
  applyDeviceEvent,
  clamp,
  cleanToken,
  createFrame,
  NEUTRAL_VECTOR,
  PROTOCOL_VERSION,
  projectEmotion,
  projectIntent,
  projectPose,
  sanitizeDeviceEvent,
  sanitizeMotionCues,
  sanitizePayload,
  sanitizeSpeech,
  sanitizeVector,
  STATE_DIMENSIONS,
  type StateVector,
} from "../src/protocol.ts";

function vec(patch: Partial<StateVector> = {}): StateVector {
  return { ...NEUTRAL_VECTOR, ...patch };
}

test("协议版本与 12 维中性向量", () => {
  assert.equal(PROTOCOL_VERSION, 1);
  assert.equal(STATE_DIMENSIONS.length, 12);
  assert.deepEqual(Object.keys(NEUTRAL_VECTOR), [...STATE_DIMENSIONS]);
  for (const dim of STATE_DIMENSIONS) {
    const value = NEUTRAL_VECTOR[dim];
    assert.ok(value >= 0 && value <= 1, dim);
  }
});

test("sanitizeVector 收敛并回退非法值", () => {
  const out = sanitizeVector({ energy: 2, valence: -1, arousal: Number.NaN, focus: "x", warmth: 0.25 });
  assert.equal(out.energy, 1);
  assert.equal(out.valence, 0);
  assert.equal(out.arousal, NEUTRAL_VECTOR.arousal);
  assert.equal(out.focus, NEUTRAL_VECTOR.focus);
  assert.equal(out.warmth, 0.25);
  assert.deepEqual(sanitizeVector(null), NEUTRAL_VECTOR);
});

test("applyDelta 只叠加有限增量并收敛到 [0,1]", () => {
  const up = applyDelta(vec(), { valence: 0.3, energy: 5 });
  assert.equal(up.valence, 0.85);
  assert.equal(up.energy, 1);
  const down = applyDelta(vec(), { energy: -5, fatigue: Number.NaN, warmth: 0.1 });
  assert.equal(down.energy, 0);
  assert.equal(down.fatigue, NEUTRAL_VECTOR.fatigue);
  assert.equal(down.warmth, 0.6);
});

test("cleanToken 与 sanitizePayload", () => {
  assert.equal(cleanToken("  light.set  "), "light.set");
  assert.equal(cleanToken("bad token"), null);
  assert.equal(cleanToken("a\u0001b"), null);
  assert.equal(cleanToken(""), null);
  assert.equal(cleanToken("x".repeat(201)), null);
  assert.deepEqual(sanitizePayload({ a: 1, b: "ok" }), { a: 1, b: "ok" });
  assert.equal(sanitizePayload([1, 2]), undefined);
  assert.equal(sanitizePayload("x"), undefined);
  assert.equal(sanitizePayload({ big: "x".repeat(9000) }), undefined);
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.equal(sanitizePayload(circular), undefined);
});

test("动作提示清洗：限幅、限时、忽略坏项", () => {
  const cues = sanitizeMotionCues([
    { channel: "head.nod", amount: 3, durationMs: 10 },
    { channel: "", amount: 1, durationMs: 500 },
    { channel: "tail.wag", amount: -5, durationMs: 99999, delayMs: 99999, easing: "ease-in" },
    { channel: "head.tilt", amount: 0.3, durationMs: 400, easing: "bogus" },
    "bad",
    null,
  ]);
  assert.deepEqual(cues, [
    { channel: "head.nod", amount: 1, durationMs: 50 },
    { channel: "tail.wag", amount: -1, durationMs: 10_000, delayMs: 5000, easing: "ease-in" },
    { channel: "head.tilt", amount: 0.3, durationMs: 400 },
  ]);
  assert.deepEqual(sanitizeMotionCues("nope"), []);
});

test("语音清洗：文本、口型排序与边界", () => {
  assert.equal(sanitizeSpeech(null), undefined);
  assert.equal(sanitizeSpeech({ text: "   " }), undefined);
  assert.equal(sanitizeSpeech({ text: 123 }), undefined);
  const speech = sanitizeSpeech({
    text: "  你好\u0007呀  ",
    audioUrl: " https://example.test/a.mp3 ",
    durationMs: 999_999_999,
    visemes: [
      { atMs: 200, value: 2 },
      { atMs: "bad", value: 1 },
      { atMs: 100, value: -1 },
    ],
  });
  assert.ok(speech);
  assert.equal(speech.text, "你好 呀");
  assert.equal(speech.audioUrl, "https://example.test/a.mp3");
  assert.equal(speech.durationMs, 600_000);
  assert.deepEqual(speech.visemes, [
    { atMs: 100, value: 0 },
    { atMs: 200, value: 1 },
  ]);
});

test("设备事件校验", () => {
  assert.equal(sanitizeDeviceEvent(null), null);
  assert.equal(sanitizeDeviceEvent({ deviceId: "", kind: "touch" }), null);
  assert.equal(sanitizeDeviceEvent({ deviceId: "desk 1", kind: "touch" }), null);
  assert.equal(sanitizeDeviceEvent({ deviceId: "desk", kind: "unknown" }), null);
  const event = sanitizeDeviceEvent({
    deviceId: " desk-whale ",
    kind: "touch",
    at: 123,
    payload: { part: "head" },
  });
  assert.deepEqual(event, { deviceId: "desk-whale", kind: "touch", at: 123, payload: { part: "head" } });
});

test("情绪/姿态/意图投影阈值", () => {
  assert.equal(projectEmotion(vec()), "neutral");
  assert.equal(projectEmotion(vec({ valence: 0.7, arousal: 0.6 })), "happy");
  assert.equal(projectEmotion(vec({ fatigue: 0.75, valence: 0.9, arousal: 0.9 })), "sleepy");
  assert.equal(projectEmotion(vec({ valence: 0.2, arousal: 0.7 })), "angry");
  assert.equal(projectEmotion(vec({ valence: 0.35, arousal: 0.3 })), "sad");
  assert.equal(projectEmotion(vec({ shyness: 0.7, warmth: 0.6 })), "shy");
  assert.equal(projectEmotion(vec({ curiosity: 0.75, arousal: 0.5 })), "curious");
  assert.equal(projectEmotion(vec({ arousal: 0.8, valence: 0.5 })), "surprised");

  assert.equal(projectPose(vec({ fatigue: 0.7 })), "rest");
  assert.equal(projectPose(vec({ energy: 0.7, focus: 0.6 })), "alert");
  assert.equal(projectPose(vec({ shyness: 0.7, energy: 0.5 })), "tilt");
  assert.equal(projectPose(vec({ curiosity: 0.7, energy: 0.5 })), "lean");
  assert.equal(projectPose(vec()), "idle");

  assert.equal(projectIntent(vec({ focus: 0.7, energy: 0.6 })), "work");
  assert.equal(projectIntent(vec({ curiosity: 0.75, focus: 0.5 })), "play");
  assert.equal(projectIntent(vec({ valence: 0.65, warmth: 0.65, focus: 0.5, curiosity: 0.5 })), "greet");
  assert.equal(projectIntent(vec()), "idle");
});

test("设备事件驱动向量：触摸/温度/按键/在座/说话", () => {
  const touched = applyDeviceEvent(vec(), { deviceId: "d", kind: "touch" });
  assert.equal(touched.warmth, 0.58);
  assert.equal(touched.valence, 0.63);
  assert.equal(touched.arousal, 0.55);
  assert.equal(touched.blush, 0.14);
  const twice = applyDeviceEvent(touched, { deviceId: "d", kind: "touch" });
  assert.equal(projectEmotion(twice), "happy");
  assert.equal(projectIntent(twice), "greet");

  const hot = applyDeviceEvent(vec(), { deviceId: "d", kind: "temperature", payload: { value: 38 } });
  assert.equal(hot.thermal, 0.65);
  assert.equal(hot.fatigue, 0.2);
  assert.equal(hot.energy, 0.56);
  const cold = applyDeviceEvent(vec(), { deviceId: "d", kind: "temperature", payload: { value: 10 } });
  assert.equal(cold.thermal, 0.4);
  assert.equal(cold.energy, 0.63);
  assert.deepEqual(applyDeviceEvent(vec(), { deviceId: "d", kind: "temperature" }), vec());

  const pressed = applyDeviceEvent(vec(), { deviceId: "d", kind: "button" });
  assert.equal(pressed.arousal, 0.58);
  assert.equal(pressed.energy, 0.65);

  const arrived = applyDeviceEvent(vec(), { deviceId: "d", kind: "presence" });
  assert.equal(arrived.curiosity, 0.58);
  assert.equal(arrived.warmth, 0.58);
  assert.equal(arrived.valence, 0.59);
  assert.equal(arrived.energy, 0.64);
  const left = applyDeviceEvent(vec(), { deviceId: "d", kind: "presence", payload: { present: false } });
  assert.equal(left.curiosity, 0.45);
  assert.equal(left.warmth, 0.45);
  assert.equal(left.arousal, 0.47);

  assert.equal(applyDeviceEvent(vec(), { deviceId: "d", kind: "say" }).warmth, 0.52);
  assert.deepEqual(applyDeviceEvent(vec(), { deviceId: "d", kind: "sensor", payload: { value: 1 } }), vec());
});

test("createFrame：默认投影、覆盖与目光", () => {
  const frame = createFrame({ seq: 1, at: 1000, vector: vec() });
  assert.equal(frame.protocol, 1);
  assert.equal(frame.seq, 1);
  assert.equal(frame.at, 1000);
  assert.equal(frame.state.emotion, "neutral");
  assert.equal(frame.state.pose, "idle");
  assert.equal(frame.state.intent, "idle");
  assert.deepEqual(frame.motion, []);
  assert.deepEqual(frame.gaze, { x: 0, y: 0 });
  assert.equal("speech" in frame, false);

  const happy = createFrame({ seq: 2, at: 1000, vector: vec({ valence: 0.7, arousal: 0.6 }), emotion: "bogus" });
  assert.equal(happy.state.emotion, "happy");
  const forced = createFrame({
    seq: 3,
    at: 1000,
    vector: vec({ gazeX: 0.75 }),
    emotion: "shy",
    pose: "tilt",
    intent: "listen",
    gaze: { x: 5, y: -2 },
    speech: { text: "  嗨  " },
  });
  assert.equal(forced.state.emotion, "shy");
  assert.equal(forced.state.pose, "tilt");
  assert.equal(forced.state.intent, "listen");
  assert.deepEqual(forced.gaze, { x: 1, y: -1 });
  assert.deepEqual(forced.speech, { text: "嗨" });
  assert.equal(clamp(7, 0, 5), 5);
});
