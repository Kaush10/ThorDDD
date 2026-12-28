import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  monitorNearest,
  monitorSide,
  monitorToward,
  moveScreen,
  type Direction,
} from '../core/monitor-layout';
import type { MonitorAssignment, ScreenRole, WindowsMonitorInfo } from '../core/types';
import { resolution, resolveMonitorNumber } from './model';

const STAGE = { width: 540, height: 180 };
/** Space between neighboring monitors, and around two windows that share one. */
const GAP = 6;
const ARROWS: Partial<Record<string, Direction>> = {
  ArrowLeft: 'left',
  ArrowRight: 'right',
  ArrowUp: 'up',
  ArrowDown: 'down',
};
const SCREENS = [
  { role: 'top', name: 'Top', scene: 'peaks' },
  { role: 'bottom', name: 'Bottom', scene: 'valley' },
] as const;
const SIDES: Record<Direction, string> = {
  left: 'Left of primary',
  right: 'Right of primary',
  up: 'Above primary',
  down: 'Below primary',
};
/** What Windows calls 100% scale. */
const BASE_DPI = 96;
const describe = (monitor: WindowsMonitorInfo) => `${monitor.label}, ${resolution(monitor)}`;

/**
 * Every Windows monitor at its real position and scale, with the Thor's two screens on top. A screen
 * moves by drag or arrow keys and always lands on a monitor. The assignment is the only record of
 * where they are, so a move that is not saved puts the screen back. The readout below follows a drag
 * to where the screens would land.
 */
export function MonitorCanvas({
  monitors,
  assignment,
  onMove,
}: {
  monitors: readonly WindowsMonitorInfo[];
  assignment: MonitorAssignment;
  onMove?: (role: ScreenRole, target: WindowsMonitorInfo) => void;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{
    role: ScreenRole;
    pointerId: number;
    from: { x: number; y: number };
    by: { x: number; y: number };
    /** The pointer in Windows desktop coordinates. */
    point: { x: number; y: number };
  } | null>(null);
  useEffect(() => {
    const cancel = () => setDrag(null);
    window.addEventListener('blur', cancel);
    return () => window.removeEventListener('blur', cancel);
  }, []);

  // A session can hold a monitor that Windows no longer reports.
  const { topMonitor, bottomMonitor } = assignment;
  useLayoutEffect(() => setDrag(null), [topMonitor.id, bottomMonitor.id, assignment.fullscreen]);
  const shown = new Map([topMonitor, bottomMonitor, ...monitors].map((m) => [m.id, m]));
  const bounds = [...shown.values()].map((m) => m.physicalBounds);
  const left = Math.min(...bounds.map((b) => b.x));
  const top = Math.min(...bounds.map((b) => b.y));
  const width = Math.max(...bounds.map((b) => b.x + b.width)) - left;
  const height = Math.max(...bounds.map((b) => b.y + b.height)) - top;
  const scale = Math.min(STAGE.width / width, STAGE.height / height);

  const frame = ({ physicalBounds: b }: WindowsMonitorInfo) => ({
    left: (b.x - left) * scale + GAP / 2,
    top: (b.y - top) * scale + GAP / 2,
    width: b.width * scale - GAP,
    height: b.height * scale - GAP,
  });
  type Pair = Record<ScreenRole, WindowsMonitorInfo>;
  const sideBySide = (pair: Pair) => pair.top.id === pair.bottom.id && !assignment.fullscreen;
  const place = (role: ScreenRole, pair: Pair) => {
    const box = frame(pair[role]);
    if (!sideBySide(pair)) return box;
    const half = (box.width - 3 * GAP) / 2;
    return {
      left: box.left + GAP + (role === 'bottom' ? half + GAP : 0),
      top: box.top + GAP,
      width: half,
      height: box.height - 2 * GAP,
    };
  };

  const current: Pair = { top: topMonitor, bottom: bottomMonitor };
  const disconnected = (monitor: WindowsMonitorInfo) => !monitors.some((m) => m.id === monitor.id);
  const over = drag && monitorNearest(monitors, drag.point);
  const move = over && moveScreen(assignment, drag.role, over);
  const next: Pair = move
    ? {
        top: shown.get(move.topMonitorId) ?? topMonitor,
        bottom: shown.get(move.bottomMonitorId) ?? bottomMonitor,
      }
    : current;

  const primary = monitors.find((m) => m.isPrimary) ?? topMonitor;
  /** A screen's monitor, the side it is on, its size and its Windows density. */
  const spot = (role: ScreenRole, pair: Pair) => {
    const monitor = pair[role];
    const half = role === 'top' ? 'Left half' : 'Right half';
    return {
      number: resolveMonitorNumber(monitors, monitor, pair.top),
      side: sideBySide(pair)
        ? half
        : monitor.id === primary.id
          ? 'Primary'
          : SIDES[monitorSide(primary, monitor)],
      size: resolution(monitor),
      dpi: `${Math.round(monitor.scaleFactor * BASE_DPI)} dpi`,
    };
  };

  const desktopPoint = ({ clientX, clientY }: React.PointerEvent) => {
    const origin = stage.current!.getBoundingClientRect();
    return {
      x: left + (clientX - origin.left) / scale,
      y: top + (clientY - origin.top) / scale,
    };
  };
  const follow = (event: React.PointerEvent, role: ScreenRole, from: { x: number; y: number }) => {
    setDrag({
      role,
      pointerId: event.pointerId,
      from,
      by: { x: event.clientX - from.x, y: event.clientY - from.y },
      point: desktopPoint(event),
    });
  };
  const controls = (role: ScreenRole, label: string) => {
    const { number, side, size, dpi } = spot(role, current);
    const cancel = (event: React.PointerEvent) => {
      if (drag?.pointerId === event.pointerId) setDrag(null);
    };
    return {
      role: 'slider',
      tabIndex: onMove ? 0 : -1,
      'aria-disabled': !onMove,
      'aria-label': label,
      'aria-valuemin': 1,
      'aria-valuemax': shown.size,
      'aria-valuenow': number,
      'aria-valuetext': disconnected(current[role])
        ? `Monitor ${number}, disconnected`
        : `Monitor ${number}, ${side}, ${size}, ${dpi}`,
      onKeyDown: (event: React.KeyboardEvent) => {
        if (!onMove) return;
        if (event.key === 'Escape') setDrag(null);
        const direction = ARROWS[event.key];
        if (!direction) return;
        event.preventDefault();
        setDrag(null);
        const target = monitorToward(monitors, current[role], direction);
        if (target) onMove(role, target);
      },
      onPointerDown: (event: React.PointerEvent) => {
        if (!onMove || drag || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        follow(event, role, { x: event.clientX, y: event.clientY });
      },
      onPointerMove: (event: React.PointerEvent) => {
        if (drag?.pointerId === event.pointerId) follow(event, role, drag.from);
      },
      onPointerUp: (event: React.PointerEvent) => {
        if (!onMove || drag?.pointerId !== event.pointerId) return;
        const target = monitorNearest(monitors, desktopPoint(event));
        if (target.id !== current[role].id) onMove(role, target);
        setDrag(null);
      },
      onPointerCancel: cancel,
      onLostPointerCapture: cancel,
    };
  };

  return (
    <>
      <div className="center stack">
        <div ref={stage} className="stage" style={{ width: width * scale, height: height * scale }}>
          {[...shown.values()].map((monitor) => {
            const box = frame(monitor);
            const free = monitor.id !== next.top.id && monitor.id !== next.bottom.id;
            return (
              <div
                key={monitor.id}
                className={`column center slot ${over?.id === monitor.id ? 'over' : ''}`}
                style={box}
                title={describe(monitor)}
                aria-hidden="true"
              >
                {free && <b>{resolveMonitorNumber(monitors, monitor)}</b>}
                {free && box.width >= 80 && <code>{resolution(monitor)}</code>}
              </div>
            );
          })}
          {SCREENS.map(({ role, name, scene }) => {
            const label = `${name} screen`;
            const held = drag?.role === role;
            const box = place(role, held ? current : next);
            const small = box.width < 130 || box.height < 58;
            const { number, size } = spot(role, next);
            return (
              <div
                key={role}
                className={`column monitor ${scene} ${small ? 'small' : ''} ${held ? 'held' : ''}`}
                style={{ ...box, ...(held && { translate: `${drag.by.x}px ${drag.by.y}px` }) }}
                title={describe(next[role])}
                {...(monitors.length > 1 && controls(role, label))}
              >
                <b>{small ? number : `${number} · ${label}`}</b>
                <code>{disconnected(next[role]) ? 'Disconnected' : small ? name : size}</code>
              </div>
            );
          })}
        </div>
      </div>
      <dl className="readout">
        {SCREENS.map(({ role, name }) => {
          const { number, side, size, dpi } = spot(role, next);
          const { x, y } = next[role].physicalBounds;
          return (
            <div key={role}>
              <dt>{`${name} · Monitor ${number} · ${side}`}</dt>
              <dd>{disconnected(next[role]) ? 'Disconnected' : `${size} at ${x}, ${y} · ${dpi}`}</dd>
            </div>
          );
        })}
      </dl>
    </>
  );
}
