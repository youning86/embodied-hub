/*! Copyright (c) 2026 youning86 and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

/** 演示：一个中枢、三个身体（头像/硬件孪生/IoT），全内存模拟。`npm run demo` */
import { EmbodiedHub } from "./hub.ts";
import { MockAvatarAdapter, MockIotAdapter, MockTwinAdapter } from "./mock.ts";

const hub = new EmbodiedHub({
  policy: {
    allowed: ["light.*", "scene.*", "lock.*"],
    requireConfirm: ["lock.*"],
    maxCommandsPerMinute: 30,
  },
});

const avatar = new MockAvatarAdapter("avatar.console", ["expression", "lipsync"]);
const twin = new MockTwinAdapter("twin.desk", ["desk-whale"], ["led", "servo", "touch"]);
const iot = new MockIotAdapter("iot.home", ["living-room-light", "front-door"], ["light", "lock"]);

hub.registerAdapter(avatar);
hub.registerAdapter(twin);
hub.registerAdapter(iot);

hub.subscribe((frame) => {
  console.log(
    `[frame ${frame.seq}] ${frame.state.emotion}/${frame.state.pose}/${frame.state.intent}`,
    `motion=${frame.motion.map((m) => `${m.channel}:${m.amount}`).join(",") || "-"}`,
    frame.speech ? `speech="${frame.speech.text}"` : "",
  );
});

console.log("初始向量:", hub.state());
console.log("能力:", JSON.stringify(hub.capabilities()));

await hub.publish({
  motion: [{ channel: "head.nod", amount: 0.5, durationMs: 600 }],
  speech: { text: "我在。" },
});

console.log("硬件触摸:", await hub.ingest({ deviceId: "desk-whale", kind: "touch", payload: { part: "head" } }));
console.log("硬件发烫:", await hub.ingest({ deviceId: "desk-whale", kind: "temperature", payload: { value: 38 } }));
console.log("硬件说话:", await hub.ingest({ deviceId: "desk-whale", kind: "say", payload: { text: "主人回来啦" } }));

console.log("开灯:", await hub.dispatchCommand({
  deviceId: "living-room-light",
  action: "light.set",
  args: { brightness: 0.6, color: "warm" },
}));
console.log("开锁（未确认）:", await hub.dispatchCommand({ deviceId: "front-door", action: "lock.unlock" }));
console.log("开锁（已确认）:", await hub.dispatchCommand({ deviceId: "front-door", action: "lock.unlock", confirmed: true }));
console.log("开燃气（不在白名单）:", await hub.dispatchCommand({ deviceId: "kitchen", action: "gas.open" }));

console.log("IoT 收到的命令:", iot.commands);
console.log("状态摘要:", JSON.stringify(hub.status(), null, 2));
