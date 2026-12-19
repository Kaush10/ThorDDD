import { useContext } from 'react';
import { Theme } from './kit';
export function ThorPlate({
  state = 'ready',

  width = 280,
  topResolution = '1920 × 1080',
  topDetail = '120 Hz · 99 Mbps',
  bottomResolution = '720 × 1920',
  bottomDetail = '200 dpi · 48 Mbps',
  style,
}: {
  state?: 'standby' | 'ready' | 'active' | 'approval';

  width?: number;
  topResolution?: string;
  topDetail?: string;
  bottomResolution?: string;
  bottomDetail?: string;
} & { style?: React.CSSProperties }) {
  const s = width / 280;
  const p = (n: number) => Math.round(n * s * 10) / 10;
  const theme = useContext(Theme);
  const dark = theme === 'dark';
  const shell = dark ? 'var(--color-dark-device-shell)' : 'var(--color-light-device-shell)';
  const glassOff = dark ? 'var(--color-dark-device-glass)' : 'var(--color-light-device-glass)';
  const live = state === 'active';
  const on = state === 'ready' || state === 'active';
  const glass = live
    ? 'linear-gradient(160deg, #10304F 0%, #0B1A2B 52%, #0A0D12 100%)'
    : on
      ? 'linear-gradient(180deg, #17191E 0%, #0C0C0E 100%)'
      : glassOff;
  const liveRing = live
    ? `inset 0 0 0 ${p(1.5)}px rgba(48, 209, 88, 0.60)`
    : 'inset 0 0 0 1px rgba(255,255,255,0.04)';
  const mono = 'var(--font-mono)';
  const control = {
    background: 'rgba(255,255,255,0.07)',
    boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.06)',
  };
  const caption = (label: string) => (
    <div style={{ display: 'flex', alignItems: 'center', gap: p(5) }}>
      {live && <div style={{ width: p(5), height: p(5), borderRadius: 99, background: '#30D158' }} />}
      <span
        style={{
          fontFamily: mono,
          fontSize: p(9),
          lineHeight: `${p(12)}px`,
          letterSpacing: '0.10em',
          fontWeight: 600,
          color: live ? 'rgba(48, 209, 88, 0.95)' : 'rgba(255,255,255,0.50)',
        }}
      >
        {label}
      </span>
    </div>
  );
  const standbyLabel = (
    <span
      style={{
        fontFamily: 'var(--font-ui)',
        fontSize: p(11),
        lineHeight: `${p(14)}px`,
        color: 'rgba(255,255,255,0.28)',
      }}
    >
      Standby
    </span>
  );
  const detailParts = bottomDetail.split(' · ');
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        width,
        flexShrink: 0,
        ...style,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignSelf: 'stretch',
          padding: p(12),
          borderRadius: p(18),
          background: shell,
          boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.10), inset 0 0 0 1px rgba(255,255,255,0.05)',
        }}
      >
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            justifyContent: state === 'approval' || state === 'standby' ? 'center' : 'space-between',
            alignItems: state === 'approval' || state === 'standby' ? 'center' : 'flex-start',
            width: p(256),
            height: p(144),
            padding: p(12),
            boxSizing: 'border-box',
            borderRadius: p(8),
            background: glass,
            boxShadow: liveRing,
          }}
        >
          {state === 'standby' && standbyLabel}
          {on && caption('TOP')}
          {on && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: p(2) }}>
              <span
                style={{
                  fontFamily: mono,
                  fontSize: p(15),
                  lineHeight: `${p(20)}px`,
                  fontWeight: 600,
                  color: 'rgba(255,255,255,0.94)',
                }}
              >
                {topResolution}
              </span>
              <span
                style={{
                  fontFamily: mono,
                  fontSize: p(10),
                  lineHeight: `${p(14)}px`,
                  color: 'rgba(255,255,255,0.55)',
                }}
              >
                {topDetail}
              </span>
            </div>
          )}
          {state === 'approval' && (
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: p(7),
                width: p(176),
                padding: p(11),
                boxSizing: 'border-box',
                borderRadius: p(9),
                background: '#2A2B30',
                boxShadow: '0 4px 14px rgba(0,0,0,0.5)',
              }}
            >
              <span
                style={{
                  fontFamily: 'var(--font-ui)',
                  fontSize: p(10),
                  lineHeight: `${p(13)}px`,
                  fontWeight: 600,
                  color: 'rgba(255,255,255,0.94)',
                }}
              >
                Allow USB debugging?
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: p(5) }}>
                <div style={{ width: p(8), height: p(8), borderRadius: p(2), background: '#0A84FF' }} />
                <span
                  style={{
                    fontFamily: 'var(--font-ui)',
                    fontSize: p(8),
                    lineHeight: `${p(10)}px`,
                    color: 'rgba(255,255,255,0.70)',
                  }}
                >
                  Always allow from this computer
                </span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: p(12) }}>
                <span
                  style={{
                    fontFamily: 'var(--font-ui)',
                    fontSize: p(8.5),
                    lineHeight: `${p(11)}px`,
                    fontWeight: 600,
                    color: 'rgba(255,255,255,0.50)',
                  }}
                >
                  Cancel
                </span>
                <span
                  style={{
                    fontFamily: 'var(--font-ui)',
                    fontSize: p(8.5),
                    lineHeight: `${p(11)}px`,
                    fontWeight: 600,
                    color: '#409CFF',
                  }}
                >
                  Allow
                </span>
              </div>
            </div>
          )}
        </div>
      </div>
      <div
        style={{
          width: p(212),
          height: p(7),
          borderRadius: p(3),
          background: 'linear-gradient(180deg, #121316 0%, #2A2B30 100%)',
        }}
      />
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          alignSelf: 'stretch',
          height: p(148),
          paddingTop: p(12),
          paddingLeft: p(22),
          paddingRight: p(22),
          boxSizing: 'border-box',
          borderRadius: `${p(16)}px ${p(16)}px ${p(26)}px ${p(26)}px`,
          background: shell,
          boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.08), inset 0 0 0 1px rgba(255,255,255,0.05)',
        }}
      >
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: p(18),
            width: p(40),
            paddingTop: p(6),
          }}
        >
          <div style={{ width: p(30), height: p(30), borderRadius: 99, ...control }} />
          <div style={{ position: 'relative', width: p(26), height: p(26) }}>
            <div
              style={{
                position: 'absolute',
                left: p(9),
                top: 0,
                width: p(8),
                height: p(26),
                borderRadius: p(2),
                ...control,
              }}
            />
            <div
              style={{
                position: 'absolute',
                left: 0,
                top: p(9),
                width: p(26),
                height: p(8),
                borderRadius: p(2),
                ...control,
              }}
            />
          </div>
        </div>
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            justifyContent: state === 'standby' || state === 'approval' ? 'center' : 'space-between',
            alignItems: state === 'standby' || state === 'approval' ? 'center' : 'flex-start',
            width: p(110),
            height: p(122),
            padding: p(10),
            boxSizing: 'border-box',
            borderRadius: p(7),
            background: state === 'approval' ? glassOff : glass,
            boxShadow: liveRing,
          }}
        >
          {state === 'standby' && standbyLabel}
          {on && caption('BOTTOM')}
          {on && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: p(2) }}>
              <span
                style={{
                  fontFamily: mono,
                  fontSize: p(12),
                  lineHeight: `${p(16)}px`,
                  fontWeight: 600,
                  color: 'rgba(255,255,255,0.94)',
                }}
              >
                {bottomResolution}
              </span>
              {detailParts.map((d) => (
                <span
                  key={d}
                  style={{
                    fontFamily: mono,
                    fontSize: p(10),
                    lineHeight: `${p(13)}px`,
                    color: 'rgba(255,255,255,0.55)',
                  }}
                >
                  {d}
                </span>
              ))}
            </div>
          )}
        </div>
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: p(16),
            width: p(40),
            paddingTop: p(4),
          }}
        >
          <div style={{ position: 'relative', width: p(32), height: p(32) }}>
            <div
              style={{
                position: 'absolute',
                left: p(12),
                top: 0,
                width: p(9),
                height: p(9),
                borderRadius: 99,
                ...control,
              }}
            />
            <div
              style={{
                position: 'absolute',
                left: 0,
                top: p(11.5),
                width: p(9),
                height: p(9),
                borderRadius: 99,
                ...control,
              }}
            />
            <div
              style={{
                position: 'absolute',
                left: p(23),
                top: p(11.5),
                width: p(9),
                height: p(9),
                borderRadius: 99,
                ...control,
              }}
            />
            <div
              style={{
                position: 'absolute',
                left: p(12),
                top: p(23),
                width: p(9),
                height: p(9),
                borderRadius: 99,
                ...control,
              }}
            />
          </div>
          <div style={{ width: p(30), height: p(30), borderRadius: 99, ...control }} />
        </div>
      </div>
      <div
        style={{
          width: p(250),
          height: p(10),
          borderRadius: '50%',
          background: dark
            ? 'radial-gradient(50% 50% at 50% 0%, rgba(0,0,0,0.55) 0%, rgba(0,0,0,0) 100%)'
            : 'radial-gradient(50% 50% at 50% 0%, rgba(0,0,0,0.14) 0%, rgba(0,0,0,0) 100%)',
        }}
      />
    </div>
  );
}
