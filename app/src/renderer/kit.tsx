import { createContext, memo, useContext } from 'react';
import { canHandleKey, type LogStore } from './model';
export const Theme = createContext<'light' | 'dark'>('light');
export const LogsContext = createContext<LogStore | null>(null);
export const AppIcon = memo(function AppIcon({
  size = 64,
  variant = 'color',
  glyphColor = '#1D1D1F',
  style,
}: {
  size?: number;
  variant?: 'color' | 'glyph';
  glyphColor?: string;
} & { style?: React.CSSProperties }) {
  const small = size < 24;
  // At 16px every edge lands on a whole pixel (16 units), so the two screens keep a clean gap row.
  const px16 = size === 16;
  if (variant === 'glyph') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 256 256"
        fill="none"
        style={{ flexShrink: 0, ...style }}
      >
        {px16 ? (
          <>
            <rect x="16" y="16" width="224" height="128" rx="32" fill={glyphColor} />
            <rect x="48" y="160" width="160" height="80" rx="24" fill={glyphColor} />
          </>
        ) : (
          <>
            <rect x="20" y="24" width="216" height="126" rx="26" fill={glyphColor} />
            <rect
              x="54"
              y={small ? 168 : 172}
              width="148"
              height={small ? 70 : 62}
              rx="20"
              fill={glyphColor}
            />
          </>
        )}
      </svg>
    );
  }
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 256 256"
      fill="none"
      style={{ flexShrink: 0, ...style }}
    >
      <defs>
        <linearGradient
          id="thorChassis"
          x1="128"
          y1="12"
          x2="128"
          y2="244"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" stopColor="#2C2E33" />
          <stop offset="1" stopColor="#131417" />
        </linearGradient>
        <linearGradient
          id="thorLower"
          x1="128"
          y1="154"
          x2="128"
          y2="208"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" stopColor="#2997FF" />
          <stop offset="1" stopColor="#0071E3" />
        </linearGradient>
      </defs>
      {px16 ? (
        <>
          <rect x="16" y="16" width="224" height="224" rx="52" fill="url(#thorChassis)" />
          <rect x="48" y="48" width="160" height="96" rx="16" fill="#F5F5F7" />
          <rect x="64" y="160" width="128" height="48" rx="12" fill="url(#thorLower)" />
        </>
      ) : (
        <>
          <rect x="12" y="12" width="232" height="232" rx="54" fill="url(#thorChassis)" />
          <rect
            x="13"
            y="13"
            width="230"
            height="230"
            rx="53"
            stroke="rgba(255,255,255,0.12)"
            strokeWidth="2"
          />
          <rect
            x={small ? 40 : 46}
            y={small ? 40 : 44}
            width={small ? 176 : 164}
            height={small ? 100 : 92}
            rx="14"
            fill="#F5F5F7"
          />
          {!small && <rect x="98" y="144" width="60" height="4" rx="2" fill="rgba(255,255,255,0.30)" />}
          <rect
            x={small ? 62 : 68}
            y={small ? 154 : 156}
            width={small ? 132 : 120}
            height={small ? 62 : 52}
            rx="12"
            fill="url(#thorLower)"
          />
        </>
      )}
    </svg>
  );
});

const BUTTON_COLORS = {
  fill: 'var(--accent-fill)',
  onAccent: 'var(--on-accent)',
  text: 'var(--text-primary)',
  text2: 'var(--text-secondary)',
  hairline: 'var(--hairline)',
  redBg: 'var(--red-bg)',
  red: 'var(--red)',
} as const;
const BUTTON_FILLS_LIGHT: Record<'primary' | 'secondary' | 'destructive' | 'plain' | 'link', React.CSSProperties> = {
  primary: { background: BUTTON_COLORS.fill, color: BUTTON_COLORS.onAccent },
  secondary: {
    background: 'var(--surface)',
    color: BUTTON_COLORS.text,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: BUTTON_COLORS.hairline,
    boxShadow: '0 1px 1px rgba(0,0,0,0.04)',
  },
  destructive: { background: BUTTON_COLORS.redBg, color: BUTTON_COLORS.red },
  plain: { color: BUTTON_COLORS.text2 },
  link: { color: 'var(--accent-text)' },
};
const BUTTON_FILLS_DARK: Record<'primary' | 'secondary' | 'destructive' | 'plain' | 'link', React.CSSProperties> = {
  ...BUTTON_FILLS_LIGHT,
  secondary: {
    background: 'var(--hover)',
    color: BUTTON_COLORS.text,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: BUTTON_COLORS.hairline,
    boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.04)',
  },
};

export function Button({
  label = 'Start Dual-Screen',
  variant = 'primary',
  size = 'large',
  disabled = false,
  minWidth = 0,
  leading,
  name,
  pressed,
  ariaDisabled,
  autoFocus,
  ref,
  onClick,
  style,
}: {
  label?: string;
  variant?: 'primary' | 'secondary' | 'destructive' | 'plain' | 'link';
  size?: 'large' | 'regular';
  disabled?: boolean;
  minWidth?: number;
  leading?: React.ReactNode;
  /** The accessible name, when the label alone does not say what the button acts on. */
  name?: string;
  pressed?: boolean;
  ariaDisabled?: boolean;
  autoFocus?: boolean;
  ref?: React.Ref<HTMLButtonElement>;
} & { onClick: () => void; style?: React.CSSProperties }) {
  const dark = useContext(Theme) === 'dark';
  const large = size === 'large';
  const textOnly = variant === 'plain' || variant === 'link';
  const fills = dark ? BUTTON_FILLS_DARK : BUTTON_FILLS_LIGHT;
  return (
    <button
      ref={ref}
      aria-label={name}
      aria-pressed={pressed}
      aria-disabled={ariaDisabled}
      autoFocus={autoFocus}
      disabled={disabled}
      onClick={ariaDisabled ? undefined : onClick}
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        flexShrink: 0,
        boxSizing: 'border-box',
        height: textOnly ? 'auto' : large ? 38 : 30,
        minWidth: minWidth || undefined,
        paddingInline: textOnly ? 0 : large ? 20 : 12,
        // A taller target to click that takes no more room in the layout.
        ...(textOnly && { paddingBlock: 4, marginBlock: -4, outlineOffset: 3 }),
        borderRadius: 'var(--radius-button)',
        opacity: disabled ? 0.4 : undefined,
        ...fills[variant],
        ...style,
      }}
    >
      {leading}
      <span
        style={{
          fontFamily: 'var(--font-ui)',
          fontSize: 13,
          lineHeight: '18px',
          fontWeight: variant === 'plain' ? 400 : 600,
          whiteSpace: 'nowrap',
        }}
      >
        {label}
      </span>
    </button>
  );
}

export function Status({
  label,
  tone = 'green',
  live = false,
}: {
  label: string;
  tone?: 'green' | 'amber' | 'red' | 'accent' | 'neutral';
  live?: boolean;
}) {
  const color = tone === 'neutral' ? 'text-secondary' : tone === 'accent' ? 'accent-text' : tone;
  return (
    <div className="row status" role="status" style={{ color: `var(--${color})` }}>
      <i className={live ? 'live' : undefined} />
      {label}
    </div>
  );
}

export function Toggle({
  on = true,
  disabled = false,
  onChange,
  label,
  style,
}: {
  on?: boolean;
  disabled?: boolean;
} & { onChange: (value: boolean) => void; label: string; style?: React.CSSProperties }) {
  const dark = useContext(Theme) === 'dark';
  const track = on ? 'var(--accent)' : dark ? 'rgba(120, 120, 128, 0.36)' : 'rgba(120, 120, 128, 0.20)';
  return (
    <button
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={() => onChange(!on)}
      disabled={disabled}
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: on ? 'flex-end' : 'flex-start',
        flexShrink: 0,
        width: 36,
        height: 20,
        padding: 2,
        boxSizing: 'border-box',
        borderRadius: 'var(--radius-pill)',
        background: track,
        opacity: disabled ? 0.4 : undefined,
        ...style,
      }}
    >
      <div
        style={{
          width: 16,
          height: 16,
          borderRadius: 'var(--radius-pill)',
          background: '#FFFFFF',
          boxShadow: '0 1px 2px rgba(0,0,0,0.20), 0 0 0 0.5px rgba(0,0,0,0.04)',
        }}
      />
    </button>
  );
}

export function Segmented({
  options = ['Companion', 'Preferences', 'Diagnostics'],
  value = 'Companion',
  stretch = false,
  segmentWidth = 0,
  name,
  onChange,
  disabled,
  style,
}: {
  options?: string[];
  value?: string;
  stretch?: boolean;
  segmentWidth?: number;
  name: string;
} & { onChange: (value: string) => void; disabled?: boolean; style?: React.CSSProperties }) {
  const dark = useContext(Theme) === 'dark';
  const c = {
    track: 'var(--recessed)',
    sel: dark ? '#3A3A3F' : 'var(--surface)',
    text: 'var(--text-primary)',
    text2: 'var(--text-secondary)',
  };
  return (
    <div
      role="group"
      aria-label={name}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 2,
        padding: 2,
        flexShrink: 0,
        alignSelf: stretch ? 'stretch' : 'auto',
        borderRadius: 'var(--radius-button)',
        background: c.track,
        ...style,
      }}
    >
      {options.map((o) => {
        const selected = o === value;
        return (
          <button
            disabled={disabled}
            aria-pressed={selected}
            onClick={() => onChange(o)}
            key={o}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              height: 26,
              paddingLeft: 14,
              paddingRight: 14,
              flexGrow: stretch ? 1 : 0,
              flexBasis: stretch ? 0 : 'auto',
              width: segmentWidth || undefined,
              boxSizing: 'border-box',
              borderRadius: 6,
              background: selected ? c.sel : 'transparent',
              boxShadow: selected
                ? dark
                  ? 'inset 0 0.5px 0 rgba(255,255,255,0.10), 0 1px 2px rgba(0,0,0,0.30)'
                  : '0 1px 2px rgba(0,0,0,0.08), 0 0 0 0.5px rgba(0,0,0,0.04)'
                : 'none',
            }}
          >
            <span
              style={{
                fontFamily: 'var(--font-ui)',
                fontSize: 12,
                lineHeight: '16px',
                fontWeight: selected ? 600 : 500,
                color: selected ? c.text : c.text2,
                whiteSpace: 'nowrap',
              }}
            >
              {o}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export const TitleBar = memo(function TitleBar({
  section = 'Companion',
  onChange,
  disabled,
  style,
}: {
  section?: 'onboarding' | 'Companion' | 'Preferences' | 'Diagnostics';
} & { onChange: (value: string) => void; disabled?: boolean; style?: React.CSSProperties }) {
  const text = 'var(--text-primary)';
  return (
    <div
      className="titlebar"
      style={{
        display: 'flex',
        alignItems: 'center',
        alignSelf: 'stretch',
        height: 44,
        flexShrink: 0,
        ...style,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          width: 138,
          flexShrink: 0,
          paddingLeft: 16,
          boxSizing: 'border-box',
        }}
      >
        <AppIcon size={18} />
        <span
          style={{
            fontFamily: 'var(--font-ui)',
            fontSize: 13,
            lineHeight: '18px',
            fontWeight: 600,
            color: text,
            letterSpacing: '-0.005em',
          }}
        >
          ThorDDD
        </span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', flexGrow: 1 }}>
        {section !== 'onboarding' && (
          <Segmented
            name="View"
            disabled={disabled}
            onChange={onChange}
            value={section}
            segmentWidth={104}
          />
        )}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', width: 138, height: 44, flexShrink: 0 }} />
    </div>
  );
});

const SURFACE_FILLS_DARK = {
  hero: {
    background: 'var(--surface)',
    borderColor: 'var(--hairline)',
    boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.05), 0 4px 16px rgba(0,0,0,0.32)',
  },
  group: {
    background: 'var(--surface)',
    borderColor: 'var(--hairline)',
    boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.04)',
  },
  amber: {
    background: 'var(--amber-bg)',
    borderColor: 'rgba(255, 159, 10, 0.22)',
    boxShadow: 'none',
  },
  red: { background: 'var(--red-bg)', borderColor: 'rgba(255, 69, 58, 0.22)', boxShadow: 'none' },
} as const;
const SURFACE_FILLS_LIGHT = {
  hero: {
    background: 'var(--surface)',
    borderColor: 'var(--hairline)',
    boxShadow: '0 1px 2px rgba(0,0,0,0.04), 0 4px 16px rgba(0,0,0,0.03)',
  },
  group: {
    background: 'var(--surface)',
    borderColor: 'var(--hairline)',
    boxShadow: '0 1px 2px rgba(0,0,0,0.03)',
  },
  amber: {
    background: 'var(--amber-bg)',
    borderColor: 'rgba(255, 159, 10, 0.24)',
    boxShadow: 'none',
  },
  red: { background: 'var(--red-bg)', borderColor: 'rgba(255, 59, 48, 0.20)', boxShadow: 'none' },
} as const;

export function Surface({
  variant = 'group',
  padding = 0,
  gap = 0,
  direction = 'column',
  children,
  style,
}: {
  variant?: 'hero' | 'group' | 'amber' | 'red';
  padding?: number;
  gap?: number;
  direction?: 'column' | 'row';
  children?: React.ReactNode;
} & { style?: React.CSSProperties }) {
  const fills = useContext(Theme) === 'dark' ? SURFACE_FILLS_DARK : SURFACE_FILLS_LIGHT;
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: direction,
        gap,
        padding,
        alignSelf: 'stretch',
        boxSizing: 'border-box',
        overflow: 'clip',
        borderRadius: variant === 'hero' ? 'var(--radius-hero)' : 'var(--radius-group)',
        borderWidth: 1,
        borderStyle: 'solid',
        ...fills[variant],
        ...style,
      }}
    >
      {children}
    </div>
  );
}

export function PrefRow({
  label = 'Auto-dock when plugged in',
  subtitle = '',
  divider = false,
  disabled = false,
  trailing,
  leading,
  dividerInset = leading ? 52 : 16,
  style,
}: {
  label?: React.ReactNode;
  subtitle?: React.ReactNode;
  divider?: boolean;
  disabled?: boolean;
  trailing?: React.ReactNode;
  leading?: React.ReactNode;
  dividerInset?: number;
} & { style?: React.CSSProperties }) {
  const c = { text: 'var(--text-primary)', text2: 'var(--text-secondary)', sep: 'var(--separator)' };
  return (
    <div
      style={{
        position: 'relative',
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        alignSelf: 'stretch',
        flexShrink: 0,
        height: subtitle ? 56 : 44,
        paddingLeft: 16,
        paddingRight: 16,
        boxSizing: 'border-box',
        ...style,
      }}
    >
      {divider && (
        <div
          style={{
            position: 'absolute',
            left: dividerInset,
            right: 0,
            top: 0,
            height: 1,
            background: c.sep,
          }}
        />
      )}
      {leading}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, minWidth: 0 }}>
        <span
          style={{
            fontFamily: 'var(--font-ui)',
            fontSize: 13,
            lineHeight: '18px',
            fontWeight: 500,
            color: c.text,
            whiteSpace: 'nowrap',
            // A field in place of the text needs room for its focus ring.
            ...(typeof label === 'string' && { overflow: 'hidden', textOverflow: 'ellipsis' }),
          }}
        >
          {label}
        </span>
        {subtitle && (
          <span
            style={{
              fontFamily: 'var(--font-ui)',
              fontSize: 12,
              lineHeight: '16px',
              fontWeight: 400,
              color: c.text2,
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
          >
            {subtitle}
          </span>
        )}
      </div>
      <div
        inert={disabled}
        style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0, opacity: disabled ? 0.4 : 1 }}
      >
        {trailing}
      </div>
    </div>
  );
}

// Select the initial name once. Returning to the field should preserve the draft and caret.
const selectOnMount = (input: HTMLInputElement | null) => input?.select();

export function TextField({
  value,
  onChange,
  onEnter,
  onEscape,
  label,
  placeholder,
  maxLength,
  autoFocus,
}: {
  value: string;
  onChange: (value: string) => void;
  onEnter: () => void;
  onEscape?: () => void;
  label: string;
  placeholder?: string;
  maxLength: number;
  autoFocus?: boolean;
}) {
  return (
    <div className="control text-field">
      <input
        aria-label={label}
        placeholder={placeholder}
        maxLength={maxLength}
        autoFocus={autoFocus}
        ref={autoFocus ? selectOnMount : undefined}
        spellCheck={false}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (!canHandleKey(e.nativeEvent)) return;
          if (e.key === 'Enter') onEnter();
          if (e.key === 'Escape') onEscape?.();
        }}
      />
    </div>
  );
}

export function ValueControl({
  label = 'Maximum 99M',
  variant = 'popup',
  width = 0,
  options,
  onChange,
  name,
  style,
}: {
  label?: string;
  variant?: 'popup' | 'disclosure' | 'field' | 'kbd';
  width?: number;
} & {
  options?: string[];
  onChange?: (value: string) => void;
  name?: string;
  style?: React.CSSProperties;
}) {
  const dark = useContext(Theme) === 'dark';
  const c = {
    text: 'var(--text-primary)',
    text2: 'var(--text-secondary)',
    text3: 'var(--text-tertiary)',
    btn: dark ? 'var(--hover)' : 'var(--surface)',
    well: dark ? 'var(--recessed)' : 'var(--canvas)',
    hairline: 'var(--hairline)',
  };
  const isKbd = variant === 'kbd';
  const boxed = variant !== 'disclosure';
  return (
    <div
      className="control"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: variant === 'field' ? 'flex-end' : 'space-between',
        gap: variant === 'disclosure' ? 4 : 8,
        flexShrink: 0,
        width: width || undefined,
        height: isKbd ? 20 : 26,
        paddingLeft: !boxed ? 0 : isKbd ? 6 : 10,
        paddingRight: !boxed ? 0 : isKbd ? 6 : variant === 'popup' ? 6 : 10,
        boxSizing: 'border-box',
        borderRadius: isKbd ? 5 : 'var(--radius-input)',
        background: !boxed ? 'transparent' : variant === 'popup' ? c.btn : c.well,
        borderWidth: boxed ? 1 : 0,
        borderStyle: 'solid',
        borderColor: c.hairline,
        boxShadow: isKbd
          ? `inset 0 -1px 0 ${c.hairline}`
          : variant === 'popup' && !dark
            ? '0 1px 1px rgba(0,0,0,0.04)'
            : 'none',
        ...style,
      }}
    >
      <span
        style={{
          fontFamily: variant === 'field' || isKbd ? 'var(--font-mono)' : 'var(--font-ui)',
          fontSize: isKbd ? 11 : variant === 'field' ? 12 : 13,
          lineHeight: isKbd ? '14px' : '18px',
          fontWeight: isKbd ? 600 : 400,
          color: variant === 'disclosure' ? c.text2 : c.text,
          whiteSpace: 'nowrap',
          ...(variant === 'popup' && {
            maxWidth: 280,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }),
        }}
      >
        {variant === 'field' ? (
          <input
            key={label}
            aria-label={name}
            inputMode="numeric"
            defaultValue={label}
            onBlur={(e) => {
              const input = e.currentTarget;
              // Locking a focused field also blurs it. Discard that edit.
              if (input.value !== label && /^\d+$/.test(input.value) && !input.closest('[inert], :disabled')) {
                onChange?.(input.value);
              }
              input.value = label;
            }}
            onKeyDown={(e) => {
              if (!canHandleKey(e.nativeEvent)) return;
              if (e.key === 'Enter') e.currentTarget.blur();
              if (e.key === 'Escape') {
                e.currentTarget.value = label;
                e.currentTarget.blur();
              }
            }}
          />
        ) : (
          label
        )}
      </span>
      {variant === 'popup' && (
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
          <path
            d="M4.5 5.5L7 3L9.5 5.5M4.5 8.5L7 11L9.5 8.5"
            stroke={c.text2}
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )}
      {variant === 'disclosure' && (
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
          <path
            d="M4.5 2.5L8 6L4.5 9.5"
            stroke={c.text3}
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )}
      {options && (
        <select aria-label={name} value={label} onChange={(e) => onChange?.(e.target.value)}>
          {options.map((o) => (
            <option key={o}>{o}</option>
          ))}
        </select>
      )}
    </div>
  );
}
