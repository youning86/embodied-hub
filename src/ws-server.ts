/*! Copyright (c) 2026 youning86 and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

/**
 * WebSocket 实体网关：
 * - 中枢作为 WS 服务端，物理孪生/2D-3D 皮套/HA 桥接都作为 WS 实体客户端接入；
 * - hello 握手（协议版本、角色、可选共享 token、caps/devices）、心跳/看门狗；
 * - 下行广播 frame/notice，给 ha-bridge 下发 command 并等待 command-result；
 * - 上行 event 交给 Hub.ingest，say 事件变成语音帧，ping/pong 保持在线。
 */
import { WebSocketServer, WebSocket } from "ws";
import type { EmbodiedHub, HubAdapter, HubNotice } from "./hub.ts";
import { cleanToken, type DispatchedCommand } from "./protocol.ts";
import {
  cleanStringList,
  ENTITY_PROTOCOL_VERSION,
  entityRoleToAdapterKind,
  isEntityRole,
  parseWireMessage,
  WS_CLOSE_CODES,
  type AckMessage,
  type CommandMessage,
  type EntityRole,
  type ErrorMessage,
  type FrameMessage,
  type HelloAckMessage,
  type HeartbeatAckMessage,
  type HubToEntityMessage,
  type NoticeMessage,
  type PongMessage,
} from "./ws-protocol.ts";

export type HubWsGatewayOptions = {
  hub: EmbodiedHub;
  host?: string;
  port?: number;
  /** 非空时，实体 hello 必须带同名 token。 */
  token?: string;
  maxEntities?: number;
  maxPayloadBytes?: number;
  helloTimeoutMs?: number;
  commandTimeoutMs?: number;
  /** 看门狗扫描间隔；0 表示不自动扫描（测试可手动调用 sweep）。 */
  watchdogIntervalMs?: number;
  now?: () => number;
  onLog?: (message: string) => void;
};

export type GatewayAddress = { host: string; port: number; url: string };

type PendingCommand = {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type Connection = {
  socket: WebSocket;
  entityId?: string;
  role?: EntityRole;
  devices: string[];
  registered: boolean;
  closed: boolean;
  helloDeadline?: ReturnType<typeof setTimeout>;
  pending: Map<string, PendingCommand>;
};

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8943;
const DEFAULT_MAX_ENTITIES = 16;
const DEFAULT_MAX_PAYLOAD_BYTES = 64 * 1024;
const DEFAULT_HELLO_TIMEOUT_MS = 10_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 5000;
const DEFAULT_WATCHDOG_INTERVAL_MS = 5000;

function rawToString(data: unknown): string {
  if (typeof data === "string") return data;
  if (Array.isArray(data)) return Buffer.concat(data as Uint8Array[]).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  return String(data);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function urlHost(host: string): string {
  if (host === "0.0.0.0" || host === "::" || host === "") return "127.0.0.1";
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

export class HubWsGateway {
  readonly #hub: EmbodiedHub;
  readonly #host: string;
  readonly #port: number;
  readonly #token: string;
  readonly #maxEntities: number;
  readonly #maxPayloadBytes: number;
  readonly #helloTimeoutMs: number;
  readonly #commandTimeoutMs: number;
  readonly #watchdogIntervalMs: number;
  readonly #now: () => number;
  readonly #log: (message: string) => void;
  readonly #connections = new Set<Connection>();
  #wss: WebSocketServer | undefined;
  #address: GatewayAddress | undefined;
  #watchdog: ReturnType<typeof setInterval> | undefined;
  #starting: Promise<GatewayAddress> | undefined;

  constructor(options: HubWsGatewayOptions) {
    this.#hub = options.hub;
    this.#host = options.host ?? DEFAULT_HOST;
    this.#port = options.port ?? DEFAULT_PORT;
    this.#token = options.token ?? "";
    this.#maxEntities = options.maxEntities ?? DEFAULT_MAX_ENTITIES;
    this.#maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
    this.#helloTimeoutMs = options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
    this.#commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.#watchdogIntervalMs = options.watchdogIntervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS;
    this.#now = options.now ?? (() => Date.now());
    this.#log = options.onLog ?? (() => {});
  }

  get running(): boolean {
    return this.#wss !== undefined;
  }

  get address(): GatewayAddress | undefined {
    return this.#address ? { ...this.#address } : undefined;
  }

  connectionCount(): number {
    return this.#connections.size;
  }

  start(): Promise<GatewayAddress> {
    if (this.#address) return Promise.resolve({ ...this.#address });
    if (this.#starting) return this.#starting;
    this.#starting = new Promise<GatewayAddress>((resolve, reject) => {
      const wss = new WebSocketServer({
        host: this.#host,
        port: this.#port,
        maxPayload: this.#maxPayloadBytes,
      });
      this.#wss = wss;
      let settled = false;
      const cleanup = () => {
        wss.off("listening", onListening);
        wss.off("error", onError);
      };
      const onError = (error: Error) => {
        if (settled) {
          this.#log("WS 网关错误：" + errorText(error));
          return;
        }
        settled = true;
        cleanup();
        this.#wss = undefined;
        this.#starting = undefined;
        wss.close();
        reject(error);
      };
      const onListening = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const raw = wss.address();
        const actualPort = typeof raw === "object" && raw ? raw.port : this.#port;
        const address: GatewayAddress = {
          host: this.#host,
          port: actualPort,
          url: `ws://${urlHost(this.#host)}:${actualPort}`,
        };
        this.#address = address;
        this.#starting = undefined;
        wss.on("error", (error) => this.#log("WS 网关错误：" + errorText(error)));
        wss.on("connection", (socket) => this.#onConnection(socket));
        if (this.#watchdogIntervalMs > 0) {
          this.#watchdog = setInterval(() => this.sweep(), this.#watchdogIntervalMs);
          this.#watchdog.unref?.();
        }
        this.#log(`WS 网关已监听 ${address.url}（角色：avatar / twin / ha-bridge）`);
        resolve({ ...address });
      };
      wss.once("listening", onListening);
      wss.once("error", onError);
    });
    return this.#starting;
  }

  /** 看门狗：把超时未心跳的实体标记离线并广播通知，返回本次新离线实体 id。 */
  sweep(now?: number): string[] {
    return this.#hub.tick(now ?? this.#now());
  }

  async close(): Promise<void> {
    if (!this.#wss) return;
    if (this.#watchdog) {
      clearInterval(this.#watchdog);
      this.#watchdog = undefined;
    }
    const wss = this.#wss;
    for (const conn of [...this.#connections]) {
      for (const pending of conn.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error("hub closing"));
      }
      conn.pending.clear();
      try {
        conn.socket.terminate();
      } catch {
        // 忽略关闭中的 socket 异常
      }
    }
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
    this.#wss = undefined;
    this.#address = undefined;
    this.#starting = undefined;
  }

  #onConnection(socket: WebSocket): void {
    if (this.#connections.size >= this.#maxEntities) {
      const temp: Connection = { socket, devices: [], registered: false, closed: false, pending: new Map() };
      this.#rejectAndClose(temp, WS_CLOSE_CODES.tooManyEntities, "too_many_entities");
      return;
    }
    const conn: Connection = { socket, devices: [], registered: false, closed: false, pending: new Map() };
    this.#connections.add(conn);
    if (this.#helloTimeoutMs > 0) {
      conn.helloDeadline = setTimeout(() => {
        if (!conn.registered && !conn.closed) {
          this.#rejectAndClose(conn, WS_CLOSE_CODES.helloTimeout, "hello_timeout");
          this.#cleanup(conn);
        }
      }, this.#helloTimeoutMs);
      conn.helloDeadline.unref?.();
    }
    socket.on("message", (data) => {
      this.#onMessage(conn, data);
    });
    socket.on("close", () => {
      this.#cleanup(conn);
    });
    socket.on("error", (error) => {
      this.#log("实体 socket 错误：" + errorText(error));
    });
  }

  #onMessage(conn: Connection, data: unknown): void {
    if (conn.closed) return;
    const msg = parseWireMessage(rawToString(data));
    if (!msg) {
      this.#sendError(conn, "bad_message", "消息必须是带 type 的 JSON 对象");
      return;
    }
    if (!conn.registered) {
      if (msg.type !== "hello") {
        this.#rejectAndClose(conn, WS_CLOSE_CODES.badMessage, "hello_required");
        this.#cleanup(conn);
        return;
      }
      this.#handleHello(conn, msg);
      return;
    }

    // 任意合法消息都刷新心跳
    if (conn.entityId) this.#hub.heartbeat(conn.entityId, this.#now());

    switch (msg.type) {
      case "ping": {
        const echo = typeof msg.at === "number" && Number.isFinite(msg.at) ? msg.at : undefined;
        const pong: PongMessage = { type: "pong", at: this.#now(), ...(echo !== undefined ? { echo } : {}) };
        this.#send(conn, pong);
        break;
      }
      case "heartbeat": {
        const ack: HeartbeatAckMessage = { type: "heartbeat-ack", at: this.#now() };
        this.#send(conn, ack);
        break;
      }
      case "event": {
        void this.#handleEvent(conn, msg);
        break;
      }
      case "command-result": {
        this.#handleCommandResult(conn, msg);
        break;
      }
      default:
        this.#sendError(conn, "unknown_message", `不支持的消息类型：${String(msg.type)}`);
        break;
    }
  }

  #handleHello(conn: Connection, msg: Record<string, unknown>): void {
    if (msg.protocol !== ENTITY_PROTOCOL_VERSION) {
      this.#rejectAndClose(conn, WS_CLOSE_CODES.unsupportedProtocol, "unsupported_protocol");
      this.#cleanup(conn);
      return;
    }
    if (this.#token && (typeof msg.token !== "string" || msg.token !== this.#token)) {
      this.#rejectAndClose(conn, WS_CLOSE_CODES.unauthorized, "unauthorized");
      this.#cleanup(conn);
      return;
    }
    if (!isEntityRole(msg.role)) {
      this.#rejectAndClose(conn, WS_CLOSE_CODES.badMessage, "bad_role");
      this.#cleanup(conn);
      return;
    }
    const entityId = cleanToken(msg.entityId, 200);
    if (!entityId) {
      this.#rejectAndClose(conn, WS_CLOSE_CODES.badMessage, "bad_entity_id");
      this.#cleanup(conn);
      return;
    }
    const taken = [...this.#connections].some((other) => other !== conn && other.entityId === entityId);
    if (taken || this.#hub.adapters().some((adapter) => adapter.id === entityId)) {
      this.#rejectAndClose(conn, WS_CLOSE_CODES.duplicateEntity, "duplicate_entity");
      this.#cleanup(conn);
      return;
    }

    const role = msg.role;
    const caps = cleanStringList(msg.caps, { maxItems: 64, maxLength: 120 });
    const devices = cleanStringList(msg.devices, { maxItems: 1024 });
    const adapter: HubAdapter = {
      id: entityId,
      kind: entityRoleToAdapterKind(role),
      caps,
      devices,
      onFrame: (frame) => {
        // 皮套（虚拟实体）和物理孪生消费表演帧；HA 桥接只处理命令/事件
        if (role === "ha-bridge") return;
        const frameMessage: FrameMessage = { type: "frame", frame };
        this.#send(conn, frameMessage);
      },
      onNotice: (notice: HubNotice) => {
        const noticeMessage: NoticeMessage = { type: "notice", notice };
        this.#send(conn, noticeMessage);
      },
    };
    if (role === "ha-bridge") {
      adapter.onCommand = (command) => this.#sendCommand(conn, command);
    }
    try {
      this.#hub.registerAdapter(adapter);
    } catch (error) {
      this.#rejectAndClose(conn, WS_CLOSE_CODES.duplicateEntity, errorText(error));
      this.#cleanup(conn);
      return;
    }

    conn.entityId = entityId;
    conn.role = role;
    conn.devices = devices;
    conn.registered = true;
    if (conn.helloDeadline) {
      clearTimeout(conn.helloDeadline);
      conn.helloDeadline = undefined;
    }
    const ack: HelloAckMessage = {
      type: "hello-ack",
      protocol: ENTITY_PROTOCOL_VERSION,
      server: "embodied-hub",
      entityId,
      role,
      heartbeatTimeoutMs: this.#hub.heartbeatTimeoutMs,
      at: this.#now(),
    };
    this.#send(conn, ack);
    if (role !== "ha-bridge") {
      const latest = this.#hub.frame();
      if (latest) {
        const frameMessage: FrameMessage = { type: "frame", frame: latest };
        this.#send(conn, frameMessage);
      }
    }
    this.#log(`实体已接入：${role} ${entityId}（caps=${caps.join(",") || "-"}，devices=${devices.length}）`);
  }

  async #handleEvent(conn: Connection, msg: Record<string, unknown>): Promise<void> {
    const raw = msg.event;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      const ack: AckMessage = { type: "ack", of: "event", ok: false, error: "invalid_event", at: this.#now() };
      this.#send(conn, ack);
      return;
    }
    const candidate: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
    if (candidate.deviceId === undefined || candidate.deviceId === "") {
      candidate.deviceId = conn.devices[0] ?? conn.entityId ?? "";
    }
    try {
      const result = await this.#hub.ingest(candidate);
      if (result.ok) {
        const ack: AckMessage = { type: "ack", of: "event", ok: true, seq: result.seq, at: this.#now() };
        this.#send(conn, ack);
      } else {
        const ack: AckMessage = { type: "ack", of: "event", ok: false, error: result.reason, at: this.#now() };
        this.#send(conn, ack);
      }
    } catch (error) {
      this.#sendError(conn, "event_failed", errorText(error));
    }
  }

  #handleCommandResult(conn: Connection, msg: Record<string, unknown>): void {
    const id = cleanToken(msg.id, 120);
    if (!id) {
      this.#sendError(conn, "bad_command_result", "缺少有效的 command id");
      return;
    }
    const pending = conn.pending.get(id);
    if (!pending) {
      this.#sendError(conn, "unknown_command", `没有等待中的命令：${id}`);
      return;
    }
    conn.pending.delete(id);
    clearTimeout(pending.timer);
    if (msg.ok === true) {
      pending.resolve();
    } else {
      const detail = typeof msg.detail === "string" && msg.detail.trim() ? msg.detail.trim() : "command failed";
      pending.reject(new Error(detail));
    }
  }

  #sendCommand(conn: Connection, command: DispatchedCommand): Promise<void> {
    if (conn.closed) return Promise.reject(new Error("entity disconnected"));
    if (conn.pending.has(command.id)) return Promise.reject(new Error(`duplicate command id: ${command.id}`));
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.pending.delete(command.id);
        reject(new Error("command timeout"));
      }, this.#commandTimeoutMs);
      timer.unref?.();
      conn.pending.set(command.id, {
        resolve: () => resolve(),
        reject,
        timer,
      });
      const message: CommandMessage = { type: "command", command };
      if (!this.#send(conn, message)) {
        clearTimeout(timer);
        conn.pending.delete(command.id);
        reject(new Error("entity disconnected"));
      }
    });
  }

  #cleanup(conn: Connection): void {
    if (conn.closed) return;
    conn.closed = true;
    if (conn.helloDeadline) {
      clearTimeout(conn.helloDeadline);
      conn.helloDeadline = undefined;
    }
    for (const pending of conn.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("entity disconnected"));
    }
    conn.pending.clear();
    this.#connections.delete(conn);
    if (conn.registered && conn.entityId) {
      this.#hub.unregisterAdapter(conn.entityId);
      this.#log(`实体已断开：${conn.role ?? "?"} ${conn.entityId}`);
    }
  }

  #send(conn: Connection, message: HubToEntityMessage): boolean {
    if (conn.closed || conn.socket.readyState !== WebSocket.OPEN) return false;
    try {
      conn.socket.send(JSON.stringify(message));
      return true;
    } catch (error) {
      this.#log("发送消息失败：" + errorText(error));
      return false;
    }
  }

  #sendError(conn: Connection, error: string, detail?: string): void {
    const message: ErrorMessage = { type: "error", error, ...(detail ? { detail } : {}) };
    this.#send(conn, message);
  }

  #rejectAndClose(conn: Connection, code: number, error: string): void {
    this.#sendError(conn, error);
    try {
      conn.socket.close(code, error.slice(0, 100));
    } catch {
      // 忽略关闭异常
    }
  }
}
