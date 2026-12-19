import type { AudioCodec, QualityPresetId, ThorSettings, VideoCodec } from './types';

export interface QualityPresetDefinition {
  id: QualityPresetId;
  label: string;
  subtitle: string;
  stream?: {
    topBitrateMbps: number;
    bottomBitrateMbps: number;
    videoCodec: VideoCodec;
    operatingRateFps: 60 | 120;
    audioCodec: AudioCodec;
    gamepadUhid: boolean;
  };
}

export const QUALITY_PRESETS: readonly QualityPresetDefinition[] = [
  {
    id: 'balanced',
    label: 'Balanced',
    subtitle: 'Lower USB & CPU load, ideal for laptops',
    stream: {
      topBitrateMbps: 48,
      bottomBitrateMbps: 24,
      videoCodec: 'h264',
      operatingRateFps: 60,
      audioCodec: 'opus',
      gamepadUhid: true,
    },
  },
  {
    id: 'competitive-120',
    label: 'Competitive 120Hz',
    subtitle: 'Ultra-low latency 120 Hz with lean bitrate',
    stream: {
      topBitrateMbps: 64,
      bottomBitrateMbps: 32,
      videoCodec: 'h264',
      operatingRateFps: 120,
      audioCodec: 'raw',
      gamepadUhid: true,
    },
  },
  {
    id: 'maximum-99m',
    label: 'Maximum 99M',
    subtitle: 'Full ThorDock.bat fidelity & uncompressed audio',
    stream: {
      topBitrateMbps: 99,
      bottomBitrateMbps: 48,
      videoCodec: 'h264',
      operatingRateFps: 120,
      audioCodec: 'raw',
      gamepadUhid: true,
    },
  },
  {
    id: 'custom',
    label: 'Custom',
    subtitle: 'Fine-tune bitrates, codec, audio & display overrides',
  },
];

export const QUALITY_PRESET_MAP: Readonly<Record<QualityPresetId, QualityPresetDefinition>> = {
  balanced: QUALITY_PRESETS[0]!,
  'competitive-120': QUALITY_PRESETS[1]!,
  'maximum-99m': QUALITY_PRESETS[2]!,
  custom: QUALITY_PRESETS[3]!,
};

export function applyPresetToSettings(
  settings: ThorSettings,
  presetId: QualityPresetId,
): ThorSettings {
  const definition = Object.hasOwn(QUALITY_PRESET_MAP, presetId)
    ? QUALITY_PRESET_MAP[presetId]
    : undefined;
  if (!definition?.stream) {
    return {
      ...settings,
      preset: 'custom',
    };
  }
  return {
    ...settings,
    preset: presetId,
    stream: {
      ...settings.stream,
      ...definition.stream,
    },
  };
}

export function inferMatchingPreset(stream: ThorSettings['stream']): QualityPresetId {
  for (const preset of QUALITY_PRESETS) {
    if (!preset.stream) {
      continue;
    }
    if (
      stream.topBitrateMbps === preset.stream.topBitrateMbps &&
      stream.bottomBitrateMbps === preset.stream.bottomBitrateMbps &&
      stream.videoCodec === preset.stream.videoCodec &&
      stream.operatingRateFps === preset.stream.operatingRateFps &&
      stream.audioCodec === preset.stream.audioCodec &&
      stream.gamepadUhid === preset.stream.gamepadUhid
    ) {
      return preset.id;
    }
  }
  return 'custom';
}
