import { useState } from 'react';
import { checkReadiness, type ReadinessCheck } from '../core/readiness';
import type { ActiveSessionContext } from '../core/types';
import { AppIcon, Button, PrefRow, Segmented, Status, Surface } from './kit';
import { ThorPlate } from './ThorPlate';
import { formatLogTimestamp, safeCall, type UI } from './model';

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
  return (
    <>
      {step > 1 && (
        <div className="row step" style={{ height: step === 2 ? 32 : 28 }}>
          <Button
            label="‹  Back"
            variant="link"
            onClick={() => go(step === 2 ? 'onboarding-1' : 'onboarding-2')}
          />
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

export function Diagnostics({ ui }: { ui: UI }) {
  const { snapshot, recentLogs, isDemoMode } = ui;
  const [filter, setFilter] = useState('All');
  const displayId = snapshot.state === 'ActiveSession' ? snapshot.session.bottomDisplayId : 4;
  const entries = recentLogs.filter(
    (e) => filter === 'All' || e.level === (filter === 'Warnings' ? 'warn' : 'error'),
  );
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
        <Surface padding={16} gap={14}>
          <div className="column secondary" style={{ gap: 3, lineHeight: '17px' }}>
            <strong>Stuck resolution or screen won’t sleep?</strong>Resets Display {displayId} size
            and density, turns off stay-awake, and closes both streams.
          </div>
          <div className="row">
            <Button
              label="Restore Thor Display Defaults"
              variant="secondary"
              size="regular"
              onClick={() => {
                if (!isDemoMode) safeCall(() => window.thorddd?.emergencyRestore());
              }}
            />
          </div>
        </Surface>
      </section>
      <section className="column groups grow" style={{ minWidth: 0 }}>
        <h2>Session log</h2>
        <Surface style={{ flexGrow: 1, minHeight: 0 }}>
          <div className="row toolbar">
            <Segmented
              options={['All', 'Warnings', 'Errors']}
              value={filter}
              onChange={setFilter}
            />
            <Button
              label="Copy Diagnostics"
              variant="secondary"
              size="regular"
              onClick={() => {
                if (isDemoMode) {
                  const clipboard = globalThis.navigator?.clipboard;
                  if (clipboard && typeof clipboard.writeText === 'function') {
                    safeCall(() =>
                      clipboard.writeText(recentLogs.map((e) => e.message).join('\n')),
                    );
                  }
                } else {
                  safeCall(() => window.thorddd?.copyDiagnostics());
                }
              }}
            />
          </div>
          <div className="column logs">
            {entries.map((e) => (
              <div className={e.level} key={e.id}>
                <span>
                  {formatLogTimestamp(e.timestamp, isDemoMode)}
                  {'  '}
                </span>
                {e.level.toUpperCase().padEnd(7)}
                {e.message}
              </div>
            ))}
          </div>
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
  openLog: () => void;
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
            <dd className={value ? tone : undefined}>{value}</dd>
          </div>
        ))}
      </dl>
      <Button label="View Log" variant="link" onClick={openLog} />
    </div>
  );
}

export function TrayPreview({ active }: { active: boolean }) {
  return (
    <div className="column menu">
      <div className="row">
        <AppIcon size={28} />
        <div className="column grow" style={{ gap: 1 }}>
          <strong>Ayn Thor</strong>
          <span className="row" style={{ color: 'var(--green)', gap: 6 }}>
            <i />
            {active ? 'Dual-Screen Active' : 'Ready · USB connected'}
          </span>
        </div>
        {active && <code>00:14:32</code>}
      </div>
      <hr />
      <div className="row">
        {active ? 'End Session' : 'Start Dual-Screen'}
        {active && <span>Ctrl+Shift+Q</span>}
      </div>
      <div style={active ? { opacity: 0.4 } : undefined}>
        Preset · Maximum 99M<span>›</span>
      </div>
      <div>Restore Thor Display Defaults</div>
      <div>Open ThorDDD</div>
      <hr />
      <div>Quit ThorDDD</div>
    </div>
  );
}
