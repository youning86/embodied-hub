# embodied-hub · 具身中枢

> 一个大脑，多个身体：**2D/3D 皮套、物理孪生和 Home Assistant 设备全部以 WebSocket 实体接入同一套表演帧与安全策略。**

当前状态：`0.1.0` 骨架，已实现协议、中枢核心、WebSocket 实体网关、Home Assistant 桥接、模拟适配器、演示与测试。

## 核心约定

| 身体 | 接入方式 | 职责 |
| --- | --- | --- |
| **2D/3D 皮套** | `avatar` 实体，WebSocket 客户端 | 视为**虚拟实体**：连上中枢 WS，接收 `frame`（情绪/语义动作/语音/口型/目光）并表演 |
| **物理孪生** | `twin` 实体，**直接**连中枢 WebSocket | ESP32 / 舵机 / 灯带 / 触摸 / 温度 / 小屏：消费同一份 `frame`，回传 `event` |
| **Home Assistant 设备** | `ha-bridge` 实体，经 HA WebSocket API 桥接 | IoT 设备管理全部走 HA：桥接把 HA 实体注册为设备、把状态变化转成 `event`、把中枢命令转成 `call_service` |

```
 2D/3D 皮套 (avatar)  ── WS ──┐
 物理孪生   (twin)    ── WS ──┼──►  EmbodiedHub（WS 服务端，默认 127.0.0.1:8943）
 HA 桥接    (ha-bridge) ─ WS ─┘        │ 唯一状态源：12 维向量 → PerformanceFrame
                                       │ 策略：最小权限 / 危险动作确认 / 限频
                                       ▼
                         Home Assistant WS API ── 灯 / 开关 / 传感器 / 门锁 / 场景
```

## 特性

- **统一表演帧**：`PerformanceFrame = {state(12 维 + emotion/pose/intent), motion(语义动作关键帧), speech(文本/音频/口型), gaze}`，皮套与硬件订阅同一份，不各自跑情绪。
- **语义动作 IR**：动作通道如 `head.nod` / `tail.wag` / `arm.wave`，由各身体自行编译成骨骼/参数或舵机角度，并按能力降级。
- **WS 实体协议**：`hello` / `hello-ack`、`frame`、`event` / `ack`、`command` / `command-result`、`ping` / `pong`、`notice`；握手支持协议版本与可选共享 token。
- **心跳与看门狗**：实体超时未心跳自动标记离线并广播 `adapter.offline`，恢复后广播 `adapter.online`；命令支持回执与超时失败。
- **IoT 安全默认值**：默认动作白名单为空（全部拒绝）；`lock.* / gas.* / valve.*` 默认必须 `confirmed:true`；按设备限频。
- **HA 专用桥接**：`ha-bridge` 通过 Home Assistant 的 WebSocket API 认证、订阅 `state_changed`、调用 `call_service`，不直接对接各品牌云。
- **纯 TypeScript / Node 24**：运行时唯一依赖 `ws`。

## 快速开始

```bash
npm install
npm run check      # tsc --noEmit
npm test           # node:test（协议 / 策略 / 中枢 / WS 网关 / HA 桥接）
npm run demo       # 内存模拟：一个中枢 + 头像/硬件/IoT 三个模拟身体
```

### 启动中枢 WS 服务

```bash
# 默认 ws://127.0.0.1:8943；默认 IoT 策略拒绝所有命令
EMBODIED_HUB_TOKEN=change-me \
EMBODIED_HUB_POLICY='{"allowed":["light.*","scene.*"],"requireConfirm":["lock.*"]}' \
npm run server
```

环境变量：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `EMBODIED_HUB_HOST` | `127.0.0.1` | 监听地址；局域网接入硬件时才改成 `0.0.0.0` |
| `EMBODIED_HUB_PORT` | `8943` | 监听端口 |
| `EMBODIED_HUB_TOKEN` | 空 | 非空时实体 `hello.token` 必须一致 |
| `EMBODIED_HUB_POLICY` | 最小权限 | IoT 策略 JSON：`allowed` / `requireConfirm` / `maxCommandsPerMinute` |
| `HA_URL` / `HA_TOKEN` | 空 | 同时启动 Home Assistant 桥接实体（可省略，单独跑桥接） |
| `HA_ENTITY_ID` | `ha.home` | 桥接实体在中枢中的 id |
| `HA_DOMAINS` / `HA_INCLUDE` / `HA_EXCLUDE` | 默认域 | 逗号分隔的 HA 域与实体过滤 |

### 单独启动 Home Assistant 桥接

```bash
EMBODIED_HUB_URL=ws://127.0.0.1:8943 \
EMBODIED_HUB_TOKEN=change-me \
HA_URL=http://homeassistant.local:8123 \
HA_TOKEN=<长期访问令牌> \
npm run ha-bridge
```

`HA_URL` 会自动规范化为 `ws(s)://<host>/api/websocket`。桥接默认暴露 `light / switch / scene / script / sensor / binary_sensor / lock / climate / media_player` 域，可用 `HA_DOMAINS`、`HA_INCLUDE`、`HA_EXCLUDE` 收窄。

## WS 消息速览

所有消息都是 JSON 文本帧，完整说明见 [docs/PROTOCOL.md](docs/PROTOCOL.md)。

```jsonc
// 实体 → 中枢
{ "type": "hello", "protocol": 1, "role": "twin", "entityId": "twin.whale",
  "token": "...", "caps": ["led", "servo", "touch"], "devices": ["desk-whale"] }

// 中枢 → 实体
{ "type": "hello-ack", "protocol": 1, "server": "embodied-hub",
  "entityId": "twin.whale", "role": "twin", "heartbeatTimeoutMs": 15000, "at": 1766000000000 }

// 中枢 → avatar / twin（每次 publish 广播）
{ "type": "frame", "frame": {
  "protocol": 1, "seq": 3, "at": 1766000000000,
  "state": { "vector": { "energy": 0.6, "...": 0.5 }, "emotion": "happy", "pose": "idle", "intent": "greet" },
  "motion": [ { "channel": "head.nod", "amount": 0.5, "durationMs": 600 } ],
  "speech": { "text": "你回来啦" },
  "gaze": { "x": 0, "y": 0 }
} }

// 物理孪生/HA 桥接 → 中枢；deviceId 省略时取实体第一个 device（否则 entityId）
{ "type": "event", "event": { "kind": "touch", "payload": { "part": "head" } } }
{ "type": "ack", "of": "event", "ok": true, "seq": 4, "at": 1766000000000 }

// 中枢 → ha-bridge；ha-bridge 必须回 command-result
{ "type": "command", "command": { "id": "cmd-1", "deviceId": "light.living_room",
  "action": "light.turn_on", "args": { "brightness": 180 }, "confirmed": false, "issuedAt": 1766000000000 } }
{ "type": "command-result", "id": "cmd-1", "ok": true }

// 心跳
{ "type": "ping", "at": 123 }              // → { "type": "pong", "at": ..., "echo": 123 }
{ "type": "heartbeat" }                    // → { "type": "heartbeat-ack", "at": ... }
```

### HA 桥接映射约定

| 中枢侧 | Home Assistant 侧 |
| --- | --- |
| `entityId` / `deviceId` | HA `entity_id`（如 `light.living_room`） |
| `command.action` | `<domain>.<service>`（如 `light.turn_on` → `{ domain: "light", service: "turn_on" }`） |
| `command.args` | `service_data` |
| 目标设备 | `target: { entity_id: <deviceId> }` |
| HA `state_changed` | `temperature` / `presence` / `sensor` 三类 `DeviceEvent` |

## 仓库结构

```text
src/
  protocol.ts     表演帧、12 维状态、语义动作、设备事件、校验与投影
  policy.ts       IoT 白名单 / 危险动作确认 / 动作匹配
  hub.ts          中枢核心：唯一状态、帧广播、事件入站、命令路由、心跳看门狗
  ws-protocol.ts  WS 实体协议消息类型、清洗与关闭码
  ws-server.ts    WS 服务端网关：hello/鉴权/去重/心跳/命令回执超时
  ha-bridge.ts    Home Assistant WS API 桥接（hello 实体 + state_changed + call_service）
  mock.ts         内存模拟适配器（演示/测试）
  cli.ts          内存演示入口
  server.ts       中枢 WS 服务入口
  ha-bridge-cli.ts 独立 HA 桥接入口
tests/            protocol / policy / hub / ws-gateway / ha-bridge 端到端测试
docs/
  ARCHITECTURE.md 架构与落地方案
  PROTOCOL.md     WS 实体协议 v1 规范
```

## 与 WhaleLife / dsh_girl 的关系

- **认知与人格**留在 WhaleLife（人格、记忆、LLM、`omni` 语音、`vision` 视听理解、`channels-hub` 远程聊天入口）；
- **具身中枢**即本仓库：接收状态/语音/动作并广播给所有身体，通过 WS 连接 `avatar`、`twin`、`ha-bridge`；
- **2D/3D 皮套**从 `dsh_girl`、`open-feiyu-vtuber` 等渲染端接入为 `avatar` 实体；皮套切换不影响中枢状态；
- **物理孪生**把 `dsh_girl` 早期点对点的 `hardware-server` 思路升级为中枢统一协议：同一份 `frame` 直接驱动灯带/舵机，实体 `event` 回到中枢；
- **远程交互**通过 `channels-hub` 进入，危险 IoT 命令走管理员/确认策略。

## 安全与部署边界

- 默认只监听 `127.0.0.1`；局域网硬件接入请显式改 `EMBODIED_HUB_HOST=0.0.0.0` 并设置 `EMBODIED_HUB_TOKEN`，不要直接暴露公网（公网请加 TLS 反向代理 / VPN）。
- IoT 动作默认全部拒绝，必须先配置 `allowed`；`lock.* / gas.* / valve.*` 默认要求 `confirmed:true`；每设备默认每分钟最多 60 条已放行命令。
- 中枢只广播经过校验的语义动作，不把 LLM 原始输出直接转成舵机 PWM；实体端仍需本地硬限位与失联安全姿态。
- 消息大小上限默认 64 KiB；`data/`、`node_modules/`、`.env` 不入库。

## 路线图

- [x] 表演帧/设备事件协议、12 维状态与投影
- [x] 中枢核心、策略引擎、心跳看门狗、命令回执/超时
- [x] WebSocket 实体网关（avatar / twin / ha-bridge）
- [x] Home Assistant 桥接（发现、状态事件、服务调用）
- [ ] dsh_girl / open-feiyu-vtuber 的 `avatar` 实体适配器
- [ ] ESP32 物理孪生参考固件（WS 客户端 + 看门狗安全姿态）
- [ ] 中枢配置/状态页面与事件日志
- [ ] 断线重连/resume、TLS、多中枢/多房间与场景编排
- [ ] `channels-hub` 远程入口与管理员确认联动

## 许可

AGPL-3.0-only，附加条款见 [LICENSE-ADDITIONAL](LICENSE-ADDITIONAL)。
