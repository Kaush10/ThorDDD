import { useEffect, useRef, useState } from 'react';
import { elapsed } from '../shared';
import { Button, PrefRow, StatusPill, Surface, Toggle, ValueControl } from './kit';
import { ThorPlate } from './ThorPlate';
import {
  presets,
  recoveryBannerKey,
  resolution,
  resolveAudioLabel,
  resolvePresetLabel,
  runCompanionRetry,
  safeCall,
  targets,
  type UI,
} from './model';

export function Keys() {
  return (
    <>
      {['Ctrl', 'Shift', 'Q'].map((label) => (
        <ValueControl key={label} label={label} variant="kbd" />
      ))}
    </>
  );
}
function Timer({ start }: { start: number }) {
  const [time, set] = useState(() => elapsed(start));
  useEffect(() => {
    const id = setInterval(() => set(elapsed(start)), 1000);
    return () => clearInterval(id);
  }, [start]);
  return <time>{time}</time>;
}
export function Companion({ ui }: { ui: UI }) {
  const {
    board,
    snapshot: s,
    settings: { stream: v, display: d, general, preset },
    go,
    isDemoMode: demo,
  } = ui;
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const retrying = useRef(false);
  const waiting = board === 'waiting';
  const ready = board === 'ready';
  const approval = board === 'unauthorized';
  const session = s.state === 'ActiveSession' ? s.session : null;
  const error = s.state === 'Error' ? s.error : null;
  const recovery = s.state === 'WaitingForDevice' ? s.pendingRecovery : null;
  const recoveryKey = recoveryBannerKey(recovery, demo);
  const dismissed = recoveryKey !== null && dismissedKey === recoveryKey;
  const banner = waiting && !dismissed && (demo || recovery?.pendingAndroidRestore);
  const device = session?.device ?? ('device' in s ? s.device : null);
  const running = s.state === 'Docking' || s.state === 'CleaningUp';
  const codec = v.videoCodec === 'h264' ? 'H.264' : 'H.265';
  const sound = v.audioCodec === 'none' ? 'Audio off' : resolveAudioLabel(v.audioCodec) + ' audio';
  const desktop = session?.virtualDesktopActive ?? v.useVirtualDesktop;
  const quality = resolvePresetLabel(preset);
  const rate = session?.effectiveBitrates;
  const retry = () => {
    if (demo) {
      go('ready');
      return;
    }
    void runCompanionRetry(s, window.thorddd, retrying);
  };
  return (
    <main className="column">
      {banner && (
        <Surface variant="amber" padding={14} gap={12} direction="row">
          <svg
            width="18"
            height="18"
            viewBox="0 0 18 18"
            xmlns="http://www.w3.org/2000/svg"
            style={{
              flexShrink: '0',
              marginTop: '1px',
              display: 'inline-block',
              width: '18px',
              height: '18px',
            }}
          >
            <circle cx="9" cy="9" r="8" fill="var(--amber-dot)" />
            <path d="M9 4.8V9.6" fill="none" stroke="#FFFFFF" strokeWidth="1.8" strokeLinecap="round" />
            <circle cx="9" cy="12.6" r="1.1" fill="#FFFFFF" />
          </svg>
          <div className="column grow" style={{ gap: 2 }}>
            <strong>Reconnect your Ayn Thor to finish cleanup</strong>
            <span className="secondary">
              The lower screen is still set to {recovery?.appliedOverrides.width ?? 720} ×{' '}
              {recovery?.appliedOverrides.height ?? 1920} from your last session. ThorDDD resets it as
              soon as you plug in.
            </span>
          </div>
          <Button label="Dismiss" variant="plain" onClick={() => setDismissedKey(recoveryKey)} />
        </Surface>
      )}
      <Surface variant="hero" direction="row" style={{ flexGrow: 1, minHeight: 0 }}>
        <div className="center" style={{ width: waiting ? 340 : 380, flexShrink: 0 }}>
          <ThorPlate
            width={waiting ? 240 : 290}
            state={session ? 'active' : ready ? 'ready' : approval ? 'approval' : 'standby'}
            topDetail={
              session
                ? codec + ' · ' + sound
                : v.operatingRateFps + ' Hz · ' + v.topBitrateMbps + ' Mbps'
            }
            bottomResolution={d.bottomWidth + ' × ' + d.bottomHeight}
            bottomDetail={
              session
                ? codec + ' · Touch input'
                : d.bottomDensity + ' dpi · ' + v.bottomBitrateMbps + ' Mbps'
            }
          />
        </div>
        <section className="column grow session">
          <div className="column start" style={{ gap: 12 }}>
            {session ? (
              <StatusPill label="Dual-Screen Active" tone="green" live />
            ) : error ? (
              <StatusPill
                label={error.code.startsWith('SCRCPY') ? 'Stream stopped' : 'Needs attention'}
                tone="red"
              />
            ) : approval ? (
              <StatusPill label="Waiting for approval" tone="amber" live />
            ) : running ? (
              <StatusPill
                label={s.state === 'Docking' ? 'Starting…' : 'Restoring…'}
                tone="accent"
                live
              />
            ) : ready ? (
              <StatusPill label="Connected" />
            ) : (
              <StatusPill label="Not connected" tone="neutral" />
            )}
            <div className="column" style={{ gap: 4 }}>
              {session ? (
                <>
                  {demo ? <time>00:14:32</time> : <Timer start={session.startedAtMs} />}
                  <span>Session time · {device?.serial}</span>
                </>
              ) : (
                <>
                  <h1>
                    {error?.title ??
                      (approval
                        ? 'Approve this PC on your Ayn Thor'
                        : ready
                          ? 'Ayn Thor is ready'
                          : 'Connect your Ayn Thor')}
                  </h1>
                  {ready ? (
                    <code>
                      {device?.serial}
                      {demo ? ' · USB 3.2' : ' · USB'}
                    </code>
                  ) : (
                    <p>
                      {error?.message ??
                        (approval
                          ? 'Check “Always allow from this computer”, then tap Allow. ThorDDD continues on its own.'
                          : 'Plug in with a USB cable to start dual-screen mode.')}
                    </p>
                  )}
                </>
              )}
            </div>
          </div>
          {error ? (
            <p style={{ padding: '16px 0 24px' }}>{error.hint}</p>
          ) : approval ? (
            <div style={{ height: 28 }} />
          ) : (
            <div style={{ padding: '24px 0 28px' }}>
              {targets(ui).map((m, i) => (
                <div key={i} className="row target">
                  <b>{i + 1}</b>
                  <span className="grow">{i ? 'Bottom' : 'Top'} screen</span>
                  {session && <i />}
                  <code>
                    {rate
                      ? (i
                          ? (demo ? 60 : v.operatingRateFps) + ' fps · ' + rate.bottomMbps
                          : v.operatingRateFps + ' fps · ' + rate.topMbps) + ' Mbps'
                      : resolution(m)}
                  </code>
                </div>
              ))}
            </div>
          )}
          <div className="column start" style={{ gap: 10 }}>
            {error ? (
              <>
                <div className="row" style={{ gap: 10 }}>
                  <Button label="Try Again" minWidth={120} onClick={retry} />
                  <Button
                    label="Switch to Balanced"
                    variant="secondary"
                    onClick={() => ui.preset('Balanced')}
                  />
                </div>
                <Button label="View Diagnostics" variant="link" onClick={() => go('diagnostics')} />
              </>
            ) : approval ? (
              <>
                <Button
                  label="Check Again"
                  variant="secondary"
                  minWidth={210}
                  onClick={() => (demo ? go('ready') : safeCall(() => window.thorddd?.pollDevicesOnce()))}
                />
                <span style={{ width: 300 }}>
                  No prompt? Replug USB, or turn USB debugging off and on again in Developer options.
                </span>
              </>
            ) : session ? (
              <>
                <Button
                  label="End Session"
                  variant="destructive"
                  minWidth={210}
                  onClick={() => (demo ? go('ready') : safeCall(() => window.thorddd?.stopSession()))}
                />
                <div className="row" style={{ gap: 4 }}>
                  <span style={{ paddingRight: 2 }}>Press</span>
                  <Keys />
                  <span style={{ paddingLeft: 2 }}>anytime to stop</span>
                </div>
              </>
            ) : (
              <>
                <Button
                  disabled={
                    !ready ||
                    running ||
                    (s.state === 'Connecting' && s.pendingRecovery?.pendingAndroidRestore)
                  }
                  minWidth={210}
                  onClick={() => (demo ? go('active') : safeCall(() => window.thorddd?.startDock()))}
                />
                {waiting ? (
                  <button className="help" onClick={() => go('onboarding-2')}>
                    Need help connecting?
                  </button>
                ) : (
                  <span>
                    {[sound, v.gamepadUhid && 'Controller', desktop && 'Dedicated desktop']
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                )}
              </>
            )}
          </div>
        </section>
      </Surface>
      <Surface>
        {session ? (
          <>
            <PrefRow
              label="Desktop"
              trailing={
                <span className="detail">
                  {desktop ? 'Dedicated virtual desktop' : 'Current desktop'}
                </span>
              }
            />
            <PrefRow
              label="Audio & input"
              divider
              trailing={
                <span className="detail">
                  {sound}
                  {v.gamepadUhid ? ' · Controller passthrough' : ''}
                </span>
              }
            />
          </>
        ) : (
          <>
            <PrefRow
              label="Auto-dock when plugged in"
              trailing={
                <Toggle
                  label="Auto-dock"
                  disabled={running}
                  on={general.autoDockOnConnect}
                  onChange={(autoDockOnConnect) => ui.update({ general: { autoDockOnConnect } })}
                />
              }
            />
            <PrefRow
              label="Quality preset"
              divider
              trailing={
                <ValueControl
                  name="Quality preset"
                  label={quality}
                  options={running ? undefined : presets}
                  onChange={ui.preset}
                />
              }
            />
          </>
        )}
      </Surface>
    </main>
  );
}
