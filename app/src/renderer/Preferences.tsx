import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  codecLabel,
  currentPreset,
  describeStream,
  devicePresetChoices,
  findProfileByName,
  parseNickname,
  parseProfileName,
  PROFILE_LIMIT,
  PROFILE_NAME_MAX,
  QUALITY_PRESETS,
  savedDevice,
} from '../core/presets';
import { currentAssignment, moveScreen, windowModes } from '../core/monitor-layout';
import {
  checkShortcut,
  DEFAULT_STOP_SHORTCUT,
  pressedShortcut,
  SHORTCUT_HINT,
} from '../core/shortcut';
import { locksSettings } from '../core/state-machine';
import type {
  Arrangement,
  PresetId,
  PresetStream,
  ScreenRole,
  ThemePreference,
  UserProfile,
  WindowMode,
  WindowsMonitorInfo,
} from '../core/types';
import type { BackupPreview } from '../shared';
import { Keys } from './Companion';
import {
  Button,
  PrefRow,
  Segmented,
  Surface,
  TextField,
  Toggle,
  ValueControl,
} from './kit';
import {
  audio,
  canHandleKey,
  confirmationClicks,
  describeArrangement,
  editableDevices,
  presets,
  resolveAudioCodec,
  resolveAudioLabel,
  resolveThemeLabel,
  safeCall,
  settingsTiming,
  tabAfterKey,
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
    <rect x="1" y="3" width="10" height="6" rx="1.8" fill="none" stroke="#FFFFFF" strokeWidth="1.2" />
    <path d="M3.4 5V7M8.6 5V7" fill="none" stroke="#FFFFFF" strokeWidth="1.2" strokeLinecap="round" />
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
const panes = [
  'settings',
  'settings-video',
  'settings-profiles',
  'settings-devices',
  'settings-general',
] as const;
export function Preferences({ ui }: { ui: UI }) {
  const locked = ui.board !== 'settings-general' && locksSettings(ui.snapshot.state);
  const [failed, setFailed] = useState<UI['board'] | null>(null);
  const update: UI['update'] = async (patch) => {
    const saved = await ui.update(patch);
    setFailed(saved ? null : ui.board);
    return saved;
  };
  return (
    <div className="grow row prefs">
      <nav className="column">
        <div
          role="tablist"
          aria-label="Preferences"
          aria-orientation="vertical"
          className="column"
          onKeyDown={(event) => {
            const next = tabAfterKey(
              event,
              panes.findIndex((pane) => pane === ui.board),
              panes.length,
            );
            if (next === null) return;
            event.preventDefault();
            // Selection follows focus, as in any tab list.
            (event.currentTarget.children[next] as HTMLElement).focus();
            ui.go(panes[next]!);
          }}
        >
          {panes.map((pane, i) => (
            <button
              key={pane}
              id={`tab-${pane}`}
              role="tab"
              className="row"
              aria-selected={ui.board === pane}
              aria-controls="prefs-panel"
              tabIndex={ui.board === pane ? 0 : -1}
              onClick={() => ui.go(pane)}
            >
              <span className="center">{icons[i]}</span>
              {['Displays', 'Video & Audio', 'Profiles', 'Devices', 'General'][i]}
            </button>
          ))}
        </div>
        <p role="status">
          {!locked && failed === ui.board
            ? 'Could not save this change. Try again.'
            : settingsTiming(ui.board, ui.snapshot.state)}
        </p>
      </nav>
      <section
        id="prefs-panel"
        role="tabpanel"
        aria-labelledby={`tab-${ui.board}`}
        className="column grow groups"
        inert={locked && ui.board === 'settings-devices'}
        aria-disabled={locked}
      >
        {ui.board === 'settings' || ui.board === 'settings-video' ? (
          <fieldset disabled={locked} style={{ display: 'contents' }}>
            {ui.board === 'settings' ? (
              <Displays ui={{ ...ui, update }} />
            ) : (
              <Video ui={{ ...ui, update }} />
            )}
          </fieldset>
        ) : ui.board === 'settings-profiles' ? (
          <Profiles ui={ui} locked={locked} />
        ) : ui.board === 'settings-devices' ? (
          <Devices key={String(locked)} ui={ui} />
        ) : (
          <General ui={ui} />
        )}
      </section>
    </div>
  );
}

function Displays({ ui }: { ui: UI }) {
  const { update, monitors } = ui;
  const { display: d } = currentPreset(ui.settings, ui.snapshot);
  const assignment = currentAssignment(ui);
  const { fullscreen } = assignment;
  const shared = assignment.topMonitor.id === assignment.bottomMonitor.id;
  const missing = [assignment.topMonitor, assignment.bottomMonitor].some(
    (target) => !monitors.some((m) => m.id === target.id),
  );
  const locked = locksSettings(ui.snapshot.state);
  const move = (role: ScreenRole, target: WindowsMonitorInfo) =>
    update({ display: moveScreen(assignment, role, target) });
  const auto = 'Auto-detect';
  const autoId = ui.snapshot.state === 'ActiveSession'
    ? `Auto (${ui.snapshot.session.bottomDisplayId})`
    : 'Auto';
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
      <div className="row between">
        <h2>Windows monitor layout</h2>
        <span>
          {missing
            ? monitors.length ? 'Monitor not connected' : 'No monitors connected'
            : locked
              ? 'In use by this session'
              : monitors.length > 1
                ? 'Drag a screen or use the arrow keys'
                : fullscreen
                  ? 'One monitor. The bottom screen opens in front.'
                  : 'One monitor. Both screens open side by side.'}
        </span>
      </div>
      <Surface>
        {/* A drag belongs to the unlocked desktop geometry it started on. */}
        <MonitorCanvas
          key={JSON.stringify([locked, monitors, d.windowMode])}
          monitors={monitors}
          assignment={assignment}
          onMove={locked ? undefined : move}
        />
        <PrefRow
          style={{ height: 40 }}
          label="Arrangement"
          divider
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
                disabled={locked || shared}
                onClick={() => move('top', assignment.bottomMonitor)}
              />
            </>
          }
        />
        <PrefRow
          label="Window mode"
          divider
          subtitle={
            missing
              ? 'Connect the missing monitor to see both screens.'
              : fullscreen
                ? shared
                  ? 'Both fill one monitor. Press Alt+Tab to switch.'
                  : 'Each screen fills its monitor'
                : 'Each screen opens in a window you can move'
          }
          trailing={
            <Segmented
              name="Window mode"
              options={Object.values(windowModes)}
              value={windowModes[d.windowMode]}
              segmentWidth={88}
              onChange={(name) =>
                update({ display: { windowMode: name.toLowerCase() as WindowMode } })
              }
            />
          }
        />
        <PrefRow
          style={{ height: 40 }}
          label="Keep windows on top"
          divider
          trailing={
            <>
              {fullscreen && <span>Only for windowed streams</span>}
              <Toggle
                label="Keep windows on top"
                on={d.alwaysOnTop}
                disabled={fullscreen}
                onChange={(alwaysOnTop) => update({ display: { alwaysOnTop } })}
              />
            </>
          }
        />
      </Surface>
      <h2>Bottom screen · Android</h2>
      <Surface>
        <PrefRow
          style={{ height: 40 }}
          label="Size and density"
          trailing={
            <>
              <span>Width</span> {field('bottomWidth', 'Android width')} <span>Height</span>{' '}
              {field('bottomHeight', 'Android height')}
              <span style={{ width: 24 }}>px</span>
              {field('bottomDensity', 'Display density')}
              <span>dpi</span>
            </>
          }
        />
        <PrefRow
          style={{ height: 40 }}
          label="Display ID"
          divider
          trailing={
            <ValueControl
              name="Secondary display ID"
              width={120}
              label={d.bottomDisplayIdMode === 'auto' ? autoId : String(d.bottomDisplayIdOverride)}
              options={[autoId, ...Array.from({ length: 64 }, (_, i) => String(i + 1))]}
              onChange={(v) =>
                update({
                  display:
                    v === autoId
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
  const { settings, update } = ui;
  const { stream: v, preset, presetLabel: label } = currentPreset(settings, ui.snapshot);
  const builtIn = QUALITY_PRESETS.find(({ id }) => id === preset);
  const field = (key: 'topBitrateMbps' | 'bottomBitrateMbps', label: string) => (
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
  );
  return (
    <>
      <h2>Quality preset</h2>
      <Segmented
        name="Quality preset"
        options={presets}
        value={label}
        stretch
        onChange={ui.preset}
      />
      <span className="summary">
        {builtIn?.subtitle ?? `Profile “${label}”`}. {describeStream(v)}.
      </span>
      <h2>Video</h2>
      <Surface>
        <PrefRow
          label="Bitrate"
          trailing={
            <>
              <span>Top</span> {field('topBitrateMbps', 'Top screen bitrate, Mbps')}
              <span>Bottom</span> {field('bottomBitrateMbps', 'Bottom screen bitrate, Mbps')}
              <span>Mbps</span>
            </>
          }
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
        <PrefRow
          style={{ height: 54 }}
          label="Turn off handheld screens"
          divider
          subtitle="Reduces heat and OLED burn-in while docked"
          trailing={
            <Toggle
              label="Turn off handheld screens"
              on={v.turnScreenOff}
              onChange={(turnScreenOff) => update({ stream: { turnScreenOff } })}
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

const briefStream = (stream: PresetStream) =>
  `${stream.topBitrateMbps} / ${stream.bottomBitrateMbps} Mbps · ${stream.operatingRateFps} Hz · ${codecLabel(stream)}${stream.turnScreenOff ? ' · Screens off' : ''}`;

/** A chosen window mode comes first and stands in for Auto-detect, because a long row cuts its end. */
const describePlacement = (arrangement: Arrangement, monitors: readonly WindowsMonitorInfo[]) => {
  const place = describeArrangement(arrangement, monitors);
  const { windowMode, alwaysOnTop } = arrangement;
  if (windowMode === 'auto') return alwaysOnTop ? `${place} · On top` : place;
  const mode = windowMode === 'windowed' && alwaysOnTop ? 'Windowed on top' : windowModes[windowMode];
  const chosen = arrangement.mappingMode === 'manual' || arrangement.useManualCoordinates;
  return chosen ? `${mode} · ${place}` : mode;
};

function Profiles({ ui, locked }: { ui: UI; locked: boolean }) {
  const {
    settings: { profiles },
    monitors,
    profile,
  } = ui;
  const { preset, stream, display } = currentPreset(ui.settings, ui.snapshot);
  const [draft, setDraft] = useState('');
  const name = parseProfileName(draft);
  const replaced = name && findProfileByName(profiles, name);
  const full = profiles.length >= PROFILE_LIMIT;
  const canSave = !locked && !!name && (!full || !!replaced);
  // The profiles there were before the last Duplicate. The one that joins them opens for renaming.
  const [before, setBefore] = useState<ReadonlySet<PresetId> | null>(null);
  const save = () => {
    if (!canSave) return;
    setBefore(null);
    profile.save(name);
    setDraft('');
  };
  const duplicate = (id: PresetId) => {
    setBefore(new Set(profiles.map((p) => p.id)));
    profile.duplicate(id);
  };
  return (
    <>
      <h2>Save current setup</h2>
      <Surface>
        <div className="row save-profile" inert={locked}>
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
            disabled={!canSave}
            onClick={save}
          />
        </div>
      </Surface>
      <span className="summary">
        {draft.trim() && !name
          ? 'That name belongs to a built-in preset. Choose another one.'
          : replaced
            ? `Replaces what “${replaced.name}” stores with the current setup.`
            : full
              ? 'Profile limit reached. Replace or delete a profile to make room.'
              : `${describeStream(stream)}. Layout: ${describePlacement(display, monitors)}.`}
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
              <ProfileRow
                key={item.id}
                ui={ui}
                item={item}
                divider={i > 0}
                locked={locked}
                inUse={preset === item.id}
                isCopy={before !== null && !before.has(item.id)}
                duplicate={locked || full ? undefined : duplicate}
              />
            ))
          )}
        </div>
      </Surface>
      <h2>Built-in presets</h2>
      <Surface>
        {QUALITY_PRESETS.map(
          ({ id, label, stream: values }, i) =>
            values && (
              <PrefRow
                key={id}
                style={{ height: 40 }}
                divider={i > 0}
                label={label}
                trailing={
                  <>
                    <span style={{ marginRight: 8 }}>{briefStream(values)}</span>
                    <Button
                      label="Duplicate"
                      name={`Duplicate ${label}`}
                      disabled={locked || full}
                      variant="plain"
                      onClick={() => duplicate(id)}
                    />
                  </>
                }
              />
            ),
        )}
      </Surface>
    </>
  );
}

function ProfileRow({
  ui,
  item,
  divider,
  locked,
  inUse,
  isCopy,
  duplicate,
}: {
  ui: UI;
  item: UserProfile;
  divider: boolean;
  locked: boolean;
  inUse: boolean;
  isCopy: boolean;
  duplicate?: (id: PresetId) => void;
}) {
  const { settings, monitors, profile } = ui;
  const [mode, setMode] = useState<'view' | 'rename' | 'delete'>(isCopy ? 'rename' : 'view');
  if (locked && mode !== 'view') setMode('view');
  // Each mode has its own buttons, so keyboard focus has to be handed to the next set.
  const [returnTo, setReturnTo] = useState<typeof mode>(mode);
  const open = (next: 'rename' | 'delete') => {
    setDraft(item.name);
    setReturnTo(next);
    setMode(next);
  };
  const [draft, setDraft] = useState(item.name);
  const name = mode === 'rename' && parseProfileName(draft);
  const holder = name && findProfileByName(settings.profiles, name);
  const free = name && (!holder || holder.id === item.id);
  const view = () => setMode('view');
  const rename = () => {
    if (!free) return;
    if (name !== item.name) profile.rename(item.id, name);
    view();
  };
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
            ? 'Enter saves, Escape keeps the current name'
            : 'Choose a name no other preset or profile uses'
          : `${briefStream(item.stream)} · ${describePlacement(item.arrangement, monitors)}`
      }
      trailing={
        mode === 'view' ? (
          <Fragment key="view">
            {/* One button for both, so keyboard focus stays put when the profile takes over. */}
            <Button
              label={inUse ? 'In use' : 'Use'}
              name={`Use ${item.name}`}
              pressed={inUse}
              ariaDisabled={locked}
              size="regular"
              variant={inUse ? 'link' : 'secondary'}
              leading={inUse && <i />}
              style={inUse ? { color: 'var(--green)' } : undefined}
              onClick={() => ui.preset(item.name)}
            />
            <Button
              label="Duplicate"
              name={`Duplicate ${item.name}`}
              disabled={!duplicate}
              variant="plain"
              onClick={() => duplicate?.(item.id)}
            />
            <Button
              label="Rename"
              name={`Rename ${item.name}`}
              disabled={locked}
              variant="plain"
              autoFocus={returnTo === 'rename'}
              onClick={() => open('rename')}
            />
            <Button
              label="Delete"
              name={`Delete ${item.name}`}
              disabled={locked}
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

type EditableDevice = ReturnType<typeof editableDevices>[number];

function Devices({ ui }: { ui: UI }) {
  const rows = editableDevices(ui.snapshot, ui.settings.devices);
  return (
    <>
      <h2>Your devices</h2>
      <Surface style={{ minHeight: 0, flexShrink: 1 }}>
        <div className="profiles">
          {rows.length === 0 ? (
            <p>No devices yet. Connect a handheld and allow USB debugging to name it here.</p>
          ) : (
            rows.map((item, i) => (
              <DeviceRow key={item.serial} ui={ui} item={item} divider={i > 0} />
            ))
          )}
        </div>
      </Surface>
      <span className="summary">
        ThorDDD selects a device’s preset when it connects or when you pick it.
      </span>
    </>
  );
}

function DeviceRow({ ui, item, divider }: { ui: UI; item: EditableDevice; divider: boolean }) {
  const { settings, device } = ui;
  const { serial, model, connected } = item;
  const saved = savedDevice(settings.devices, serial);
  const nickname = saved?.nickname ?? null;
  const name = nickname ?? model;
  const preset = saved?.preset;
  const keep = 'Keep current preset';
  const choices = devicePresetChoices(settings.profiles).map(({ id, label }) => ({
    id,
    label: label === keep ? `${label} (saved profile)` : label,
  }));
  const [draft, setDraft] = useState<string | null>(null);
  useEffect(() => setDraft(null), [connected, nickname]);
  // Hands keyboard focus back to Rename, but not when the pane first opens.
  const [renamed, setRenamed] = useState(false);
  const close = () => {
    setDraft(null);
    setRenamed(true);
  };
  const save = () => {
    const next = parseNickname(draft);
    if (next !== nickname) device(serial, { nickname: next });
    close();
  };
  return (
    <PrefRow
      divider={divider}
      label={
        draft === null ? (
          name
        ) : (
          <TextField
            label={`Nickname for ${name}`}
            placeholder={model}
            maxLength={PROFILE_NAME_MAX}
            value={draft}
            onChange={setDraft}
            onEnter={save}
            onEscape={close}
            autoFocus
          />
        )
      }
      subtitle={
        draft === null
          ? serial + (connected ? ' · Connected' : '')
          : 'Leave it empty to use the model name'
      }
      trailing={
        draft === null ? (
          <Fragment key="view">
            <ValueControl
              name={`Preset for ${name}`}
              width={176}
              label={choices.find((c) => c.id === preset)?.label ?? keep}
              options={[keep, ...choices.map((c) => c.label)]}
              onChange={(label) =>
                device(serial, { preset: choices.find((c) => c.label === label)?.id ?? null })
              }
            />
            <Button
              label="Rename"
              name={`Rename ${name}`}
              variant="plain"
              autoFocus={renamed}
              onClick={() => setDraft(nickname ?? '')}
            />
            <Button
              label="Clear"
              name={`Clear nickname and preset for ${name}`}
              variant="plain"
              disabled={!nickname && !preset}
              onClick={() => device(serial, { nickname: null, preset: null })}
            />
          </Fragment>
        ) : (
          <Fragment key="rename">
            <Button label="Cancel" variant="plain" onClick={close} />
            <Button label="Save Name" size="regular" variant="secondary" onClick={save} />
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
  } = ui;
  const locked = locksSettings(ui.snapshot.state);
  const rows = [
    ['Auto-dock when Ayn Thor connects', 'autoDockOnConnect'],
    ['Keep running in the system tray when closed', 'minimizeToTrayOnClose'],
    ['Launch ThorDDD at Windows sign-in', 'launchAtLogin'],
    ['Start minimized to the system tray', 'startMinimized'],
  ] as const;
  return (
    <>
      <h2>Behavior &amp; appearance</h2>
      <Surface>
        {rows.map(([label, key], i) => (
          <PrefRow
            key={key}
            style={{ height: 40 }}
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
        <PrefRow
          style={{ height: 40 }}
          label="Theme"
          divider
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
      <h2>Shortcuts &amp; setup</h2>
      <Surface>
        {/* A recording ends when the session starts. */}
        <StopShortcut key={`shortcut-${locked}`} ui={ui} />
        <PrefRow
          style={{ height: 40 }}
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
        <SettingsBackup ui={ui} />
      </Surface>
    </>
  );
}

function SettingsBackup({ ui: { snapshot, settings, isDemoMode } }: { ui: UI }) {
  const locked = locksSettings(snapshot.state);
  const [busy, setBusy] = useState(false);
  const importing = useRef(false);
  const [confirmation, setConfirmation] = useState<BackupPreview | 'reset' | null>(null);
  const confirming = confirmation === 'reset';
  const preview = confirming ? null : confirmation;
  const [note, setNote] = useState<{ text: string; warn?: boolean; reset?: boolean } | null>(null);
  const [origin, setOrigin] = useState<'export' | 'import' | 'reset'>();
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => setConfirmation(null);
  // Export may finish across a session boundary. An outstanding import may not.
  useLayoutEffect(() => {
    importing.current = false;
    setNote(null);
  }, [locked]);
  // The main process invalidates the preview when settings change or a session starts.
  useLayoutEffect(() => {
    setConfirmation(null);
  }, [settings, locked]);
  useLayoutEffect(() => {
    if (!busy && !confirmation && document.activeElement === document.body)
      trigger.current?.focus();
  }, [busy, confirmation]);
  const run = async (action: () => Promise<void>) => {
    if (isDemoMode) return;
    setBusy(true);
    setNote(null);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  };
  const exportSettings = async () => {
    setOrigin('export');
    try {
      const file = await window.thorddd.exportSettings();
      if (!file) return;
      if (typeof file !== 'string') setNote({ text: file.error, warn: true });
      else setNote({ text: `Saved ${file}` });
    } catch {
      setNote({ text: 'Could not save the backup. Try another folder.', warn: true });
    }
  };
  const importSettings = async () => {
    setOrigin('import');
    importing.current = true;
    try {
      const chosen = await window.thorddd.importSettings();
      if (!importing.current || !chosen) return;
      if ('error' in chosen) setNote({ text: chosen.error, warn: true });
      else if (chosen.summary) setConfirmation(chosen);
      else setNote({ text: `${chosen.file} matches your current settings` });
    } catch {
      if (importing.current)
        setNote({ text: 'Could not open the backup. Try importing it again.', warn: true });
    }
  };
  const restore = async ({ file }: BackupPreview) => {
    const ok = await safeCall(() => window.thorddd.restoreSettings());
    close();
    setNote(
      ok
        ? { text: `Restored ${file}` }
        : { text: 'Could not restore the backup. Import it again.', warn: true },
    );
  };
  const reset = async () => {
    const ok = await safeCall(() => window.thorddd.resetSettings());
    close();
    setNote(
      ok
        ? { text: 'All settings are back to their defaults', reset: true }
        : { text: 'Could not save the defaults. Try resetting again.', warn: true, reset: true },
    );
  };
  const backupNote = note?.reset ? null : note;
  const resetNote = note?.reset ? note : null;
  const backupRow = (
    <PrefRow
      divider
      style={{ height: 'auto', minHeight: 56, paddingBlock: 10 }}
      label={preview ? `Restore ${preview.file}?` : 'Settings backup'}
      subtitle={
        <span
          role="status"
          className={backupNote?.warn ? 'wrap warn' : 'wrap'}
          title={preview?.summary}
        >
          {preview?.summary ??
            backupNote?.text ??
            (locked
              ? 'Import is locked until the session ends'
              : 'Profiles, devices and preferences in one file')}
        </span>
      }
      trailing={
        preview ? (
          <Fragment key="preview">
            <Button label="Cancel" variant="plain" autoFocus disabled={busy} onClick={close} />
            <Button
              label="Restore"
              name={`Restore settings from ${preview.file}`}
              size="regular"
              variant="secondary"
              disabled={busy}
              onClick={() => void run(() => restore(preview))}
            />
          </Fragment>
        ) : (
          <Fragment key="view">
            <Button
              label="Export…"
              ref={origin === 'export' ? trigger : undefined}
              name="Export settings…"
              size="regular"
              variant="secondary"
              disabled={busy || confirming}
              onClick={() => void run(exportSettings)}
            />
            <Button
              label="Import…"
              name="Import settings…"
              size="regular"
              variant="secondary"
              disabled={locked || busy || confirming}
              ref={origin === 'import' ? trigger : undefined}
              onClick={() => void run(importSettings)}
            />
          </Fragment>
        )
      }
    />
  );
  const resetRow = (
    <PrefRow
      divider
      label={confirming ? 'Reset all settings?' : 'Reset to defaults'}
      subtitle={
        <span role="status" className={resetNote?.warn ? 'warn' : undefined}>
          {confirming
            ? 'Deletes saved profiles and device names. No undo.'
            : (resetNote?.text ??
              (locked
                ? 'Locked until the session ends'
                : 'Clears profiles, device names and preferences'))}
        </span>
      }
      trailing={
        confirming ? (
          <Fragment key="confirm">
            <Button label="Cancel" variant="plain" autoFocus disabled={busy} onClick={close} />
            <Button
              label="Reset All Settings"
              size="regular"
              variant="destructive"
              disabled={busy}
              onClick={() => void run(reset)}
            />
          </Fragment>
        ) : (
          <Button
            key="view"
            label="Reset…"
            name="Reset to defaults…"
            size="regular"
            variant="secondary"
            disabled={locked || busy}
            ref={origin === 'reset' ? trigger : undefined}
            onClick={() => {
              setOrigin('reset');
              setNote(null);
              setConfirmation('reset');
            }}
          />
        )
      }
    />
  );
  return (
    <div
      style={{ display: 'contents' }}
      {...confirmationClicks}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && confirmation && !busy && canHandleKey(e.nativeEvent)) close();
      }}
    >
      {backupRow}
      {resetRow}
    </div>
  );
}

function StopShortcut({ ui: { settings, snapshot, update } }: { ui: UI }) {
  const saved = settings.general.globalStopShortcut;
  const locked = locksSettings(snapshot.state);
  const unavailable =
    snapshot.state === 'ActiveSession' && snapshot.session.stopShortcutUnavailable;
  // What to press next while recording, or null when not recording.
  const [prompt, setPrompt] = useState<string | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  const recording = prompt !== null;
  const warning = saveFailed
    ? 'Could not save the shortcut. Try again.'
    : unavailable
      ? 'This shortcut is unavailable'
      : null;
  const change = useRef<HTMLButtonElement>(null);
  const save = async (globalStopShortcut: string) => {
    setPrompt(null);
    if (globalStopShortcut !== saved) {
      const ok = await update({ general: { globalStopShortcut } });
      setSaveFailed(!ok);
    }
  };
  const record = (e: React.KeyboardEvent) => {
    if (!recording || e.key === 'Tab' || e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    // Holding Enter on Change keeps sending it.
    if (e.repeat) return;
    if (e.key === 'Escape') return setPrompt(null);
    const { shortcut, reason } = checkShortcut(pressedShortcut(e));
    if (shortcut) save(shortcut);
    else setPrompt(reason);
  };
  return (
    <PrefRow
      label="Emergency stop shortcut"
      subtitle={
        <span
          role="status"
          className={warning || (recording && prompt !== SHORTCUT_HINT) ? 'warn' : undefined}
        >
          {prompt ??
            warning ??
            (locked ? 'Locked until the session ends' : 'Active only during a dual-screen session')}
        </span>
      }
      trailing={
        <div className="row shortcut" onKeyDown={record} onBlur={() => setPrompt(null)}>
          {recording ? (
            // Clicking the prompt keeps the focus that recording depends on.
            <span className="listening" onMouseDown={(e) => e.preventDefault()}>
              Press keys…
            </span>
          ) : (
            <Keys shortcut={saved} />
          )}
          {!recording && saved !== DEFAULT_STOP_SHORTCUT && (
            <Button
              label="Reset"
              name="Reset emergency stop shortcut"
              variant="plain"
              disabled={locked}
              onClick={() => {
                save(DEFAULT_STOP_SHORTCUT);
                change.current?.focus();
              }}
            />
          )}
          {/* One button for both, so keyboard focus stays put and every key press lands here. */}
          <Button
            ref={change}
            label={recording ? 'Cancel' : 'Change'}
            name={recording ? 'Cancel recording' : 'Change emergency stop shortcut'}
            size="regular"
            variant="secondary"
            minWidth={72}
            disabled={locked}
            onClick={() => {
              setSaveFailed(false);
              setPrompt(recording ? null : SHORTCUT_HINT);
            }}
          />
        </div>
      }
    />
  );
}
