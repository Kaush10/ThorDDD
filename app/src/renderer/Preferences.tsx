import { Fragment, useState } from 'react';
import { findProfileByName, parseProfileName, PROFILE_NAME_MAX } from '../core/presets';
import { currentAssignment, moveScreen } from '../core/monitor-layout';
import { locksSettings } from '../core/state-machine';
import type { ScreenRole, ThemePreference, UserProfile, WindowsMonitorInfo } from '../core/types';
import { Keys } from './Companion';
import {
  Button,
  PrefRow,
  Segmented,
  Status,
  Surface,
  TextField,
  Toggle,
  ValueControl,
} from './kit';
import {
  audio,
  codecLabel,
  describeArrangement,
  describeStream,
  presets,
  resolveAudioCodec,
  resolveAudioLabel,
  resolvePresetLabel,
  resolveThemeLabel,
  type UI,
} from './model';
import { MonitorCanvas } from './MonitorCanvas';

const icons = [
  <svg
    width="12"
    height="12"
    viewBox="0 0 12 12"
    xmlns="http://www.w3.org/2000/svg"
    style={{ display: 'inline-block', width: '12px', height: '12px', flexShrink: 0 }}
  >
    <rect x="1.5" y="1" width="9" height="5.5" rx="1" fill="none" stroke="#FFFFFF" strokeWidth="1.2" />
    <rect x="3" y="7.5" width="6" height="3.5" rx="0.8" fill="none" stroke="#FFFFFF" strokeWidth="1.2" />
  </svg>,
  <svg
    width="12"
    height="12"
    viewBox="0 0 12 12"
    xmlns="http://www.w3.org/2000/svg"
    style={{ display: 'inline-block', width: '12px', height: '12px', flexShrink: 0 }}
  >
    <rect x="1" y="3" width="7" height="6" rx="1.2" fill="none" stroke="#FFFFFF" strokeWidth="1.2" />
    <path
      d="M8 5.2L11 3.6V8.4L8 6.8"
      fill="none"
      stroke="#FFFFFF"
      strokeWidth="1.2"
      strokeLinejoin="round"
    />
  </svg>,
  <svg
    width="12"
    height="12"
    viewBox="0 0 12 12"
    xmlns="http://www.w3.org/2000/svg"
    style={{ display: 'inline-block', width: '12px', height: '12px', flexShrink: 0 }}
  >
    <path
      d="M3 1.2H9V10.8L6 8.4L3 10.8Z"
      fill="none"
      stroke="#FFFFFF"
      strokeWidth="1.2"
      strokeLinejoin="round"
    />
  </svg>,
  <svg
    width="12"
    height="12"
    viewBox="0 0 12 12"
    xmlns="http://www.w3.org/2000/svg"
    style={{ display: 'inline-block', width: '12px', height: '12px', flexShrink: 0 }}
  >
    <circle cx="6" cy="6" r="2" fill="none" stroke="#FFFFFF" strokeWidth="1.2" />
    <path
      d="M6 1V2.6M6 9.4V11M1 6H2.6M9.4 6H11M2.5 2.5L3.6 3.6M8.4 8.4L9.5 9.5M2.5 9.5L3.6 8.4M8.4 3.6L9.5 2.5"
      fill="none"
      stroke="#FFFFFF"
      strokeWidth="1.2"
      strokeLinecap="round"
    />
  </svg>,
];
const bounds = {
  bottomWidth: [320, 3840],
  bottomHeight: [320, 3840],
  bottomDensity: [100, 640],
  topBitrateMbps: [4, 150],
  bottomBitrateMbps: [2, 100],
} as const;
/** The closest allowed value, so a number that is out of range still does something visible. */
function clamp(name: keyof typeof bounds, value: string) {
  const [min, max] = bounds[name];
  return Math.min(max, Math.max(min, Number(value)));
}
const LOCKED = 'Locked until the session ends';
const panes = ['settings', 'settings-video', 'settings-profiles', 'settings-general'] as const;
export function Preferences({ ui }: { ui: UI }) {
  return (
    <div className="grow row prefs">
      <nav className="column">
        {panes.map((pane, i) => (
          <button
            key={pane}
            className="row"
            aria-pressed={ui.board === pane}
            onClick={() => ui.go(pane)}
          >
            <span className="center">{icons[i]}</span>
            {['Displays', 'Video & Audio', 'Profiles', 'General'][i]}
          </button>
        ))}
      </nav>
      <section
        className="column grow groups"
        inert={ui.board !== 'settings-general' && locksSettings(ui.snapshot.state)}
      >
        {ui.board === 'settings' ? (
          <Displays ui={ui} />
        ) : ui.board === 'settings-video' ? (
          <Video ui={ui} />
        ) : ui.board === 'settings-profiles' ? (
          <Profiles ui={ui} />
        ) : (
          <General ui={ui} />
        )}
      </section>
    </div>
  );
}

function Displays({ ui }: { ui: UI }) {
  const {
    settings: { display: d },
    update,
    monitors,
  } = ui;
  const assignment = currentAssignment(ui);
  const locked = locksSettings(ui.snapshot.state);
  const move = (role: ScreenRole, target: WindowsMonitorInfo) =>
    update({ display: moveScreen(assignment, role, target) });
  const auto = 'Auto-detect';
  const described = describeArrangement(d, monitors);
  const choices = monitors.flatMap((a) =>
    monitors
      .filter((b) => a.id !== b.id)
      .map((b) => ({
        top: a.id,
        bottom: b.id,
        label: `Top ${monitors.indexOf(a) + 1} · Bottom ${monitors.indexOf(b) + 1}`,
      })),
  );
  const field = (name: 'bottomWidth' | 'bottomHeight' | 'bottomDensity', label: string) => (
    <ValueControl
      name={label}
      variant="field"
      width={64}
      label={String(d[name])}
      onChange={(value) => {
        const n = clamp(name, value);
        if (n !== d[name]) update({ display: { [name]: n } });
      }}
    />
  );
  return (
    <>
      <h2>Windows monitor layout</h2>
      <Surface>
        {/* A new canvas when the lock changes, so a drag cannot outlive the start of a session. */}
        <MonitorCanvas
          key={String(locked)}
          monitors={monitors}
          assignment={assignment}
          onMove={move}
        />
        <PrefRow
          label="Arrangement"
          subtitle={
            locked
              ? LOCKED
              : monitors.length > 1
                ? 'Drag a screen or use the arrow keys'
                : 'One monitor. Both screens open side by side.'
          }
          trailing={
            <>
              <ValueControl
                name="Arrangement"
                label={described}
                options={[...new Set([auto, ...choices.map((c) => c.label), described])]}
                onChange={(label) => {
                  const choice = choices.find((c) => c.label === label);
                  if (choice)
                    update({
                      display: {
                        mappingMode: 'manual',
                        topMonitorId: choice.top,
                        bottomMonitorId: choice.bottom,
                        useManualCoordinates: false,
                      },
                    });
                  else if (label === auto)
                    update({ display: { mappingMode: 'auto', useManualCoordinates: false } });
                }}
              />
              <Button
                label="Swap Screens"
                size="regular"
                variant="secondary"
                disabled={locked || assignment.topMonitor.id === assignment.bottomMonitor.id}
                onClick={() => move('top', assignment.bottomMonitor)}
              />
            </>
          }
        />
      </Surface>
      <h2>Bottom screen · Android</h2>
      <Surface>
        <PrefRow
          label="Size override"
          trailing={
            <>
              <span>Width</span> {field('bottomWidth', 'Android width')} <span>Height</span>{' '}
              {field('bottomHeight', 'Android height')}
              <span style={{ width: 24 }}>px</span>
            </>
          }
        />
        <PrefRow
          label="Display density"
          divider
          trailing={
            <>
              {field('bottomDensity', 'Display density')}
              <span style={{ width: 24 }}>dpi</span>
            </>
          }
        />
        <PrefRow
          label="Display ID"
          divider
          trailing={
            <ValueControl
              name="Secondary display ID"
              width={120}
              label={
                d.bottomDisplayIdMode === 'auto' ? 'Auto (4)' : String(d.bottomDisplayIdOverride)
              }
              options={['Auto (4)', ...Array.from({ length: 64 }, (_, i) => String(i + 1))]}
              onChange={(v) =>
                update({
                  display:
                    v === 'Auto (4)'
                      ? { bottomDisplayIdMode: 'auto' }
                      : { bottomDisplayIdMode: 'manual', bottomDisplayIdOverride: Number(v) },
                })
              }
            />
          }
        />
      </Surface>
    </>
  );
}

function Video({ ui }: { ui: UI }) {
  const {
    settings: { stream: v, preset, profiles },
    update,
  } = ui;
  const profile = profiles.find((p) => p.id === preset);
  const field = (key: 'topBitrateMbps' | 'bottomBitrateMbps', label: string) => (
    <>
      <ValueControl
        name={label}
        variant="field"
        width={64}
        label={String(v[key])}
        onChange={(value) => {
          const n = clamp(key, value);
          if (n !== v[key]) update({ stream: { [key]: n } });
        }}
      />
      <span style={{ width: 32 }}>Mbps</span>
    </>
  );
  return (
    <>
      <h2>Quality preset</h2>
      <Segmented
        name="Quality preset"
        options={presets}
        value={resolvePresetLabel(preset, profiles)}
        stretch
        onChange={ui.preset}
      />
      <span className="summary">
        {locksSettings(ui.snapshot.state)
          ? LOCKED
          : (profile
              ? `Profile “${profile.name}”. `
              : preset === 'maximum-99m'
                ? 'Highest fidelity over USB 3. '
                : '') + describeStream(v)}
        .
      </span>
      <h2>Video</h2>
      <Surface>
        <PrefRow
          label="Top screen bitrate"
          trailing={field('topBitrateMbps', 'Top screen bitrate, Mbps')}
        />
        <PrefRow
          label="Bottom screen bitrate"
          divider
          trailing={field('bottomBitrateMbps', 'Bottom screen bitrate, Mbps')}
        />
        <PrefRow
          label="Codec"
          divider
          trailing={
            <Segmented
              name="Codec"
              options={['H.264', 'H.265']}
              value={codecLabel(v)}
              segmentWidth={64}
              onChange={(name) => update({ stream: { videoCodec: name === 'H.264' ? 'h264' : 'h265' } })}
            />
          }
        />
        <PrefRow
          label="Refresh target"
          divider
          trailing={
            <Segmented
              name="Refresh target"
              options={['60 Hz', '120 Hz']}
              value={v.operatingRateFps + ' Hz'}
              segmentWidth={64}
              onChange={(name) => update({ stream: { operatingRateFps: name === '60 Hz' ? 60 : 120 } })}
            />
          }
        />
      </Surface>
      <h2>Audio &amp; input</h2>
      <Surface>
        <PrefRow
          label="Audio"
          trailing={
            <ValueControl
              name="Audio"
              width={120}
              label={resolveAudioLabel(v.audioCodec)}
              options={Object.values(audio)}
              onChange={(name) => {
                const audioCodec = resolveAudioCodec(name);
                if (audioCodec) update({ stream: { audioCodec } });
              }}
            />
          }
        />
        <PrefRow
          label="Controller passthrough"
          divider
          trailing={
            <Toggle
              label="Controller passthrough"
              on={v.gamepadUhid}
              onChange={(gamepadUhid) => update({ stream: { gamepadUhid } })}
            />
          }
        />
        <PrefRow
          label="Use a dedicated virtual desktop"
          divider
          trailing={
            <Toggle
              label="Dedicated desktop"
              on={v.useVirtualDesktop}
              onChange={(useVirtualDesktop) => update({ stream: { useVirtualDesktop } })}
            />
          }
        />
      </Surface>
    </>
  );
}

function Profiles({ ui }: { ui: UI }) {
  const {
    settings: { stream, display, profiles },
    monitors,
    profile,
  } = ui;
  const [draft, setDraft] = useState('');
  const name = parseProfileName(draft);
  const replaced = name && findProfileByName(profiles, name);
  const save = () => {
    if (!name) return;
    profile.save(name);
    setDraft('');
  };
  return (
    <>
      <h2>Save current setup</h2>
      <Surface>
        <div className="row save-profile">
          <TextField
            label="Profile name"
            placeholder="Name this setup, for example a game"
            maxLength={PROFILE_NAME_MAX}
            value={draft}
            onChange={setDraft}
            onEnter={save}
          />
          <Button
            label={replaced ? 'Replace Profile' : 'Save Profile'}
            size="regular"
            variant="secondary"
            disabled={!name}
            onClick={save}
          />
        </div>
      </Surface>
      <span className="summary">
        {locksSettings(ui.snapshot.state)
          ? `${LOCKED}.`
          : draft.trim() && !name
            ? 'That name belongs to a built-in preset. Choose another one.'
            : replaced
              ? `Replaces what “${replaced.name}” stores with the current setup.`
              : `${describeStream(stream)}. Arrangement: ${describeArrangement(display, monitors)}.`}
      </span>
      <h2>Saved profiles</h2>
      <Surface style={{ minHeight: 0, flexShrink: 1 }}>
        <div className="profiles">
          {profiles.length === 0 ? (
            <p>
              Nothing saved yet. Set up Displays and Video &amp; Audio for a game, then save it here.
            </p>
          ) : (
            profiles.map((item, i) => (
              <ProfileRow key={item.id} ui={ui} item={item} divider={i > 0} />
            ))
          )}
        </div>
      </Surface>
    </>
  );
}

function ProfileRow({ ui, item, divider }: { ui: UI; item: UserProfile; divider: boolean }) {
  const { settings, monitors, profile } = ui;
  const [mode, setMode] = useState<'view' | 'rename' | 'delete'>('view');
  // Each mode has its own buttons, so keyboard focus has to be handed to the next set.
  const [returnTo, setReturnTo] = useState<typeof mode>('view');
  const open = (next: 'rename' | 'delete') => {
    setDraft(item.name);
    setReturnTo(next);
    setMode(next);
  };
  const [draft, setDraft] = useState(item.name);
  const name = parseProfileName(draft);
  const holder = name && findProfileByName(settings.profiles, name);
  const free = name && (!holder || holder.id === item.id);
  const view = () => setMode('view');
  const rename = () => {
    if (!free) return;
    if (name !== item.name) profile.rename(item.id, name);
    view();
  };
  const { topBitrateMbps, bottomBitrateMbps, operatingRateFps } = item.stream;
  return (
    <PrefRow
      divider={divider}
      label={
        mode === 'rename' ? (
          <TextField
            label={`New name for ${item.name}`}
            maxLength={PROFILE_NAME_MAX}
            value={draft}
            onChange={setDraft}
            onEnter={rename}
            onEscape={view}
            autoFocus
          />
        ) : (
          item.name
        )
      }
      subtitle={
        mode === 'rename'
          ? free
            ? 'Enter saves, Escape cancels'
            : 'Choose a name no other preset or profile uses'
          : `${topBitrateMbps} / ${bottomBitrateMbps} Mbps · ${operatingRateFps} Hz · ${codecLabel(item.stream)} · ${describeArrangement(item.arrangement, monitors)}`
      }
      trailing={
        mode === 'view' ? (
          <Fragment key="view">
            {settings.preset === item.id ? (
              <Status label="In use" />
            ) : (
              <Button
                label="Use"
                name={`Use ${item.name}`}
                size="regular"
                variant="secondary"
                onClick={() => ui.preset(item.name)}
              />
            )}
            <Button
              label="Rename"
              name={`Rename ${item.name}`}
              variant="plain"
              autoFocus={returnTo === 'rename'}
              onClick={() => open('rename')}
            />
            <Button
              label="Delete"
              name={`Delete ${item.name}`}
              variant="plain"
              autoFocus={returnTo === 'delete'}
              onClick={() => open('delete')}
            />
          </Fragment>
        ) : (
          <Fragment key={mode}>
            <Button
              label="Cancel"
              variant="plain"
              autoFocus={mode === 'delete'}
              onClick={view}
            />
            {mode === 'rename' ? (
              <Button
                label="Save Name"
                size="regular"
                variant="secondary"
                disabled={!free}
                onClick={rename}
              />
            ) : (
              <Button
                label="Delete Profile"
                name={`Delete profile ${item.name}`}
                size="regular"
                variant="destructive"
                onClick={() => profile.remove(item.id)}
              />
            )}
          </Fragment>
        )
      }
    />
  );
}

function General({ ui }: { ui: UI }) {
  const {
    settings: { general: g },
    update,
    isDemoMode,
  } = ui;
  const [exported, setExported] = useState('');
  const exportReport = async () => {
    if (isDemoMode) return;
    try {
      const file = await window.thorddd?.exportDiagnostics();
      if (file) setExported(`Saved ${file}`);
    } catch {
      setExported('Couldn’t save the report. Try another folder.');
    }
  };
  const rows = [
    ['Auto-dock when Ayn Thor connects', 'autoDockOnConnect'],
    ['Keep running in the system tray when closed', 'minimizeToTrayOnClose'],
    ['Launch ThorDDD at Windows sign-in', 'launchAtLogin'],
  ] as const;
  return (
    <>
      <h2>Behavior</h2>
      <Surface>
        {rows.map(([label, key], i) => (
          <PrefRow
            key={key}
            label={label}
            divider={i > 0}
            trailing={
              <Toggle
                label={label}
                on={g[key]}
                onChange={(value) => update({ general: { [key]: value } })}
              />
            }
          />
        ))}
      </Surface>
      <h2>Appearance</h2>
      <Surface>
        <PrefRow
          label="Theme"
          trailing={
            <Segmented
              name="Theme"
              options={['System', 'Light', 'Dark']}
              value={resolveThemeLabel(g.theme)}
              segmentWidth={72}
              onChange={(name) => update({ general: { theme: name.toLowerCase() as ThemePreference } })}
            />
          }
        />
      </Surface>
      <h2>Shortcuts, setup &amp; support</h2>
      <Surface>
        <PrefRow
          label="Emergency stop shortcut"
          subtitle="Active only during a dual-screen session"
          trailing={<Keys />}
        />
        <PrefRow
          label="Setup guide"
          divider
          trailing={
            <Button
              size="regular"
              variant="secondary"
              label="Run Setup Guide Again"
              onClick={() => ui.go('onboarding-1')}
            />
          }
        />
        <PrefRow
          label="Diagnostics report"
          subtitle={exported || 'Serial numbers, user and PC names, and IP addresses are removed'}
          divider
          trailing={
            <Button
              size="regular"
              variant="secondary"
              label="Export Diagnostics"
              onClick={() => void exportReport()}
            />
          }
        />
      </Surface>
    </>
  );
}
