import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { AppBootstrapPayload, ThorSettings } from '../core/types';
import { applyPresetToSettings, inferMatchingPreset } from '../core/presets';
import { parseBoard, type Board } from '../shared';
import { companionBoard, fixture, presetId, type UI } from './model';
import { Theme, TitleBar } from './kit';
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
const api = window.thorddd;
function App({ initial }: { initial: AppBootstrapPayload }) {
  const [data, set] = useState(initial);
  const [route, go] = useState<Board>(
    demo ?? (initial.settings.onboardingCompleted ? 'ready' : 'onboarding-1'),
  );
  const { snapshot, settings } = data;
  const setup = route.startsWith('onboarding');
  const preferences = route.startsWith('settings');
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
    const off = [
      api.onStateChange((snapshot) => set((d) => ({ ...d, snapshot }))),
      api.onSettingsChange((settings) => set((d) => ({ ...d, settings }))),
      api.onThemeChange((resolvedTheme) => set((d) => ({ ...d, resolvedTheme }))),
      api.onDisplaysChanged((monitors) => set((d) => ({ ...d, monitors }))),
      api.onLogsAppend((logs) =>
        set((d) => ({ ...d, recentLogs: d.recentLogs.concat(logs).slice(-1000) })),
      ),
    ];
    // Reconcile any events between bootstrap and subscription.
    void api.getInitialState().then(set);
    return () => off.forEach((unsubscribe) => unsubscribe());
  }, []);
  // Only a new approval request should advance setup after the user goes Back.
  useEffect(() => {
    if (!demo && snapshot.state === 'Unauthorized')
      go((current) => (current === 'onboarding-2' ? 'onboarding-3' : current));
  }, [snapshot.state]);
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
      void api.completeOnboarding();
      go('ready');
    }
  }, [route, snapshot.state, setup]);
  const ui: UI = {
    ...data,
    board,
    go: (next) => {
      if (demo && !next.startsWith('settings') && next !== 'diagnostics')
        set((d) => ({
          ...d,
          snapshot: fixture(next, d.resolvedTheme, d.settings).snapshot,
          demoState: next,
        }));
      if (!demo && next.startsWith('onboarding') && !setup) void api.reopenOnboarding();
      if (
        !demo &&
        next === 'onboarding-2' &&
        route !== 'onboarding-3' &&
        snapshot.state === 'Unauthorized'
      )
        return go('onboarding-3');
      go(next);
    },
    update: (patch) => {
      if (!demo) {
        void api.updateSettings(patch);
        return;
      }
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
    },
    preset: (name) => {
      const id = presetId(name);
      if (demo) set((d) => ({ ...d, settings: applyPresetToSettings(d.settings, id) }));
      else void api.applyPreset(id);
    },
  };
  const tray = board.startsWith('tray-');
  return (
    <Theme.Provider value={data.resolvedTheme}>
      <div data-theme={data.resolvedTheme} data-board={board} className={tray ? 'tray' : 'window'}>
        {tray ? (
          <TrayPreview active={board === 'tray-active'} />
        ) : (
          <>
            <TitleBar
              section={section}
              disabled={busy}
              onChange={(value) =>
                ui.go(
                  value === 'Preferences'
                    ? 'settings'
                    : value === 'Diagnostics'
                      ? 'diagnostics'
                      : companionBoard(snapshot),
                )
              }
            />
            {setup ? (
              <Setup ui={ui} />
            ) : preferences ? (
              <Preferences ui={ui} />
            ) : board === 'diagnostics' ? (
              <Diagnostics ui={ui} />
            ) : (
              <Companion ui={ui} />
            )}
          </>
        )}
      </div>
    </Theme.Provider>
  );
}
async function mount() {
  const initial = demo ? fixture(demo, theme, __DEMO_DEFAULTS__) : await api.getInitialState();
  createRoot(document.getElementById('root')!).render(<App initial={initial} />);
}
void mount();
