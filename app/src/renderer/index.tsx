import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { AppBootstrapPayload, ThorSettings } from '../core/types';
import {
  applyPresetToSettings,
  deleteProfile,
  duplicatePreset,
  inferMatchingPreset,
  renameProfile,
  saveProfile,
  updateDevice,
} from '../core/presets';
import { parseBoard, type Board } from '../shared';
import {
  ALL_LOGS,
  canHandleKey,
  companionBoard,
  createLogStore,
  fixture,
  isTyping,
  preferencesFrom,
  presetId,
  safeCall,
  sectionForKey,
  subscribeToBridge,
  type UI,
} from './model';
import { Button, LogsContext, Theme, TitleBar } from './kit';
import { Companion } from './Companion';
import { Preferences } from './Preferences';
import { Setup, Diagnostics, TrayPreview } from './Screens';
import './tokens.css';
import './style.css';

declare const __DEMO_DEFAULTS__: ThorSettings;
declare global {
  interface Window {
    __THORDDD_DEMO_READY__?: boolean;
  }
}
const query = new URLSearchParams(location.search);
const demo = query.has('demo') ? parseBoard(query.get('demo')) : null;
const theme = query.get('theme') === 'dark' ? 'dark' : 'light';
function App({ initial, onOpenPreferences }: {
  initial: AppBootstrapPayload;
  onOpenPreferences: (open: () => void) => () => void;
}) {
  const [data, set] = useState(initial);
  const logStoreRef = useRef<ReturnType<typeof createLogStore> | null>(null);
  if (!logStoreRef.current) logStoreRef.current = createLogStore(initial.recentLogs);
  const logStore = logStoreRef.current;
  const [route, go] = useState<Board>(
    demo ?? (initial.settings.onboardingCompleted ? 'ready' : 'onboarding-1'),
  );
  const [logView, setLogView] = useState(ALL_LOGS);
  const { snapshot, settings } = data;
  const setup = route.startsWith('onboarding');
  const preferences = route.startsWith('settings');
  // Every way into Preferences returns to the pane that was open last.
  const lastPane = useRef<Board>(preferences ? route : 'settings');
  const section = setup
    ? 'onboarding'
    : preferences
      ? 'Preferences'
      : route === 'diagnostics'
        ? 'Diagnostics'
        : 'Companion';
  const board = section === 'Companion' && !demo ? companionBoard(snapshot) : route;
  const busy = snapshot.state === 'Docking' || snapshot.state === 'CleaningUp';
  useEffect(() => {
    if (demo) {
      void document.fonts.ready.then(() =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            window.__THORDDD_DEMO_READY__ = true;
          }),
        ),
      );
      return;
    }
    return subscribeToBridge(window.thorddd, set, logStore.update);
  }, [logStore]);
  useLayoutEffect(() => {
    if (demo) return;
    return onOpenPreferences(() => {
      const pane = lastPane.current;
      go((current) => preferencesFrom(current, pane));
    });
  }, [onOpenPreferences]);
  // Only a new approval request should advance setup after the user goes Back.
  const approvalSerial = snapshot.state === 'Unauthorized' ? snapshot.device.serial : null;
  useEffect(() => {
    if (demo) return;
    if (approvalSerial)
      go((current) => (current === 'onboarding-2' ? 'onboarding-3' : current));
    else if (snapshot.state === 'WaitingForDevice')
      go((current) => (current === 'onboarding-3' ? 'onboarding-2' : current));
  }, [approvalSerial, snapshot.state]);
  useEffect(() => {
    if (demo || !setup) return;
    if (snapshot.state === 'Error') {
      go('error');
      return;
    }
    if (
      snapshot.state === 'ActiveSession' ||
      (route !== 'onboarding-1' && snapshot.state === 'Connecting')
    ) {
      safeCall(() => window.thorddd?.completeOnboarding());
      go('ready');
    }
  }, [route, snapshot.state, setup]);
  const [failed, setFailed] = useState<Board | null>(null);
  const save = async (live: () => unknown) => {
    const saved = await safeCall(live);
    setFailed(saved ? null : board);
    return saved;
  };
  const change = async (inDemo: (current: ThorSettings) => ThorSettings, live: () => unknown) => {
    if (!demo) return save(live);
    set((d) => ({ ...d, settings: inDemo(d.settings) }));
    return true;
  };
  const ui: UI = {
    ...data,
    board,
    go: (next, logFilter) => {
      if (next.startsWith('settings')) lastPane.current = next;
      if (logFilter) setLogView({ ...ALL_LOGS, filter: logFilter });
      if (demo && !next.startsWith('settings') && next !== 'diagnostics') {
        set((d) => ({
          ...d,
          snapshot: fixture(next, d.resolvedTheme, d.settings).snapshot,
          demoState: next,
        }));
      }
      if (!demo && next.startsWith('onboarding') && !setup) {
        safeCall(() => window.thorddd?.reopenOnboarding());
      }
      if (
        !demo &&
        next === 'onboarding-2' &&
        route !== 'onboarding-3' &&
        snapshot.state === 'Unauthorized'
      )
        return go('onboarding-3');
      go(next);
    },
    update: async (patch) => {
      if (!demo) return save(() => window.thorddd.updateSettings(patch));
      const stream = { ...settings.stream, ...patch.stream };
      const general = { ...settings.general, ...patch.general };
      set({
        ...data,
        resolvedTheme: general.theme === 'system' ? theme : general.theme,
        settings: {
          ...settings,
          general,
          stream,
          display: { ...settings.display, ...patch.display },
          preset: patch.stream ? inferMatchingPreset(stream) : settings.preset,
        },
      });
      return true;
    },
    preset: (name) => {
      const id = presetId(name, settings.profiles);
      change(
        (s) => applyPresetToSettings(s, id),
        () => window.thorddd?.applyPreset(id),
      );
    },
    profile: {
      save: (name) =>
        change(
          (s) => saveProfile(s, name, `profile:${crypto.randomUUID()}`),
          () => window.thorddd?.saveProfile(name),
        ),
      duplicate: (id) =>
        change(
          (s) => duplicatePreset(s, id, `profile:${crypto.randomUUID()}`),
          () => window.thorddd?.duplicatePreset(id),
        ),
      rename: (id, name) =>
        change(
          (s) => renameProfile(s, id, name),
          () => window.thorddd?.renameProfile(id, name),
        ),
      remove: (id) =>
        change(
          (s) => deleteProfile(s, id),
          () => window.thorddd?.deleteProfile(id),
        ),
    },
    device: (serial, patch) =>
      change(
        (s) => updateDevice(s, serial, patch),
        () => window.thorddd?.updateDevice(serial, patch),
      ),
  };
  const openSection = (next: string) =>
    ui.go(
      next === 'Preferences'
        ? lastPane.current
        : next === 'Diagnostics'
          ? 'diagnostics'
          : companionBoard(snapshot),
    );
  // A layout effect, so the keys stop working in the same frame that disables the title bar.
  useLayoutEffect(() => {
    if (setup || busy) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const next = sectionForKey(e);
      if (!next || isTyping(e.target) || !canHandleKey(e)) return;
      e.preventDefault();
      openSection(next);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });
  const tray = board.startsWith('tray-');
  return (
    <Theme.Provider value={data.resolvedTheme}>
      <LogsContext.Provider value={logStore}>
        <div data-theme={data.resolvedTheme} data-board={board} className={tray ? 'tray' : 'window'}>
          {tray ? (
            <TrayPreview ui={ui} />
          ) : (
            <>
              <TitleBar section={section} disabled={busy} onChange={openSection} />
              {setup ? (
                <Setup ui={ui} />
              ) : preferences ? (
                <Preferences ui={ui} failed={failed === board} />
              ) : (
                board !== 'diagnostics' && <Companion ui={ui} />
              )}
              <Diagnostics
                ui={ui}
                visible={board === 'diagnostics'}
                logView={logView}
                setLogView={setLogView}
              />
            </>
          )}
        </div>
      </LogsContext.Provider>
    </Theme.Provider>
  );
}
async function mount() {
  const rootEl = document.getElementById('root');
  if (!rootEl) return;
  const bridge = window.thorddd;
  const root = createRoot(rootEl);
  // The tray can open as soon as the page loads, before the first IPC reply or React commit.
  let requested = false;
  const stop = demo ? undefined : bridge?.onOpenPreferences(() => { requested = true; });
  const onOpenPreferences = (open: () => void) => {
    stop?.();
    if (requested) open();
    return bridge.onOpenPreferences(open);
  };
  try {
    const initial = demo ? fixture(demo, theme, __DEMO_DEFAULTS__) : await bridge.getInitialState();
    root.render(<App initial={initial} onOpenPreferences={onOpenPreferences} />);
  } catch {
    stop?.();
    root.render(
      <div className="window" data-theme={theme}>
        <TitleBar section="onboarding" onChange={() => {}} />
        <div className="grow center column" style={{ gap: 16 }}>
          <p role="alert">ThorDDD couldn’t load. Try again or restart the app.</p>
          <Button label="Try Again" autoFocus onClick={() => location.reload()} />
        </div>
      </div>,
    );
  }
}
void mount();
