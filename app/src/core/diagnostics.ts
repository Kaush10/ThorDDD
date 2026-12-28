import { currentPreset, describeStream, devicePreset, isProfileId, QUALITY_PRESETS } from './presets';
import type {
  DeviceInfo,
  EngineSnapshot,
  LogEntry,
  PresetId,
  SessionJournal,
  SessionRecord,
  ThorSettings,
  ToolFileCheck,
  ToolHealthReport,
  WindowsMonitorInfo,
} from './types';

/** Facts about this PC. The names are used only to find and remove them from the report. */
export interface DiagnosticsHost {
  appVersion: string;
  platform: string;
  release: string;
  arch: string;
  hostname: string;
  /** The account name and the home folder name, which Windows lets differ. */
  usernames: string[];
}

export interface DiagnosticsInput {
  generatedAt: string;
  host: DiagnosticsHost;
  snapshot: EngineSnapshot;
  toolHealth: ToolHealthReport | null;
  settings: ThorSettings;
  monitors: readonly WindowsMonitorInfo[];
  journal: SessionJournal | null;
  sessions: readonly SessionRecord[];
  logs: readonly LogEntry[];
  /** Every serial ADB has listed since launch, connected or not. */
  serials: readonly string[];
}

export interface KnownIdentifiers {
  serials: readonly string[];
  hostnames: readonly string[];
  usernames: readonly string[];
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A word starts after a non-word character, or after an escaped newline or tab in quoted text.
const WORD_START = String.raw`(?:(?<![\p{L}\p{N}])|(?<=\\[nrt]))`;
const WORD_END = String.raw`(?![\p{L}\p{N}])`;
const SEPARATOR = String.raw`(?:\\+|/+|%5C|%2F)`;
const HEX = '[0-9a-f]{1,4}';
const HEX_GROUPS = `${HEX}(?::${HEX})*`;
const ADB_STATUS =
  '(?:device|unauthorized|offline|authorizing|connecting|recovery|sideload|bootloader|no permissions)';

/** Matches any of `values`, longest first so a value never hides inside a shorter one. */
function anyOf(values: readonly string[], start = '', end = ''): RegExp | null {
  const known = values.filter(Boolean).sort((a, b) => b.length - a.length);
  // Keep large literal lists out of the Unicode boundary matcher.
  return known.length > 0
    ? new RegExp(`${start}(?:${known.map(escapeRegExp).join('|')})${end}`, start || end ? 'giu' : 'gi')
    : null;
}

const MAX_FIELD = 4096;

// A backup can hold more identifiers than the regex compiler accepts in one expression.
// Values longer than an entire retained field cannot match it.
function literalGroups(values: readonly string[]): RegExp[] {
  const groups: RegExp[] = [];
  let pattern = '';
  for (const value of [...new Set(values)].sort((a, b) => b.length - a.length)) {
    if (!value || value.length > MAX_FIELD) continue;
    pattern += (pattern ? '|' : '') + escapeRegExp(value);
    if (pattern.length >= 32_768) {
      groups.push(new RegExp(pattern, 'gi'));
      pattern = '';
    }
  }
  if (pattern) groups.push(new RegExp(pattern, 'gi'));
  return groups;
}

// Folder names may hold spaces and apostrophes, so the name runs to the next separator. Without one
// it runs to a character Windows forbids in names, which can take the rest of the sentence with it.
const HOME_FOLDER = new RegExp(
  String.raw`(${SEPARATOR}(?:Users|home)${SEPARATOR})(?:[^\\/"<>|:*?\r\n]+?(?=${SEPARATOR})|[^\\/"<>|:*?\r\n]+)`,
  'giu',
);

// Serials that adb or scrcpy prints for a device this app never listed.
const TOKEN_START = String.raw`(?<=^|\s|\\[nrt])`;
const PRINTED_SERIALS = [
  /(?<=(?:--serial[= ]|(?:^|\s)-s\s+)[\\"']*)[^\s"'`<>,;\\]+/giu,
  /(?<=\bserial[\\"']*\s*[:=]\s*[\\"']*)[^\s"'`<>,;}\\]+/giu,
  /(?<=\bdevice \\?['"])[^'"<>\\]+(?=\\?['"])/giu,
  /\badb-[\w-]+\._adb-tls-\w+\._tcp\b/giu,
  // scrcpy's device list, then `adb devices` with and without -l
  new RegExp(String.raw`(?<=\((?:usb|tcpip)\)\s+)[^\s<>\\]+(?=\s+${ADB_STATUS}\b)`, 'giu'),
  new RegExp(String.raw`${TOKEN_START}[^\s<>\\]+(?=(?:\t|\\t| {2,})${ADB_STATUS}\b)`, 'giu'),
  new RegExp(
    String.raw`${TOKEN_START}[^\s<>\\]+(?= ${ADB_STATUS} (?:usb|product|model|device|transport_id):)`,
    'giu',
  ),
];

const PRINTED_HOSTS = [
  // \\server\share
  /(?<=(?:^|[\s"'`=(,;])\\{2,})[\w-][\w.-]*/gu,
  /(?:[\w-]+\.)+(?:ts\.net|local|lan|internal|localdomain|home\.arpa)(?![\w-]|\.\w)/giu,
];

const ADDRESSES = [
  /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?!\d)/gu,
  // IPv6, which covers Tailscale's fd7a:115c:a1e0::/48. Clock times have too few groups to match.
  new RegExp(`${WORD_START}(?:${HEX_GROUPS}::(?:${HEX_GROUPS})?|::${HEX_GROUPS})(?!\\w)`, 'giu'),
  new RegExp(`${WORD_START}(?:${HEX}:){7}${HEX}(?!\\w)`, 'giu'),
  // MAC
  new RegExp(`${WORD_START}(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}(?!\\w)`, 'giu'),
];

/**
 * Removes device serials, user names, host names and network addresses from text. Each serial, host
 * and address gets a numbered stand-in, so a reader can still tell two devices apart. Stand-ins are
 * not hashes, because a serial is short enough to recover from its hash.
 */
export function createRedactor(known: KnownIdentifiers): (text: string) => string {
  const standIns = new Map<string, string>();
  const totals = { serial: 0, host: 0, address: 0 };
  const standIn = (kind: keyof typeof totals) => (value: string) => {
    const key = `${kind}:${value.toLowerCase()}`;
    const name = standIns.get(key) ?? `<${kind}-${++totals[kind]}>`;
    standIns.set(key, name);
    return name;
  };
  // Numbered in the order given, so the report does not depend on which log line comes first.
  known.serials.filter(Boolean).forEach(standIn('serial'));

  // Windows also shows a host by its first label, or by its first 15 characters.
  const hosts = known.hostnames.flatMap((h) => [h, h.split('.')[0] ?? '', h.slice(0, 15)]);
  const serials = literalGroups(known.serials);
  const hostnames = anyOf(hosts, WORD_START, WORD_END);
  const usernames = anyOf(known.usernames, WORD_START, WORD_END);

  return (text) => {
    // Tool errors can echo the environment, including key directories outside the home folder.
    let out = text.replace(
      /\b(ANDROID_SERIAL|ADB_VENDOR_KEYS|ADB|SCRCPY_SERVER_PATH|THORDDD_BIN_DIR|USERPROFILE|USERNAME|COMPUTERNAME)\s*=[^\r\n]*/giu,
      '$1=<redacted>',
    );
    for (const pattern of PRINTED_SERIALS) out = out.replace(pattern, standIn('serial'));
    for (const group of serials) out = out.replace(group, standIn('serial'));
    out = out.replace(HOME_FOLDER, '$1<user>');
    if (hostnames) out = out.replace(hostnames, '<this-pc>');
    if (usernames) out = out.replace(usernames, '<user>');
    for (const pattern of PRINTED_HOSTS) out = out.replace(pattern, standIn('host'));
    for (const pattern of ADDRESSES) out = out.replace(pattern, standIn('address'));
    return out;
  };
}

function devicesIn(snapshot: EngineSnapshot): DeviceInfo[] {
  if ('devices' in snapshot) return snapshot.devices;
  if (snapshot.state === 'ActiveSession') return [snapshot.session.device];
  return 'device' in snapshot && snapshot.device ? [snapshot.device] : [];
}

function describeState(snapshot: EngineSnapshot) {
  switch (snapshot.state) {
    case 'ActiveSession': {
      const { startedAtMs, bottomDisplayId, virtualDesktopActive, stream, health } = snapshot.session;
      const { mode, fullscreen } = snapshot.session.monitorAssignment;
      return {
        name: snapshot.state,
        startedAt: new Date(startedAtMs).toISOString(),
        bottomDisplayId,
        virtualDesktopActive,
        layout: { mode, fullscreen },
        stream,
        health,
      };
    }
    case 'Docking':
      return { name: snapshot.state, step: snapshot.step };
    case 'CleaningUp':
      return { name: snapshot.state, step: snapshot.step, reason: snapshot.reason };
    case 'Error': {
      const { code, title, details } = snapshot.error;
      return { name: snapshot.state, previous: snapshot.previousState, code, title, details };
    }
    default:
      return { name: snapshot.state };
  }
}

/** A profile's name is the user's own words, so the report leaves it out. */
const presetName = (preset: PresetId) =>
  QUALITY_PRESETS.find(({ id }) => id === preset)?.label ?? 'Saved profile';

const LOG_TAIL = 200;
const COMMENT_LIMIT = 65_536;

function checksum({ exists, sha256Match, readError }: ToolFileCheck): string {
  if (readError) return 'unreadable';
  if (!exists) return 'missing';
  if (sha256Match === undefined) return 'not checked';
  return sha256Match ? 'match' : 'mismatch';
}

/** One report for both Copy and Save. The same input always gives the same text. */
export function formatDiagnostics(input: DiagnosticsInput): string {
  const { host, monitors, journal, toolHealth } = input;
  const { devices: savedDevices, ...settings } = input.settings;
  const devices = devicesIn(input.snapshot);
  const { preset, presetLabel, stream } = currentPreset(input.settings, input.snapshot);
  // Windows monitor IDs identify this PC, so the report numbers them.
  const monitorRef = (id: string | null) => {
    const index = monitors.findIndex((m) => m.id === id);
    return id === null ? null : index < 0 ? 'not connected' : `monitor-${index + 1}`;
  };
  const withMonitorRefs = <T extends { topMonitorId: string | null; bottomMonitorId: string | null }>(
    layout: T,
  ) => ({
    ...layout,
    topMonitorId: monitorRef(layout.topMonitorId),
    bottomMonitorId: monitorRef(layout.bottomMonitorId),
  });

  const redact = createRedactor({
    serials: [
      ...new Set([
        ...devices.map((d) => d.serial),
        ...(input.snapshot.state === 'CleaningUp' && input.snapshot.deviceSerial
          ? [input.snapshot.deviceSerial]
          : []),
        ...(journal ? [journal.deviceSerial] : []),
        ...input.serials,
        ...Object.keys(savedDevices),
      ]),
    ],
    hostnames: [host.hostname],
    usernames: host.usernames,
  });
  // A name may itself contain a username or serial. Match what remains after redaction.
  const givenNames = literalGroups(
    [
      ...settings.profiles.map((p) => p.name),
      ...input.sessions.filter((s) => isProfileId(s.preset)).map((s) => s.presetLabel),
      ...(isProfileId(preset) ? [presetLabel] : []),
      ...Object.values(savedDevices).flatMap(({ nickname }) => nickname ?? []),
    ].map(redact),
  );
  // Avoid matching short names inside words or single punctuation marks inside numbers.
  const startsWithWord = /^[\p{L}\p{N}]/u;
  const endsWithWord = /[\p{L}\p{N}]$/u;
  function hideName(name: string, offset: number, text: string) {
    const before = text.slice(0, offset);
    const after = text.slice(offset + name.length);
    if (
      endsWithWord.test(before) &&
      !/\\[nrt]$/u.test(before) &&
      (name.length === 1 || startsWithWord.test(name))
    ) return name;
    if (startsWithWord.test(after) && (name.length === 1 || endsWithWord.test(name))) return name;
    return '<name>';
  }
  const binDir = toolHealth?.paths.binDir;
  const install = binDir && /[\\/]/.test(binDir) ? anyOf([binDir, binDir.replaceAll('\\', '/')]) : null;
  // Reject whole fields before matching identifiers. Cutting a raw line can expose half a serial.
  function replace(_key: string, value: unknown) {
    if (typeof value !== 'string') return value;
    if (value.length > MAX_FIELD) return '<long output omitted>';
    if (/[\0\uFFFD]/u.test(value)) return '<binary output omitted>';
    let clean = redact(install ? value.replace(install, '<bin>') : value);
    for (const group of givenNames) clean = clean.replace(group, hideName);
    return clean;
  }

  const report = {
    report: 'ThorDDD diagnostics',
    generatedAt: input.generatedAt,
    app: { version: host.appVersion, os: `${host.platform} ${host.release}`, arch: host.arch },
    state: describeState(input.snapshot),
    preset: `${presetName(preset)}: ${describeStream(stream)}`,
    tools: toolHealth && {
      ok: toolHealth.ok,
      sha256Verified: `${toolHealth.files.filter((f) => f.sha256Match).length} of ${toolHealth.files.length}`,
      files: Object.fromEntries(toolHealth.files.map((f) => [f.filename, checksum(f)])),
      virtualDesktopAvailable: toolHealth.virtualDesktopAvailable,
      missingRequired: toolHealth.missingRequired,
      corruptFiles: toolHealth.corruptFiles,
      warnings: toolHealth.warnings,
    },
    devices: devices.map(({ serial, status, model, isLikelyThor }) => {
      const own = devicePreset(input.settings, serial);
      return { serial, status, model, isLikelyThor, ownPreset: own && presetName(own) };
    }),
    monitors: monitors.map(({ id, label, isPrimary, scaleFactor, physicalBounds }) => ({
      id: monitorRef(id),
      label,
      isPrimary,
      scaleFactor,
      physicalBounds,
    })),
    settings: {
      ...settings,
      // The keys are serials and the values hold nicknames, so the report gives only a count.
      savedDevices: Object.keys(savedDevices).length,
      display: withMonitorRefs(settings.display),
      // Names are the user's own words. The IDs are enough to follow the active one.
      profiles: settings.profiles.map(({ id, stream, arrangement }) => ({
        id,
        stream,
        arrangement: withMonitorRefs(arrangement),
      })),
    },
    journal,
    recentSessions: input.sessions.map(({ startedAt, durationMs, preset, outcome }) => {
      const length = durationMs === null ? 'unknown length' : `${Math.round(durationMs / 1000)} s`;
      return `${startedAt} ${outcome}, ${length}, ${presetName(preset)}`;
    }),
    earlierLogLines: Math.max(0, input.logs.length - LOG_TAIL),
    logs: input.logs.slice(-LOG_TAIL).map(({ timestamp, level, scope, message, meta }) => {
      const details = meta ? ' ' + JSON.stringify(meta, replace) : '';
      return `${timestamp} ${level.toUpperCase()} [${scope}] ${message}${details}`;
    }),
  };

  const text = JSON.stringify(report, replace, 2);
  if (text.length < COMMENT_LIMIT) return text;

  // Count escaped characters after redaction. Drop oldest entries first and leave room for the count.
  const smaller: typeof report = JSON.parse(text);
  let length = text.length;
  if (JSON.stringify({ ...smaller, logs: [] }, null, 2).length >= COMMENT_LIMIT - 10) {
    smaller.settings.profiles = smaller.settings.profiles.filter(
      (p) => p.id === smaller.settings.preset,
    );
    length = JSON.stringify(smaller, null, 2).length;
  }
  while (length >= COMMENT_LIMIT - 10 && smaller.logs.length) {
    length -= JSON.stringify(smaller.logs.shift()).length + 6;
    smaller.earlierLogLines++;
  }
  const trimmed = JSON.stringify(smaller, null, 2);
  if (trimmed.length < COMMENT_LIMIT) return trimmed;
  return JSON.stringify(
    { report: smaller.report, state: smaller.state.name, omitted: 'Report exceeded the size limit' },
    null,
    2,
  );
}
