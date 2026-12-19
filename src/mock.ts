/*! Copyright (c) 2026 youning86 and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

/** 内存模拟适配器：给演示、协议联调与传输层开发用，不接真实模型/硬件。 */
import type { HubAdapter, HubNotice } from "./hub.ts";
import type { DispatchedCommand, PerformanceFrame } from "./protocol.ts";

export class MockAvatarAdapter implements HubAdapter {
  readonly id: string;
  readonly kind = "avatar" as const;
  readonly caps: readonly string[];
  frames: PerformanceFrame[] = [];
  notices: HubNotice[] = [];

  constructor(id = "avatar.mock", caps: readonly string[] = ["model", "expression", "lipsync"]) {
    this.id = id;
    this.caps = caps;
  }

  onFrame(frame: PerformanceFrame): void {
    this.frames.push(frame);
  }

  onNotice(notice: HubNotice): void {
    this.notices.push(notice);
  }
}

export class MockTwinAdapter implements HubAdapter {
  readonly id: string;
  readonly kind = "twin" as const;
  readonly devices: readonly string[];
  readonly caps: readonly string[];
  frames: PerformanceFrame[] = [];
  notices: HubNotice[] = [];

  constructor(id = "twin.mock", devices: readonly string[] = ["desk-whale"], caps: readonly string[] = ["led", "servo"]) {
    this.id = id;
    this.devices = devices;
    this.caps = caps;
  }

  onFrame(frame: PerformanceFrame): void {
    this.frames.push(frame);
  }

  onNotice(notice: HubNotice): void {
    this.notices.push(notice);
  }
}

export class MockIotAdapter implements HubAdapter {
  readonly id: string;
  readonly kind = "iot" as const;
  readonly devices: readonly string[];
  readonly caps: readonly string[];
  frames: PerformanceFrame[] = [];
  commands: DispatchedCommand[] = [];
  notices: HubNotice[] = [];

  constructor(id = "iot.mock", devices: readonly string[] = [], caps: readonly string[] = ["light", "switch", "sensor"]) {
    this.id = id;
    this.devices = devices;
    this.caps = caps;
  }

  onFrame(frame: PerformanceFrame): void {
    this.frames.push(frame);
  }

  onCommand(command: DispatchedCommand): void {
    this.commands.push(command);
  }

  onNotice(notice: HubNotice): void {
    this.notices.push(notice);
  }
}
