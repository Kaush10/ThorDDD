import type { CommandRunner, ExecResult } from './command-runner';
import type { LogBuffer } from './log-buffer';
import type { Clock } from './ports';
import { SleepAbortedError, SystemClock } from './ports';
import { buildToolChildEnv } from './tool-resolver';
import type { AdbDeviceStatus, BundledToolPaths, DeviceInfo } from './types';

const KNOWN_STATUSES = new Set<AdbDeviceStatus>([
  'device',
  'unauthorized',
  'offline',
  'authorizing',
  'recovery',
]);

const STATUS_RANK: Readonly<Record<AdbDeviceStatus, number>> = {
  device: 0,
  authorizing: 1,
  unauthorized: 2,
  offline: 3,
  recovery: 4,
  unknown: 5,
};

const THOR_SIGNATURE_PATTERN = /thor|ayn/i;
const ADB_SERIAL_PATTERN = /^[A-Za-z0-9._:@-]+$/;
const ADB_METADATA_TOKEN_PATTERN = /^[A-Za-z0-9_]+:.+/;
const DEVICE_UNREACHABLE_PATTERN =
  /device\s+['"]?[^'"]+['"]?\s+not\s+found|no\s+devices\/emulators\s+found|device\s+offline|device\s+unauthorized|cannot\s+connect|closed/i;

export class AdbServerError extends Error {
  readonly details: string;

  constructor(message: string, details = '') {
    super(message);
    this.name = 'AdbServerError';
    this.details = details;
  }
}

export class AdbSerialRequiredError extends Error {
  constructor() {
    super('Invariant violation: every device-targeted ADB command must specify a non-empty serial');
    this.name = 'AdbSerialRequiredError';
  }
}

export interface AdbRestoreResult {
  allCriticalSucceeded: boolean;
  sizeResetOk: boolean;
  densityResetOk: boolean;
  stayOnResetOk: boolean;
  sleepSentOk: boolean;
  deviceUnreachable: boolean;
  errors: string[];
}

export interface ApplyDisplayOverridesResult {
  ok: boolean;
  attempts: number;
  deviceDisconnected: boolean;
  errorMessage?: string;
}

export function isLikelyThorDevice(fields: {
  serial: string;
  product?: string;
  model?: string;
  device?: string;
}): boolean {
  const combined = [fields.serial, fields.product, fields.model, fields.device]
    .filter(Boolean)
    .join(' ');
  return THOR_SIGNATURE_PATTERN.test(combined);
}

export function parseAdbDevicesOutput(stdout: string): DeviceInfo[] {
  const parsed: Array<{ device: DeviceInfo; originalIndex: number }> = [];
  const lines = stdout.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]?.trim() ?? '';
    const lowerLine = line.toLowerCase();
    if (
      line.length === 0 ||
      line.startsWith('*') ||
      lowerLine.startsWith('list of devices') ||
      lowerLine.startsWith('adb ') ||
      lowerLine.startsWith('adb.exe ') ||
      lowerLine.startsWith('cannot ') ||
      lowerLine.startsWith('error:') ||
      lowerLine.startsWith('warning:') ||
      lowerLine.startsWith('daemon ')
    ) {
      continue;
    }

    const tokens = line.split(/\s+/);
    const serial = tokens[0];
    const rawStatus = tokens[1];
    if (!serial || !rawStatus || !ADB_SERIAL_PATTERN.test(serial) || serial.endsWith(':')) {
      continue;
    }

    const normalizedStatus = rawStatus.toLowerCase() as AdbDeviceStatus;
    const isKnownStatus = KNOWN_STATUSES.has(normalizedStatus);
    if (!isKnownStatus) {
      const hasTabDelimiter = line.includes('\t');
      const hasOnlyMetadataTail =
        tokens.length > 2 && tokens.slice(2).every((token) => ADB_METADATA_TOKEN_PATTERN.test(token));
      if (!hasTabDelimiter && !hasOnlyMetadataTail) {
        continue;
      }
    }

    const status: AdbDeviceStatus = isKnownStatus ? normalizedStatus : 'unknown';

    let product: string | undefined;
    let model: string | undefined;
    let device: string | undefined;
    let transportId: string | undefined;

    for (let t = 2; t < tokens.length; t += 1) {
      const token = tokens[t];
      if (!token) {
        continue;
      }
      const colonIdx = token.indexOf(':');
      if (colonIdx <= 0) {
        continue;
      }
      const key = token.slice(0, colonIdx);
      const val = token.slice(colonIdx + 1);
      if (key === 'product') {
        product = val;
      } else if (key === 'model') {
        model = val;
      } else if (key === 'device') {
        device = val;
      } else if (key === 'transport_id') {
        transportId = val;
      }
    }

    const info: DeviceInfo = {
      serial,
      status,
      ...(product ? { product } : {}),
      ...(model ? { model } : {}),
      ...(device ? { device } : {}),
      ...(transportId ? { transportId } : {}),
      isLikelyThor: isLikelyThorDevice({ serial, product, model, device }),
    };

    parsed.push({ device: info, originalIndex: i });
  }

  parsed.sort((a, b) => {
    if (a.device.isLikelyThor !== b.device.isLikelyThor) {
      return a.device.isLikelyThor ? -1 : 1;
    }
    const statusDiff = STATUS_RANK[a.device.status] - STATUS_RANK[b.device.status];
    if (statusDiff !== 0) {
      return statusDiff;
    }
    return a.originalIndex - b.originalIndex;
  });

  return parsed.map((item) => item.device);
}

export function selectPreferredDevice(
  devices: readonly DeviceInfo[],
  preferredSerial?: string | null,
): DeviceInfo | undefined {
  if (preferredSerial) {
    const match = devices.find((d) => d.serial === preferredSerial);
    if (match) {
      return match;
    }
  }
  return devices[0];
}

export function normalizeStayOnRestoreValue(rawStdout: string): number {
  const trimmed = rawStdout.trim();
  if (!/^\d+$/.test(trimmed)) {
    return 0;
  }
  const value = Number.parseInt(trimmed, 10);
  if (Number.isNaN(value) || value < 0 || value > 6) {
    return 0;
  }
  return value;
}

export function isDeviceUnreachableResult(result: ExecResult): boolean {
  if (result.exitCode === null && !result.timedOut) {
    return true;
  }
  const combined = `${result.stderr}\n${result.stdout}`;
  return DEVICE_UNREACHABLE_PATTERN.test(combined);
}

export class AdbClient {
  private readonly runner: CommandRunner;
  private readonly tools: BundledToolPaths;
  private readonly clock: Clock;
  private readonly logger?: LogBuffer;

  constructor(deps: {
    runner: CommandRunner;
    tools: BundledToolPaths;
    clock?: Clock;
    logger?: LogBuffer;
  }) {
    this.runner = deps.runner;
    this.tools = deps.tools;
    this.clock = deps.clock ?? new SystemClock();
    this.logger = deps.logger;
  }

  private assertSerial(serial: string): string {
    const trimmed = serial.trim();
    if (trimmed.length === 0) {
      throw new AdbSerialRequiredError();
    }
    return trimmed;
  }

  private execAdb(
    args: string[],
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ExecResult> {
    return this.runner.exec(this.tools.adbPath, args, {
      cwd: this.tools.binDir,
      env: buildToolChildEnv(this.tools),
      timeoutMs: options?.timeoutMs ?? 10_000,
      signal: options?.signal,
    });
  }

  execDevice(
    serial: string,
    deviceArgs: string[],
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ExecResult> {
    const pinnedSerial = this.assertSerial(serial);
    return this.execAdb(['-s', pinnedSerial, ...deviceArgs], options);
  }

  async listDevices(signal?: AbortSignal): Promise<DeviceInfo[]> {
    const res = await this.execAdb(['devices', '-l'], { timeoutMs: 8_000, signal });
    if (res.timedOut) {
      throw new AdbServerError('ADB timed out while listing USB devices', res.stderr);
    }
    if (res.exitCode !== 0) {
      throw new AdbServerError(
        `ADB failed while listing USB devices (exit ${String(res.exitCode)})`,
        res.stderr || res.stdout,
      );
    }
    return parseAdbDevicesOutput(res.stdout);
  }

  async getState(serial: string, signal?: AbortSignal): Promise<string | null> {
    const res = await this.execDevice(serial, ['get-state'], { timeoutMs: 5_000, signal });
    if (res.exitCode !== 0 || res.timedOut) {
      return null;
    }
    return res.stdout.trim() || null;
  }

  async getStayOnWhilePluggedIn(serial: string, signal?: AbortSignal): Promise<number> {
    const res = await this.execDevice(
      serial,
      ['shell', 'settings', 'get', 'global', 'stay_on_while_plugged_in'],
      { timeoutMs: 5_000, signal },
    );
    if (res.exitCode !== 0 || res.timedOut) {
      return 0;
    }
    return normalizeStayOnRestoreValue(res.stdout);
  }

  async setStayOnWhilePluggedIn(
    serial: string,
    value: number,
    signal?: AbortSignal,
  ): Promise<ExecResult> {
    const clamped = Math.max(0, Math.min(7, Math.trunc(value)));
    return this.execDevice(
      serial,
      ['shell', 'settings', 'put', 'global', 'stay_on_while_plugged_in', String(clamped)],
      { timeoutMs: 5_000, signal },
    );
  }

  async preflightReset(
    serial: string,
    bottomDisplayId: number,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.execDevice(serial, ['shell', 'wm', 'size', 'reset', '-d', String(bottomDisplayId)], {
      timeoutMs: 5_000,
      signal,
    });
    await this.execDevice(
      serial,
      ['shell', 'wm', 'density', 'reset', '-d', String(bottomDisplayId)],
      { timeoutMs: 5_000, signal },
    );
    await this.setStayOnWhilePluggedIn(serial, 0, signal);
  }

  async wakeAndDismissKeyguard(
    serial: string,
    options?: { settleMs?: number; signal?: AbortSignal },
  ): Promise<{ ok: boolean; deviceDisconnected: boolean; errorMessage?: string }> {
    if (options?.signal?.aborted) {
      throw new SleepAbortedError('Wake and dismiss keyguard aborted');
    }

    const stayRes = await this.setStayOnWhilePluggedIn(serial, 7, options?.signal);
    if (options?.signal?.aborted) {
      throw new SleepAbortedError('Wake and dismiss keyguard aborted');
    }
    if (stayRes.exitCode !== 0 || stayRes.timedOut) {
      return {
        ok: false,
        deviceDisconnected: isDeviceUnreachableResult(stayRes),
        errorMessage: stayRes.stderr.trim() || `stay_on_while_plugged_in exited ${String(stayRes.exitCode)}`,
      };
    }

    const wakeRes = await this.execDevice(serial, ['shell', 'input', 'keyevent', '224'], {
      timeoutMs: 5_000,
      signal: options?.signal,
    });
    if (options?.signal?.aborted) {
      throw new SleepAbortedError('Wake and dismiss keyguard aborted');
    }
    if ((wakeRes.exitCode !== 0 || wakeRes.timedOut) && isDeviceUnreachableResult(wakeRes)) {
      return {
        ok: false,
        deviceDisconnected: true,
        errorMessage: wakeRes.stderr.trim() || `input keyevent 224 exited ${String(wakeRes.exitCode)}`,
      };
    }

    const dismissRes = await this.execDevice(serial, ['shell', 'wm', 'dismiss-keyguard'], {
      timeoutMs: 5_000,
      signal: options?.signal,
    });
    if (options?.signal?.aborted) {
      throw new SleepAbortedError('Wake and dismiss keyguard aborted');
    }
    if (
      (dismissRes.exitCode !== 0 || dismissRes.timedOut) &&
      isDeviceUnreachableResult(dismissRes)
    ) {
      return {
        ok: false,
        deviceDisconnected: true,
        errorMessage:
          dismissRes.stderr.trim() || `wm dismiss-keyguard exited ${String(dismissRes.exitCode)}`,
      };
    }

    const settleMs = options?.settleMs ?? 1_000;
    if (settleMs > 0) {
      await this.clock.sleep(settleMs, options?.signal);
    }

    return { ok: true, deviceDisconnected: false };
  }

  async applyDisplayOverrides(
    serial: string,
    bottomDisplayId: number,
    overrides: { width: number; height: number; density: number },
    options?: { maxAttempts?: number; retryDelayMs?: number; signal?: AbortSignal },
  ): Promise<ApplyDisplayOverridesResult> {
    const maxAttempts = Math.max(1, options?.maxAttempts ?? 5);
    const retryDelayMs = Math.max(0, options?.retryDelayMs ?? 1_000);
    const displayArg = String(bottomDisplayId);
    const sizeArg = `${overrides.width}x${overrides.height}`;
    const densityArg = String(overrides.density);

    let lastError = 'Unknown display override failure';

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (options?.signal?.aborted) {
        throw new SleepAbortedError('Display override aborted');
      }

      const sizeResetRes = await this.execDevice(
        serial,
        ['shell', 'wm', 'size', 'reset', '-d', displayArg],
        {
          timeoutMs: 5_000,
          signal: options?.signal,
        },
      );
      if (options?.signal?.aborted) {
        throw new SleepAbortedError('Display override aborted');
      }
      if (
        (sizeResetRes.exitCode !== 0 || sizeResetRes.timedOut) &&
        isDeviceUnreachableResult(sizeResetRes)
      ) {
        return {
          ok: false,
          attempts: attempt,
          deviceDisconnected: true,
          errorMessage: sizeResetRes.stderr.trim() || 'Device disconnected during wm size reset',
        };
      }

      const densityResetRes = await this.execDevice(
        serial,
        ['shell', 'wm', 'density', 'reset', '-d', displayArg],
        {
          timeoutMs: 5_000,
          signal: options?.signal,
        },
      );
      if (options?.signal?.aborted) {
        throw new SleepAbortedError('Display override aborted');
      }
      if (
        (densityResetRes.exitCode !== 0 || densityResetRes.timedOut) &&
        isDeviceUnreachableResult(densityResetRes)
      ) {
        return {
          ok: false,
          attempts: attempt,
          deviceDisconnected: true,
          errorMessage:
            densityResetRes.stderr.trim() || 'Device disconnected during wm density reset',
        };
      }

      const sizeRes = await this.execDevice(
        serial,
        ['shell', 'wm', 'size', sizeArg, '-d', displayArg],
        { timeoutMs: 5_000, signal: options?.signal },
      );
      if (options?.signal?.aborted) {
        throw new SleepAbortedError('Display override aborted');
      }

      if (sizeRes.exitCode !== 0 || sizeRes.timedOut) {
        if (isDeviceUnreachableResult(sizeRes)) {
          return {
            ok: false,
            attempts: attempt,
            deviceDisconnected: true,
            errorMessage: sizeRes.stderr.trim() || 'Device disconnected during wm size override',
          };
        }
        lastError = sizeRes.stderr.trim() || `wm size exited ${String(sizeRes.exitCode)}`;
        this.logger?.warn('adb', `Display ${bottomDisplayId} size override retry ${attempt}/${maxAttempts}`, {
          serial,
          attempt,
        });
        if (attempt < maxAttempts) {
          await this.clock.sleep(retryDelayMs, options?.signal);
        }
        continue;
      }

      const densityRes = await this.execDevice(
        serial,
        ['shell', 'wm', 'density', densityArg, '-d', displayArg],
        { timeoutMs: 5_000, signal: options?.signal },
      );
      if (options?.signal?.aborted) {
        throw new SleepAbortedError('Display override aborted');
      }

      if (densityRes.exitCode !== 0 || densityRes.timedOut) {
        if (isDeviceUnreachableResult(densityRes)) {
          return {
            ok: false,
            attempts: attempt,
            deviceDisconnected: true,
            errorMessage:
              densityRes.stderr.trim() || 'Device disconnected during wm density override',
          };
        }
        lastError = densityRes.stderr.trim() || `wm density exited ${String(densityRes.exitCode)}`;
        this.logger?.warn(
          'adb',
          `Display ${bottomDisplayId} density override retry ${attempt}/${maxAttempts}`,
          { serial, attempt },
        );
        if (attempt < maxAttempts) {
          await this.clock.sleep(retryDelayMs, options?.signal);
        }
        continue;
      }

      return { ok: true, attempts: attempt, deviceDisconnected: false };
    }

    return {
      ok: false,
      attempts: maxAttempts,
      deviceDisconnected: false,
      errorMessage: lastError,
    };
  }

  async refreshInput(serial: string, signal?: AbortSignal): Promise<ExecResult> {
    return this.execDevice(serial, ['shell', 'input', 'keyevent', '224'], {
      timeoutMs: 5_000,
      signal,
    });
  }

  async restoreDeviceDefaults(
    serial: string,
    bottomDisplayId: number,
    restoreStayOn = 0,
    signal?: AbortSignal,
  ): Promise<AdbRestoreResult> {
    const displayArg = String(bottomDisplayId);
    const safeStayOn = restoreStayOn >= 0 && restoreStayOn <= 6 ? Math.trunc(restoreStayOn) : 0;
    const errors: string[] = [];

    const sizeRes = await this.execDevice(
      serial,
      ['shell', 'wm', 'size', 'reset', '-d', displayArg],
      { timeoutMs: 5_000, signal },
    );
    const sizeResetOk = sizeRes.exitCode === 0 && !sizeRes.timedOut;
    if (!sizeResetOk) {
      errors.push(`wm size reset failed: ${sizeRes.stderr.trim() || String(sizeRes.exitCode)}`);
    }

    const densityRes = await this.execDevice(
      serial,
      ['shell', 'wm', 'density', 'reset', '-d', displayArg],
      { timeoutMs: 5_000, signal },
    );
    const densityResetOk = densityRes.exitCode === 0 && !densityRes.timedOut;
    if (!densityResetOk) {
      errors.push(
        `wm density reset failed: ${densityRes.stderr.trim() || String(densityRes.exitCode)}`,
      );
    }

    const stayRes = await this.setStayOnWhilePluggedIn(serial, safeStayOn, signal);
    const stayOnResetOk = stayRes.exitCode === 0 && !stayRes.timedOut;
    if (!stayOnResetOk) {
      errors.push(
        `stay_on_while_plugged_in reset failed: ${stayRes.stderr.trim() || String(stayRes.exitCode)}`,
      );
    }

    const sleepRes = await this.execDevice(serial, ['shell', 'input', 'keyevent', '223'], {
      timeoutMs: 5_000,
      signal,
    });
    const sleepSentOk = sleepRes.exitCode === 0 && !sleepRes.timedOut;
    if (!sleepSentOk) {
      errors.push(`keyevent 223 failed: ${sleepRes.stderr.trim() || String(sleepRes.exitCode)}`);
    }

    const deviceUnreachable =
      (!sizeResetOk && isDeviceUnreachableResult(sizeRes)) ||
      (!densityResetOk && isDeviceUnreachableResult(densityRes)) ||
      (!stayOnResetOk && isDeviceUnreachableResult(stayRes));

    return {
      allCriticalSucceeded: sizeResetOk && densityResetOk && stayOnResetOk,
      sizeResetOk,
      densityResetOk,
      stayOnResetOk,
      sleepSentOk,
      deviceUnreachable,
      errors,
    };
  }

  async dumpsysDisplay(serial: string, signal?: AbortSignal): Promise<ExecResult> {
    return this.execDevice(serial, ['shell', 'dumpsys', 'display'], {
      timeoutMs: 8_000,
      signal,
    });
  }
}
