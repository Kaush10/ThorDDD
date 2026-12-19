import crypto from 'node:crypto';
import { AdbClient, AdbServerError, selectPreferredDevice } from './adb-client';
import type { CommandRunner } from './command-runner';
import { NodeCommandRunner } from './command-runner';
import { DisplayDiscoveryService } from './display-discovery';
import { importLegacySettingsOnce } from './legacy-importer';
import { LogBuffer } from './log-buffer';
import { resolveMonitorLayout } from './monitor-layout';
import type { Clock, FileSystemPort, WindowsDisplayProvider } from './ports';
import { NodeFileSystemPort, SleepAbortedError, SystemClock } from './ports';
import { buildDualScrcpyArgs } from './scrcpy-args';
import { ScrcpySupervisor, type SupervisedScrcpyProcess } from './scrcpy-supervisor';
import { SessionJournalStore } from './session-journal';
import { createDefaultSettings, SettingsStore } from './settings-store';
import {
  createCoreError,
  InvalidTransitionError,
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
  EngineSnapshot,
  LogEntry,
  LogLevel,
  QualityPresetId,
  RecoveryNotice,
  SessionJournal,
  ThorSettings,
  ToolHealthReport,
  WindowsMonitorInfo,
} from './types';
import { DEFAULT_VIRTUAL_DESKTOP_NAME, VirtualDesktopManager } from './virtual-desktop';

export type SnapshotListener = (snapshot: EngineSnapshot) => void;

export interface EngineTimingConfig {
  wakeSettleMs?: number;
  displayRetryDelayMs?: number;
  displayMaxAttempts?: number;
  vdSettleMs?: number;
  topStaggerMs?: number;
  bottomReadyMs?: number;
  gracefulKillTimeoutMs?: number;
}

export interface ThorEngineOptions {
  dataDir: string;
  displayProvider: WindowsDisplayProvider;
  runner?: CommandRunner;
  fs?: FileSystemPort;
  clock?: Clock;
  logger?: LogBuffer;
  toolResolveOptions?: ToolVerifyOptions;
  legacyConfigSearchPaths?: string[];
  pollIntervalMs?: number;
  unauthorizedPollIntervalMs?: number;
  autoStartPolling?: boolean;
  timings?: EngineTimingConfig;
  sessionIdFactory?: () => string;
}

interface InternalCleanupOptions {
  reason: CleanupReason;
  postCleanupError?: CoreError;
  suppressAutoDock?: boolean;
  forceUnconditionalReset?: boolean;
  targetSerial?: string;
}

interface ActiveRuntimeSession {
  sessionId: string;
  device: DeviceInfo;
  bottomDisplayId: number;
  originalStayOnValue: number;
  topProc: SupervisedScrcpyProcess | null;
  bottomProc: SupervisedScrcpyProcess | null;
  virtualDesktopName?: string;
  virtualDesktopOriginalIndex?: number;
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
  private readonly toolResolveOptions: ToolVerifyOptions;
  private readonly legacyConfigSearchPaths: string[];
  private readonly pollIntervalMs: number;
  private readonly unauthorizedPollIntervalMs: number;
  private readonly autoStartPolling: boolean;
  private readonly timings: Required<EngineTimingConfig>;
  private readonly sessionIdFactory: () => string;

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
  private suppressAutoDockForSerial: string | null = null;
  private lastDevices: DeviceInfo[] = [];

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

  private readonly stateListeners = new Set<SnapshotListener>();

  constructor(options: ThorEngineOptions) {
    this.clock = options.clock ?? new SystemClock();
    this.fs = options.fs ?? new NodeFileSystemPort();
    this.runner = options.runner ?? new NodeCommandRunner(this.clock);
    this.displayProvider = options.displayProvider;
    this.logger = options.logger ?? new LogBuffer({ clock: this.clock });
    this.toolResolver = new ToolResolver(this.fs);
    this.settingsStore = new SettingsStore({
      dataDir: options.dataDir,
      fs: this.fs,
      clock: this.clock,
      logger: this.logger,
    });
    this.journalStore = new SessionJournalStore({
      dataDir: options.dataDir,
      fs: this.fs,
      clock: this.clock,
      logger: this.logger,
    });
    this.toolResolveOptions = options.toolResolveOptions ?? {};
    this.legacyConfigSearchPaths = options.legacyConfigSearchPaths ?? [];
    this.pollIntervalMs = options.pollIntervalMs ?? 1_500;
    this.unauthorizedPollIntervalMs = options.unauthorizedPollIntervalMs ?? 1_000;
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
    this.sessionIdFactory = options.sessionIdFactory ?? (() => crypto.randomUUID());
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

  getLastRecoveryNotice(): RecoveryNotice | null {
    return this.lastRecoveryNotice;
  }

  getPendingJournal(): SessionJournal | null {
    return this.pendingRecovery;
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

  onLogsAppend(listener: (entries: LogEntry[]) => void): () => void {
    return this.logger.onAppend(listener);
  }

  private commit(event: StateMachineEvent): EngineSnapshot {
    const next = transitionSnapshot(this.snapshot, event);
    this.snapshot = next;
    for (const listener of this.stateListeners) {
      listener(next);
    }
    this.syncPollingCadence();
    return next;
  }

  private wireToolServices(report: ToolHealthReport): void {
    this.toolHealth = report;
    this.adb = new AdbClient({
      runner: this.runner,
      tools: report.paths,
      clock: this.clock,
      logger: this.logger,
    });
    this.displayDiscovery = new DisplayDiscoveryService({
      adb: this.adb,
      runner: this.runner,
      tools: report.paths,
      logger: this.logger,
    });
    this.scrcpySupervisor = new ScrcpySupervisor({
      runner: this.runner,
      tools: report.paths,
      clock: this.clock,
      logger: this.logger,
    });
    this.vdManager = new VirtualDesktopManager({
      runner: this.runner,
      tools: report.paths,
      clock: this.clock,
      logger: this.logger,
    });
  }

  private stopPolling(): void {
    if (this.stopPollingTimer) {
      this.stopPollingTimer();
      this.stopPollingTimer = null;
      this.currentPollIntervalMs = null;
    }
  }

  private syncPollingCadence(): void {
    if (!this.autoStartPolling || this.isShutdown) {
      this.stopPolling();
      return;
    }

    const state = this.snapshot.state;
    const shouldPoll =
      state === 'WaitingForDevice' ||
      state === 'Unauthorized' ||
      state === 'Connecting' ||
      state === 'ActiveSession';

    if (!shouldPoll) {
      this.stopPolling();
      return;
    }

    const desiredMs =
      state === 'Unauthorized' ? this.unauthorizedPollIntervalMs : this.pollIntervalMs;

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
    if (this.snapshot.state !== 'Idle' && this.snapshot.state !== 'Error') {
      throw new InvalidTransitionError(this.snapshot.state, 'CheckingTools', 'RECHECK_TOOLS');
    }
    this.isShutdown = false;
    return this.runPreflight('RECHECK_TOOLS');
  }

  private async runPreflight(trigger: 'APP_START' | 'RECHECK_TOOLS'): Promise<EngineSnapshot> {
    this.stopPolling();
    this.commit({ type: trigger });

    // 1. Load settings + run one-time legacy config/settings.txt import
    const loaded = await this.settingsStore.loadWithStatus();
    this.settings = loaded.settings;

    if (!this.settings.migration.legacyConfigImported && this.legacyConfigSearchPaths.length > 0) {
      const migrated = await importLegacySettingsOnce({
        settings: this.settings,
        searchPaths: this.legacyConfigSearchPaths,
        fs: this.fs,
        clock: this.clock,
        logger: this.logger,
      });
      if (migrated.imported) {
        this.settings = await this.settingsStore.save(migrated.settings);
      }
    }

    // 2. Verify bundled tools
    const report = await this.toolResolver.verify(this.toolResolveOptions);
    this.wireToolServices(report);

    for (const warning of report.warnings) {
      this.logger.warn('engine', warning);
    }

    if (!report.ok) {
      const err = classifyToolHealthError(report) ?? createCoreError('TOOLS_MISSING');
      this.logger.error('engine', err.details ?? err.message);
      return this.commit({ type: 'TOOLS_FAILED', error: err, toolHealth: report });
    }

    this.logger.info('engine', `Bundled tools verified (${report.files.length} files checked)`, {
      virtualDesktopAvailable: report.virtualDesktopAvailable,
    });

    // 3. Inspect crash-recovery journal & clean local stale host artifacts immediately
    const journalRes = await this.journalStore.loadWithStatus();
    if (journalRes.journal?.dirty) {
      await this.cleanStaleLocalArtifactsFromJournal(journalRes.journal, report);
    } else {
      this.pendingRecovery = null;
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
    report: ToolHealthReport,
  ): Promise<void> {
    this.logger.warn(
      'journal',
      `Detected dirty session journal from previous run (${dirtyJournal.sessionId}); cleaning local host state.`,
    );

    const stalePids = [dirtyJournal.scrcpyPids.top, dirtyJournal.scrcpyPids.bottom].filter(
      (pid): pid is number => typeof pid === 'number' && Number.isInteger(pid) && pid > 0,
    );

    for (const pid of stalePids) {
      await this.scrcpySupervisor?.forceKillVerifiedScrcpyPid(pid);
    }

    if (
      dirtyJournal.pendingDesktopCleanup &&
      dirtyJournal.virtualDesktop.createdName &&
      report.virtualDesktopAvailable
    ) {
      await this.vdManager?.restoreAndRemove({
        originalIndex: dirtyJournal.virtualDesktop.originalIndex ?? 0,
        desktopName: dirtyJournal.virtualDesktop.createdName,
      });
    }

    const updated = await this.journalStore.update(dirtyJournal, (draft) => ({
      ...draft,
      scrcpyPids: {},
      pendingDesktopCleanup: false,
      virtualDesktop: {
        enabled: draft.virtualDesktop.enabled,
      },
      dirty: draft.pendingAndroidRestore,
    }));

    if (updated.pendingAndroidRestore) {
      this.pendingRecovery = updated;
      this.lastRecoveryNotice = {
        kind: 'pending-usb-restore',
        message:
          'Your last session ended unexpectedly. Connect your Ayn Thor to finish restoring its display defaults.',
        timestamp: this.clock.isoNow(),
      };
    } else {
      this.pendingRecovery = null;
    }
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
    if (this.isShutdown || !this.adb || !this.toolHealth) {
      return this.snapshot;
    }

    if (!this.isPollableState(this.snapshot.state)) {
      return this.snapshot;
    }

    let devices: DeviceInfo[];
    try {
      devices = await this.adb.listDevices();
    } catch (err) {
      if (this.isShutdown) {
        return this.snapshot;
      }
      if (err instanceof AdbServerError) {
        this.logger.error('adb', err.message, { details: err.details });
        const liveState = this.snapshot.state;
        if (
          liveState === 'WaitingForDevice' ||
          liveState === 'Unauthorized' ||
          liveState === 'Connecting'
        ) {
          return this.commit({
            type: 'POLL_FATAL',
            error: createCoreError('ADB_SERVER_FAILED', { details: err.details || err.message }),
          });
        }
      }
      return this.snapshot;
    }

    if (this.isShutdown || !this.isPollableState(this.snapshot.state)) {
      return this.snapshot;
    }

    this.lastDevices = devices;

    // Clear auto-dock suppression latch once the previously stopped serial physically unplugs
    if (
      this.suppressAutoDockForSerial &&
      !devices.some((d) => d.serial === this.suppressAutoDockForSerial)
    ) {
      this.suppressAutoDockForSerial = null;
    }

    // ActiveSession USB presence check
    if (this.snapshot.state === 'ActiveSession') {
      const activeSerial = this.snapshot.session.device.serial;
      const stillPresent = devices.find((d) => d.serial === activeSerial && d.status === 'device');
      if (!stillPresent) {
        this.logger.warn('adb', `Active device ${activeSerial} disconnected over USB`);
        return this.stopSession('usb-disconnected');
      }
      return this.snapshot;
    }

    const preferred = selectPreferredDevice(devices, this.selectedSerial);

    if (!preferred) {
      this.selectedSerial = null;
      if (this.snapshot.state === 'Unauthorized' || this.snapshot.state === 'Connecting') {
        return this.commit({
          type: 'DEVICE_LOST',
          devices,
          ...(this.pendingRecovery ? { pendingRecovery: this.pendingRecovery } : {}),
        });
      }
      if (this.snapshot.state === 'WaitingForDevice') {
        return this.commit({
          type: 'DEVICES_UPDATED',
          devices,
          ...(this.pendingRecovery ? { pendingRecovery: this.pendingRecovery } : {}),
        });
      }
      return this.snapshot;
    }

    // Keep selected serial aligned with preferred device if none explicitly pinned or pinned disappeared
    if (!this.selectedSerial || !devices.some((d) => d.serial === this.selectedSerial)) {
      this.selectedSerial = preferred.serial;
    }

    if (preferred.status === 'unauthorized' || preferred.status === 'authorizing') {
      if (this.snapshot.state === 'Unauthorized') {
        return this.commit({ type: 'DEVICES_UPDATED', device: preferred, devices });
      }
      if (this.snapshot.state === 'WaitingForDevice' || this.snapshot.state === 'Connecting') {
        return this.commit({ type: 'DEVICE_UNAUTHORIZED', device: preferred, devices });
      }
      return this.snapshot;
    }

    if (preferred.status === 'device') {
      if (this.snapshot.state === 'WaitingForDevice' || this.snapshot.state === 'Unauthorized') {
        this.commit({
          type: 'DEVICE_AUTHORIZED',
          device: preferred,
          devices,
          ...(this.pendingRecovery ? { pendingRecovery: this.pendingRecovery } : {}),
        });
      } else if (this.snapshot.state === 'Connecting') {
        this.commit({
          type: 'DEVICES_UPDATED',
          device: preferred,
          devices,
          ...(this.pendingRecovery ? { pendingRecovery: this.pendingRecovery } : {}),
        });
      }

      if (this.isShutdown) {
        return this.snapshot;
      }

      // Check deferred Android restore before allowing normal docking
      if (
        this.snapshot.state === 'Connecting' &&
        this.pendingRecovery?.pendingAndroidRestore &&
        (this.pendingRecovery.deviceSerial === '' ||
          this.pendingRecovery.deviceSerial === preferred.serial)
      ) {
        return this.runCrashRecoveryForDevice(preferred);
      }

      // Check opt-in auto-dock with anti-bounce latch (Invariant #7)
      if (
        this.snapshot.state === 'Connecting' &&
        this.settings.general.autoDockOnConnect &&
        !this.pendingRecovery?.pendingAndroidRestore &&
        this.suppressAutoDockForSerial !== preferred.serial
      ) {
        return this.startDock();
      }

      return this.snapshot;
    }

    // Device is offline / recovery / unknown -> treat as not ready (WaitingForDevice)
    if (this.snapshot.state === 'Connecting' || this.snapshot.state === 'Unauthorized') {
      return this.commit({
        type: 'DEVICE_LOST',
        devices,
        ...(this.pendingRecovery ? { pendingRecovery: this.pendingRecovery } : {}),
      });
    }
    if (this.snapshot.state === 'WaitingForDevice') {
      return this.commit({
        type: 'DEVICES_UPDATED',
        devices,
        ...(this.pendingRecovery ? { pendingRecovery: this.pendingRecovery } : {}),
      });
    }
    return this.snapshot;
  }

  async selectDevice(serial: string): Promise<EngineSnapshot> {
    const trimmed = serial.trim();
    if (!trimmed) {
      return this.snapshot;
    }
    this.selectedSerial = trimmed;
    const match = this.lastDevices.find((d) => d.serial === trimmed);
    if (!match) {
      return this.pollDevicesOnce();
    }
    if (
      this.snapshot.state === 'Connecting' ||
      this.snapshot.state === 'Unauthorized' ||
      this.snapshot.state === 'WaitingForDevice'
    ) {
      if (match.status === 'device') {
        if (this.snapshot.state === 'Connecting') {
          return this.commit({
            type: 'DEVICES_UPDATED',
            device: match,
            devices: this.lastDevices,
            ...(this.pendingRecovery ? { pendingRecovery: this.pendingRecovery } : {}),
          });
        }
        return this.commit({
          type: 'DEVICE_AUTHORIZED',
          device: match,
          devices: this.lastDevices,
          ...(this.pendingRecovery ? { pendingRecovery: this.pendingRecovery } : {}),
        });
      }
      if (match.status === 'unauthorized' || match.status === 'authorizing') {
        if (this.snapshot.state === 'Unauthorized') {
          return this.commit({
            type: 'DEVICES_UPDATED',
            device: match,
            devices: this.lastDevices,
          });
        }
        return this.commit({
          type: 'DEVICE_UNAUTHORIZED',
          device: match,
          devices: this.lastDevices,
        });
      }
    }
    return this.snapshot;
  }

  private async runCrashRecoveryForDevice(device: DeviceInfo): Promise<EngineSnapshot> {
    return this.runCleanup({
      reason: 'crash-recovery',
      targetSerial: device.serial,
      suppressAutoDock: false,
    });
  }

  async startDock(): Promise<EngineSnapshot> {
    if (this.activeDockPromise) {
      throw new InvalidTransitionError(this.snapshot.state, 'Docking', 'START_DOCK');
    }
    if (this.snapshot.state !== 'Connecting') {
      throw new InvalidTransitionError(this.snapshot.state, 'Docking', 'START_DOCK');
    }
    if (this.activeCleanupPromise) {
      throw new InvalidTransitionError(this.snapshot.state, 'Docking', 'START_DOCK');
    }

    const device = this.snapshot.device;
    const toolHealth = this.snapshot.toolHealth;
    const adb = this.adb;
    const displayDiscovery = this.displayDiscovery;
    const scrcpySupervisor = this.scrcpySupervisor;
    const vdManager = this.vdManager;

    if (!adb || !displayDiscovery || !scrcpySupervisor || !vdManager) {
      throw new Error('Engine services not initialized');
    }

    // Synchronous state transition before any await prevents double-dock races
    this.commit({ type: 'START_DOCK', step: 'writing-journal', progressPct: 5 });

    const abortController = new AbortController();
    const dockControl = { abortController, deferCleanup: false };
    this.activeDockControl = dockControl;

    const run = this.executeDockPipeline({
      device,
      toolHealth,
      adb,
      displayDiscovery,
      scrcpySupervisor,
      vdManager,
      signal: abortController.signal,
      isCleanupDeferred: () => dockControl.deferCleanup,
    });

    this.activeDockPromise = run;
    try {
      return await run;
    } finally {
      if (this.activeDockPromise === run) {
        this.activeDockPromise = null;
      }
      if (this.activeDockControl === dockControl) {
        this.activeDockControl = null;
      }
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
    const serial = device.serial;
    const sessionId = this.sessionIdFactory();
    let bottomDisplayId =
      this.settings.display.bottomDisplayIdMode === 'manual'
        ? this.settings.display.bottomDisplayIdOverride
        : 4;

    const runtime: ActiveRuntimeSession = {
      sessionId,
      device,
      bottomDisplayId,
      originalStayOnValue: 0,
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
      // Step 1: Query original stay_on (read-only) and flush dirty journal BEFORE any mutation (Invariant #4)
      this.commit({ type: 'DOCK_STEP_PROGRESS', step: 'writing-journal', progressPct: 10 });
      const originalStayOnValue = await adb.getStayOnWhilePluggedIn(serial, signal);
      runtime.originalStayOnValue = originalStayOnValue;
      ensureNotAborted();

      runtime.journal = await this.journalStore.markDirty({
        sessionId,
        deviceSerial: serial,
        bottomDisplayId,
        originalStayOnValue,
        appliedOverrides: {
          width: this.settings.display.bottomWidth,
          height: this.settings.display.bottomHeight,
          density: this.settings.display.bottomDensity,
        },
        virtualDesktopEnabled:
          this.settings.stream.useVirtualDesktop && toolHealth.virtualDesktopAvailable,
      });
      ensureNotAborted();

      // Step 2: Pre-flight reset
      this.commit({ type: 'DOCK_STEP_PROGRESS', step: 'resetting-preflight', progressPct: 20 });
      await adb.preflightReset(serial, bottomDisplayId, signal);
      ensureNotAborted();

      // Step 3: Wake clamshell & dismiss keyguard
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

      // Step 4: Discover secondary Android Display ID
      this.commit({ type: 'DOCK_STEP_PROGRESS', step: 'discovering-display', progressPct: 45 });
      const discovered = await displayDiscovery.discoverBottomDisplay(serial, this.settings, signal);
      ensureNotAborted();
      if (discovered.id !== bottomDisplayId) {
        bottomDisplayId = discovered.id;
        runtime.bottomDisplayId = bottomDisplayId;
        if (runtime.journal) {
          runtime.journal = await this.journalStore.update(runtime.journal, (draft) => ({
            ...draft,
            bottomDisplayId,
          }));
          ensureNotAborted();
        }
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
        {
          width: this.settings.display.bottomWidth,
          height: this.settings.display.bottomHeight,
          density: this.settings.display.bottomDensity,
        },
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
      let virtualDesktopActive = false;
      if (this.settings.stream.useVirtualDesktop && toolHealth.virtualDesktopAvailable) {
        const vdRes = await vdManager.createAndSwitch({
          desktopName: DEFAULT_VIRTUAL_DESKTOP_NAME,
          settleMs: 0,
          signal,
        });
        if (vdRes.created && vdRes.createdName) {
          virtualDesktopActive = true;
          runtime.virtualDesktopName = vdRes.createdName;
          runtime.virtualDesktopOriginalIndex = vdRes.originalIndex ?? 0;
        }
        ensureNotAborted();
        if (vdRes.created && vdRes.createdName) {
          if (runtime.journal) {
            runtime.journal = await this.journalStore.update(runtime.journal, (draft) => ({
              ...draft,
              pendingDesktopCleanup: true,
              virtualDesktop: {
                enabled: true,
                createdName: vdRes.createdName,
                originalIndex: vdRes.originalIndex ?? 0,
              },
            }));
            ensureNotAborted();
          }
          if (this.timings.vdSettleMs > 0) {
            await this.clock.sleep(this.timings.vdSettleMs, signal);
            ensureNotAborted();
          }
        }
      }

      // Resolve Windows monitor layout
      const monitors = await this.displayProvider.getMonitors();
      ensureNotAborted();
      const monitorAssignment = resolveMonitorLayout(monitors, this.settings);
      if (monitorAssignment.warning) {
        this.logger.warn('monitor', monitorAssignment.warning);
      }

      const { topArgs, bottomArgs } = buildDualScrcpyArgs({
        serial,
        bottomDisplayId,
        topWindowOrigin: monitorAssignment.topWindowOrigin,
        bottomWindowOrigin: monitorAssignment.bottomWindowOrigin,
        fullscreen: monitorAssignment.fullscreen,
        settings: this.settings,
      });

      // Step 7: Launch Top screen (Display 0) + 1000ms stagger
      this.commit({ type: 'DOCK_STEP_PROGRESS', step: 'launching-top-screen', progressPct: 75 });
      const topProc = scrcpySupervisor.spawnScreen('top', topArgs);
      runtime.topProc = topProc;
      if (runtime.journal && topProc.pid > 0) {
        runtime.journal = await this.journalStore.update(runtime.journal, (draft) => ({
          ...draft,
          scrcpyPids: { ...draft.scrcpyPids, top: topProc.pid },
        }));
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
      if (runtime.journal && bottomProc.pid > 0) {
        runtime.journal = await this.journalStore.update(runtime.journal, (draft) => ({
          ...draft,
          scrcpyPids: { ...draft.scrcpyPids, bottom: bottomProc.pid },
        }));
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

      // Step 9: Refresh controller input routing
      this.commit({ type: 'DOCK_STEP_PROGRESS', step: 'refreshing-input', progressPct: 96 });
      await adb.refreshInput(serial, signal);
      ensureNotAborted();

      if (!topProc.alive || !bottomProc.alive) {
        const err = createCoreError('SCRCPY_LAUNCH_FAILED', {
          details: 'A scrcpy stream exited immediately before session became active.',
        });
        return await this.runCleanup({ reason: 'dock-rollback', postCleanupError: err });
      }

      const activeContext: ActiveSessionContext = {
        sessionId,
        device,
        bottomDisplayId,
        startedAtMs: this.clock.now(),
        topPid: topProc.pid,
        bottomPid: bottomProc.pid,
        topAlive: topProc.alive,
        bottomAlive: bottomProc.alive,
        virtualDesktopActive,
        monitorAssignment,
        effectiveBitrates: {
          topMbps: this.settings.stream.topBitrateMbps,
          bottomMbps: this.settings.stream.bottomBitrateMbps,
        },
      };

      this.commit({
        type: 'DOCK_READY',
        session: activeContext,
        journalDirty: Boolean(runtime.journal?.dirty),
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
      const message = err instanceof Error ? err.message : String(err);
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
    if (this.activeCleanupPromise) {
      return this.activeCleanupPromise;
    }

    if (!this.toolHealth) {
      const checked = await this.runPreflight('APP_START');
      if (checked.state === 'Error' && !checked.toolHealth?.ok) {
        return checked;
      }
    }

    if (this.snapshot.state === 'Docking') {
      await this.abortAndAwaitDockUnwind();
      if (this.activeCleanupPromise) {
        return this.activeCleanupPromise;
      }
    }

    return this.runCleanup({
      reason: 'emergency-restore',
      forceUnconditionalReset: true,
      suppressAutoDock: true,
    });
  }

  private runCleanup(options: InternalCleanupOptions): Promise<EngineSnapshot> {
    if (this.activeCleanupPromise) {
      return this.activeCleanupPromise;
    }

    // Transition synchronously into CleaningUp before any await (Invariant #5)
    const event = this.buildCleanupEntryEvent(options);
    if (this.snapshot.state !== 'CleaningUp') {
      this.commit(event);
    }

    const promise = this.executeCleanupPipeline(options);
    this.activeCleanupPromise = promise;
    return promise.finally(() => {
      if (this.activeCleanupPromise === promise) {
        this.activeCleanupPromise = null;
      }
    });
  }

  private buildCleanupEntryEvent(options: InternalCleanupOptions): StateMachineEvent {
    switch (options.reason) {
      case 'hotkey-stop':
        return { type: 'HOTKEY_STOP', step: 'Stopping active dual-screen session…' };
      case 'stream-exited':
        return { type: 'STREAM_EXITED', step: 'Closing remaining screen and restoring defaults…' };
      case 'usb-disconnected':
        return { type: 'USB_LOST', step: 'USB disconnected; cleaning up local session…' };
      case 'app-quit':
        return { type: 'APP_QUIT', step: 'Cleaning up before exit…' };
      case 'dock-rollback':
        return { type: 'DOCK_STEP_FAILED', reason: 'dock-rollback', step: 'Rolling back partial dock session…' };
      case 'crash-recovery':
        return {
          type: 'CRASH_RECOVERY_RUN',
          deviceSerial: options.targetSerial,
          step: 'Restoring Ayn Thor display defaults from interrupted session…',
        };
      case 'emergency-restore':
        return {
          type: 'EMERGENCY_RESTORE',
          deviceSerial: options.targetSerial,
          ...(this.toolHealth ? { toolHealth: this.toolHealth } : {}),
          step: 'Restoring Ayn Thor display defaults…',
        };
      case 'user-stop':
      default:
        return { type: 'STOP_SESSION', reason: 'user-stop', step: 'Ending dual-screen session…' };
    }
  }

  private async executeCleanupPipeline(options: InternalCleanupOptions): Promise<EngineSnapshot> {
    const runtime = this.runtimeSession;
    const journal = runtime?.journal ?? this.pendingRecovery;
    const targetSerial =
      options.targetSerial ??
      runtime?.device.serial ??
      journal?.deviceSerial ??
      this.selectedSerial ??
      undefined;

    const bottomDisplayId =
      runtime?.bottomDisplayId ??
      journal?.bottomDisplayId ??
      (this.settings.display.bottomDisplayIdMode === 'manual'
        ? this.settings.display.bottomDisplayIdOverride
        : 4);

    const restoreStayOn = options.forceUnconditionalReset
      ? 0
      : (runtime?.originalStayOnValue ?? journal?.originalStayOnValue ?? 0);

    if (options.suppressAutoDock && targetSerial) {
      this.suppressAutoDockForSerial = targetSerial;
    }

    // Phase C.1: Stop tracked scrcpy processes (graceful SIGTERM -> verified force kill)
    this.commit({ type: 'CLEANUP_STEP_PROGRESS', step: 'Closing scrcpy windows…' });
    await Promise.all([
      this.scrcpySupervisor?.stopSupervisedProcess(
        runtime?.topProc,
        this.timings.gracefulKillTimeoutMs,
      ),
      this.scrcpySupervisor?.stopSupervisedProcess(
        runtime?.bottomProc,
        this.timings.gracefulKillTimeoutMs,
      ),
    ]);

    // Also check any stale PIDs stored on the journal that weren't in runtime handles
    if (journal) {
      const handledPids = new Set<number>();
      if (runtime?.topProc?.pid) handledPids.add(runtime.topProc.pid);
      if (runtime?.bottomProc?.pid) handledPids.add(runtime.bottomProc.pid);

      for (const pid of [journal.scrcpyPids.top, journal.scrcpyPids.bottom]) {
        if (pid && !handledPids.has(pid)) {
          await this.scrcpySupervisor?.forceKillVerifiedScrcpyPid(pid);
        }
      }
    }

    // Clear PIDs in journal immediately after terminating processes
    let workingJournal: SessionJournal | null = journal;
    if (workingJournal) {
      workingJournal = await this.journalStore.update(workingJournal, (draft) => ({
        ...draft,
        scrcpyPids: {},
      }));
    }

    // Phase C.2: Restore Android Display & Power State
    this.commit({
      type: 'CLEANUP_STEP_PROGRESS',
      step: 'Restoring Ayn Thor display settings…',
    });

    let effectiveSerial = targetSerial;
    if (!effectiveSerial && options.forceUnconditionalReset && this.adb) {
      try {
        const live = await this.adb.listDevices();
        const ready = live.find((d) => d.status === 'device');
        if (ready) {
          effectiveSerial = ready.serial;
        }
      } catch {
        // Ignore listDevices failure during emergency restore
      }
    }

    let androidRestoreSucceeded = false;
    let androidDeviceUnreachable = false;

    if (effectiveSerial && this.adb && (workingJournal?.pendingAndroidRestore || runtime || options.forceUnconditionalReset)) {
      const restoreRes = await this.adb.restoreDeviceDefaults(
        effectiveSerial,
        bottomDisplayId,
        restoreStayOn,
      );
      androidRestoreSucceeded = restoreRes.allCriticalSucceeded;
      androidDeviceUnreachable = restoreRes.deviceUnreachable;

      if (androidRestoreSucceeded) {
        this.logger.info('adb', `Restored Android display ${bottomDisplayId} & stay_on=${restoreStayOn}`, {
          serial: effectiveSerial,
          bottomDisplayId,
        });
      } else {
        this.logger.warn(
          'adb',
          `Android restore incomplete for ${effectiveSerial}: ${restoreRes.errors.join('; ')}`,
          { serial: effectiveSerial, deviceUnreachable: androidDeviceUnreachable },
        );
      }

      // Invariant #6: Only clear pendingAndroidRestore when ALL 3 restore commands exit 0!
      if (workingJournal) {
        workingJournal = await this.journalStore.update(workingJournal, (draft) => ({
          ...draft,
          pendingAndroidRestore: androidRestoreSucceeded ? false : draft.pendingAndroidRestore,
        }));
      }
    } else if (!workingJournal?.pendingAndroidRestore) {
      androidRestoreSucceeded = true;
    }

    // Phase C.3: Restore Windows Virtual Desktop (ONLY if created by this session/journal, or unconditional emergency restore)
    const vdNameToRemove =
      runtime?.virtualDesktopName ??
      (workingJournal?.pendingDesktopCleanup ? workingJournal.virtualDesktop.createdName : undefined) ??
      (options.forceUnconditionalReset ? DEFAULT_VIRTUAL_DESKTOP_NAME : undefined);

    const vdOriginalIndex =
      runtime?.virtualDesktopOriginalIndex ??
      workingJournal?.virtualDesktop.originalIndex ??
      0;

    if (vdNameToRemove && this.toolHealth?.virtualDesktopAvailable && this.vdManager) {
      this.commit({
        type: 'CLEANUP_STEP_PROGRESS',
        step: 'Returning to your original Windows desktop…',
      });
      await this.vdManager.restoreAndRemove({
        originalIndex: vdOriginalIndex,
        desktopName: vdNameToRemove,
      });
    }

    if (workingJournal) {
      workingJournal = await this.journalStore.update(workingJournal, (draft) => {
        const nextPendingDesktop = false;
        const nextDirty = draft.pendingAndroidRestore || nextPendingDesktop;
        return {
          ...draft,
          pendingDesktopCleanup: nextPendingDesktop,
          dirty: nextDirty,
          virtualDesktop: {
            enabled: draft.virtualDesktop.enabled,
          },
        };
      });
    }

    // Finalize runtime session & pendingRecovery state
    this.runtimeSession = null;

    if (workingJournal?.dirty && workingJournal.pendingAndroidRestore) {
      this.pendingRecovery = workingJournal;
      this.lastRecoveryNotice = {
        kind: 'pending-usb-restore',
        message:
          'USB disconnected during session. Reconnect your Ayn Thor to reset its lower display.',
        timestamp: this.clock.isoNow(),
      };
    } else {
      this.pendingRecovery = null;
      if (options.reason === 'crash-recovery' && androidRestoreSucceeded) {
        this.lastRecoveryNotice = {
          kind: 'restored-after-crash',
          message:
            "Restored your Ayn Thor's display defaults after the previous session ended unexpectedly.",
          timestamp: this.clock.isoNow(),
        };
      } else if (options.reason === 'emergency-restore' && androidRestoreSucceeded) {
        this.lastRecoveryNotice = {
          kind: 'emergency-restored',
          message: 'Ayn Thor display defaults restored.',
          timestamp: this.clock.isoNow(),
        };
      }
    }

    // Probe current devices to choose clean post-cleanup state (skip during shutdown)
    let liveDevices: DeviceInfo[] = [];
    if (this.adb && !this.isShutdown) {
      try {
        liveDevices = await this.adb.listDevices();
        this.lastDevices = liveDevices;
      } catch {
        liveDevices = [];
      }
    }

    const preferred = selectPreferredDevice(liveDevices, this.selectedSerial);

    // If a stream exited ONLY because USB was unplugged (ADB unreachable & device gone),
    // return to WaitingForDevice with pendingRecovery so reconnect auto-restores smoothly.
    const isUsbPullDuringStream =
      options.reason === 'stream-exited' &&
      androidDeviceUnreachable &&
      !liveDevices.some((d) => d.serial === effectiveSerial && d.status === 'device');

    if (options.postCleanupError && !isUsbPullDuringStream) {
      return this.commit({
        type: 'CLEANUP_COMPLETE',
        target: {
          state: 'Error',
          error: options.postCleanupError,
          ...(preferred ? { device: preferred } : {}),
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

    // Clear auto-dock latch if device is no longer connected
    if (
      this.suppressAutoDockForSerial &&
      !liveDevices.some((d) => d.serial === this.suppressAutoDockForSerial)
    ) {
      this.suppressAutoDockForSerial = null;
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
    if (!this.toolHealth?.ok) {
      return this.snapshot;
    }

    let devices: DeviceInfo[] = [];
    if (this.adb) {
      try {
        devices = await this.adb.listDevices();
        this.lastDevices = devices;
      } catch {
        devices = [];
      }
    }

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
    this.settings = await this.settingsStore.update(this.settings, patch);
    return this.settings;
  }

  async applyPreset(presetId: QualityPresetId): Promise<ThorSettings> {
    this.settings = await this.settingsStore.applyPreset(this.settings, presetId);
    return this.settings;
  }

  async shutdown(timeoutMs = 8_000): Promise<void> {
    this.isShutdown = true;
    this.stopPolling();

    if (
      this.snapshot.state === 'Docking' ||
      this.snapshot.state === 'ActiveSession' ||
      this.activeCleanupPromise ||
      this.pendingStopPromise
    ) {
      const cleanup =
        this.activeCleanupPromise ?? this.pendingStopPromise ?? this.stopSession('app-quit');
      const timerController = new AbortController();
      await Promise.race([
        cleanup,
        this.clock.sleep(timeoutMs, timerController.signal).catch(() => undefined),
      ]);
      timerController.abort();
    }
  }

  async formatDiagnosticsReport(appVersion?: string): Promise<string> {
    const monitors = await this.getMonitors().catch(() => []);
    return this.logger.formatDiagnosticsReport({
      appVersion,
      toolHealth: this.toolHealth ?? undefined,
      monitors,
    });
  }
}
