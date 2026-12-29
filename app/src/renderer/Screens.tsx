import {
  Fragment,
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { currentDeviceName, dockChoice, restoreTarget } from '../core/devices';
import { describeWindowMode } from '../core/monitor-layout';
import { currentPreset } from '../core/presets';
import { shortcutLabel, shortcutWarning } from '../core/shortcut';
import { locksSettings } from '../core/state-machine';
import { checkReadiness, type ReadinessCheck } from '../core/readiness';
import type { ActiveSessionContext, LogEntry } from '../core/types';
import { AppIcon, Button, LogsContext, PrefRow, Segmented, Status, Surface } from './kit';
import { ThorPlate } from './ThorPlate';
import {
  ALL_LOGS,
  canHandleKey,
  confirmationClicks,
  describeSession,
  filterLogs,
  formatLogTimestamp,
  goesBack,
  isTyping,
  LOG_FILTERS,
  logMessage,
  opensLogSearch,
  safeCall,
  type LogFilter,
  type LogView,
  type UI,
} from './model';

const LOG_ROW_PITCH = 22;
const LOG_WINDOW_THRESHOLD = 120;
const LOG_WINDOW_SIZE = 60;
const LOG_OVERSCAN = 16;
const NOOP_SUBSCRIBE = () => () => {};

const LogRow = memo(function LogRow({ entry, isDemoMode }: { entry: LogEntry; isDemoMode: boolean }) {
  return (
    <div className={entry.level}>
      <span>
        {formatLogTimestamp(entry.timestamp, isDemoMode)}
        {'  '}
      </span>
      {entry.level.toUpperCase().padEnd(7)}
      {logMessage(entry)}
    </div>
  );
});

const steps = [
  ['Open Settings → About handheld', 'Tap Build number seven times to unlock Developer options.'],
  ['Open Settings → System → Developer options', 'Turn on USB debugging.'],
  ['Connect your Ayn Thor to this PC', 'Use a direct USB 3 port for the cleanest 120 Hz video.'],
] as const;
export function Setup({ ui: { board, go, snapshot, isDemoMode } }: { ui: UI }) {
  const step = Number(board.slice(-1));
  const finish = () => {
    if (!isDemoMode) safeCall(() => window.thorddd?.completeOnboarding());
    go('waiting');
  };
  const serial = snapshot.state === 'Unauthorized' ? snapshot.device.serial : null;
  const backButton = useRef<HTMLButtonElement>(null);
  const nextButton = useRef<HTMLButtonElement>(null);
  const back = () => {
    // Step 1 has no Back button. The one beside the dots is on every step, so it takes the focus.
    if (step === 2 && document.activeElement === backButton.current) nextButton.current?.focus();
    go(step === 2 ? 'onboarding-1' : 'onboarding-2');
  };
  useEffect(() => {
    if (step === 1) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!goesBack(e) || isTyping(e.target) || !canHandleKey(e)) return;
      e.preventDefault();
      back();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });
  return (
    <>
      {step > 1 && (
        <div className="row step" style={{ height: step === 2 ? 32 : 28 }}>
          <Button label="‹  Back" variant="link" ref={backButton} onClick={back} />
          Step {step} of 3
        </div>
      )}
      {step === 2 ? (
        <div className="row grow" style={{ paddingInline: 28, gap: 32 }}>
          <div className="column start" style={{ width: 484, gap: 20 }}>
            <div>
              <h1 style={{ marginBottom: 4 }}>Turn on USB debugging on your Ayn Thor</h1>
              <p>You only need to do this once.</p>
            </div>
            <Surface>
              {steps.map(([label, subtitle], i) => (
                <PrefRow
                  key={label}
                  label={label}
                  subtitle={subtitle}
                  divider={i > 0}
                  leading={<b className="number center">{i + 1}</b>}
                />
              ))}
            </Surface>
            <Status
              label={serial ? 'Waiting for approval' : 'Waiting for USB connection…'}
              tone={serial ? 'amber' : 'accent'}
              live
            />
          </div>
          <div className="grow center">
            <ThorPlate width={182} state="waiting" />
          </div>
        </div>
      ) : (
        <div
          className="column center grow"
          style={{ gap: step === 1 ? 28 : 20, paddingBottom: step === 1 ? 8 : 0 }}
        >
          <ThorPlate state={step === 1 ? 'ready' : 'unauthorized'} width={step === 1 ? 210 : 188} />
          <div className="column" style={{ width: 460, gap: 8, textAlign: 'center' }}>
            {step === 1 ? (
              <>
                <h1>Welcome to ThorDDD</h1>
                <p>
                  Connect your Ayn Thor with one USB cable to use both screens, audio and controller
                  input on your PC.
                </p>
              </>
            ) : (
              <>
                <h1>Approve this PC on your Ayn Thor</h1>
                <p>
                  Check “Always allow from this computer” on the handheld, then tap Allow. ThorDDD
                  continues automatically.
                </p>
              </>
            )}
          </div>
          {step === 3 && (
            <Status
              label={'Waiting for approval' + (serial ? ' · ' + serial : '')}
              tone="amber"
              live
            />
          )}
        </div>
      )}
      <footer className="row">
        <div style={{ width: 180 }}>
          <Button label="Skip setup" variant="plain" onClick={finish} />
        </div>
        <div className="center grow" style={{ gap: 8 }}>
          {[1, 2, 3].map((n) => (
            <i key={n} aria-current={n === step} />
          ))}
        </div>
        <div className="row" style={{ width: 180, justifyContent: 'end' }}>
          <Button
            label={step === 1 ? 'Get Started' : step === 2 ? 'Continue' : 'Don’t See the Prompt?'}
            variant={step === 3 ? 'secondary' : 'primary'}
            minWidth={140}
            ref={nextButton}
            onClick={() =>
              step !== 3
                ? go(step === 1 ? 'onboarding-2' : 'onboarding-3')
                : isDemoMode
                  ? go('unauthorized')
                  : safeCall(() => window.thorddd?.openExternalHelp('usb-debugging'))
            }
          />
        </div>
      </footer>
    </>
  );
}

const marks: Record<ReadinessCheck['level'], React.ReactNode> = {
  ready: <path d="M4.8 8.3L7.1 10.6L11.3 5.8" />,
  note: <path d="M8 7.4V11.4M8 4.7V4.8" />,
  blocked: <path d="M8 4.6V8.6M8 11.2V11.3" />,
  unknown: <path d="M5.4 8H10.6" />,
};
/** `compact` explains only what would limit a session. */
export function Checklist({
  checks,
  compact = false,
}: {
  checks: readonly ReadinessCheck[];
  compact?: boolean;
}) {
  return (
    <ul className="column checks">
      {checks.map(({ label, level, status, detail }) => (
        <li key={label} className={level}>
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="8" cy="8" r="8" />
            {marks[level]}
          </svg>
          <strong>{label}</strong>
          <span>{status}</span>
          {(!compact || level === 'note') && <p>{detail}</p>}
        </li>
      ))}
    </ul>
  );
}

const outcomeTone = { 'Clean exit': undefined, Recovered: 'warn', Error: 'error' } as const;

function atBottom(el: HTMLDivElement) {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 18;
}

type LogViewState = { logView: LogView; setLogView: (view: LogView) => void };

const SessionLog = memo(function SessionLog({
  recentLogs,
  isDemoMode,
  logView,
  setLogView,
}: Pick<UI, 'recentLogs' | 'isDemoMode'> & LogViewState) {
  const logStore = useContext(LogsContext);
  const getLogs = () => (logStore ? logStore.get() : recentLogs);
  const logs = useSyncExternalStore(logStore ? logStore.subscribe : NOOP_SUBSCRIBE, getLogs, getLogs);
  const { filter, query } = logView;
  const search = useRef<HTMLInputElement>(null);
  // Track the line being read, since eviction moves it to a different index.
  const [anchor, setAnchor] = useState<number | null>(null);
  const offset = useRef(0);
  const log = useRef<HTMLDivElement>(null);
  const entries = useMemo(() => filterLogs(logs, filter, query), [logs, filter, query]);
  const searching = query.trim() !== '';
  const narrowed = logs.length > 0 && (searching || filter !== 'All');
  const windowed = entries.length > LOG_WINDOW_THRESHOLD;
  const maxStart = windowed ? entries.length - LOG_WINDOW_SIZE : 0;
  const row = anchor === null ? -1 : entries.findIndex((e) => e.id >= anchor);
  const start = row < 0 ? maxStart : Math.min(maxStart, Math.max(0, row - LOG_OVERSCAN));
  const end = windowed ? start + LOG_WINDOW_SIZE : entries.length;
  const visible = windowed ? entries.slice(start, end) : entries;
  const topPad = start > 0 ? start * LOG_ROW_PITCH - 4 : 0;
  const bottomPad = end < entries.length ? (entries.length - end) * LOG_ROW_PITCH - 4 : 0;
  const followNewest = () => setAnchor(null);
  const searchFor = (text: string) => {
    followNewest();
    setLogView({ filter, query: text });
  };
  // The newest line is the one worth seeing, unless the user has scrolled up to read.
  useLayoutEffect(() => {
    const el = log.current!;
    el.scrollTop = row < 0 ? el.scrollHeight : row * LOG_ROW_PITCH + offset.current;
    if (anchor !== null && atBottom(el)) followNewest();
  }, [entries, anchor, row]);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!opensLogSearch(e, isTyping(e.target)) || !canHandleKey(e)) return;
      e.preventDefault();
      search.current?.focus();
      search.current?.select();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  return (
    <>
      <div className="row between">
        <h2>Session log</h2>
        <span role="status" className="count">
          {narrowed && (entries.length ? `${entries.length} of ${logs.length}` : '0 matches')}
        </span>
      </div>
      <Surface style={{ position: 'relative', flexGrow: 1, minHeight: 0 }}>
        <div className="row toolbar">
          <Segmented
            name="Show"
            options={Object.keys(LOG_FILTERS)}
            value={filter}
            onChange={(value) => {
              followNewest();
              setLogView({ filter: value as LogFilter, query });
            }}
          />
          <div className="row control text-field search">
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
              <path d="M8 8L10.75 10.75M9 5A4 4 0 1 1 1 5A4 4 0 1 1 9 5Z" />
            </svg>
            <input
              ref={search}
              type="search"
              aria-label="Filter session log"
              placeholder="Filter log…"
              spellCheck={false}
              value={query}
              onChange={(e) => searchFor(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Escape' || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
                if (!canHandleKey(e.nativeEvent)) return;
                e.preventDefault();
                if (query) searchFor('');
                else e.currentTarget.blur();
              }}
            />
            {query && (
              <button
                aria-label="Clear filter"
                // Escape does this from the keyboard.
                tabIndex={-1}
                onClick={() => {
                  searchFor('');
                  search.current?.focus();
                }}
              >
                <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                  <circle cx="7" cy="7" r="7" />
                  <path d="M4.75 4.75L9.25 9.25M9.25 4.75L4.75 9.25" />
                </svg>
              </button>
            )}
          </div>
          <Button
            label="Clear"
            name="Clear session log"
            variant="plain"
            disabled={!logs.length}
            onClick={() => {
              followNewest();
              logStore?.clear();
            }}
          />
        </div>
        <div
          ref={log}
          className="column logs"
          onScroll={({ currentTarget: el }) => {
            if (atBottom(el)) return followNewest();
            const index = Math.floor(el.scrollTop / LOG_ROW_PITCH);
            offset.current = el.scrollTop % LOG_ROW_PITCH;
            setAnchor(entries[index]!.id);
          }}
        >
          {entries.length === 0 && (
            <p>
              {!logs.length
                ? logStore?.isCleared()
                  ? 'Log cleared. The report keeps earlier lines.'
                  : 'Nothing logged yet.'
                : searching
                  ? 'No matching log lines.'
                  : `No ${filter.toLowerCase()}.`}
            </p>
          )}
          {topPad > 0 && <div aria-hidden="true" style={{ height: topPad, flexShrink: 0 }} />}
          {visible.map((e) => (
            <LogRow key={e.id} entry={e} isDemoMode={isDemoMode} />
          ))}
          {bottomPad > 0 && <div aria-hidden="true" style={{ height: bottomPad, flexShrink: 0 }} />}
        </div>
        {anchor !== null && entries.length > 0 && (
          <button
            className="row jump"
            onClick={() => {
              followNewest();
              log.current?.focus();
            }}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <path d="M5 1.25V8.75M1.75 5.5L5 8.75L8.25 5.5" />
            </svg>
            Jump to latest
          </button>
        )}
      </Surface>
    </>
  );
});

/** A write can outlive a visit to Diagnostics. An unanswered confirmation cannot. */
export function Diagnostics({
  ui,
  visible = true,
  logView = ALL_LOGS,
  setLogView = () => {},
}: { ui: UI; visible?: boolean } & Partial<LogViewState>) {
  const [status, setStatus] = useState<HistoryClear['status']>('idle');
  const clear = async () => {
    setStatus('clearing');
    const ok = ui.isDemoMode || (await safeCall(() => window.thorddd.clearSessionHistory()));
    setStatus(ok ? 'idle' : 'failed');
  };
  const history = { status, clear, dismissFailure: () => setStatus('idle') };
  return visible ? (
    <DiagnosticsPage ui={ui} history={history} logView={logView} setLogView={setLogView} />
  ) : null;
}

type HistoryClear = {
  status: 'idle' | 'clearing' | 'failed';
  clear: () => void;
  dismissFailure: () => void;
};

function ClearSessions({ history, empty }: { history: HistoryClear; empty: boolean }) {
  const [confirming, setConfirming] = useState(false);
  const clearing = history.status === 'clearing';
  const failed = history.status === 'failed';
  const asking = clearing || confirming;
  const trigger = useRef<HTMLButtonElement>(null);
  const returning = useRef(false);
  useLayoutEffect(() => {
    if ((empty || !asking) && returning.current) {
      returning.current = false;
      if (document.activeElement === document.body)
        (trigger.current ?? document.getElementById('recent-sessions'))?.focus();
    }
  }, [empty, asking]);
  if (empty) return null;
  return (
    <div
      className="row grow clear-sessions"
      {...confirmationClicks}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && confirming) setConfirming(false);
      }}
    >
      <span role="status" className={failed ? 'warn' : undefined}>
        {asking ? 'No undo.' : failed && 'Couldn’t clear. Try again.'}
      </span>
      {asking ? (
        <Fragment key="confirm">
          <Button
            label="Cancel"
            variant="plain"
            autoFocus={confirming}
            disabled={clearing}
            onClick={() => setConfirming(false)}
          />
          <Button
            label="Clear History"
            size="regular"
            variant="destructive"
            disabled={clearing}
            // Taller than the heading, but it takes no more room, so the log above stays put.
            style={{ height: 24, marginBlock: -3, paddingInline: 10 }}
            onClick={() => {
              setConfirming(false);
              history.clear();
            }}
          />
        </Fragment>
      ) : (
        <Button
          key="view"
          label="Clear"
          name="Clear recent sessions"
          variant="plain"
          ref={trigger}
          onClick={() => {
            if (failed) history.dismissFailure();
            returning.current = true;
            setConfirming(true);
          }}
        />
      )}
    </div>
  );
}

/** One click outside a session. During one it asks first, because it closes both streams. */
function EmergencyRestore({ ui: { snapshot, isDemoMode } }: { ui: UI }) {
  const [step, setStep] = useState<'idle' | 'asking' | 'restoring' | 'restored' | 'failed'>('idle');
  const session = snapshot.state === 'ActiveSession' ? snapshot.session : null;
  const asking = step === 'asking' && session !== null;
  const restoring = step === 'restoring' || snapshot.state === 'CleaningUp';
  const storageError = snapshot.state === 'Error' && snapshot.error.code === 'STORAGE_FAILED'
    ? snapshot.error
    : null;
  const trigger = useRef<HTMLButtonElement>(null);
  const returning = useRef(false);
  // A session or cleanup that begins retires the last answer and an open question, except for the
  // cleanup that is this restore. Its answer can arrive before the snapshot that announces it.
  const ownCleanup = useRef(false);
  useLayoutEffect(() => {
    if (!locksSettings(snapshot.state)) return;
    if (snapshot.state !== 'CleaningUp' || !ownCleanup.current) setStep('idle');
    ownCleanup.current = false;
  }, [snapshot.state]);
  useLayoutEffect(() => {
    if (asking || restoring || !returning.current) return;
    returning.current = false;
    if (document.activeElement === document.body) trigger.current?.focus();
  }, [asking, restoring]);
  const restore = async () => {
    ownCleanup.current = true;
    setStep('restoring');
    const ok =
      isDemoMode || (await window.thorddd.emergencyRestore(restoreTarget(snapshot)).catch(() => false));
    setStep(ok ? 'restored' : 'failed');
  };
  return (
    <Surface padding={16} gap={14}>
      <div className="column secondary" style={{ gap: 3, lineHeight: '17px' }}>
        <strong>Stuck resolution or screen won’t sleep?</strong>
        {storageError ? storageError.hint : step === 'failed'
          ? 'ThorDDD couldn’t reset the display. Connect and unlock your Ayn Thor, then try again.'
          : `Resets size and density on ${
              session ? `Display ${session.bottomDisplayId}` : 'the lower display'
            }, turns off stay-awake, and closes both streams.`}
      </div>
      <div
        className="row"
        style={{ justifyContent: 'space-between', gap: 12 }}
        {...confirmationClicks}
        // The note replaces the button under the pointer. Pressing it must not take the focus from Cancel.
        onMouseDown={(e) => {
          if (asking) e.preventDefault();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && asking && canHandleKey(e.nativeEvent)) setStep('idle');
        }}
      >
        {asking ? (
          <Fragment key="confirm">
            <span role="status" className="grow secondary">Ends this session.</span>
            <Button label="Cancel" variant="plain" autoFocus onClick={() => setStep('idle')} />
            <Button
              label="Restore Now"
              variant="destructive"
              size="regular"
              onClick={() => void restore()}
            />
          </Fragment>
        ) : (
          <Fragment key="view">
            <Button
              label="Restore Thor Display Defaults"
              variant="secondary"
              size="regular"
              disabled={restoring || !!storageError}
              ref={trigger}
              onClick={() => {
                returning.current = true;
                if (session) setStep('asking');
                else void restore();
              }}
            />
            {restoring ? (
              <Status label="Restoring…" tone="accent" live />
            ) : step === 'restored' ? (
              <Status label="Restored" tone="green" />
            ) : step === 'failed' ? (
              <Status label="Not restored" tone="amber" />
            ) : null}
          </Fragment>
        )}
      </div>
    </Surface>
  );
}

function DiagnosticsPage({
  ui,
  history,
  logView,
  setLogView,
}: { ui: UI; history: HistoryClear } & LogViewState) {
  const { snapshot, isDemoMode, recentSessions } = ui;
  const [reported, setReported] = useState('');
  const reportRequest = useRef(0);
  useEffect(() => {
    if (!reported) return;
    const id = setTimeout(() => setReported(''), 6000);
    return () => clearTimeout(id);
  }, [reported]);
  const report = async (action: 'copy' | 'save') => {
    if (isDemoMode) return;
    const request = ++reportRequest.current;
    setReported('');
    let feedback: string;
    try {
      if (action === 'copy') {
        await window.thorddd.copyDiagnostics();
        feedback = 'Copied to the clipboard';
      } else {
        const file = await window.thorddd.exportDiagnostics();
        if (!file) return;
        feedback = `Saved ${file}`;
      }
    } catch {
      feedback = action === 'copy' ? 'Couldn’t copy. Try again.' : 'Couldn’t save. Try another folder.';
    }
    if (request === reportRequest.current) setReported(feedback);
  };
  return (
    <main>
      <section className="column groups" style={{ width: 356, flexShrink: 0 }}>
        <div className="row between">
          <h2>Pre-flight checks</h2>
          {/* ThorDDD checks by itself until an error stops it. */}
          {snapshot.state === 'Error' && (
            <Button
              label="Check Again"
              variant="link"
              onClick={() => {
                if (!isDemoMode) safeCall(() => window.thorddd?.recheckTools());
              }}
            />
          )}
        </div>
        <Surface style={{ minHeight: 0, overflowY: 'auto' }}>
          <Checklist checks={checkReadiness(ui)} />
        </Surface>
        <h2>Emergency recovery</h2>
        <EmergencyRestore ui={ui} />
      </section>
      <section className="column groups grow" style={{ minWidth: 0 }}>
        <SessionLog
          recentLogs={ui.recentLogs}
          isDemoMode={isDemoMode}
          logView={logView}
          setLogView={setLogView}
        />
        <div className="row" style={{ marginTop: 12 }}>
          <h2 id="recent-sessions" tabIndex={-1}>Recent sessions</h2>
          <ClearSessions history={history} empty={!recentSessions.length} />
        </div>
        <Surface>
          <div className="sessions">
            {recentSessions.length ? (
              <table aria-labelledby="recent-sessions">
                <thead>
                  <tr>
                    {['Started', 'Length', 'Preset', 'Outcome'].map((name) => (
                      <th key={name}>{name}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {recentSessions.map((session) => {
                    const { started, length } = describeSession(session);
                    return (
                      <tr key={session.sessionId}>
                        <td>{started}</td>
                        <td>{length}</td>
                        <td title={session.presetLabel}>{session.presetLabel}</td>
                        <td className={outcomeTone[session.outcome]}>{session.outcome}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            ) : (
              <p>No sessions yet.</p>
            )}
          </div>
        </Surface>
        <Surface>
          <PrefRow
            label="Diagnostics report"
            subtitle={<span role="status">{reported || 'Serials, names and addresses removed'}</span>}
            trailing={
              <>
                <Button
                  label="Copy"
                  name="Copy Diagnostics"
                  variant="secondary"
                  size="regular"
                  onClick={() => void report('copy')}
                />
                <Button
                  label="Save…"
                  name="Save Diagnostics…"
                  variant="secondary"
                  size="regular"
                  onClick={() => void report('save')}
                />
              </>
            }
          />
        </Surface>
      </section>
    </main>
  );
}

/** Counts the engine observed: running processes, scrcpy's own stderr lines, and recovered drops. */
export function HealthStrip({
  session: { presetLabel, topAlive, bottomAlive, health },
  openLog,
}: {
  session: ActiveSessionContext;
  openLog: (filter: LogFilter) => void;
}) {
  const { top, bottom, reconnects } = health;
  const warnings = top.warnings + bottom.warnings;
  const errors = top.errors + bottom.errors;
  const cells = [
    ['Preset', presetLabel, 'The preset or profile this session started with'],
    ['Streams', `${Number(topAlive) + Number(bottomAlive)} of 2`, 'scrcpy processes running'],
    ['Reconnects', reconnects, 'Unplanned drops recovered since you last ended a session'],
    ['Warnings', warnings, 'Warning lines scrcpy printed during this session', 'warn'],
    ['Errors', errors, 'Error lines scrcpy printed during this session', 'error'],
  ] as const;
  return (
    <div className="row health">
      <dl className="row grow">
        {cells.map(([name, value, meaning, tone]) => (
          <div key={name} title={meaning}>
            <dt>{name}</dt>
            <dd className={value ? tone : undefined}>
              {value && (name === 'Warnings' || name === 'Errors') ? (
                <button
                  className="opens"
                  aria-label={`${name}: ${value}. View in log`}
                  onClick={() => openLog(name)}
                >
                  {value}
                </button>
              ) : (
                value
              )}
            </dd>
          </div>
        ))}
      </dl>
      <Button label="View Log" variant="link" onClick={() => openLog('All')} />
    </div>
  );
}

export function TrayPreview({ ui: { snapshot, settings } }: { ui: UI }) {
  const active = snapshot.state === 'ActiveSession';
  const name = currentDeviceName(snapshot, settings.devices);
  const { globalStopShortcut } = settings.general;
  const shortcutUnavailable = active && snapshot.session.stopShortcutUnavailable;
  const mode =
    active && describeWindowMode(snapshot.session.display, snapshot.session.monitorAssignment);
  return (
    <div className="column menu">
      <div className="row">
        <AppIcon size={28} />
        <div className="column grow" style={{ gap: 1 }}>
          <strong>{name}</strong>
          <span className="row" style={{ color: 'var(--green)', gap: 6 }}>
            <i />
            {active ? 'Dual-Screen Active' : 'Ready · USB connected'}
          </span>
        </div>
        {active && <code>00:14:32</code>}
      </div>
      {mode && <div style={{ opacity: 0.4 }}>{mode}</div>}
      <hr />
      <div className="row">
        {active ? 'End Session' : 'Start Dual-Screen'}
        {active && !shortcutUnavailable && <span>{shortcutLabel(globalStopShortcut)}</span>}
      </div>
      {shortcutUnavailable && (
        <div style={{ opacity: 0.4 }}>{shortcutWarning(globalStopShortcut)}</div>
      )}
      {dockChoice(snapshot, null, settings.devices) && (
        <div>
          Device · {name}
          <span>›</span>
        </div>
      )}
      <div style={active ? { opacity: 0.4 } : undefined}>
        Preset · {currentPreset(settings, snapshot).presetLabel}
        <span>›</span>
      </div>
      <div>
        Restore Thor Display Defaults
        {active && <span>›</span>}
      </div>
      <div>Open ThorDDD</div>
      <div>Open Preferences…</div>
      <hr />
      <div>Quit ThorDDD</div>
    </div>
  );
}
