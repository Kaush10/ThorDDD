import { useEffect, useRef, useState } from 'react';
import { elapsed } from '../shared';
import { Button, PrefRow, Status, Surface, Toggle, ValueControl } from './kit';
import { ThorPlate } from './ThorPlate';
import { Checklist, HealthStrip } from './Screens';
import { codecLabel, currentPreset, presetChoices, savedDevice } from '../core/presets';
import { currentDeviceName, dockChoice } from '../core/devices';
import { currentAssignment, describeWindowMode } from '../core/monitor-layout';
import { shortcutLabel, shortcutWarning } from '../core/shortcut';
import { checkDevice, checkReadiness } from '../core/readiness';
import { hasPendingStreams, locksSettings } from '../core/state-machine';
import {
  recoveryBannerKey,
  resolution,
  resolveAudioLabel,
  runCompanionRetry,
  safeCall,
  targets,
  type UI,
} from './model';

export function Keys({ shortcut }: { shortcut: string }) {
  return (
    <>
      {shortcutLabel(shortcut).split('+').map((label) => (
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
    settings: { general, preset, profiles, devices },
    go,
    isDemoMode: demo,
  } = ui;
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [switchingTo, setSwitchingTo] = useState<string | null>(null);
  const switchRequest = useRef(0);
  const retrying = useRef(false);
  const waiting = board === 'waiting';
  const ready = board === 'ready' || board === 'multi-device';
  const approval = board === 'unauthorized';
  const session = s.state === 'ActiveSession' ? s.session : null;
  const error = s.state === 'Error' ? s.error : null;
  const streamError = error?.code.startsWith('SCRCPY');
  const recovery = s.state === 'WaitingForDevice' ? s.pendingRecovery : null;
  const recoveryKey = recoveryBannerKey(recovery, demo);
  const dismissed = recoveryKey !== null && dismissedKey === recoveryKey;
  const banner = waiting && !dismissed && (demo || recovery?.pendingAndroidRestore);
  const device = session?.device ?? ('device' in s ? s.device : null);
  const nickname = device && savedDevice(devices, device.serial)?.nickname;
  const running = s.state === 'Docking' || s.state === 'CleaningUp';
  const busyTitle =
    s.state === 'Docking' ? 'Starting dual-screen mode' : 'Restoring display settings';
  // During a session this is what the streams launched with, not what the next one will use.
  const { stream: v, display, presetLabel: quality } = currentPreset(ui.settings, s);
  const sound = v.audioCodec === 'none' ? 'Audio off' : resolveAudioLabel(v.audioCodec) + ' audio';
  const desktop =
    session?.virtualDesktopActive ??
    (s.state === 'Connecting' &&
      v.useVirtualDesktop &&
      s.toolHealth.virtualDesktopAvailable &&
      !s.pendingRecovery?.pendingDesktopCleanup);
  const details = [v.topBitrateMbps, v.bottomBitrateMbps].map(
    (rate) => `${v.operatingRateFps} Hz · ${rate} Mbps · ${codecLabel(v)}`,
  );
  // Only what the user turned on. With the defaults there is nothing to point out.
  const modes = [
    v.turnScreenOff && 'OLED off',
    describeWindowMode(display, currentAssignment(ui)),
  ].filter(Boolean);
  // Until a session locks the displays, each target opens the pane that sets it.
  const targetOpens = !locksSettings(s.state);
  const Target = targetOpens ? 'button' : 'div';
  const deviceCheck = checkDevice(s);
  const blocked = ready && deviceCheck.level === 'blocked';
  const retryCleanup = s.state === 'Connecting' && hasPendingStreams(s.pendingRecovery);
  const choice = dockChoice(s, switchingTo, devices);
  useEffect(() => {
    if (switchingTo && (choice?.locked || choice?.selected !== switchingTo)) {
      setSwitchingTo(null);
    }
  }, [switchingTo, choice?.locked, choice?.selected]);
  const retry = () => {
    if (demo) {
      go('ready');
      return;
    }
    void runCompanionRetry(s, window.thorddd, retrying);
  };
  const choose = async (serial: string) => {
    const request = ++switchRequest.current;
    setSwitchingTo(serial);
    try {
      await window.thorddd?.selectDevice(serial);
    } catch {
      // The device left before the engine selected it. The live snapshot shows what remains.
    } finally {
      if (switchRequest.current === request) setSwitchingTo(null);
    }
  };
  return (
    <main className="column">
      {banner && (
        <Surface variant="amber" padding={14} gap={12} direction="row">
          <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
            <circle cx="9" cy="9" r="8" fill="var(--amber-dot)" />
            <path
              d="M9 4.8V9.6"
              fill="none"
              stroke="#FFFFFF"
              strokeWidth="1.8"
              strokeLinecap="round"
            />
            <circle cx="9" cy="12.6" r="1.1" fill="#FFFFFF" />
          </svg>
          <div className="column grow" style={{ gap: 2 }}>
            <strong>Reconnect your Ayn Thor to finish cleanup</strong>
            <span className="secondary">
              ThorDDD will reset the bottom screen’s size and density automatically.
            </span>
          </div>
          <Button label="Dismiss" variant="plain" onClick={() => setDismissedKey(recoveryKey)} />
        </Surface>
      )}
      <Surface variant="hero" direction="row" style={{ flexGrow: 1, minHeight: 0 }}>
        <div className="center device">
          <ThorPlate width={banner ? 205 : 246} state={ready ? 'ready' : board} />
        </div>
        <section className="column grow session">
          <div className="column start" style={{ gap: 6 }}>
            {session ? (
              <Status label="Dual-screen active" tone="green" live />
            ) : error ? (
              <Status label={streamError ? 'Stream error' : 'Needs attention'} tone="red" />
            ) : approval ? (
              <Status label="Waiting for approval" tone="amber" live />
            ) : running ? (
              <Status label="In progress" tone="accent" live />
            ) : ready ? (
              <Status label="USB connected" />
            ) : (
              <Status label={deviceCheck.status} tone="neutral" />
            )}
            <div className="column" style={{ gap: 4 }}>
              {session ? (
                <>
                  {demo ? <time>00:14:32</time> : <Timer start={session.startedAtMs} />}
                  <span>Session time · {nickname ?? device?.serial}</span>
                </>
              ) : (
                <>
                  <h1>
                    {running
                      ? busyTitle
                      : (error?.title ??
                        (approval
                          ? 'Approve this PC on your Ayn Thor'
                          : ready
                            ? blocked
                              ? deviceCheck.status
                              : `${nickname ?? 'Ayn Thor'} is ready`
                            : 'Connect your Ayn Thor'))}
                  </h1>
                  {choice ? (
                    <div
                      role="radiogroup"
                      aria-label="Device to dock"
                      aria-busy={switchingTo !== null}
                      aria-disabled={choice.locked}
                      className="column choice"
                    >
                      {choice.options.map(({ serial, name }) => (
                        <label key={serial} className="row" title={serial}>
                          <input
                            type="radio"
                            name="dock-device"
                            checked={serial === choice.selected}
                            disabled={choice.locked}
                            onChange={() => void choose(serial)}
                          />
                          <strong>{name}</strong>
                          <code>{serial}</code>
                        </label>
                      ))}
                    </div>
                  ) : s.state === 'CleaningUp' && s.reason === 'usb-disconnected' ? (
                    <p>{currentDeviceName(s, devices)} disconnected.</p>
                  ) : running ? (
                    <p>Keep your Ayn Thor connected.</p>
                  ) : ready ? (
                    <code>{device?.serial}</code>
                  ) : (
                    <p>
                      {error?.message ??
                        (approval
                          ? 'Check “Always allow from this computer”, then tap Allow. ThorDDD continues on its own.'
                          : deviceCheck.detail)}
                    </p>
                  )}
                </>
              )}
            </div>
          </div>
          {error ? (
            <p className="recovery">
              {streamError && preset === 'balanced'
                ? 'Reconnect to a direct USB 3 port and try again.'
                : error.hint}
            </p>
          ) : approval ? (
            <div style={{ height: 28 }} />
          ) : waiting && !running ? (
            <Checklist
              checks={checkReadiness(ui).filter((c) => c.label !== deviceCheck.label)}
              compact
            />
          ) : (
            <div className="targets">
              {targets(ui).map(({ monitor, number, label }, i) => (
                <Target
                  key={label}
                  className={targetOpens ? 'row target opens' : 'row target'}
                  onClick={targetOpens ? () => go('settings') : undefined}
                >
                  <b aria-label={`Monitor ${number}`}>{number}</b>
                  <span className="column grow">
                    <strong>{label}</strong>
                    <span>{details[i]}</span>
                  </span>
                  <code>
                    {ui.monitors.some((m) => m.id === monitor.id) ? resolution(monitor) : 'Disconnected'}
                  </code>
                </Target>
              ))}
              {modes.length > 0 && <p>{modes.join(' · ')}</p>}
            </div>
          )}
          <div className="column actions">
            {error ? (
              <>
                <div className="row" style={{ gap: 10, width: '100%' }}>
                  <Button label="Try Again" style={{ flexGrow: 1 }} onClick={retry} />
                  {streamError && preset !== 'balanced' && (
                    <Button
                      label="Switch to Balanced"
                      variant="secondary"
                      onClick={() => ui.preset('Balanced')}
                    />
                  )}
                </div>
                <Button label="View Diagnostics" variant="link" onClick={() => go('diagnostics', 'All')} />
              </>
            ) : approval ? (
              <>
                <Button
                  label="Check Again"
                  variant="secondary"
                  style={{ width: '100%' }}
                  onClick={() =>
                    demo ? go('ready') : safeCall(() => window.thorddd?.pollDevicesOnce())
                  }
                />
                <span>
                  No prompt? Reconnect the cable or restart USB debugging in Developer options.
                </span>
              </>
            ) : session ? (
              <>
                <Button
                  label="End Session"
                  leading={<span className="stop" />}
                  variant="destructive"
                  style={{ width: '100%' }}
                  onClick={() =>
                    demo ? go('ready') : safeCall(() => window.thorddd?.stopSession())
                  }
                />
                {session.stopShortcutUnavailable ? (
                  <span className="warn">{shortcutWarning(general.globalStopShortcut)}</span>
                ) : (
                  <div className="row" style={{ gap: 4 }}>
                    <span>Stop with</span>
                    <Keys shortcut={general.globalStopShortcut} />
                  </div>
                )}
              </>
            ) : (
              <>
                <Button
                  label={retryCleanup ? 'Retry Cleanup' : undefined}
                  leading={!retryCleanup && <span className="play" />}
                  disabled={!ready || running || switchingTo !== null || (blocked && !retryCleanup)}
                  style={{ width: '100%' }}
                  onClick={() => {
                    if (demo) return go('active');
                    if (retryCleanup) return safeCall(() => window.thorddd.retryCleanup());
                    if (device) safeCall(() => window.thorddd.startDock(device.serial));
                  }}
                />
                {running ? (
                  choice && <span>Keep your Ayn Thor connected.</span>
                ) : waiting ? (
                  <button className="help" onClick={() => go('onboarding-2')}>
                    Need help connecting?
                  </button>
                ) : (
                  <span>
                    {deviceCheck.level === 'ready'
                      ? [sound, v.gamepadUhid && 'Controller', desktop && 'Dedicated desktop']
                          .filter(Boolean)
                          .join(' · ')
                      : deviceCheck.detail}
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
            <HealthStrip session={session} openLog={(filter) => go('diagnostics', filter)} />
            <PrefRow
              label="Desktop, audio & input"
              divider
              trailing={
                <span className="detail">
                  {desktop ? 'Dedicated virtual desktop' : 'Current desktop'} · {sound}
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
                  label="Auto-dock when plugged in"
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
                  options={running ? undefined : presetChoices(profiles).map((c) => c.label)}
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
