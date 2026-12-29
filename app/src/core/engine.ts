import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { AdbClient, AdbDeviceDisconnectedError, AdbServerError, selectPreferredDevice } from './adb-client';
import type { CommandRunner } from './command-runner';
import { NodeCommandRunner } from './command-runner';
import { type DiagnosticsHost, formatDiagnostics } from './diagnostics';
import { DisplayDiscoveryService } from './display-discovery';
import { importLegacySettingsOnce } from './legacy-importer';
import { LogBuffer } from './log-buffer';
import { resolveMonitorLayout } from './monitor-layout';
import type { Clock, FileSystemPort, WindowsDisplayProvider } from './ports';
import { NodeFileSystemPort, SleepAbortedError, SystemClock } from './ports';
import {
  applyPresetToSettings,
  currentPreset,
  deleteProfile,
  duplicatePreset,
  devicePreset,
  isKnownPreset,
  renameProfile,
  saveProfile,
  updateDevice,
} from './presets';
import { buildDualScrcpyArgs } from './scrcpy-args';
import { ScrcpySupervisor, type SupervisedScrcpyProcess } from './scrcpy-supervisor';
import { SessionHistoryStore } from './session-history';
import { SessionJournalStore } from './session-journal';
import { backupSettings, type BackupSettings } from './settings-backup';
import { createDefaultSettings, SettingsStore } from './settings-store';
import { shortcutWarning } from './shortcut';
import {
  createCoreError,
  InvalidTransitionError,
  blocksDocking,
  hasPendingStreams,
  locksSettings,
  type StateMachineEvent,
  transitionSnapshot,
} from './state-machine';
import {
  classifyToolHealthError,
  ToolResolver,
  type ToolVerifyOptions,
} from './tool-resolver';
import type {
  ActiveSessionContext,
  CleanupReason,
  CoreError,
  DeepPartial,
  DeviceInfo,
  DevicePreference,
  EngineSnapshot,
  LogEntry,
  LogLevel,
  PresetId,
  ProfileId,
  RecoveryNotice,
  SessionHealth,
  SessionJournal,
  SessionPreset,
  SessionRecord,
  ThorSettings,
  ToolHealthReport,
  WindowsMonitorInfo,
} from './types';
import { DEFAULT_VIRTUAL_DESKTOP_NAME, VirtualDesktopManager } from './virtual-desktop';

function displayOverrides({ bottomWidth, bottomHeight, bottomDensity }: ThorSettings['display']) {
  return { width: bottomWidth, height: bottomHeight, density: bottomDensity };
}

type SnapshotListener = (snapshot: EngineSnapshot) => void;
type SettingsListener = (settings: ThorSettings) => void;
type SessionsListener = (sessions: SessionRecord[]) => void;

interface EngineTimingConfig {
  wakeSettleMs?: number;
  displayRetryDelayMs?: number;
  displayMaxAttempts?: number;
  vdSettleMs?: number;
  topStaggerMs?: number;
  bottomReadyMs?: number;
  gracefulKillTimeoutMs?: number;
}

interface ThorEngineOptions {
  dataDir: string;
  displayProvider: WindowsDisplayProvider;
  runner?: CommandRunner;
  fs?: FileSystemPort;
  clock?: Clock;
  logger?: LogBuffer;
  toolResolveOptions?: ToolVerifyOptions;
  legacyConfigSearchPaths?: string[];
  autoStartPolling?: boolean;
  timings?: EngineTimingConfig;
}

interface InternalCleanupOptions {
  reason: CleanupReason;
  devices?: DeviceInfo[];
  postCleanupError?: CoreError;
  suppressAutoDock?: boolean;
}

interface ActiveRuntimeSession {
  sessionId: string;
  startedAtMs: number;
  launch: SessionPreset;
  device: DeviceInfo;
  topProc: SupervisedScrcpyProcess | null;
  bottomProc: SupervisedScrcpyProcess | null;
  virtualDesktopName?: string;
  journal: SessionJournal | null;
}

export class ThorEngine {
  private readonly runner: CommandRunner;
  private readonly fs: FileSystemPort;
  private readonly clock: Clock;
  private readonly displayProvider: WindowsDisplayProvider;
  private readonly logger: LogBuffer;
  private readonly toolResolver: ToolResolver;
  private readonly settingsStore: SettingsStore;
  private readonly journalStore: SessionJournalStore;
  private readonly history: SessionHistoryStore;
  private readonly toolResolveOptions: ToolVerifyOptions;
  private readonly legacyConfigSearchPaths: string[];
  private readonly autoStartPolling: boolean;
  private readonly timings: Required<EngineTimingConfig>;

  private snapshot: EngineSnapshot = { state: 'Idle' };
  private settings: ThorSettings = createDefaultSettings();
  private toolHealth: ToolHealthReport | null = null;
  private adb: AdbClient | null = null;
  private displayDiscovery: DisplayDiscoveryService | null = null;
  private scrcpySupervisor: ScrcpySupervisor | null = null;
  private vdManager: VirtualDesktopManager | null = null;

  private pendingRecovery: SessionJournal | null = null;
  private lastRecoveryNotice: RecoveryNotice | null = null;
  private selectedSerial: string | null = null;
  /** Survives a tool recheck until ADB returns a complete list. */
  private failedSerial?: string;
  /** Connected devices that wait for an explicit Start. */
  private readonly autoDockHolds = new Set<string>();

  /** The ready device whose own preset was already selected, so a later manual choice stands. */
  private presetSerial: string | null = null;

  private runtimeSession: ActiveRuntimeSession | null = null;
  private activeDockControl: { abortController: AbortController; deferCleanup: boolean } | null =
    null;
  private activeCleanupPromise: Promise<EngineSnapshot> | null = null;
  private activeDockPromise: Promise<EngineSnapshot> | null = null;
  private pendingStopPromise: Promise<EngineSnapshot> | null = null;
  private pollInFlight: Promise<EngineSnapshot> | null = null;
  private stopPollingTimer: (() => void) | null = null;
  private currentPollIntervalMs: number | null = null;
  private isShutdown = false;
  private emergencyRequested = false;

  /** Unplanned session ends for one device since its last deliberate stop. */
  private drops: { serial: string; count: number } | null = null;
  private readonly seenSerials = new Set<string>();
  private settingsWrites: Promise<void> | null = null;

  private readonly stateListeners = new Set<SnapshotListener>();
  private readonly settingsListeners = new Set<SettingsListener>();
  private readonly sessionsListeners = new Set<SessionsListener>();

  constructor(options: ThorEngineOptions) {
    this.clock = options.clock ?? new SystemClock();
    this.fs = options.fs ?? new NodeFileSystemPort();
    this.runner = options.runner ?? new NodeCommandRunner();
    this.displayProvider = options.displayProvider;
    this.logger = options.logger ?? new LogBuffer({ clock: this.clock });
    this.toolResolver = new ToolResolver(this.fs);
    const storage = { dataDir: options.dataDir, fs: this.fs, clock: this.clock, logger: this.logger };
    this.settingsStore = new SettingsStore(storage);
    this.journalStore = new SessionJournalStore(storage);
    this.history = new SessionHistoryStore({
      ...storage,
      onChange: (sessions) => {
        for (const listener of this.sessionsListeners) listener(sessions);
      },
    });
    this.toolResolveOptions = options.toolResolveOptions ?? {};
    this.legacyConfigSearchPaths = options.legacyConfigSearchPaths ?? [];
    this.autoStartPolling = options.autoStartPolling ?? true;
    this.timings = {
      wakeSettleMs: options.timings?.wakeSettleMs ?? 1_000,
      displayRetryDelayMs: options.timings?.displayRetryDelayMs ?? 1_000,
      displayMaxAttempts: options.timings?.displayMaxAttempts ?? 5,
      vdSettleMs: options.timings?.vdSettleMs ?? 1_000,
      topStaggerMs: options.timings?.topStaggerMs ?? 1_000,
      bottomReadyMs: options.timings?.bottomReadyMs ?? 3_000,
      gracefulKillTimeoutMs: options.timings?.gracefulKillTimeoutMs ?? 2_500,
    };
  }

  private get storageBlocked(): boolean {
    return this.snapshot.state === 'Error' && this.snapshot.error.code === 'STORAGE_FAILED';
  }

  getSnapshot(): EngineSnapshot {
    return this.snapshot;
  }

  getSettings(): ThorSettings {
    return this.settings;
  }

  getLogs(filter?: LogLevel): LogEntry[] {
    return this.logger.getEntries(filter);
  }

  getRecentSessions(): SessionRecord[] {
    return this.history.sessions;
  }

  getLastRecoveryNotice(): RecoveryNotice | null {
    return this.lastRecoveryNotice;
  }

  async getMonitors(): Promise<WindowsMonitorInfo[]> {
    return await this.displayProvider.getMonitors();
  }

  onStateChange(listener: SnapshotListener): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  onSettingsChange(listener: SettingsListener): () => void {
    this.settingsListeners.add(listener);
    return () => {
      this.settingsListeners.delete(listener);
    };
  }

  onSessionsChange(listener: SessionsListener): () => void {
    this.sessionsListeners.add(listener);
    return () => {
      this.sessionsListeners.delete(listener);
    };
  }

  onLogsAppend(listener: (entries: LogEntry[]) => void): () => void {
    return this.logger.onAppend(listener);
  }

  private commit(event: StateMachineEvent): EngineSnapshot {
    const next = transitionSnapshot(this.snapshot, event);
    this.snapshot = next;
    if (next.state === 'Error' && next.device) this.failedSerial = next.device.serial;
    this.followReadyDevice();
    // A listener can commit too, so the ones after it get that newer snapshot.
    for (const listener of this.stateListeners) {
      listener(this.snapshot);
    }
    this.syncPollingCadence();
    return next;
  }

  /**
   * Selects a device's own preset once each time it becomes the one Start would dock. `startDock`
   * waits for this, so the switch never runs during a session.
   */
  private followReadyDevice(): void {
    const { snapshot } = this;
    if (snapshot.state === 'WaitingForDevice' || snapshot.state === 'Unauthorized') {
      this.presetSerial = null;
    }
    if (snapshot.state !== 'Connecting' || snapshot.device.serial === this.presetSerial) return;
    const { serial } = snapshot.device;
    this.presetSerial = serial;
    void this.changeSettings((current) => this.saveReadyPreset(current, serial)).catch((err) => {
      this.logger.warn('settings', `Could not switch settings: ${String(err)}`);
    });
  }

  private isReady(serial: string): boolean {
    return this.snapshot.state === 'Connecting' && this.snapshot.device.serial === serial;
  }

  private async saveReadyPreset(settings: ThorSettings, serial: string): Promise<ThorSettings> {
    const preset = devicePreset(settings, serial);
    if (this.isReady(serial) && preset) {
      const next = applyPresetToSettings(settings, preset);
      if (isDeepStrictEqual(next, this.settings)) return this.settings;
      const applied = await this.settingsStore.save(next);
      if (this.isReady(serial)) return applied;
      // The pick changed during the write. Keep the device edit, but restore the prior
      // launch settings before a fallback can inherit the wrong stream or arrangement.
      return this.settingsStore.save(settings);
    }
    return settings === this.settings ? settings : this.settingsStore.save(settings);
  }

  private wireToolServices(report: ToolHealthReport): void {
    this.toolHealth = report;
    const deps = { runner: this.runner, tools: report.paths, clock: this.clock, logger: this.logger };
    const invalid = [...report.missingRequired, ...report.corruptFiles];
    this.adb = invalid.some((file) => /^adb/i.test(file)) ? null : new AdbClient(deps);
    // Emergency restore can still use intact ADB files without invoking a damaged scrcpy.
    this.displayDiscovery = this.adb
      ? new DisplayDiscoveryService({ ...deps, adb: this.adb, runner: report.ok ? this.runner : null })
      : null;
    this.scrcpySupervisor = new ScrcpySupervisor(deps);
    this.vdManager = new VirtualDesktopManager(deps);
  }

  private stopPolling(): void {
    if (this.stopPollingTimer) {
      this.stopPollingTimer();
      this.stopPollingTimer = null;
      this.currentPollIntervalMs = null;
    }
  }

  private syncPollingCadence(): void {
    const state = this.snapshot.state;
    if (!this.autoStartPolling || this.isShutdown || !this.isPollableState(state)) {
      this.stopPolling();
      return;
    }

    const desiredMs = state === 'Unauthorized' ? 1_000 : 1_500;

    if (this.stopPollingTimer && this.currentPollIntervalMs === desiredMs) {
      return;
    }

    this.stopPolling();
    this.currentPollIntervalMs = desiredMs;
    this.stopPollingTimer = this.clock.setInterval(() => {
      void this.pollDevicesOnce();
    }, desiredMs);
  }

  async start(): Promise<EngineSnapshot> {
    if (this.snapshot.state !== 'Idle') {
      throw new InvalidTransitionError(this.snapshot.state, 'CheckingTools', 'APP_START');
    }
    this.isShutdown = false;
    return this.runPreflight('APP_START');
  }

  async recheckTools(): Promise<EngineSnapshot> {
    if (this.isShutdown) return this.snapshot;
    if (this.snapshot.state !== 'Idle' && this.snapshot.state !== 'Error') {
      throw new InvalidTransitionError(this.snapshot.state, 'CheckingTools', 'RECHECK_TOOLS');
    }
    return this.runPreflight('RECHECK_TOOLS');
  }

  private async runPreflight(trigger: 'APP_START' | 'RECHECK_TOOLS'): Promise<EngineSnapshot> {
    const starting = this.snapshot.state === 'Idle';
    this.stopPolling();
    this.commit({ type: trigger });

    try {
      if (starting) await this.history.load();
      return await this.loadAndVerify();
    } catch (err) {
      if (this.snapshot.state !== 'CheckingTools') throw err;
      const error = createCoreError('STORAGE_FAILED', { details: String(err) });
      this.logger.error('engine', error.message, { details: String(err) });
      return this.commit({ type: 'TOOLS_FAILED', error });
    }
  }

  private async loadAndVerify(): Promise<EngineSnapshot> {
    await this.settingsWrites;
    // 1. Load settings + run one-time legacy config/settings.txt import
    let settings = await this.settingsStore.load();

    if (this.legacyConfigSearchPaths.length > 0) {
      const migrated = await importLegacySettingsOnce({
        settings,
        searchPaths: this.legacyConfigSearchPaths,
        fs: this.fs,
        clock: this.clock,
        logger: this.logger,
      });
      if (migrated.imported) {
        settings = await this.settingsStore.save(migrated.settings);
      }
    }
    this.publishSettings(settings);

    // 2. Verify bundled tools
    const report = await this.toolResolver.verify(this.toolResolveOptions);
    this.wireToolServices(report);

    for (const warning of report.warnings) {
      this.logger.warn('engine', warning);
    }

    const { journal, corruptRecovered } = await this.journalStore.loadWithStatus();
    if (corruptRecovered) throw Error('Damaged session journal was backed up.');
    this.pendingRecovery = journal?.dirty ? journal : null;

    if (!report.ok) {
      const err = classifyToolHealthError(report) ?? createCoreError('TOOLS_MISSING');
      this.logger.error('engine', err.details ?? err.message);
      return this.commit({ type: 'TOOLS_FAILED', error: err, toolHealth: report });
    }

    this.logger.info('engine', `Bundled tools verified (${report.files.length} files checked)`, {
      virtualDesktopAvailable: report.virtualDesktopAvailable,
    });

    // 3. Inspect crash-recovery journal & clean local stale host artifacts immediately
    if (journal?.dirty) {
      await this.cleanStaleLocalArtifactsFromJournal(journal);
    } else if (journal) {
      const run = this.history.sessions.find((s) => s.sessionId === journal.sessionId);
      if (run?.durationMs === null && run.outcome === 'Error') {
        await this.history.markRecovered(journal.sessionId);
      }
    }

    this.commit({
      type: 'TOOLS_OK',
      toolHealth: report,
      ...(this.pendingRecovery ? { pendingRecovery: this.pendingRecovery } : {}),
    });

    if (this.autoStartPolling) {
      await this.pollDevicesOnce();
    }

    return this.snapshot;
  }

  private async cleanStaleLocalArtifactsFromJournal(
    dirtyJournal: SessionJournal,
  ): Promise<void> {
    this.logger.warn(
      'journal',
      `Detected dirty session journal from previous run (${dirtyJournal.sessionId}); cleaning local host state.`,
    );

    const scrcpyPids = await this.closeStreams(dirtyJournal, null);
    const removed = await this.restoreDesktop(dirtyJournal);
    const updated = await this.journalStore.finishHostCleanup({
      ...dirtyJournal,
      scrcpyPids,
      pendingDesktopCleanup: !removed,
    });
    this.pendingRecovery = updated.dirty ? updated : null;
    if (!updated.dirty) await this.history.markRecovered(updated.sessionId);
    if (updated.pendingAndroidRestore) {
      this.lastRecoveryNotice = {
        kind: 'pending-usb-restore',
        message:
          'Your last session ended unexpectedly. Connect your Ayn Thor to finish restoring its display defaults.',
        timestamp: this.clock.isoNow(),
      };
    }
  }

  private async closeStreams(journal: SessionJournal | null, runtime: ActiveRuntimeSession | null) {
    const remaining: SessionJournal['scrcpyPids'] = {};
    const supervisor = this.scrcpySupervisor;
    if (!supervisor) return journal?.scrcpyPids ?? remaining;
    await Promise.all((['top', 'bottom'] as const).map(async (role) => {
      const proc = role === 'top' ? runtime?.topProc : runtime?.bottomProc;
      const pid = proc?.pid ?? journal?.scrcpyPids[role];
      const owner = proc ?? journal;
      if (!pid || !owner) {
        proc?.disposeListeners();
        return;
      }
      try {
        const closed = proc
          ? await supervisor.stopSupervisedProcess(proc, this.timings.gracefulKillTimeoutMs)
          : await supervisor.forceKillVerifiedScrcpyPid(pid, owner);
        if (closed) return;
      } catch (err) {
        this.logger.warn('scrcpy', String(err));
      }
      this.logger.warn('scrcpy', `Could not confirm exit of ${role} stream (PID ${pid})`);
      remaining[role] = pid;
    }));
    return remaining;
  }

  private async restoreDesktop(journal: SessionJournal): Promise<boolean> {
    if (!journal.pendingDesktopCleanup) return true;
    if (!this.toolHealth?.virtualDesktopAvailable || !this.vdManager) return false;
    const result = await this.vdManager.restoreAndRemove({
      originalIndex: journal.virtualDesktop.originalIndex,
      desktopName: journal.virtualDesktop.createdName,
    });
    return result.removed;
  }

  private async listDevices(adb: AdbClient): Promise<DeviceInfo[]> {
    const devices = await adb.listDevices();
    for (const { serial } of devices) this.seenSerials.add(serial);
    return devices;
  }

  async pollDevicesOnce(): Promise<EngineSnapshot> {
    if (this.pollInFlight) {
      return this.pollInFlight;
    }

    const run = this.executePollOnce();
    this.pollInFlight = run;
    try {
      return await run;
    } finally {
      if (this.pollInFlight === run) {
        this.pollInFlight = null;
      }
    }
  }

  private isPollableState(state: EngineSnapshot['state']): boolean {
    return (
      state === 'WaitingForDevice' ||
      state === 'Unauthorized' ||
      state === 'Connecting' ||
      state === 'ActiveSession'
    );
  }

  private async executePollOnce(): Promise<EngineSnapshot> {
    if (this.isShutdown || !this.adb || !this.isPollableState(this.snapshot.state)) {
      return this.snapshot;
    }

    this.syncSessionHealth();
    const polled = this.snapshot;

    let devices: DeviceInfo[];
    try {
      devices = await this.listDevices(this.adb);
    } catch (err) {
      if (this.isShutdown || this.snapshot !== polled) {
        return this.snapshot;
      }
      if (err instanceof AdbServerError) {
        this.logger.error('adb', err.message, { details: err.details });
        if ('devices' in this.snapshot) {
          return this.commit({
            type: 'POLL_FATAL',
            error: createCoreError('ADB_SERVER_FAILED', { details: err.details || err.message }),
          });
        }
      }
      return this.snapshot;
    }

    if (this.isShutdown || this.snapshot !== polled) {
      return this.snapshot;
    }

    this.reconcileDevices(devices);

    // ActiveSession USB presence check
    if (this.snapshot.state === 'ActiveSession') {
      const activeSerial = this.snapshot.session.device.serial;
      const stillPresent = devices.find((d) => d.serial === activeSerial && d.status === 'device');
      if (!stillPresent) {
        this.logger.warn('adb', `Active device ${activeSerial} disconnected over USB`);
        return this.runCleanup({ reason: 'usb-disconnected', devices });
      }
      return this.snapshot;
    }

    const pending = this.pendingRecovery;
    const restoreTarget = pending?.pendingAndroidRestore
      ? devices.find((d) => d.serial === pending.deviceSerial && d.status === 'device')
      : undefined;
    const preferred = selectPreferredDevice(devices, this.selectedSerial);
    if (!preferred || !['device', 'unauthorized', 'authorizing'].includes(preferred.status)) {
      return this.commit({
        type: this.snapshot.state === 'WaitingForDevice' ? 'DEVICES_UPDATED' : 'DEVICE_LOST',
        devices,
        ...(this.pendingRecovery ? { pendingRecovery: this.pendingRecovery } : {}),
      });
    }

    this.commitSelection(preferred, devices);
    await this.settingsWrites;
    if (preferred.status === 'device' && !this.isShutdown && this.snapshot.state === 'Connecting') {
      // A deferred Android restore targets the journaled device, whichever device is selected.
      if (restoreTarget) {
        return this.runCleanup({ reason: 'crash-recovery' });
      }

      // Check opt-in auto-dock with anti-bounce latch (Invariant #7)
      if (
        this.settings.general.autoDockOnConnect &&
        preferred.isLikelyThor &&
        preferred.serial === this.selectedSerial &&
        !blocksDocking(this.pendingRecovery) &&
        !this.activeDockPromise &&
        !this.autoDockHolds.has(preferred.serial)
      ) {
        return this.startDock();
      }
    }
    return this.snapshot;
  }

  private reconcileDevices(attached: readonly DeviceInfo[]): void {
    // After a retry, a different handheld must wait for an explicit Start.
    if (this.failedSerial) {
      for (const { serial } of attached) {
        if (serial !== this.failedSerial) this.autoDockHolds.add(serial);
      }
      this.failedSerial = undefined;
    }
    if (!attached.some((d) => d.serial === this.selectedSerial)) {
      this.selectedSerial = attached[0]?.serial ?? null;
    }
    for (const serial of this.autoDockHolds) {
      if (!attached.some((d) => d.serial === serial)) this.autoDockHolds.delete(serial);
    }
  }

  /** Publishes new scrcpy stderr counts at the USB poll rate, so a noisy stream cannot flood IPC. */
  private syncSessionHealth(): void {
    const { topProc, bottomProc } = this.runtimeSession ?? {};
    if (this.snapshot.state !== 'ActiveSession' || !topProc || !bottomProc) return;
    const published = this.snapshot.session.health;
    const health: SessionHealth = { ...published };
    for (const { role, issues } of [topProc, bottomProc]) {
      const { warnings, errors, lastWarning, lastError } = issues;
      const newWarnings = warnings - published[role].warnings;
      const newErrors = errors - published[role].errors;
      if (newWarnings + newErrors === 0) continue;
      health[role] = { warnings, errors };
      const screen = role === 'top' ? 'Top screen' : 'Bottom screen';
      if (newWarnings) this.logger.warn('scrcpy', `${screen}: ${lastWarning}`, { newWarnings });
      if (newErrors) this.logger.error('scrcpy', `${screen}: ${lastError}`, { newErrors });
    }
    if (health.top !== published.top || health.bottom !== published.bottom) {
      this.commit({ type: 'SESSION_HEALTH', health });
    }
  }

  /** The tray owns the global shortcut and reports here when Windows refuses or grants it. */
  reportStopShortcut(unavailable: boolean): void {
    if (unavailable) {
      this.logger.warn('engine', `${shortcutWarning(this.settings.general.globalStopShortcut)}.`);
    }
    // A warning listener can start cleanup. Only publish a change to a still-live session.
    if (
      this.snapshot.state === 'ActiveSession' &&
      Boolean(this.snapshot.session.stopShortcutUnavailable) !== unavailable
    ) {
      this.commit({ type: 'STOP_SHORTCUT', unavailable });
    }
  }

  private commitSelection(device: DeviceInfo, devices: DeviceInfo[]): EngineSnapshot {
    if (device.status === 'device') {
      return this.commit({
        type: this.snapshot.state === 'Connecting' ? 'DEVICES_UPDATED' : 'DEVICE_AUTHORIZED',
        device,
        devices,
        ...(this.pendingRecovery ? { pendingRecovery: this.pendingRecovery } : {}),
      });
    }
    if (device.status === 'unauthorized' || device.status === 'authorizing') {
      return this.commit({
        type: this.snapshot.state === 'Unauthorized' ? 'DEVICES_UPDATED' : 'DEVICE_UNAUTHORIZED',
        device,
        devices,
      });
    }
    return this.snapshot;
  }

  async selectDevice(serial: string): Promise<EngineSnapshot> {
    if (!this.seenSerials.has(serial)) throw Error('Unknown device');
    // A queued selection can outlive the USB connection or the device picker.
    if (this.isShutdown || this.snapshot.state !== 'Connecting') {
      return this.snapshot;
    }
    const { devices } = this.snapshot;
    const match = devices.find((d) => d.serial === serial);
    if (match?.status !== 'device') return this.snapshot;
    this.selectedSerial = serial;
    this.autoDockHolds.add(serial);
    this.commitSelection(match, devices);
    await this.settingsWrites;
    return this.snapshot;
  }

  async startDock(): Promise<EngineSnapshot> {
    while (this.settingsWrites && this.snapshot.state === 'Connecting') {
      const { serial } = this.snapshot.device;
      await this.settingsWrites;
      if (!this.isReady(serial)) return this.snapshot;
    }
    if (
      this.isShutdown ||
      this.activeDockPromise ||
      this.activeCleanupPromise ||
      this.snapshot.state !== 'Connecting'
    ) {
      throw new InvalidTransitionError(this.snapshot.state, 'Docking', 'START_DOCK');
    }

    // Never replace unconfirmed PIDs with a new session.
    if (hasPendingStreams(this.pendingRecovery)) return this.retryCleanup();
    const device = this.snapshot.device;
    const toolHealth = this.snapshot.toolHealth;
    const adb = this.adb;
    const displayDiscovery = this.displayDiscovery;
    const scrcpySupervisor = this.scrcpySupervisor;
    const vdManager = this.vdManager;

    if (!adb || !displayDiscovery || !scrcpySupervisor || !vdManager) {
      throw new Error('Engine services not initialized');
    }

    const abortController = new AbortController();
    const dockControl = { abortController, deferCleanup: false };
    this.activeDockControl = dockControl;
    try {
      // A stop can arrive as soon as Docking is published.
      this.activeDockPromise = this.executeDockPipeline({
        device,
        toolHealth,
        adb,
        displayDiscovery,
        scrcpySupervisor,
        vdManager,
        signal: abortController.signal,
        isCleanupDeferred: () => dockControl.deferCleanup,
      });
      return await this.activeDockPromise;
    } finally {
      this.activeDockPromise = null;
      this.activeDockControl = null;
    }
  }

  private async executeDockPipeline(ctx: {
    device: DeviceInfo;
    toolHealth: ToolHealthReport;
    adb: AdbClient;
    displayDiscovery: DisplayDiscoveryService;
    scrcpySupervisor: ScrcpySupervisor;
    vdManager: VirtualDesktopManager;
    signal: AbortSignal;
    isCleanupDeferred: () => boolean;
  }): Promise<EngineSnapshot> {
    const { device, toolHealth, adb, displayDiscovery, scrcpySupervisor, vdManager, signal } = ctx;
    // Both screens and the session record use the settings from this moment, whatever is saved later.
    const { settings } = this;
    const launch = currentPreset(settings);
    this.commit({ type: 'START_DOCK', launch, step: 'discovering-display', progressPct: 5 });
    const serial = device.serial;
    this.selectedSerial = serial;
    const sessionId = crypto.randomUUID();
    // A missing optional helper must not block docking or lose the desktop to return to.
    const deferredDesktop = this.pendingRecovery?.pendingDesktopCleanup
      ? this.pendingRecovery.virtualDesktop
      : undefined;
    const useDesktop =
      settings.stream.useVirtualDesktop && toolHealth.virtualDesktopAvailable && !deferredDesktop;
    const runtime: ActiveRuntimeSession = {
      sessionId,
      startedAtMs: this.clock.now(),
      launch,
      device,
      topProc: null,
      bottomProc: null,
      journal: null,
    };
    this.runtimeSession = runtime;

    const ensureNotAborted = (): void => {
      if (signal.aborted) {
        throw new SleepAbortedError('Dock cancelled');
      }
    };

    try {
      ensureNotAborted();
      // Step 1: Discover the reset target before journaling it or touching any display.
      const { id: bottomDisplayId } = await displayDiscovery.discoverBottomDisplay(
        serial, settings, signal,
      );
      ensureNotAborted();

      // Step 2: Record the original power setting and target before any mutation.
      this.commit({ type: 'DOCK_STEP_PROGRESS', step: 'writing-journal', progressPct: 10 });
      const originalStayOnValue = await adb.getStayOnWhilePluggedIn(serial, signal);
      ensureNotAborted();

      runtime.journal = await this.journalStore.markDirty({
        sessionId,
        deviceSerial: serial,
        bottomDisplayId,
        originalStayOnValue,
        appliedOverrides: displayOverrides(settings.display),
        virtualDesktopEnabled: useDesktop,
        deferredDesktop,
      });
      ensureNotAborted();
      await this.history.begin(this.sessionRecord(runtime));
      ensureNotAborted();

      // Step 3: Pre-flight reset
      this.commit({ type: 'DOCK_STEP_PROGRESS', step: 'resetting-preflight', progressPct: 20 });
      await adb.preflightReset(serial, bottomDisplayId, signal);
      ensureNotAborted();

      // Step 4: Wake clamshell & dismiss keyguard
      this.commit({ type: 'DOCK_STEP_PROGRESS', step: 'waking-device', progressPct: 35 });
      const wakeResult = await adb.wakeAndDismissKeyguard(serial, {
        settleMs: this.timings.wakeSettleMs,
        signal,
      });
      ensureNotAborted();
      if (!wakeResult.ok) {
        const err = createCoreError(
          wakeResult.deviceDisconnected ? 'DEVICE_DISCONNECTED' : 'DISPLAY_OVERRIDE_FAILED',
          { details: wakeResult.errorMessage },
        );
        return await this.runCleanup({ reason: 'dock-rollback', postCleanupError: err });
      }

      // Step 5: Apply secondary display overrides with retry loop
      this.commit({
        type: 'DOCK_STEP_PROGRESS',
        step: 'applying-display-overrides',
        progressPct: 55,
      });
      const overrideRes = await adb.applyDisplayOverrides(
        serial,
        bottomDisplayId,
        displayOverrides(settings.display),
        {
          maxAttempts: this.timings.displayMaxAttempts,
          retryDelayMs: this.timings.displayRetryDelayMs,
          signal,
        },
      );
      ensureNotAborted();
      if (!overrideRes.ok) {
        const err = createCoreError(
          overrideRes.deviceDisconnected ? 'DEVICE_DISCONNECTED' : 'DISPLAY_OVERRIDE_FAILED',
          { details: overrideRes.errorMessage },
        );
        return await this.runCleanup({ reason: 'dock-rollback', postCleanupError: err });
      }

      // Step 6: Optional Virtual Desktop isolation (strictly non-fatal!)
      this.commit({
        type: 'DOCK_STEP_PROGRESS',
        step: 'creating-virtual-desktop',
        progressPct: 65,
      });
      if (useDesktop) {
        const { journal } = runtime;
        // The helper removes by substring. A shared name can match a user's own desktop.
        const desktopName = `${DEFAULT_VIRTUAL_DESKTOP_NAME}-${sessionId.slice(0, 8)}`;
        const vdRes = await vdManager.createAndSwitch({
          desktopName,
          signal,
          // Journaled first, so a crash right after creation cannot strand the user on that desktop.
          beforeCreate: async (originalIndex) => {
            ensureNotAborted();
            runtime.journal = await this.journalStore.writeAtomic({
              ...journal,
              pendingDesktopCleanup: true,
              virtualDesktop: {
                enabled: true,
                createdName: desktopName,
                originalIndex,
              },
            });
          },
        });
        if (vdRes.created && vdRes.createdName) {
          runtime.virtualDesktopName = vdRes.createdName;
          ensureNotAborted();
          if (this.timings.vdSettleMs > 0) {
            await this.clock.sleep(this.timings.vdSettleMs, signal);
          }
          ensureNotAborted();
        } else if (runtime.journal !== journal && !vdRes.cleanupPending) {
          // A cancelled creation may still have made the desktop, so only a real failure clears it.
          ensureNotAborted();
          runtime.journal = await this.journalStore.writeAtomic(journal);
          ensureNotAborted();
        }
      }

      // Resolve Windows monitor layout
      const monitors = await this.displayProvider.getMonitors();
      ensureNotAborted();
      const monitorAssignment = resolveMonitorLayout(monitors, settings);
      if (monitorAssignment.warning) {
        this.logger.warn('monitor', monitorAssignment.warning);
      }

      const { topArgs, bottomArgs } = buildDualScrcpyArgs({
        serial,
        bottomDisplayId,
        ...monitorAssignment,
        settings,
      });

      // Step 7: Launch Top screen (Display 0) + 1000ms stagger
      this.commit({
        type: 'DOCK_STEP_PROGRESS', step: 'launching-top-screen', progressPct: 75, monitorAssignment,
      });
      const topProc = scrcpySupervisor.spawnScreen('top', topArgs);
      runtime.topProc = topProc;
      if (topProc.pid > 0) {
        runtime.journal = await this.journalStore.writeAtomic({
          ...runtime.journal,
          scrcpyPids: { ...runtime.journal.scrcpyPids, top: topProc.pid },
        });
        ensureNotAborted();
      }

      const topStability = await scrcpySupervisor.waitForStability(
        [topProc],
        this.timings.topStaggerMs,
        signal,
      );
      ensureNotAborted();
      if (!topStability.ok) {
        const err = createCoreError('SCRCPY_LAUNCH_FAILED', {
          details: `Top screen scrcpy exited prematurely (code ${String(topStability.exitCode)}): ${topStability.stderr ?? ''}`.trim(),
        });
        return await this.runCleanup({ reason: 'dock-rollback', postCleanupError: err });
      }

      // Step 8: Launch Bottom screen (Display <bottomDisplayId>) + 3000ms readiness window
      this.commit({
        type: 'DOCK_STEP_PROGRESS',
        step: 'launching-bottom-screen',
        progressPct: 88,
      });
      const bottomProc = scrcpySupervisor.spawnScreen('bottom', bottomArgs);
      runtime.bottomProc = bottomProc;
      if (bottomProc.pid > 0) {
        runtime.journal = await this.journalStore.writeAtomic({
          ...runtime.journal,
          scrcpyPids: { ...runtime.journal.scrcpyPids, bottom: bottomProc.pid },
        });
        ensureNotAborted();
      }

      const dualStability = await scrcpySupervisor.waitForStability(
        [topProc, bottomProc],
        this.timings.bottomReadyMs,
        signal,
      );
      ensureNotAborted();
      if (!dualStability.ok) {
        const err = createCoreError('SCRCPY_LAUNCH_FAILED', {
          details: `${dualStability.exitedRole === 'bottom' ? 'Bottom' : 'Top'} screen scrcpy exited during startup (code ${String(dualStability.exitCode)}): ${dualStability.stderr ?? ''}`.trim(),
        });
        return await this.runCleanup({ reason: 'dock-rollback', postCleanupError: err });
      }

      // The input refresh sends KEYCODE_WAKEUP, which conflicts with --turn-screen-off.
      if (!settings.stream.turnScreenOff) {
        this.commit({ type: 'DOCK_STEP_PROGRESS', step: 'refreshing-input', progressPct: 96 });
        await adb.refreshInput(serial, signal);
        ensureNotAborted();
      }

      if (!topProc.alive || !bottomProc.alive) {
        const err = createCoreError('SCRCPY_LAUNCH_FAILED', {
          details: 'A scrcpy stream exited immediately before session became active.',
        });
        return await this.runCleanup({ reason: 'dock-rollback', postCleanupError: err });
      }

      runtime.startedAtMs = this.clock.now();
      const activeContext: ActiveSessionContext = {
        sessionId,
        device,
        bottomDisplayId,
        startedAtMs: runtime.startedAtMs,
        topPid: topProc.pid,
        bottomPid: bottomProc.pid,
        topAlive: topProc.alive,
        bottomAlive: bottomProc.alive,
        virtualDesktopActive: Boolean(runtime.virtualDesktopName),
        ...launch,
        monitorAssignment,
        health: {
          top: { warnings: 0, errors: 0 },
          bottom: { warnings: 0, errors: 0 },
          reconnects: this.drops?.serial === serial ? this.drops.count : 0,
        },
      };

      this.commit({
        type: 'DOCK_READY',
        session: activeContext,
        journalDirty: runtime.journal.dirty,
      });

      this.logger.info(
        'engine',
        `Top & Bottom streams active (PID ${topProc.pid}, ${bottomProc.pid})`,
        {
          topPid: topProc.pid,
          bottomPid: bottomProc.pid,
          bottomDisplayId,
        },
      );

      this.syncSessionHealth();

      // Attach independent exit listeners for mid-session crash / window-close detection
      this.watchActiveStream(topProc, sessionId);
      this.watchActiveStream(bottomProc, sessionId);

      return this.snapshot;
    } catch (err) {
      if (err instanceof SleepAbortedError || signal.aborted) {
        if (ctx.isCleanupDeferred()) {
          return this.snapshot;
        }
        if (this.activeCleanupPromise) {
          return await this.activeCleanupPromise;
        }
        return await this.runCleanup({ reason: 'dock-rollback' });
      }
      if (err instanceof AdbDeviceDisconnectedError) {
        return this.runCleanup({
          reason: 'dock-rollback',
          postCleanupError: createCoreError('DEVICE_DISCONNECTED', { details: err.message }),
        });
      }
      if (err instanceof AdbServerError) {
        return this.runCleanup({
          reason: 'dock-rollback',
          postCleanupError: createCoreError('ADB_SERVER_FAILED', { details: err.message }),
        });
      }
      const message = err instanceof Error ? err.message : String(err);
      if (this.snapshot.state === 'Docking' && this.snapshot.step === 'discovering-display') {
        return this.runCleanup({
          reason: 'dock-rollback',
          postCleanupError: createCoreError('DISPLAY_OVERRIDE_FAILED', {
            details: message,
            message: 'ThorDDD couldn’t find the lower display. No display settings were changed.',
            hint: 'Check Display ID under Preferences → Displays, or switch it back to Auto.',
          }),
        });
      }
      this.logger.error('engine', `Unexpected error during docking: ${message}`);
      return await this.runCleanup({
        reason: 'dock-rollback',
        postCleanupError: createCoreError('SCRCPY_LAUNCH_FAILED', { details: message }),
      });
    }
  }

  private watchActiveStream(proc: SupervisedScrcpyProcess, sessionId: string): void {
    void proc.process.exited.then(({ exitCode }) => {
      if (this.snapshot.state !== 'ActiveSession') {
        return;
      }
      if (this.snapshot.session.sessionId !== sessionId) {
        return;
      }
      if (this.activeCleanupPromise) {
        return;
      }

      const isAbnormalCrash = exitCode !== 0;
      const roleLabel = proc.role === 'top' ? 'Top' : 'Bottom';
      this.logger.warn(
        'scrcpy',
        `${roleLabel} screen stream exited (code ${String(exitCode)}); triggering teardown.`,
        { role: proc.role, pid: proc.pid, exitCode: exitCode ?? -1 },
      );

      const crashError = isAbnormalCrash
        ? createCoreError('SCRCPY_CRASHED', {
            title: `${roleLabel} screen stream stopped unexpectedly`,
            details: proc.stderrBuffer.getText() || `${roleLabel} scrcpy exited with code ${String(exitCode)}`,
          })
        : undefined;

      void this.runCleanup({
        reason: 'stream-exited',
        postCleanupError: crashError,
        suppressAutoDock: !isAbnormalCrash,
      });
    });
  }

  private async abortAndAwaitDockUnwind(): Promise<void> {
    if (this.activeDockControl) {
      this.activeDockControl.deferCleanup = true;
      this.activeDockControl.abortController.abort();
    }
    const pendingDock = this.activeDockPromise;
    if (!pendingDock) {
      return;
    }
    const timerController = new AbortController();
    await Promise.race([
      pendingDock.catch(() => undefined),
      this.clock
        .sleep(this.timings.gracefulKillTimeoutMs, timerController.signal)
        .catch(() => undefined),
    ]);
    timerController.abort();
  }

  async retryCleanup(): Promise<EngineSnapshot> {
    if (
      this.isShutdown ||
      this.snapshot.state !== 'Connecting' ||
      !hasPendingStreams(this.pendingRecovery)
    ) {
      return this.snapshot;
    }
    return this.runCleanup({ reason: 'crash-recovery', suppressAutoDock: true });
  }

  async stopSession(reason: CleanupReason = 'user-stop'): Promise<EngineSnapshot> {
    if (this.activeCleanupPromise) {
      return this.activeCleanupPromise;
    }
    if (this.pendingStopPromise) {
      return this.pendingStopPromise;
    }

    if (this.snapshot.state !== 'ActiveSession' && this.snapshot.state !== 'Docking') {
      return this.snapshot;
    }

    const suppressAutoDock =
      reason === 'user-stop' || reason === 'hotkey-stop' || reason === 'app-quit';

    if (this.snapshot.state === 'Docking') {
      const stopTask = (async (): Promise<EngineSnapshot> => {
        await this.abortAndAwaitDockUnwind();
        if (this.activeCleanupPromise) {
          return this.activeCleanupPromise;
        }
        if (this.snapshot.state !== 'ActiveSession' && this.snapshot.state !== 'Docking') {
          return this.snapshot;
        }
        return this.runCleanup({
          reason,
          suppressAutoDock,
        });
      })();

      this.pendingStopPromise = stopTask;
      try {
        return await stopTask;
      } finally {
        if (this.pendingStopPromise === stopTask) {
          this.pendingStopPromise = null;
        }
      }
    }

    return this.runCleanup({
      reason,
      suppressAutoDock,
    });
  }

  async emergencyRestore(): Promise<EngineSnapshot> {
    this.lastRecoveryNotice = null;
    if (this.isShutdown || this.storageBlocked || this.snapshot.state === 'CheckingTools') {
      return this.snapshot;
    }

    if (!this.toolHealth) {
      const checked = await this.runPreflight('APP_START');
      if (checked.state === 'Error' && !checked.toolHealth?.ok) {
        return checked;
      }
    }

    this.emergencyRequested = true;
    if (this.activeCleanupPromise) return this.activeCleanupPromise;
    if (this.snapshot.state === 'Docking') return this.stopSession('emergency-restore');

    // Only a tool recheck may clear a bundled-tools error, so the restore returns to it.
    const toolsError =
      this.snapshot.state === 'Error' && !this.toolHealth?.ok ? this.snapshot.error : undefined;

    return this.runCleanup({
      reason: 'emergency-restore',
      suppressAutoDock: true,
      postCleanupError: toolsError,
    });
  }

  private runCleanup(options: InternalCleanupOptions): Promise<EngineSnapshot> {
    if (this.activeCleanupPromise) {
      return this.activeCleanupPromise;
    }

    this.recordSessionEnd(options);
    const targetSerial = this.pendingRecovery?.pendingAndroidRestore
      ? this.pendingRecovery.deviceSerial
      : this.runtimeSession?.device.serial ??
        ('device' in this.snapshot ? this.snapshot.device?.serial : undefined);
    const promise = Promise.resolve().then(() => this.executeCleanupPipeline(options, targetSerial));
    this.activeCleanupPromise = promise;

    // Transition synchronously into CleaningUp before any await (Invariant #5)
    if (this.snapshot.state !== 'CleaningUp') {
      this.commit({
        type: 'STOP_SESSION',
        reason: options.reason,
        devices: options.devices,
        deviceSerial: targetSerial,
        toolHealth: this.toolHealth ?? undefined,
      });
    }

    return promise.finally(() => {
      if (this.activeCleanupPromise === promise) {
        this.emergencyRequested = false;
        this.activeCleanupPromise = null;
      }
    });
  }

  private recordSessionEnd({ reason, postCleanupError }: InternalCleanupOptions): void {
    // Neither ends a running session: one unwinds a failed start, the other finishes an old restore.
    if (reason === 'dock-rollback' || reason === 'crash-recovery') return;
    const serial = this.runtimeSession?.device.serial;
    const unplanned =
      reason === 'usb-disconnected' || (reason === 'stream-exited' && postCleanupError);
    if (!serial || !unplanned) {
      this.drops = null;
      return;
    }
    this.drops = { serial, count: (this.drops?.serial === serial ? this.drops.count : 0) + 1 };
  }

  /** Until a run ends, its record says what is true if ThorDDD never gets to finish it. */
  private sessionRecord({ sessionId, startedAtMs, launch }: ActiveRuntimeSession): SessionRecord {
    return {
      sessionId,
      startedAt: new Date(startedAtMs).toISOString(),
      durationMs: null,
      preset: launch.preset,
      presetLabel: launch.presetLabel,
      outcome: 'Error',
    };
  }

  private async executeCleanupPipeline(
    options: InternalCleanupOptions,
    targetSerial?: string,
  ): Promise<EngineSnapshot> {
    const endedAtMs = this.clock.now();
    const runtime = this.runtimeSession;
    let journal = runtime?.journal ?? this.pendingRecovery;

    this.commit({ type: 'CLEANUP_STEP_PROGRESS', step: 'Closing scrcpy windows…' });
    const scrcpyPids = await this.closeStreams(journal, runtime);
    if (journal) journal = await this.journalStore.writeProgress({ ...journal, scrcpyPids });

    // Phase C.2: Restore Android Display & Power State
    this.commit({
      type: 'CLEANUP_STEP_PROGRESS',
      step: 'Restoring Ayn Thor display settings…',
    });

    let emergency = this.emergencyRequested;
    let effectiveSerial = targetSerial;
    if (emergency && !runtime && !journal?.pendingAndroidRestore && this.adb) {
      const live = await this.listDevices(this.adb).catch(() => []);
      const matches = live.filter(
        (d) => d.status === 'device' && (targetSerial ? d.serial === targetSerial : d.isLikelyThor),
      );
      effectiveSerial = matches.length === 1 ? matches[0]!.serial : undefined;
    }

    let androidRestoreSucceeded = false;
    let androidDeviceUnreachable = false;

    const restoreAndroid = async (adb: AdbClient, serial: string) => {
      if (emergency && !journal?.pendingAndroidRestore) {
        // A standalone reset can also lose USB. Record its target before the first mutation.
        try {
          if (!this.displayDiscovery) return;
          const bottomDisplayId =
            runtime?.journal?.bottomDisplayId ??
            (await this.displayDiscovery.discoverBottomDisplay(serial, this.settings)).id;
          journal = journal
            ? await this.journalStore.writeAtomic({
                ...journal,
                deviceSerial: serial,
                bottomDisplayId,
                dirty: true,
                pendingAndroidRestore: true,
                originalStayOnValue: 0,
              })
            : await this.journalStore.markDirty({
                sessionId: crypto.randomUUID(),
                deviceSerial: serial,
                bottomDisplayId,
                originalStayOnValue: 0,
                appliedOverrides: displayOverrides(this.settings.display),
                virtualDesktopEnabled: false,
              });
        } catch (err) {
          this.logger.error('journal', `Could not prepare emergency restore: ${String(err)}`);
          return;
        }
      }
      if (!journal) return;
      if (emergency && journal.originalStayOnValue !== 0) {
        journal = await this.journalStore.writeProgress({ ...journal, originalStayOnValue: 0 });
      }
      const { bottomDisplayId, originalStayOnValue: restoreStayOn } = journal;
      const restoreRes = await adb.restoreDeviceDefaults(serial, bottomDisplayId, restoreStayOn);
      androidRestoreSucceeded = restoreRes.allCriticalSucceeded;
      androidDeviceUnreachable = restoreRes.deviceUnreachable;

      if (androidRestoreSucceeded) {
        this.logger.info('adb', `Restored Android display ${bottomDisplayId} & stay_on=${restoreStayOn}`, {
          serial,
          bottomDisplayId,
        });
      } else {
        this.logger.warn(
          'adb',
          `Android restore incomplete for ${serial}: ${restoreRes.errors.join('; ')}`,
          { serial, deviceUnreachable: androidDeviceUnreachable },
        );
      }

      // Invariant #6: Only clear pendingAndroidRestore when ALL 3 restore commands exit 0!
      if (androidRestoreSucceeded) {
        journal = await this.journalStore.writeProgress({
          ...journal,
          pendingAndroidRestore: false,
        });
      }
    };

    if (effectiveSerial && this.adb && (journal?.pendingAndroidRestore || emergency)) {
      await restoreAndroid(this.adb, effectiveSerial);
    } else if (emergency) {
      this.logger.warn('adb', 'No authorized Ayn Thor found, so its display was not reset.');
    }

    if (journal?.pendingDesktopCleanup) {
      this.commit({
        type: 'CLEANUP_STEP_PROGRESS',
        step: 'Returning to your original Windows desktop…',
      });
      journal = { ...journal, pendingDesktopCleanup: !(await this.restoreDesktop(journal)) };
    }

    if (journal) journal = await this.journalStore.finishHostCleanup(journal);

    const listed = this.adb && !this.isShutdown
      ? await this.listDevices(this.adb).catch(() => null)
      : null;

    const recordOutcome = async () => {
      if (runtime) {
        const failed = options.postCleanupError || options.reason === 'usb-disconnected';
        await this.history.finish({
          ...this.sessionRecord(runtime),
          durationMs: Math.max(0, endedAtMs - runtime.startedAtMs),
          outcome: failed || journal?.dirty ? 'Error' : emergency ? 'Recovered' : 'Clean exit',
        });
      } else if (journal && !journal.dirty) {
        await this.history.markRecovered(journal.sessionId);
      }
    };
    await recordOutcome();

    // A restore requested during an ordinary reset must still override the saved power value.
    if (!emergency && this.emergencyRequested && effectiveSerial && this.adb) {
      emergency = true;
      await restoreAndroid(this.adb, effectiveSerial);
      if (journal) journal = await this.journalStore.finishHostCleanup(journal);
      // Only revise the first outcome if the user hasn't cleared it during the restore.
      if (!runtime || this.history.sessions.some((row) => row.sessionId === runtime.sessionId))
        await recordOutcome();
    }
    if ((options.suppressAutoDock || emergency) && effectiveSerial) {
      this.autoDockHolds.add(effectiveSerial);
    }

    // Finalize runtime session & pendingRecovery state
    this.runtimeSession = null;

    this.pendingRecovery = journal?.dirty ? journal : null;
    if (journal?.pendingAndroidRestore) {
      this.lastRecoveryNotice = {
        kind: 'pending-usb-restore',
        message:
          'USB disconnected during session. Reconnect your Ayn Thor to reset its lower display.',
        timestamp: this.clock.isoNow(),
      };
    } else if (!journal?.dirty) {
      if (!emergency && options.reason === 'crash-recovery' && androidRestoreSucceeded) {
        this.lastRecoveryNotice = {
          kind: 'restored-after-crash',
          message:
            "Restored your Ayn Thor's display defaults after the previous session ended unexpectedly.",
          timestamp: this.clock.isoNow(),
        };
      } else if (emergency && androidRestoreSucceeded) {
        this.lastRecoveryNotice = {
          kind: 'emergency-restored',
          message: 'Ayn Thor display defaults restored.',
          timestamp: this.clock.isoNow(),
        };
      }
    }

    if (listed) this.reconcileDevices(listed);
    const liveDevices = listed ?? [];
    const preferred = selectPreferredDevice(liveDevices, this.selectedSerial);

    // If a stream exited ONLY because USB was unplugged (ADB unreachable & device gone),
    // return to WaitingForDevice with pendingRecovery so reconnect auto-restores smoothly.
    const isUsbPullDuringStream =
      options.reason === 'stream-exited' &&
      androidDeviceUnreachable &&
      !liveDevices.some((d) => d.serial === effectiveSerial && d.status === 'device');

    if (options.postCleanupError && !isUsbPullDuringStream) {
      const error = options.postCleanupError;
      return this.commit({
        type: 'CLEANUP_COMPLETE',
        target: {
          state: 'Error',
          error:
            journal?.dirty && error.code.startsWith('SCRCPY_')
              ? {
                  ...error,
                  message: 'Cleanup is still pending. Keep your Ayn Thor connected and try again.',
                }
              : error,
          device: runtime?.device ?? (this.toolHealth?.ok ? preferred : undefined),
        },
      });
    }

    if (preferred?.status === 'device') {
      return this.commit({
        type: 'CLEANUP_COMPLETE',
        target: {
          state: 'Connecting',
          device: preferred,
          devices: liveDevices,
          ...(this.pendingRecovery ? { pendingRecovery: this.pendingRecovery } : {}),
        },
      });
    }

    if (preferred && (preferred.status === 'unauthorized' || preferred.status === 'authorizing')) {
      return this.commit({
        type: 'CLEANUP_COMPLETE',
        target: {
          state: 'Unauthorized',
          device: preferred,
          devices: liveDevices,
        },
      });
    }

    return this.commit({
      type: 'CLEANUP_COMPLETE',
      target: {
        state: 'WaitingForDevice',
        devices: liveDevices,
        ...(this.pendingRecovery ? { pendingRecovery: this.pendingRecovery } : {}),
      },
    });
  }

  async dismissError(): Promise<EngineSnapshot> {
    if (this.snapshot.state !== 'Error') {
      return this.snapshot;
    }
    if (this.storageBlocked || !this.toolHealth?.ok) {
      return this.snapshot;
    }

    const dismissed = this.snapshot;
    const listed = this.adb ? await this.listDevices(this.adb).catch(() => null) : null;

    if (this.isShutdown || this.snapshot !== dismissed) return this.snapshot;
    if (listed) this.reconcileDevices(listed);
    const devices = listed ?? [];
    const preferred = selectPreferredDevice(devices, this.selectedSerial);
    if (preferred?.status === 'device') {
      return this.commit({
        type: 'DISMISS_ERROR',
        target: {
          state: 'Connecting',
          device: preferred,
          devices,
          ...(this.pendingRecovery ? { pendingRecovery: this.pendingRecovery } : {}),
        },
      });
    }

    return this.commit({
      type: 'DISMISS_ERROR',
      target: {
        state: 'WaitingForDevice',
        devices,
        ...(this.pendingRecovery ? { pendingRecovery: this.pendingRecovery } : {}),
      },
    });
  }

  async updateSettings(patch: DeepPartial<ThorSettings>): Promise<ThorSettings> {
    return this.changeSettings((current) => this.settingsStore.update(current, patch));
  }

  async applyPreset(presetId: PresetId): Promise<ThorSettings> {
    return this.changeSettings((current) => this.settingsStore.applyPreset(current, presetId));
  }

  async saveProfile(name: string): Promise<ThorSettings> {
    return this.changeSettings((current) =>
      this.settingsStore.save(saveProfile(current, name, `profile:${crypto.randomUUID()}`)),
    );
  }

  async duplicatePreset(id: PresetId): Promise<ThorSettings> {
    return this.changeSettings((current) => {
      if (locksSettings(this.snapshot.state)) throw Error('Settings are locked during a session');
      const next = duplicatePreset(current, id, `profile:${crypto.randomUUID()}`);
      return this.settingsStore.save(next).catch(() => {
        throw Error('STORAGE_FAILED');
      });
    });
  }

  async renameProfile(id: ProfileId, name: string): Promise<ThorSettings> {
    return this.changeSettings((current) =>
      this.settingsStore.save(renameProfile(current, id, name)),
    );
  }

  async deleteProfile(id: ProfileId): Promise<ThorSettings> {
    return this.changeSettings((current) => this.settingsStore.save(deleteProfile(current, id)));
  }

  async updateDevice(serial: string, patch: Partial<DevicePreference>): Promise<ThorSettings> {
    if (!this.seenSerials.has(serial) && !Object.hasOwn(this.settings.devices, serial)) {
      throw Error('Unknown device');
    }
    const selecting = patch.preset !== undefined && this.isReady(serial);
    const deferred = !selecting && patch.preset !== undefined && serial === this.presetSerial;
    await this.changeSettings((current) => {
      if (patch.preset && !isKnownPreset(patch.preset, current.profiles)) throw Error('Unknown preset');
      const next = updateDevice(current, serial, patch);
      return selecting ? this.saveReadyPreset(next, serial) : this.settingsStore.save(next);
    });
    if (deferred && serial === this.presetSerial) {
      this.presetSerial = null;
      this.followReadyDevice();
      await this.settingsWrites;
    }
    return this.settings;
  }

  /** Restores a backup or the defaults. Start waits for it, so it never lands during a session. */
  async replaceSettings(next: BackupSettings, expected?: ThorSettings): Promise<ThorSettings> {
    return this.changeSettings(async (current) => {
      if (locksSettings(this.snapshot.state)) throw Error('Settings are locked during a session');
      if (expected && current !== expected) throw Error('Settings changed since import');
      try {
        return await this.settingsStore.save({ ...current, ...backupSettings(next) });
      } catch {
        throw Error('STORAGE_FAILED');
      }
    });
  }

  async clearSessionHistory(): Promise<void> {
    try {
      await this.history.clear();
    } catch {
      throw Error('STORAGE_FAILED');
    }
  }

  private publishSettings(next: ThorSettings): void {
    if (next === this.settings) return;
    this.settings = next;
    for (const listener of this.settingsListeners) listener(next);
  }

  /** Every settings write runs here in turn, so the window and the tray never lose each other's edit. */
  private changeSettings(
    write: (current: ThorSettings) => Promise<ThorSettings>,
  ): Promise<ThorSettings> {
    if (this.isShutdown || this.storageBlocked || this.snapshot.state === 'CheckingTools') {
      return Promise.reject(Error('Settings unavailable'));
    }
    const run = (this.settingsWrites ?? Promise.resolve()).then(async () => {
      const next = await write(this.settings);
      this.publishSettings(next);
      return next;
    });
    // Start waits for the tail, including edits queued by a settings listener. A failed
    // write still rejects its caller, but leaves the prior settings available to Start.
    const settled = () => {
      if (this.settingsWrites === tail) this.settingsWrites = null;
    };
    const tail = run.then(settled, settled);
    this.settingsWrites = tail;
    return run;
  }

  async shutdown(): Promise<void> {
    this.isShutdown = true;
    this.stopPolling();
    await Promise.all([this.stopSession('app-quit'), this.settingsWrites, this.history.flush()]);
  }

  async formatDiagnostics(host: DiagnosticsHost): Promise<string> {
    return formatDiagnostics({
      generatedAt: this.clock.isoNow(),
      host,
      snapshot: this.snapshot,
      toolHealth: this.toolHealth,
      settings: this.settings,
      sessions: this.history.sessions,
      logs: this.logger.getEntries(),
      monitors: await this.getMonitors().catch(() => []),
      journal: await this.journalStore.load(),
      serials: [...this.seenSerials],
    });
  }
}
