import { sessionPreset } from './state-machine';
import type {
  EngineSnapshot,
  MonitorAssignment,
  RectBounds,
  ScreenRole,
  ThorSettings,
  WindowMode,
  WindowsMonitorInfo,
} from './types';

interface DipDisplayLike {
  id: number | string;
  label?: string;
  scaleFactor: number;
  bounds: RectBounds;
}

const DEFAULT_FALLBACK_BOUNDS: RectBounds = { x: 0, y: 0, width: 1920, height: 1080 };

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function sanitizeBounds(
  bounds: RectBounds | undefined,
  fallback: RectBounds = DEFAULT_FALLBACK_BOUNDS,
): RectBounds {
  const x = finiteOr(bounds?.x ?? Number.NaN, fallback.x);
  const y = finiteOr(bounds?.y ?? Number.NaN, fallback.y);
  const width = Math.max(1, finiteOr(bounds?.width ?? Number.NaN, fallback.width));
  const height = Math.max(1, finiteOr(bounds?.height ?? Number.NaN, fallback.height));
  return { x, y, width, height };
}

export function mapDisplaysWithDipConverter(
  displays: readonly DipDisplayLike[],
  primaryId: number | string,
  dipToScreenPoint: (point: { x: number; y: number }) => { x: number; y: number },
): WindowsMonitorInfo[] {
  return displays.map((display, index) => {
    const scaleFactor =
      Number.isFinite(display.scaleFactor) && display.scaleFactor > 0 ? display.scaleFactor : 1;
    const dipBounds = sanitizeBounds(display.bounds);
    const rawTopLeft = dipToScreenPoint({ x: dipBounds.x, y: dipBounds.y });
    const rawBottomRight = dipToScreenPoint({
      x: dipBounds.x + dipBounds.width,
      y: dipBounds.y + dipBounds.height,
    });
    const fallbackX = Math.round(dipBounds.x * scaleFactor);
    const fallbackY = Math.round(dipBounds.y * scaleFactor);
    const fallbackW = Math.max(1, Math.round(dipBounds.width * scaleFactor));
    const fallbackH = Math.max(1, Math.round(dipBounds.height * scaleFactor));

    const topLeftX = finiteOr(rawTopLeft?.x ?? Number.NaN, fallbackX);
    const topLeftY = finiteOr(rawTopLeft?.y ?? Number.NaN, fallbackY);
    const bottomRightX = finiteOr(rawBottomRight?.x ?? Number.NaN, topLeftX + fallbackW);
    const bottomRightY = finiteOr(rawBottomRight?.y ?? Number.NaN, topLeftY + fallbackH);
    const rawPhysWidth = bottomRightX - topLeftX;
    const rawPhysHeight = bottomRightY - topLeftY;
    const physWidth = Number.isFinite(rawPhysWidth) ? Math.max(1, rawPhysWidth) : fallbackW;
    const physHeight = Number.isFinite(rawPhysHeight) ? Math.max(1, rawPhysHeight) : fallbackH;

    return {
      id: String(display.id),
      label: display.label?.trim() || `Display ${index + 1}`,
      isPrimary: String(display.id) === String(primaryId),
      scaleFactor,
      dipBounds,
      physicalBounds: {
        x: topLeftX,
        y: topLeftY,
        width: physWidth,
        height: physHeight,
      },
    };
  });
}

export function computeSafeFullscreenOrigin(bounds: RectBounds): { x: number; y: number } {
  const safe = sanitizeBounds(bounds);
  const maxXOffset = Math.max(0, Math.min(64, Math.floor(safe.width / 4)));
  const maxYOffset = Math.max(0, Math.min(64, Math.floor(safe.height / 4)));
  return {
    x: safe.x + maxXOffset,
    y: safe.y + maxYOffset,
  };
}

export function computeSingleWindowedOrigins(bounds: RectBounds): {
  topWindowOrigin: { x: number; y: number };
  bottomWindowOrigin: { x: number; y: number };
} {
  const safe = sanitizeBounds(bounds);
  return {
    topWindowOrigin: {
      x: safe.x + 40,
      y: safe.y + 40,
    },
    bottomWindowOrigin: {
      x: safe.x + Math.floor(safe.width * 0.55),
      y: safe.y + 40,
    },
  };
}

interface Point {
  x: number;
  y: number;
}

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

function closest(
  monitors: readonly WindowsMonitorInfo[],
  distanceTo: (monitor: WindowsMonitorInfo) => number,
): WindowsMonitorInfo | undefined {
  return [...monitors].sort((a, b) => distanceTo(a) - distanceTo(b))[0];
}

/** The monitor under a point on the Windows desktop, or the closest one to it. */
export function monitorNearest(
  monitors: readonly WindowsMonitorInfo[],
  point: Point,
): WindowsMonitorInfo {
  const gap = ({ physicalBounds: { x, y, width, height } }: WindowsMonitorInfo) =>
    distance(point, {
      x: Math.min(Math.max(point.x, x), x + width - 1),
      y: Math.min(Math.max(point.y, y), y + height - 1),
    });
  return monitors.reduce((best, m) => (gap(m) < gap(best) ? m : best));
}

function centerOf(bounds: RectBounds): Point {
  const safe = sanitizeBounds(bounds);
  return {
    x: safe.x + safe.width / 2,
    y: safe.y + safe.height / 2,
  };
}

function horizontalOverlap(a: RectBounds, b: RectBounds): number {
  return Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
}

/** Compare facing edges, since the center of an ultrawide can be far off to one side. */
function stacked(a: RectBounds, b: RectBounds): boolean {
  const across = horizontalOverlap(a, b);
  const down = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (across > 1 || down > 1) return across > down;
  const ca = centerOf(a);
  const cb = centerOf(b);
  return Math.abs(ca.y - cb.y) >= Math.abs(ca.x - cb.x);
}

function fallbackPrimaryMonitor(): WindowsMonitorInfo {
  return {
    id: 'fallback-primary',
    label: 'Primary Display',
    isPrimary: true,
    scaleFactor: 1,
    dipBounds: { ...DEFAULT_FALLBACK_BOUNDS },
    physicalBounds: { ...DEFAULT_FALLBACK_BOUNDS },
  };
}

function windowed(monitor: WindowsMonitorInfo, warning: string): MonitorAssignment {
  return {
    mode: 'single-windowed',
    topMonitor: monitor,
    bottomMonitor: monitor,
    ...computeSingleWindowedOrigins(monitor.physicalBounds),
    fullscreen: false,
    warning,
  };
}

function fullscreen(
  topMonitor: WindowsMonitorInfo,
  bottomMonitor: WindowsMonitorInfo,
  mode: MonitorAssignment['mode'],
): MonitorAssignment {
  return {
    mode,
    topMonitor,
    bottomMonitor,
    topWindowOrigin: computeSafeFullscreenOrigin(topMonitor.physicalBounds),
    bottomWindowOrigin: computeSafeFullscreenOrigin(bottomMonitor.physicalBounds),
    fullscreen: true,
  };
}

/** The automatic layout, with the user's window mode over it. */
export function resolveMonitorLayout(
  monitors: readonly WindowsMonitorInfo[],
  settings: Pick<ThorSettings, 'display'>,
): MonitorAssignment {
  const layout = autoLayout(monitors, settings);
  const { windowMode } = settings.display;
  const { topMonitor, bottomMonitor } = layout;
  if (windowMode === 'auto' || layout.fullscreen === (windowMode === 'fullscreen')) return layout;
  if (windowMode === 'fullscreen') {
    return {
      ...fullscreen(topMonitor, bottomMonitor, 'single-fullscreen'),
      warning: 'Both screens fill the same monitor. The bottom screen opens in front.',
    };
  }
  // Fixed coordinates are ignored in windowed mode, so these origins are inside each monitor.
  return { ...layout, fullscreen: false };
}

function autoLayout(
  monitors: readonly WindowsMonitorInfo[],
  settings: Pick<ThorSettings, 'display'>,
): MonitorAssignment {
  if (monitors.length === 0) {
    return windowed(
      fallbackPrimaryMonitor(),
      'No monitors reported by OS. Falling back to side-by-side windowed layout.',
    );
  }

  const primary = monitors.find((m) => m.isPrimary) ?? monitors[0]!;

  // A saved bottom position may belong to a monitor that is no longer connected.
  const candidates = monitors.filter((m) => m.id !== primary.id);
  if (!candidates.length) {
    return windowed(primary, 'One monitor detected. Windows will open side by side.');
  }

  // Manual coordinate compatibility mode (e.g., legacy BOTTOM_WIN_Y)
  if (settings.display.useManualCoordinates && settings.display.windowMode !== 'windowed') {
    const bottomWindowOrigin = { x: 0, y: settings.display.manualBottomWindowY };
    return {
      mode: 'dual-manual',
      topMonitor: primary,
      bottomMonitor: monitorNearest(monitors, bottomWindowOrigin),
      topWindowOrigin: { x: 0, y: 0 },
      bottomWindowOrigin,
      fullscreen: true,
    };
  }

  // Manual monitor selection override
  if (settings.display.mappingMode === 'manual') {
    const savedTop = monitors.find((m) => m.id === settings.display.topMonitorId);
    const savedBottom = monitors.find((m) => m.id === settings.display.bottomMonitorId);
    const kept = savedTop ?? savedBottom;

    if (kept) {
      // When one saved monitor is unplugged, only its screen moves.
      const spare = [primary, ...monitors].find((m) => m.id !== kept.id) ?? kept;
      const top = savedTop ?? spare;
      const bottom = savedBottom ?? spare;
      return top.id === bottom.id
        ? windowed(
            top,
            'Both screens are assigned to the same monitor. Windows will open side by side.',
          )
        : fullscreen(top, bottom, 'dual-manual');
    }
  }

  // Dual monitors: auto-detect vertically stacked vs side-by-side
  if (monitors.length === 2) {
    const a = monitors[0]!;
    const b = monitors[1]!;
    if (stacked(a.physicalBounds, b.physicalBounds)) {
      if (a.physicalBounds.y === b.physicalBounds.y) {
        const top = a.isPrimary ? a : b;
        return fullscreen(top, top.id === a.id ? b : a, 'dual-auto');
      }
      return a.physicalBounds.y < b.physicalBounds.y
        ? fullscreen(a, b, 'dual-auto')
        : fullscreen(b, a, 'dual-auto');
    }
    const aOnTop =
      a.isPrimary !== b.isPrimary ? a.isPrimary : a.physicalBounds.x <= b.physicalBounds.x;
    return aOnTop ? fullscreen(a, b, 'dual-auto') : fullscreen(b, a, 'dual-auto');
  }

  // 3+ monitors: Primary -> Top; prefer monitor directly below Primary, else nearest secondary
  const topMonitor = primary;
  const topCenter = centerOf(topMonitor.physicalBounds);
  const bottomMonitor =
    closest(
      candidates.filter(({ physicalBounds: b }) => {
        const a = topMonitor.physicalBounds;
        // Mixed-DPI edges can overlap by a pixel on either axis.
        return b.y >= a.y + a.height - 1 && horizontalOverlap(a, b) > 1;
      }),
      (m) => centerOf(m.physicalBounds).y - topCenter.y,
    ) ?? closest(candidates, (m) => distance(centerOf(m.physicalBounds), topCenter))!;

  return fullscreen(topMonitor, bottomMonitor, 'dual-auto');
}

/** Where the screens are during a session, or where the next one would put them. */
export function currentAssignment({
  snapshot,
  monitors,
  settings,
}: {
  snapshot: EngineSnapshot;
  monitors: readonly WindowsMonitorInfo[];
  settings: ThorSettings;
}): MonitorAssignment {
  const launch = sessionPreset(snapshot);
  const assigned = launch?.monitorAssignment;
  if (!assigned) return resolveMonitorLayout(monitors, launch ?? settings);
  // Windows can rebase the desktop when the primary is removed. Keep a missing target
  // in the same relative position as at launch, even if the survivor moved to (0, 0).
  const current = (target: WindowsMonitorInfo, other: WindowsMonitorInfo) => {
    const live = monitors.find((m) => m.id === target.id);
    if (live) return live;
    const anchor = monitors.find((m) => m.id === other.id);
    if (!anchor) return target;
    const b = target.physicalBounds;
    const from = other.physicalBounds;
    const to = anchor.physicalBounds;
    // Preserve the gap from the facing edge if the survivor also changed resolution.
    const dx = b.x >= from.x + from.width - 1 ? to.width - from.width : 0;
    const dy = b.y >= from.y + from.height - 1 ? to.height - from.height : 0;
    return {
      ...target,
      physicalBounds: { ...b, x: b.x + to.x - from.x + dx, y: b.y + to.y - from.y + dy },
    };
  };
  return {
    ...assigned,
    topMonitor: current(assigned.topMonitor, assigned.bottomMonitor),
    bottomMonitor: current(assigned.bottomMonitor, assigned.topMonitor),
  };
}

export const windowModes: Record<WindowMode, string> = {
  auto: 'Auto',
  fullscreen: 'Fullscreen',
  windowed: 'Windowed',
};

/** How the streams open when the user chose it, or null when Auto decides. */
export function describeWindowMode(
  { windowMode, alwaysOnTop }: Pick<ThorSettings['display'], 'windowMode' | 'alwaysOnTop'>,
  { fullscreen }: Pick<MonitorAssignment, 'fullscreen'>,
): string | null {
  if (alwaysOnTop && !fullscreen) return `${windowModes.windowed} · Always on top`;
  return windowMode === 'auto' ? null : windowModes[windowMode];
}

/** The settings that put one screen on a monitor. If the other screen is there, the two trade places. */
export function moveScreen(
  { topMonitor, bottomMonitor }: Pick<MonitorAssignment, 'topMonitor' | 'bottomMonitor'>,
  role: ScreenRole,
  target: WindowsMonitorInfo,
) {
  const [from, other] =
    role === 'top' ? [topMonitor, bottomMonitor] : [bottomMonitor, topMonitor];
  const displaced = other.id === target.id ? from : other;
  const [top, bottom] = role === 'top' ? [target, displaced] : [displaced, target];
  return {
    mappingMode: 'manual',
    topMonitorId: top.id,
    bottomMonitorId: bottom.id,
    useManualCoordinates: false,
  } as const;
}

export type Direction = 'left' | 'right' | 'up' | 'down';

/** How far another monitor's center lies past each edge of this one. Negative means it is not past. */
function pastEdges(from: WindowsMonitorInfo, to: WindowsMonitorInfo): Record<Direction, number> {
  const { x, y, width, height } = from.physicalBounds;
  const center = centerOf(to.physicalBounds);
  return {
    left: x - center.x,
    right: center.x - (x + width),
    up: y - center.y,
    down: center.y - (y + height),
  };
}

/** The side of one monitor that another is on. A diagonal neighbor is on the side it is further past. */
export function monitorSide(from: WindowsMonitorInfo, to: WindowsMonitorInfo): Direction {
  const past = pastEdges(from, to);
  return (['left', 'right', 'up', 'down'] as const).reduce((a, b) => (past[b] > past[a] ? b : a));
}

/**
 * The closest monitor in one direction. A neighbor counts once its center is past this monitor's
 * edge, so rounded edges that overlap by a pixel and stacks of unequal width still read correctly.
 */
export function monitorToward(
  monitors: readonly WindowsMonitorInfo[],
  from: WindowsMonitorInfo,
  direction: Direction,
): WindowsMonitorInfo | undefined {
  const start = centerOf(from.physicalBounds);
  return closest(
    monitors.filter((m) => pastEdges(from, m)[direction] > 0),
    (m) => distance(centerOf(m.physicalBounds), start),
  );
}
