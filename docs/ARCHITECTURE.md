# 具身中枢架构

## 1. 定位

`embodied-hub` 是「一个大脑，多个身体」里的具身运行时核心：

- **一个大脑**：WhaleLife / dsh_girl / 外部编排器中的 LLM、人格、记忆、语音、视觉；
- **一个中枢**：唯一状态源（12 维情绪/体感向量），负责把状态、语义动作、语音编成 `PerformanceFrame`，执行 IoT 策略、路由命令、看门狗；
- **多个身体**：全部通过 **WebSocket 实体协议** 接入，分为三类角色：
  1. `avatar`：2D/3D 皮套，视为**虚拟实体**；
  2. `twin`：物理孪生（ESP32、舵机、灯带、触摸、温度、小屏），**直接**连中枢 WS；
  3. `ha-bridge`：Home Assistant 桥接，整屋 IoT 设备经 HA 管理。

```
                 ┌──────────────────────────────┐
   聊天/语音/日程 │  认知层（WhaleLife / DSH）    │
                 │  人格 · 记忆 · LLM · 语音/视觉 │
                 └──────────────┬───────────────┘
                                │ 状态增量 / 语义事件（后续适配）
                 ┌──────────────▼───────────────┐
                 │        EmbodiedHub           │
                 │ 12 维状态 → PerformanceFrame │
                 │ IoT 策略 · 限频 · 心跳看门狗 │
                 └───┬──────────┬───────────┬───┘
              WS     │    WS    │     WS    │
              ┌──────▼───┐ ┌────▼────┐ ┌────▼─────────┐
              │ avatar   │ │ twin    │ │ ha-bridge    │
              │ 2D/3D皮套 │ │ ESP32等 │ │ HA WS API    │
              └──────────┘ └─────────┘ └──────┬───────┘
                                             │
                                      Home Assistant
                                 灯 / 开关 / 传感器 / 门锁…
```

为什么统一走 WebSocket：

- 中枢、皮套、硬件、HA 桥接可以在同一台机器或局域网内不同设备上，全双工、低延迟、无公网依赖；
- 下行可以随时推帧/命令，上行可以推事件/回执/心跳；
- 实体协议只有一种，不区分“本机进程内”还是“局域网设备”，便于测试与替换。

## 2. 表演帧：唯一输出

中枢对外的核心对象是 `PerformanceFrame`：

```jsonc
{
  "protocol": 1,
  "seq": 3,
  "at": 1766000000000,
  "state": {
    "vector": { "energy": 0.6, "valence": 0.55, "arousal": 0.5, "...": 0 },
    "emotion": "happy",
    "pose": "idle",
    "intent": "greet"
  },
  "motion": [ { "channel": "head.nod", "amount": 0.5, "durationMs": 600 } ],
  "speech": { "text": "你回来啦", "audioUrl": null, "visemes": [] },
  "gaze": { "x": 0.2, "y": 0 }
}
```

- **状态向量（12 维，[0,1]）**：`energy / valence / arousal / focus / warmth / curiosity / shyness / fatigue / blush / posture / thermal / gazeX`；
- `emotion / pose / intent` 默认从向量投影，外部也可显式覆盖；
- **语义动作通道**：`head.nod / head.tilt / head.shake / body.sway / body.bounce / arm.wave / tail.wag / ear.perk / gaze.shift`，也允许自定义；
- 关键原则：**LLM/大脑不直接写骨骼旋转或舵机 PWM**，只产生状态增量或语义动作；适配器按自身能力编译并限幅。

### 2.1 皮套是虚拟实体

每个 2D/3D 皮套（Live2D、VRM、GLB/three-pet）作为 `avatar` 实体接入：

- 收到 `frame` 后映射：
  - Live2D：表情参数 + 口型 `ParamMouthOpenY` + 物理；
  - VRM：表情 morph + 骨骼/lookAt/lip-sync；
  - GLB：morph + 程序化骨骼/弹簧/衣物；
- 能力差异通过 `hello.caps` 声明（如 `expression / lipsync / spring / wardrobe`），中枢不知道渲染细节，只广播统一帧；
- 切换皮套=断开一个 `avatar` 实体再接入另一个，状态向量连续不丢；
- 未连接任何 `avatar` 时中枢照常运行；新接入的实体在 `hello-ack` 后立即收到最近一帧完成对齐。

### 2.2 物理孪生直连 WS

ESP32 / 桌面机器人 / 灯带等硬件作为 `twin` 实体直连中枢：

- 下行：`frame` 中的 `state/motion/speech` → 灯色/亮度、舵机关键帧、小屏字幕、喇叭；
- 上行：`event`（`touch / temperature / button / presence / say / sensor / custom`）→ 中枢更新状态并广播给所有身体；
- `say` 事件会附带为 `speech` 帧，皮套可同步口型；
- 硬件侧必须做本地硬限位、速率限制和失联安全姿态（看门狗）；中枢侧通过心跳超时标记离线并广播 `notice`；
- 默认端口 `8943`，局域网部署务必设置共享 token。

### 2.3 IoT 全部走 Home Assistant 桥接

`ha-bridge` 是唯一接触 HA 的组件：

1. 用长期访问令牌连接 `ws(s)://<ha>/api/websocket`；
2. `get_states` 读取实体并按域/`include`/`exclude` 过滤，作为 hello.devices 注册到中枢；
3. `subscribe_events(state_changed)`：状态变化映射为 `DeviceEvent`：
   - 温度传感器 → `temperature`（驱动 `thermal/fatigue/energy`）；
   - 存在/移动/门窗 `binary_sensor` → `presence`（驱动 `curiosity/warmth/...`）；
   - 其他 → `sensor`（进入事件帧，供后续规则使用，目前不改向量）；
   - 同值状态抖动直接丢弃；
4. 收到中枢 `command`：
   - `action = <domain>.<service>`；
   - `args` → `service_data`，`deviceId` → `target.entity_id`；
   - 调用 HA `call_service`，成功/失败回 `command-result`，失败带 `detail`。

中枢不直接管理设备协议；新增品牌/协议由 Home Assistant 集成层承接。当前实现只在启动时发现一次设备并单次连接，后续再补断线重连与增量设备发现。

## 3. 中枢核心

### 3.1 状态与事件

- 初始向量中性；`applyDeviceEvent` 是有界纯函数；
- `ingest(event)`：校验 → 应用事件影响 → 广播新帧；
- `adjustState(delta)`：供后续 LLM/UI 注入相对变化（每个维度增量限幅 [-1,1]，结果 [0,1]）；
- `publish(input)`：广播帧，序号 `seq` 单调递增，携带 `at` 时间戳。

### 3.2 IoT 策略

```jsonc
{ "allowed": ["light.*", "scene.*"], "requireConfirm": ["lock.*", "gas.*", "valve.*"], "maxCommandsPerMinute": 60 }
```

- `allowed` 默认空：所有 IoT 命令拒绝；
- `requireConfirm` 默认 `lock.* / gas.* / valve.*`：必须 `confirmed:true` 才放行；
- 限频按 `deviceId` 每 60 秒滑动窗口计数（只统计已放行命令）；
- 目标适配器必须在线且 `devices` 包含 `deviceId` 或 `*`；否则 `no_adapter`。

### 3.3 心跳与看门狗

- 任何合法消息都刷新该实体 `lastSeen`；
- `ping/heartbeat` 有明确应答；默认 15 秒未活动视为离线（`heartbeatTimeoutMs` 可配）；
- 离线/上线通过 `notice` 广播给所有实体；离线实体不再接收 `command`（`no_adapter`）；
- 网关每 5 秒自动扫描，测试中可关闭自动扫描手动 `sweep()`。

## 4. 可靠性、性能与安全边界

| 项 | 约定 |
| --- | --- |
| 本地环回延迟 | 状态机/帧生成 < 1 ms，WS 本机 < 5 ms；口型同步目标 < 100 ms |
| 状态推送 | 事件驱动，中枢不做固定高频轮询；后续可加 5 Hz 限频广播 |
| 消息大小 | 默认 64 KiB；超限由 WS 层断开 |
| 握手 | 10 秒内必须 `hello`；协议版本不匹配/未授权/重复实体/实体过多都会返回 `error` 并按关闭码断开 |
| 命令回执 | `ha-bridge` 必须在 5 秒内回 `command-result`，否则命令超时失败 |
| 传输安全 | 默认仅 `127.0.0.1`；局域网需 token；公网须 TLS 反向代理/VPN |
| 物理安全 | 危险设备需确认；实体端本地看门狗回到安全姿态；中枢不下发未经规范化的原始动作 |

## 5. 落地路线

1. **当前版本**：协议/中枢/WS 网关/HA 桥接/模拟与测试（本仓库）。
2. **接入真实皮套**：在 `dsh_girl` 或 `open-feiyu-vtuber` 侧写 `avatar` WS 客户端，把 `PerformanceFrame` 映射到现有 Live2D/VRM/GLB 适配器；复用 12 维向量，去掉重复状态源。
3. **物理孪生原型**：ESP32-S3 + 灯带 + 1-2 舵机 + 触摸/温度，连中枢 WS，验证 5 Hz 左右的帧消费、命令回执、断线安全姿态。
4. **IoT 场景**：HA 中只开放非危险设备 → 接入 `allowed` 白名单 → 灯光/场景联动 → 最后才开放门锁/大功率设备并保留确认。
5. **远程入口**：由 WhaleLife `channels-hub` 接收 QQ/飞书/TG 指令，管理员权限与 `confirmed` 映射到中枢策略。
