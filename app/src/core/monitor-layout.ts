import type { MonitorAssignment, RectBounds, ThorSettings, WindowsMonitorInfo } from './types';

export interface DipDisplayLike {
  id: number | string;
  label?: string;
  scaleFactor: number;
  bounds: RectBounds;
}

export function mapDisplaysWithDipConverter(
  displays: readonly DipDisplayLike[],
  primaryId: number | string,
  dipToScreenPoint: (point: { x: number; y: number }) => { x: number; y: number },
): WindowsMonitorInfo[] {
  return displays.map((display, index) => {
    const topLeft = dipToScreenPoint({ x: display.bounds.x, y: display.bounds.y });
    const bottomRight = dipToScreenPoint({
      x: display.bounds.x + display.bounds.width,
      y: display.bounds.y + display.bounds.height,
    });
    const physWidth = Math.max(1, bottomRight.x - topLeft.x);
    const physHeight = Math.max(1, bottomRight.y - topLeft.y);
    return {
      id: String(display.id),
      label: display.label?.trim() || `Display ${index + 1}`,
      isPrimary: String(display.id) === String(primaryId),
      scaleFactor: display.scaleFactor,
      dipBounds: { ...display.bounds },
      physicalBounds: {
        x: topLeft.x,
        y: topLeft.y,
        width: physWidth,
        height: physHeight,
      },
    };
  });
}

export function computeSafeFullscreenOrigin(bounds: RectBounds): { x: number; y: number } {
  const maxXOffset = Math.max(0, Math.min(64, Math.floor(bounds.width / 4)));
  const maxYOffset = Math.max(0, Math.min(64, Math.floor(bounds.height / 4)));
  return {
    x: bounds.x + maxXOffset,
    y: bounds.y + maxYOffset,
  };
}

export function computeSingleWindowedOrigins(bounds: RectBounds): {
  topWindowOrigin: { x: number; y: number };
  bottomWindowOrigin: { x: number; y: number };
} {
  return {
    topWindowOrigin: {
      x: bounds.x + 40,
      y: bounds.y + 40,
    },
    bottomWindowOrigin: {
      x: bounds.x + Math.floor(bounds.width * 0.55),
      y: bounds.y + 40,
    },
  };
}

function centerOf(bounds: RectBounds): { x: number; y: number } {
  return {
    x: bounds.x + bounds.width / 2,
    y: bounds.y + bounds.height / 2,
  };
}

function hasHorizontalOverlap(a: RectBounds, b: RectBounds): boolean {
  const left = Math.max(a.x, b.x);
  const right = Math.min(a.x + a.width, b.x + b.width);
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
      bottomWindowOrigin: { x: 0, y: settings.display.manualBottomWindowY },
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
