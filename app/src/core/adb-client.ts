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

const THOR_SIGNATURE_PATTERN = /(?:^|[^a-z])(?:ayn)?thor/i;
export function isAdbSerial(serial: string): boolean {
  return /^(?!-)[A-Za-z0-9._:@-]+$/.test(serial) && !serial.endsWith(':');
}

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

export class AdbDeviceDisconnectedError extends Error {}

export class AdbSerialRequiredError extends Error {
  constructor() {
    super('Invariant violation: every device-targeted ADB command must specify a non-empty serial');
    this.name = 'AdbSerialRequiredError';
  }
}

interface AdbRestoreResult {
  allCriticalSucceeded: boolean;
  deviceUnreachable: boolean;
  errors: string[];
}

interface ApplyDisplayOverridesResult {
  ok: boolean;
  attempts: number;
  deviceDisconnected: boolean;
  errorMessage?: string;
}

export function parseAdbDevicesOutput(stdout: string): DeviceInfo[] {
  const parsed: DeviceInfo[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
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
    if (!serial || !rawStatus || !isAdbSerial(serial)) {
      continue;
    }

    const normalizedStatus = rawStatus.toLowerCase() as AdbDeviceStatus;
    const isKnownStatus = KNOWN_STATUSES.has(normalizedStatus);
    const metadata = tokens.slice(2);
    if (!metadata.every((token) => ADB_METADATA_TOKEN_PATTERN.test(token))) continue;
    if (!isKnownStatus && !line.includes('\t') && !metadata.length) continue;
    if (!isKnownStatus && [...KNOWN_STATUSES].some((status) => status.startsWith(normalizedStatus))) continue;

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

    parsed.push({
      serial,
      status,
      ...(product ? { product } : {}),
      ...(model ? { model } : {}),
      ...(device ? { device } : {}),
      ...(transportId ? { transportId } : {}),
      isLikelyThor: THOR_SIGNATURE_PATTERN.test([serial, product, model, device].join(' ')),
    });
  }

  // Stable sort preserves adb order for devices tied on both criteria.
  return parsed.sort((a, b) =>
    a.isLikelyThor === b.isLikelyThor
      ? STATUS_RANK[a.status] - STATUS_RANK[b.status]
      : a.isLikelyThor ? -1 : 1,
  );
}

export function selectPreferredDevice(
  devices: readonly DeviceInfo[],
  preferredSerial?: string | null,
): DeviceInfo | undefined {
  const match = devices.find((d) => d.serial === preferredSerial);
  if (match?.status === 'device') return match;
  return devices.find((d) => d.status === 'device') ?? match ?? devices[0];
}

function parseStayOnSetting(rawStdout: string): number | null {
  const trimmed = rawStdout.trim();
  if (trimmed === 'null') return 0;
  // Android combines AC, USB, wireless and dock charging. 7 is our own wake override.
  if (!/^(?:[0-9]|1[0-5])$/.test(trimmed)) return null;
  return trimmed === '7' ? 0 : Number(trimmed);
}

export function normalizeStayOnRestoreValue(rawStdout: string): number {
  return parseStayOnSetting(rawStdout) ?? 0;
}

function isDeviceUnreachableResult(result: ExecResult): boolean {
  if (result.exitCode === null && !result.timedOut) {
    return true;
  }
  const combined = `${result.stderr}\n${result.stdout}`;
  return DEVICE_UNREACHABLE_PATTERN.test(combined);
}

function checkConnection(result: ExecResult): void {
  if (result.exitCode !== 0 && isDeviceUnreachableResult(result)) {
    throw new AdbDeviceDisconnectedError(result.stderr.trim() || 'Device disconnected');
  }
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
    options?.signal?.throwIfAborted();
    const pinnedSerial = serial.trim();
    if (!isAdbSerial(pinnedSerial)) throw new AdbSerialRequiredError();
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
    const header = /^List of devices attached[ \t]*\r?\n/m.exec(res.stdout);
    if (!header || !res.stdout.endsWith('\n')) throw new AdbServerError('Incomplete ADB device list');
    const rows = res.stdout.slice(header.index + header[0].length);
    const devices = parseAdbDevicesOutput(rows);
    if (devices.length !== rows.split(/\r?\n/).filter((row) => row.trim()).length) {
      throw new AdbServerError('Malformed ADB device list');
    }
    // Both adb -s and scrcpy --serial need an unambiguous target.
    const bySerial = new Map<string, DeviceInfo | null>();
    for (const device of devices) {
      bySerial.set(device.serial, bySerial.has(device.serial) ? null : device);
    }
    const unique = [...bySerial.values()].filter((device) => device !== null);
    if (devices.length && !unique.length) {
      throw new AdbServerError('Multiple ADB transports have the same serial');
    }
    return unique;
  }

  async getStayOnWhilePluggedIn(serial: string, signal?: AbortSignal): Promise<number> {
    const res = await this.execDevice(
      serial,
      ['shell', 'settings', 'get', 'global', 'stay_on_while_plugged_in'],
      { timeoutMs: 5_000, signal },
    );
    checkConnection(res);
    const value = parseStayOnSetting(res.stdout);
    if (res.exitCode !== 0 || res.timedOut || value === null) {
      throw new AdbServerError('Could not read the original stay-awake setting', res.stderr);
    }
    return value;
  }

  private setStayOnWhilePluggedIn(
    serial: string,
    value: number,
    signal?: AbortSignal,
  ): Promise<ExecResult> {
    return this.execDevice(
      serial,
      ['shell', 'settings', 'put', 'global', 'stay_on_while_plugged_in', String(value)],
      { timeoutMs: 5_000, signal },
    );
  }

  async preflightReset(
    serial: string,
    bottomDisplayId: number,
    signal?: AbortSignal,
  ): Promise<void> {
    for (const setting of ['size', 'density']) {
      const result = await this.execDevice(serial, ['shell', 'wm', setting, 'reset', '-d', String(bottomDisplayId)], {
        timeoutMs: 5_000,
        signal,
      });
      checkConnection(result);
    }
    checkConnection(await this.setStayOnWhilePluggedIn(serial, 0, signal));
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

    for (const args of [['input', 'keyevent', '224'], ['wm', 'dismiss-keyguard']]) {
      const res = await this.execDevice(serial, ['shell', ...args], {
        timeoutMs: 5_000,
        signal: options?.signal,
      });
      if (options?.signal?.aborted) {
        throw new SleepAbortedError('Wake and dismiss keyguard aborted');
      }
      if ((res.exitCode !== 0 || res.timedOut) && isDeviceUnreachableResult(res)) {
        return {
          ok: false,
          deviceDisconnected: true,
          errorMessage: res.stderr.trim() || `${args.join(' ')} exited ${String(res.exitCode)}`,
        };
      }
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
    const steps = [
      ['size', 'reset'],
      ['density', 'reset'],
      ['size', `${overrides.width}x${overrides.height}`],
      ['density', String(overrides.density)],
    ] as const;
    let lastError = 'Unknown display override failure';

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (options?.signal?.aborted) throw new SleepAbortedError('Display override aborted');

      let retry = false;
      for (const [setting, value] of steps) {
        const res = await this.execDevice(serial, ['shell', 'wm', setting, value, '-d', displayArg], {
          timeoutMs: 5_000,
          signal: options?.signal,
        });
        if (options?.signal?.aborted) throw new SleepAbortedError('Display override aborted');
        if (res.exitCode === 0 && !res.timedOut) continue;

        if (isDeviceUnreachableResult(res)) {
          const action = value === 'reset' ? 'reset' : 'override';
          return {
            ok: false,
            attempts: attempt,
            deviceDisconnected: true,
            errorMessage: res.stderr.trim() || `Device disconnected during wm ${setting} ${action}`,
          };
        }
        // Resets are best effort. A failed override retries the whole sequence.
        if (value === 'reset') continue;
        lastError = res.stderr.trim() || `wm ${setting} exited ${String(res.exitCode)}`;
        this.logger?.warn(
          'adb',
          `Display ${bottomDisplayId} ${setting} override retry ${attempt}/${maxAttempts}`,
          { serial, attempt },
        );
        retry = true;
        break;
      }

      if (!retry) return { ok: true, attempts: attempt, deviceDisconnected: false };
      if (attempt < maxAttempts) await this.clock.sleep(retryDelayMs, options?.signal);
    }

    return {
      ok: false,
      attempts: maxAttempts,
      deviceDisconnected: false,
      errorMessage: lastError,
    };
  }

  async refreshInput(serial: string, signal?: AbortSignal): Promise<ExecResult> {
    const result = await this.execDevice(serial, ['shell', 'input', 'keyevent', '224'], {
      timeoutMs: 5_000,
      signal,
    });
    checkConnection(result);
    return result;
  }

  async restoreDeviceDefaults(
    serial: string,
    bottomDisplayId: number,
    restoreStayOn = 0,
    signal?: AbortSignal,
  ): Promise<AdbRestoreResult> {
    const displayArg = String(bottomDisplayId);
    const safeStayOn = normalizeStayOnRestoreValue(String(restoreStayOn));
    const errors: string[] = [];

    let deviceUnreachable = false;
    const attempt = async (label: string, args: string[]) => {
      try {
        const result = await this.execDevice(serial, ['shell', ...args], { timeoutMs: 5_000, signal });
        if (result.exitCode === 0 && !result.timedOut) return;
        errors.push(`${label} failed: ${result.stderr.trim() || String(result.exitCode)}`);
        deviceUnreachable ||= isDeviceUnreachableResult(result);
      } catch (err) {
        errors.push(`${label} failed: ${String(err)}`);
      }
    };

    for (const setting of ['size', 'density']) {
      await attempt(`wm ${setting} reset`, ['wm', setting, 'reset', '-d', displayArg]);
    }
    await attempt('stay_on_while_plugged_in reset', [
      'settings', 'put', 'global', 'stay_on_while_plugged_in', String(safeStayOn),
    ]);

    const allCriticalSucceeded = errors.length === 0;
    if (allCriticalSucceeded) await attempt('keyevent 223', ['input', 'keyevent', '223']);
    return { allCriticalSucceeded, deviceUnreachable, errors };
  }

  async dumpsysDisplay(serial: string, signal?: AbortSignal): Promise<ExecResult> {
    const result = await this.execDevice(serial, ['shell', 'dumpsys', 'display'], {
      timeoutMs: 8_000,
      signal,
    });
    if (signal?.aborted) throw new SleepAbortedError('Display discovery aborted');
    checkConnection(result);
    return result;
  }
}
