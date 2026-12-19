import type { AudioCodec, ThorSettings, VideoCodec } from './types';

export interface ScrcpyScreenArgsInput {
  role: 'top' | 'bottom';
  serial: string;
  displayId: number;
  windowOrigin: { x: number; y: number };
  fullscreen: boolean;
  bitrateMbps: number;
  videoCodec: VideoCodec;
  operatingRateFps: 60 | 120;
  audioCodec: AudioCodec;
  gamepadUhid: boolean;
}

export function buildCodecOptionsString(operatingRateFps: 60 | 120): string {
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
  if (serial.length === 0 || /[\s\x00-\x1f\x7f]/.test(serial) || serial.startsWith('-')) {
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

  args.push(`--window-x=${Math.trunc(input.windowOrigin.x)}`);
  args.push(`--window-y=${Math.trunc(input.windowOrigin.y)}`);

  if (input.fullscreen) {
    args.push('--fullscreen');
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

export function buildDualScrcpyArgs(params: {
  serial: string;
  bottomDisplayId: number;
  topWindowOrigin: { x: number; y: number };
  bottomWindowOrigin: { x: number; y: number };
  fullscreen: boolean;
  settings: ThorSettings;
}): { topArgs: string[]; bottomArgs: string[] } {
  const { settings } = params;
  return {
    topArgs: buildScrcpyArgs({
      role: 'top',
      serial: params.serial,
      displayId: 0,
      windowOrigin: params.topWindowOrigin,
      fullscreen: params.fullscreen,
      bitrateMbps: settings.stream.topBitrateMbps,
      videoCodec: settings.stream.videoCodec,
      operatingRateFps: settings.stream.operatingRateFps,
      audioCodec: settings.stream.audioCodec,
      gamepadUhid: settings.stream.gamepadUhid,
    }),
    bottomArgs: buildScrcpyArgs({
      role: 'bottom',
      serial: params.serial,
      displayId: params.bottomDisplayId,
      windowOrigin: params.bottomWindowOrigin,
      fullscreen: params.fullscreen,
      bitrateMbps: settings.stream.bottomBitrateMbps,
      videoCodec: settings.stream.videoCodec,
      operatingRateFps: settings.stream.operatingRateFps,
      audioCodec: 'none',
      gamepadUhid: false,
    }),
  };
}
