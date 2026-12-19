# WebSocket 实体协议 v1

所有实体（`avatar` / `twin` / `ha-bridge`）都连接中枢的同一个 WebSocket 端点（默认 `ws://127.0.0.1:8943`），消息为 JSON 文本帧，UTF-8 编码，单条默认不超过 64 KiB。

## 1. 连接生命周期

```
客户端 ── connect ──► 中枢
客户端 ── hello ───► 中枢          10 秒内必须发送
中枢   ── hello-ack ► 客户端       握手成功
中枢   ── frame ───► 客户端        avatar / twin 收到广播；新接入先收最近一帧
客户端 ── event ───► 中枢
中枢   ── ack ─────► 客户端        event 处理结果
中枢   ── command ─► 客户端        仅 ha-bridge
客户端 ── command-result ► 中枢    必须回执，默认 5 秒超时
任意一方 ── ping/heartbeat ──► 对方 ── pong/heartbeat-ack
```

握手失败时中枢发送 `{ "type": "error", "error": "..." }` 并使用以下关闭码断开：

| 关闭码 | error | 场景 |
| --- | --- | --- |
| 4000 | `bad_message` / `hello_required` / `bad_role` / `bad_entity_id` | 非 JSON、未先 hello、角色非法、实体 id 非法 |
| 4001 | `unsupported_protocol` | `hello.protocol !== 1` |
| 4003 | `unauthorized` | 中枢设置了 token 但 `hello.token` 不匹配 |
| 4008 | `hello_timeout` | 连接后 10 秒内没有 hello |
| 4009 | `duplicate_entity` | entityId 已被在线实体或中枢内适配器占用 |
| 4029 | `too_many_entities` | 超过最大实体数（默认 16） |

`entityId` 要求：非空、≤200 字符、不含空白和控制字符。
`caps` 最多 64 项（每项 ≤120 字符）；`devices` 最多 1024 项（每项 ≤200 字符）。

## 2. 消息参考

### 2.1 hello / hello-ack

```jsonc
// 客户端 → 中枢
{
  "type": "hello",
  "protocol": 1,
  "role": "avatar",              // "avatar" | "twin" | "ha-bridge"
  "entityId": "avatar.desk",
  "token": "可选共享 token",
  "name": "可选显示名",
  "caps": ["model", "expression", "lipsync"],
  "devices": []                   // ha-bridge 填 HA entity_id 列表；twin 可填硬件设备 id
}

// 中枢 → 客户端
{
  "type": "hello-ack",
  "protocol": 1,
  "server": "embodied-hub",
  "entityId": "avatar.desk",
  "role": "avatar",
  "heartbeatTimeoutMs": 15000,
  "at": 1766000000000
}
```

角色说明：

| role | 中枢内适配器类别 | 收 `frame` | 收 `command` | 可发 `event` |
| --- | --- | --- | --- | --- |
| `avatar` | `avatar` | 是 | 否 | 可选（默认 deviceId 为 entityId） |
| `twin` | `twin` | 是 | 否 | 是（默认 deviceId 为 `devices[0]`，否则 entityId） |
| `ha-bridge` | `iot` | 否（丢弃） | 是（仅在 devices 命中时） | 是 |

### 2.2 frame（中枢 → avatar / twin）

```jsonc
{
  "type": "frame",
  "frame": {
    "protocol": 1,
    "seq": 3,
    "at": 1766000000000,
    "state": {
      "vector": {
        "energy": 0.6, "valence": 0.63, "arousal": 0.55, "focus": 0.5,
        "warmth": 0.58, "curiosity": 0.5, "shyness": 0.2, "fatigue": 0.15,
        "blush": 0.14, "posture": 0.5, "thermal": 0.5, "gazeX": 0.5
      },
      "emotion": "happy",        // neutral/happy/shy/curious/sleepy/angry/sad/surprised
      "pose": "idle",            // idle/alert/rest/lean/tilt
      "intent": "idle"           // idle/listen/speak/think/work/greet/play
    },
    "motion": [
      { "channel": "head.nod", "amount": 0.5, "durationMs": 600, "delayMs": 0, "easing": "ease-out" }
    ],
    "speech": {                  // 可选：仅 say 事件/语音发布时出现
      "text": "你回来啦",
      "audioUrl": "https://...", // 可选
      "durationMs": 1200,        // 可选
      "visemes": [ { "atMs": 100, "value": 0.8 } ]
    },
    "gaze": { "x": 0, "y": 0 }   // [-1,1]
  }
}
```

- `state.vector` 所有值在 `[0,1]`；
- `motion[].amount` 在 `[-1,1]`，`durationMs` 在 `[50,10000]`，`delayMs` 在 `[0,5000]`；
- 语义动作通道推荐：`head.nod / head.tilt / head.shake / body.sway / body.bounce / arm.wave / tail.wag / ear.perk / gaze.shift`，可扩展自定义通道；
- 每次广播 `seq` 递增；新接入的 avatar/twin 在 `hello-ack` 之后会立即收到当前最近一帧（如果存在）。

### 2.3 event / ack

```jsonc
// 客户端 → 中枢
{
  "type": "event",
  "event": {
    "kind": "touch",           // touch/temperature/button/presence/say/sensor/custom
    "deviceId": "desk-whale",  // 可省略：twin 取第一个 device，否则取 entityId
    "payload": { "part": "head" }
  }
}

// 中枢 → 客户端
{ "type": "ack", "of": "event", "ok": true, "seq": 4, "at": 1766000000000 }
{ "type": "ack", "of": "event", "ok": false, "error": "invalid_event", "at": 1766000000000 }
```

默认事件对状态向量的影响（有界并 clamp 到 `[0,1]`）：

| kind | payload | 变化 |
| --- | --- | --- |
| `touch` | 任意 | `warmth +0.08, valence +0.08, arousal +0.05, blush +0.04` |
| `temperature` | `{ value: number }` | ≥35：`thermal +0.15, fatigue +0.05, energy -0.04`；≤15：`thermal -0.10, energy +0.03` |
| `button` | 任意 | `arousal +0.08, energy +0.05` |
| `presence` | `{ present: boolean }`（缺省 true） | 在场：`curiosity +0.08, warmth +0.08, valence +0.04, energy +0.04`；离开：`curiosity -0.05, warmth -0.05, arousal -0.03` |
| `say` | `{ text: string }` | `warmth +0.02`，并生成 `speech` 帧 |
| `sensor` / `custom` | 任意（≤8 KiB JSON） | 不改变向量，仅广播帧 |

### 2.4 command / command-result（中枢 ↔ ha-bridge）

```jsonc
// 中枢 → ha-bridge
{
  "type": "command",
  "command": {
    "id": "cmd-1",
    "deviceId": "light.living_room",
    "action": "light.turn_on",
    "args": { "brightness": 180 },
    "confirmed": false,
    "issuedAt": 1766000000000
  }
}

// ha-bridge → 中枢
{ "type": "command-result", "id": "cmd-1", "ok": true }
{ "type": "command-result", "id": "cmd-1", "ok": false, "detail": "Home Assistant 调用失败：..." }
```

- `ha-bridge` 应在 5 秒内回执；超时/失败/断开会让中枢的 `dispatchCommand` 返回 `{ ok:false, reason:"adapter_error", id }`；
- 命令成功、失败都会给相关实体广播 `notice`（`kind: "command.result"`）；
- 同一 `command.id` 在未回执前不能重复使用。

### 2.5 心跳与在线

```jsonc
{ "type": "ping", "at": 1766000000000 }   // → { "type": "pong", "at": 1766000000000, "echo": 1766000000000 }
{ "type": "heartbeat" }                   // → { "type": "heartbeat-ack", "at": 1766000000000 }
```

- 任意合法消息都会刷新实体 `lastSeen`；
- 默认 15 秒未活动标记离线，并向所有实体广播
  `{ "type": "notice", "notice": { "kind": "adapter.offline", "adapterId": "...", "at": ... } }`；
- 离线后再次发消息/心跳会恢复在线并广播 `adapter.online`；
- 建议实体每 5–10 秒发送一次 `ping` 或 `heartbeat`。

### 2.6 notice / error

```jsonc
{ "type": "notice", "notice": { "kind": "adapter.online", "adapterId": "twin.whale", "at": 1766000000000 } }
{ "type": "notice", "notice": { "kind": "command.result", "adapterId": "ha.home", "commandId": "cmd-1", "ok": true } }
{ "type": "error", "error": "unknown_message", "detail": "不支持的消息类型：xxx" }
```

`notice.kind`：`adapter.online` / `adapter.offline` / `command.result`。

## 3. Home Assistant 桥接子协议

`ha-bridge` 内部同时是 Home Assistant WebSocket API 客户端：

1. 连接 `ws(s)://<ha-host>/api/websocket`（由 `HA_URL` 自动转换），等待 `auth_required`；
2. 发送 `{ "type": "auth", "access_token": "<长期令牌>" }`，等待 `auth_ok`；
3. `{ "id": 1, "type": "get_states" }` 获取实体列表，过滤后作为 `hello.devices`；
4. `{ "id": 2, "type": "subscribe_events", "event_type": "state_changed" }`；
5. 收到 `state_changed` → 映射为中枢 `{ "type": "event", "event": { deviceId, kind, payload } }`；
6. 收到中枢 `command` → 发送 `{ "id": n, "type": "call_service", "domain", "service", "service_data?", "target": { "entity_id": deviceId } }`，按 HA `result.success` 回 `command-result`。

默认暴露域：`light / switch / scene / script / sensor / binary_sensor / lock / climate / media_player`。

映射规则：

- `sensor` 且 `device_class=temperature` → `temperature`（`value` 取数值）；
- `binary_sensor` 且 `device_class ∈ {occupancy,motion,presence,door,window}` → `presence`（`present = state === "on"`）；
- 其余 → `sensor`（payload 含 `entityId/domain/state/deviceClass?`，不改向量）；
- `old_state.state === new_state.state` 时丢弃，避免属性抖动触发事件。

## 4. 版本演进规则

- 协议版本为 `1`；新增可选字段不升版本，删除/改变字段语义必须升版本并更新 `protocol`；
- 中枢对未知消息类型回 `error` 不主动断开；对未知字段忽略；
- 后续计划：`resume`/会话恢复、帧级 `ack`、命令幂等键、按角色订阅过滤、TLS/反向代理示例。
