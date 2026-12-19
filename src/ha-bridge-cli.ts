/*! Copyright (c) 2026 youning86 and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

/**
 * 独立 Home Assistant 桥接入口：`npm run ha-bridge`
 * 环境变量：
 * - EMBODIED_HUB_URL 默认 ws://127.0.0.1:8943
 * - EMBODIED_HUB_TOKEN 可选（中枢开启 token 时必填）
 * - HA_URL / HA_TOKEN（必填）
 * - HA_ENTITY_ID 默认 ha.home
 * - HA_DOMAINS / HA_INCLUDE / HA_EXCLUDE 逗号分隔的可选过滤
 */
import { HaBridge } from "./ha-bridge.ts";

function parseList(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  const list = value.split(",").map((item) => item.trim()).filter(Boolean);
  return list.length ? list : undefined;
}

const haUrl = process.env.HA_URL;
const haToken = process.env.HA_TOKEN;
if (!haUrl || !haToken) {
  console.error("缺少环境变量 HA_URL 或 HA_TOKEN。示例：HA_URL=http://homeassistant.local:8123 HA_TOKEN=... npm run ha-bridge");
  process.exit(1);
}

const bridge = new HaBridge({
  hubUrl: process.env.EMBODIED_HUB_URL || "ws://127.0.0.1:8943",
  hubToken: process.env.EMBODIED_HUB_TOKEN || undefined,
  homeAssistantUrl: haUrl,
  token: haToken,
  entityId: process.env.HA_ENTITY_ID || "ha.home",
  domains: parseList(process.env.HA_DOMAINS),
  include: parseList(process.env.HA_INCLUDE),
  exclude: parseList(process.env.HA_EXCLUDE),
  onLog: (message) => console.log(`[ha-bridge] ${message}`),
});

try {
  await bridge.start();
  console.log(`Home Assistant 桥接已上线：${bridge.devices.length} 个设备实体`);
} catch (error) {
  console.error("Home Assistant 桥接启动失败：" + (error instanceof Error ? error.message : String(error)));
  await bridge.stop();
  process.exit(1);
}

async function shutdown(): Promise<void> {
  console.log("正在关闭 Home Assistant 桥接…");
  await bridge.stop().catch(() => {});
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
