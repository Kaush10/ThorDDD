import { QUALITY_PRESET_MAP } from '../core/presets';
import type { ThemePreference } from '../core/types';
import { Keys } from './Companion';
import { Button, PrefRow, Segmented, Surface, Toggle, ValueControl } from './kit';
import { audio, presets, resolution, targets, type UI } from './model';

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
const panes = ['settings', 'settings-video', 'settings-general'] as const;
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
            {['Displays', 'Video & Audio', 'General'][i]}
          </button>
        ))}
      </nav>
      <section
        className="column grow groups"
        inert={
          ui.board !== 'settings-general' &&
          ['Docking', 'ActiveSession', 'CleaningUp'].includes(ui.snapshot.state)
        }
      >
        {ui.board === 'settings' ? (
          <Displays ui={ui} />
        ) : ui.board === 'settings-video' ? (
          <Video ui={ui} />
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
  const [top, bottom] = targets(ui);
  const auto = 'Auto-detect (Recommended)';
  const choices = monitors.flatMap((a) =>
    monitors
      .filter((b) => a.id !== b.id)
      .map((b) => ({
        top: a.id,
        bottom: b.id,
        label: monitors.indexOf(a) + 1 + ' → ' + (monitors.indexOf(b) + 1),
      })),
  );
  const assign = (topMonitorId: string, bottomMonitorId: string) =>
    update({
      display: { mappingMode: 'manual', topMonitorId, bottomMonitorId, useManualCoordinates: false },
    });
  const displayId = d.bottomDisplayIdMode === 'auto' ? 4 : d.bottomDisplayIdOverride;

  const field = (name: 'bottomWidth' | 'bottomHeight' | 'bottomDensity') => (
    <ValueControl
      name={name}
      variant="field"
      width={64}
      label={String(d[name])}
      onChange={(value) => {
        const [min, max] = bounds[name];
        const n = Number(value);
        if (n >= min && n <= max && n !== d[name]) update({ display: { [name]: n } });
      }}
    />
  );
  return (
    <>
      <h2>Windows monitor layout</h2>
      <Surface>
        <div className="column center stack">
          {[top, bottom].map((m, i) => (
            <div key={i} className="column">
              <b>
                {monitors.indexOf(m) + 1} · {i ? 'Bottom' : 'Top screen'}
              </b>
              <code>{resolution(m)}</code>
            </div>
          ))}
        </div>
        <PrefRow
          label="Arrangement"
          trailing={
            <>
              <ValueControl
                name="Arrangement"
                label={
                  d.mappingMode === 'auto'
                    ? auto
                    : (choices.find((c) => c.top === top.id && c.bottom === bottom.id)?.label ?? auto)
                }
                options={[auto, ...choices.map((c) => c.label)]}
                onChange={(label) => {
                  const pair = choices.find((c) => c.label === label);
                  if (pair) assign(pair.top, pair.bottom);
                  else update({ display: { mappingMode: 'auto', useManualCoordinates: false } });
                }}
              />
              <Button
                label="Swap Screens"
                size="regular"
                variant="secondary"
                disabled={top.id === bottom.id}
                onClick={() => assign(bottom.id, top.id)}
              />
            </>
          }
        />
      </Surface>
      <h2>Lower display · Android Display {displayId}</h2>
      <Surface>
        <PrefRow
          label="Resolution"
          trailing={
            <>
              {field('bottomWidth')}×{field('bottomHeight')}
              <span style={{ width: 24 }}>px</span>
            </>
          }
        />
        <PrefRow
          label="Display density"
          divider
          trailing={
            <>
              {field('bottomDensity')}
              <span style={{ width: 24 }}>dpi</span>
            </>
          }
        />
        <PrefRow
          label="Secondary display ID"
          divider
          trailing={
            <ValueControl
              name="Secondary display ID"
              width={120}
              label={d.bottomDisplayIdMode === 'auto' ? 'Auto (4)' : String(displayId)}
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
    settings: { stream: v, preset },
    update,
  } = ui;
  const codec = v.videoCodec === 'h264' ? 'H.264' : 'H.265';
  const field = (key: 'topBitrateMbps' | 'bottomBitrateMbps') => (
    <>
      <ValueControl
        name={key}
        variant="field"
        width={64}
        label={String(v[key])}
        onChange={(value) => {
          const [min, max] = bounds[key];
          const n = Number(value);
          if (n >= min && n <= max && n !== v[key]) update({ stream: { [key]: n } });
        }}
      />
      <span style={{ width: 32 }}>Mbps</span>
    </>
  );
  return (
    <>
      <h2>Quality preset</h2>
      <Segmented
        options={presets}
        value={QUALITY_PRESET_MAP[preset].label}
        stretch
        onChange={ui.preset}
      />
      <span style={{ paddingLeft: 4 }}>
        {preset === 'maximum-99m' ? 'Highest fidelity over USB 3. ' : ''}Top {v.topBitrateMbps} Mbps,
        bottom {v.bottomBitrateMbps} Mbps, {codec} at {v.operatingRateFps} Hz.
      </span>
      <h2>Video</h2>
      <Surface>
        <PrefRow label="Top screen bitrate" trailing={field('topBitrateMbps')} />
        <PrefRow label="Bottom screen bitrate" divider trailing={field('bottomBitrateMbps')} />
        <PrefRow
          label="Codec"
          divider
          trailing={
            <Segmented
              options={['H.264', 'H.265']}
              value={codec}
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
              label={audio[v.audioCodec]}
              options={Object.values(audio)}
              onChange={(name) =>
                update({
                  stream: {
                    audioCodec: (Object.keys(audio) as (keyof typeof audio)[]).find(
                      (key) => audio[key] === name,
                    ),
                  },
                })
              }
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

function General({ ui }: { ui: UI }) {
  const {
    settings: { general: g },
    update,
  } = ui;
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
              options={['System', 'Light', 'Dark']}
              value={g.theme[0]!.toUpperCase() + g.theme.slice(1)}
              segmentWidth={72}
              onChange={(name) => update({ general: { theme: name.toLowerCase() as ThemePreference } })}
            />
          }
        />
      </Surface>
      <h2>Shortcuts &amp; setup</h2>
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
      </Surface>
    </>
  );
}
