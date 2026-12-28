import { isAdbSerial } from './adb-client';
import type { AudioCodec, MonitorAssignment, ScreenRole, ThorSettings, VideoCodec } from './types';

interface ScrcpyScreenArgsInput {
  role: ScreenRole;
  serial: string;
  displayId: number;
  windowOrigin: { x: number; y: number };
  windowSize?: { width: number; height: number };
  fullscreen: boolean;
  bitrateMbps: number;
  videoCodec: VideoCodec;
  operatingRateFps: 60 | 120;
  audioCodec: AudioCodec;
  gamepadUhid: boolean;
  turnScreenOff: boolean;
  alwaysOnTop: boolean;
}

function buildCodecOptionsString(operatingRateFps: 60 | 120): string {
  return [
    'low-latency=1',
    'priority=0',
    `operating-rate=${operatingRateFps}`,
    'bitrate-mode=2',
    'complexity=0',
    'i-frame-interval=10',
    'intra-refresh-period=60',
  ].join(',');
}

export function buildScrcpyArgs(input: ScrcpyScreenArgsInput): string[] {
  if (typeof input.serial !== 'string') {
    throw new Error('Invariant violation: scrcpy requires a non-empty --serial value');
  }
  const serial = input.serial;
  if (!isAdbSerial(serial)) {
    throw new Error(
      'Invariant violation: scrcpy --serial must be non-empty, contain no whitespace or control characters, and must not start with "-"',
    );
  }
  if (!Number.isInteger(input.displayId) || input.displayId < 0) {
    throw new Error(
      `Invariant violation: scrcpy --display-id must be a non-negative integer, received ${String(input.displayId)}`,
    );
  }
  if (
    !input.windowOrigin ||
    !Number.isFinite(input.windowOrigin.x) ||
    !Number.isFinite(input.windowOrigin.y)
  ) {
    throw new Error('Invariant violation: scrcpy windowOrigin x and y must be finite numbers');
  }
  if (!Number.isFinite(input.bitrateMbps) || input.bitrateMbps <= 0) {
    throw new Error(
      `Invariant violation: scrcpy bitrateMbps must be a positive finite number, received ${String(input.bitrateMbps)}`,
    );
  }

  const isTop = input.role === 'top';
  const windowTitle = isTop ? 'Thor Top Screen' : 'Thor Bottom Screen';

  const args: string[] = [
    `--serial=${serial}`,
    `--display-id=${input.displayId}`,
    `--window-title=${windowTitle}`,
    '--stay-awake',
  ];

  if (isTop && input.gamepadUhid) {
    args.push('--gamepad=uhid');
  }

  // One request turns off both panels, so the bottom stream never sends its own.
  if (isTop && input.turnScreenOff) {
    args.push('--turn-screen-off');
  }

  args.push(`--window-x=${Math.trunc(input.windowOrigin.x)}`);
  args.push(`--window-y=${Math.trunc(input.windowOrigin.y)}`);

  if (input.fullscreen) {
    args.push('--fullscreen');
  } else {
    if (input.windowSize) {
      args.push(`--window-width=${input.windowSize.width}`, `--window-height=${input.windowSize.height}`);
    }
    if (input.alwaysOnTop) args.push('--always-on-top');
  }

  args.push(`--video-bit-rate=${Math.max(1, Math.trunc(input.bitrateMbps))}M`);
  args.push('--render-driver=direct3d');
  args.push(`--video-codec=${input.videoCodec}`);
  args.push(`--video-codec-options=${buildCodecOptionsString(input.operatingRateFps)}`);
  args.push('--no-mipmaps');
  args.push('--no-power-on');
  args.push('--no-cleanup');

  if (isTop && input.audioCodec !== 'none') {
    args.push(`--audio-codec=${input.audioCodec}`);
  } else {
    args.push('--no-audio');
  }

  args.push('--background-color=#000000');
  return args;
}

type Placement = Pick<MonitorAssignment, 'topWindowOrigin' | 'bottomWindowOrigin'> &
  ({ fullscreen: true } | Pick<MonitorAssignment, 'fullscreen' | 'topMonitor' | 'bottomMonitor'>);

/** Bound the client area on its actual monitor, leaving room for window borders and the taskbar. */
function windowSize(layout: Placement, role: ScreenRole) {
  if (layout.fullscreen) return undefined;
  const { physicalBounds: b, scaleFactor } = layout[`${role}Monitor`];
  const origin = layout[`${role}WindowOrigin`];
  const shared = layout.topMonitor.id === layout.bottomMonitor.id;
  const right = b.x + (shared && role === 'top' ? b.width / 2 : b.width);
  return {
    width: Math.max(1, Math.floor(right - origin.x - 32 * scaleFactor)),
    height: Math.max(1, Math.floor(b.y + b.height - origin.y - 80 * scaleFactor)),
  };
}

export function buildDualScrcpyArgs(params: Placement & {
  serial: string;
  bottomDisplayId: number;
  settings: ThorSettings;
}): { topArgs: string[]; bottomArgs: string[] } {
  const { stream, display } = params.settings;
  const shared = {
    serial: params.serial,
    fullscreen: params.fullscreen,
    alwaysOnTop: display.alwaysOnTop,
    videoCodec: stream.videoCodec,
    operatingRateFps: stream.operatingRateFps,
  };
  return {
    topArgs: buildScrcpyArgs({
      ...shared,
      role: 'top',
      displayId: 0,
      windowOrigin: params.topWindowOrigin,
      windowSize: windowSize(params, 'top'),
      bitrateMbps: stream.topBitrateMbps,
      audioCodec: stream.audioCodec,
      gamepadUhid: stream.gamepadUhid,
      turnScreenOff: stream.turnScreenOff,
    }),
    bottomArgs: buildScrcpyArgs({
      ...shared,
      role: 'bottom',
      displayId: params.bottomDisplayId,
      windowOrigin: params.bottomWindowOrigin,
      windowSize: windowSize(params, 'bottom'),
      bitrateMbps: stream.bottomBitrateMbps,
      audioCodec: 'none',
      gamepadUhid: false,
      turnScreenOff: false,
    }),
  };
}
