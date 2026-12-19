import type { MonitorAssignment, RectBounds, ThorSettings, WindowsMonitorInfo } from './types';

export interface DipDisplayLike {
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

function centerOf(bounds: RectBounds): { x: number; y: number } {
  const safe = sanitizeBounds(bounds);
  return {
    x: safe.x + safe.width / 2,
    y: safe.y + safe.height / 2,
  };
}

function hasHorizontalOverlap(a: RectBounds, b: RectBounds): boolean {
  const safeA = sanitizeBounds(a);
  const safeB = sanitizeBounds(b);
  const left = Math.max(safeA.x, safeB.x);
  const right = Math.min(safeA.x + safeA.width, safeB.x + safeB.width);
  return right > left;
}

function fallbackPrimaryMonitor(): WindowsMonitorInfo {
  return {
    id: 'fallback-primary',
    label: 'Primary Display',
    isPrimary: true,
    scaleFactor: 1,
    dipBounds: { x: 0, y: 0, width: 1920, height: 1080 },
    physicalBounds: { x: 0, y: 0, width: 1920, height: 1080 },
  };
}

export function resolveMonitorLayout(
  monitors: readonly WindowsMonitorInfo[],
  settings: ThorSettings,
): MonitorAssignment {
  if (monitors.length === 0) {
    const synthetic = fallbackPrimaryMonitor();
    const windowed = computeSingleWindowedOrigins(synthetic.physicalBounds);
    return {
      mode: 'single-windowed',
      topMonitor: synthetic,
      bottomMonitor: synthetic,
      ...windowed,
      fullscreen: false,
      warning: 'No monitors reported by OS. Falling back to side-by-side windowed layout.',
    };
  }

  const primary = monitors.find((m) => m.isPrimary) ?? monitors[0]!;

  // Manual coordinate compatibility mode (e.g., legacy BOTTOM_WIN_Y)
  if (settings.display.useManualCoordinates) {
    const secondary = monitors.find((m) => m.id !== primary.id) ?? primary;
    return {
      mode: 'dual-manual',
      topMonitor: primary,
      bottomMonitor: secondary,
      topWindowOrigin: { x: 0, y: 0 },
      bottomWindowOrigin: { x: 0, y: finiteOr(settings.display.manualBottomWindowY, 1080) },
      fullscreen: true,
    };
  }

  // Single monitor: never stack two fullscreen windows on top of each other
  if (monitors.length === 1) {
    const only = monitors[0]!;
    const windowed = computeSingleWindowedOrigins(only.physicalBounds);
    return {
      mode: 'single-windowed',
      topMonitor: only,
      bottomMonitor: only,
      ...windowed,
      fullscreen: false,
      warning: 'One monitor detected. Windows will open side by side.',
    };
  }

  // Manual monitor selection override
  if (settings.display.mappingMode === 'manual') {
    const chosenTop =
      monitors.find((m) => m.id === settings.display.topMonitorId) ?? primary;
    const chosenBottom = monitors.find((m) => m.id === settings.display.bottomMonitorId);

    if (chosenBottom && chosenBottom.id !== chosenTop.id) {
      return {
        mode: 'dual-manual',
        topMonitor: chosenTop,
        bottomMonitor: chosenBottom,
        topWindowOrigin: computeSafeFullscreenOrigin(chosenTop.physicalBounds),
        bottomWindowOrigin: computeSafeFullscreenOrigin(chosenBottom.physicalBounds),
        fullscreen: true,
      };
    }

    if (chosenBottom && chosenBottom.id === chosenTop.id) {
      const windowed = computeSingleWindowedOrigins(chosenTop.physicalBounds);
      return {
        mode: 'single-windowed',
        topMonitor: chosenTop,
        bottomMonitor: chosenTop,
        ...windowed,
        fullscreen: false,
        warning: 'Both screens are assigned to the same monitor. Windows will open side by side.',
      };
    }
  }

  // Dual monitors: auto-detect vertically stacked vs side-by-side
  if (monitors.length === 2) {
    const a = monitors[0]!;
    const b = monitors[1]!;
    const centerA = centerOf(a.physicalBounds);
    const centerB = centerOf(b.physicalBounds);
    const dx = Math.abs(centerA.x - centerB.x);
    const dy = Math.abs(centerA.y - centerB.y);

    let topMonitor: WindowsMonitorInfo;
    let bottomMonitor: WindowsMonitorInfo;

    if (dy >= dx) {
      // Vertically stacked: upper monitor -> Top, lower monitor -> Bottom
      if (a.physicalBounds.y < b.physicalBounds.y) {
        topMonitor = a;
        bottomMonitor = b;
      } else if (b.physicalBounds.y < a.physicalBounds.y) {
        topMonitor = b;
        bottomMonitor = a;
      } else {
        topMonitor = a.isPrimary ? a : b;
        bottomMonitor = topMonitor.id === a.id ? b : a;
      }
    } else {
      // Side-by-side: Primary -> Top, Secondary -> Bottom
      if (a.isPrimary !== b.isPrimary) {
        topMonitor = a.isPrimary ? a : b;
        bottomMonitor = a.isPrimary ? b : a;
      } else if (a.physicalBounds.x <= b.physicalBounds.x) {
        topMonitor = a;
        bottomMonitor = b;
      } else {
        topMonitor = b;
        bottomMonitor = a;
      }
    }

    return {
      mode: 'dual-auto',
      topMonitor,
      bottomMonitor,
      topWindowOrigin: computeSafeFullscreenOrigin(topMonitor.physicalBounds),
      bottomWindowOrigin: computeSafeFullscreenOrigin(bottomMonitor.physicalBounds),
      fullscreen: true,
    };
  }

  // 3+ monitors: Primary -> Top; prefer monitor directly below Primary, else nearest secondary
  const topMonitor = primary;
  const topCenter = centerOf(topMonitor.physicalBounds);
  const candidates = monitors.filter((m) => m.id !== topMonitor.id);

  if (candidates.length === 0) {
    const windowed = computeSingleWindowedOrigins(topMonitor.physicalBounds);
    return {
      mode: 'single-windowed',
      topMonitor,
      bottomMonitor: topMonitor,
      ...windowed,
      fullscreen: false,
      warning: 'No distinct secondary monitor detected. Windows will open side by side.',
    };
  }

  const directlyBelow = candidates
    .filter((m) => {
      const c = centerOf(m.physicalBounds);
      return c.y > topCenter.y && hasHorizontalOverlap(topMonitor.physicalBounds, m.physicalBounds);
    })
    .sort((a, b) => {
      const dyA = centerOf(a.physicalBounds).y - topCenter.y;
      const dyB = centerOf(b.physicalBounds).y - topCenter.y;
      return dyA - dyB;
    });

  let bottomMonitor: WindowsMonitorInfo;
  if (directlyBelow[0]) {
    bottomMonitor = directlyBelow[0];
  } else {
    bottomMonitor = [...candidates].sort((a, b) => {
      const ca = centerOf(a.physicalBounds);
      const cb = centerOf(b.physicalBounds);
      const distA = Math.hypot(ca.x - topCenter.x, ca.y - topCenter.y);
      const distB = Math.hypot(cb.x - topCenter.x, cb.y - topCenter.y);
      return distA - distB;
    })[0]!;
  }

  return {
    mode: 'dual-auto',
    topMonitor,
    bottomMonitor,
    topWindowOrigin: computeSafeFullscreenOrigin(topMonitor.physicalBounds),
    bottomWindowOrigin: computeSafeFullscreenOrigin(bottomMonitor.physicalBounds),
    fullscreen: true,
  };
}
