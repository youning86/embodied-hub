/*! Copyright (c) 2026 youning86 and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

/**
 * 中枢 WS 服务入口：`npm run server`
 * 环境变量：
 * - EMBODIED_HUB_HOST 默认 127.0.0.1；EMBODIED_HUB_PORT 默认 8943
 * - EMBODIED_HUB_TOKEN 可选共享 token（实体 hello 必须携带）
 * - EMBODIED_HUB_POLICY 可选 IoT 策略 JSON，如 {"allowed":["light.*","scene.*"]}
 * - HA_URL / HA_TOKEN 可选：同时启动 Home Assistant 桥接实体（ha-bridge）
 */
import { EmbodiedHub } from "./hub.ts";
import { HubWsGateway } from "./ws-server.ts";
import { HaBridge } from "./ha-bridge.ts";
import { sanitizePolicy, type IotPolicy } from "./policy.ts";

function parseList(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  const list = value.split(",").map((item) => item.trim()).filter(Boolean);
  return list.length ? list : undefined;
}

function parsePolicyEnv(value: string | undefined): Partial<IotPolicy> | undefined {
  if (!value || !value.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as Partial<IotPolicy>;
    console.error("EMBODIED_HUB_POLICY 必须是 JSON 对象，已回退到默认最小权限策略");
  } catch (error) {
    console.error("EMBODIED_HUB_POLICY 解析失败，已回退到默认最小权限策略：" + (error instanceof Error ? error.message : String(error)));
  }
  return undefined;
}

const hub = new EmbodiedHub({ policy: parsePolicyEnv(process.env.EMBODIED_HUB_POLICY) });
const gateway = new HubWsGateway({
  hub,
  host: process.env.EMBODIED_HUB_HOST || "127.0.0.1",
  port: Number(process.env.EMBODIED_HUB_PORT ?? 8943),
  token: process.env.EMBODIED_HUB_TOKEN || "",
  onLog: (message) => console.log(`[hub] ${message}`),
});

const address = await gateway.start();
console.log(`具身中枢 WebSocket 服务已启动：${address.url}`);
console.log(`IoT 策略：${JSON.stringify(hub.policy)}`);
console.log("等待实体接入：avatar（2D/3D 皮套，虚拟实体）/ twin（物理孪生）/ ha-bridge（Home Assistant 桥接）");

let bridge: HaBridge | undefined;
if (process.env.HA_URL && process.env.HA_TOKEN) {
  bridge = new HaBridge({
    hubUrl: address.url,
    hubToken: gateway.address && process.env.EMBODIED_HUB_TOKEN ? process.env.EMBODIED_HUB_TOKEN : undefined,
    homeAssistantUrl: process.env.HA_URL,
    token: process.env.HA_TOKEN,
    entityId: process.env.HA_ENTITY_ID || "ha.home",
    domains: parseList(process.env.HA_DOMAINS),
    include: parseList(process.env.HA_INCLUDE),
    exclude: parseList(process.env.HA_EXCLUDE),
    onLog: (message) => console.log(`[ha-bridge] ${message}`),
  });
  try {
    await bridge.start();
  } catch (error) {
    console.error("Home Assistant 桥接启动失败（中枢继续运行）：" + (error instanceof Error ? error.message : String(error)));
    await bridge.stop();
    bridge = undefined;
  }
} else {
  console.log("未设置 HA_URL / HA_TOKEN：跳过 Home Assistant 桥接（可单独运行 npm run ha-bridge）");
}

async function shutdown(): Promise<void> {
  console.log("正在关闭具身中枢…");
  await bridge?.stop().catch(() => {});
  await gateway.close().catch(() => {});
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
