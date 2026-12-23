const STATES = {
  handheld: {
    status: 'USB connected',
    notes: ['Ayn Thor is ready'],
    on: { docked: 'docked', cable: 'away' },
  },
  docked: {
    status: 'Dual-screen active',
    notes: ['Dedicated virtual desktop'],
    on: { handheld: 'stopping', stop: 'stopping', cable: 'unplugged' },
  },
  stopping: {
    status: 'In progress',
    notes: [
      'Closing scrcpy windows...',
      'Restoring Ayn Thor display settings...',
      'Returning to your original Windows desktop...',
    ],
    then: 'handheld',
  },
  unplugged: {
    status: 'Not connected',
    notes: ['USB disconnected during session. Reconnect your Ayn Thor to reset its lower display.'],
    on: { cable: 'restoring' },
  },
  // Unplugged with no session running, so there is nothing to restore.
  away: {
    as: 'unplugged',
    status: 'Not connected',
    notes: ['Plug in with a USB cable to start dual-screen mode.'],
    on: { cable: 'handheld' },
  },
  restoring: {
    status: 'In progress',
    notes: ['Restoring Ayn Thor display settings...'],
    then: 'handheld',
  },
};
const STEP_MS = 700;

const dock = document.querySelector('.dock');
if (dock) {
  const status = dock.querySelector('.status');
  const note = dock.querySelector('.note');
  const buttons = [...dock.querySelectorAll('[data-action]')];
  const stopKey = dock.querySelector('[data-action=stop]');
  let current;

  function enter(name) {
    const { as = name, status: label, notes, on = {}, then } = STATES[name];
    current = name;
    const show = (step) => {
      dock.dataset.step = step;
      if (note) note.textContent = notes[step];
    };
    dock.dataset.state = as;
    if (status) status.textContent = label;
    notes.forEach((_, step) => (step ? setTimeout(show, STEP_MS * step, step) : show(0)));
    if (then) setTimeout(enter, STEP_MS * notes.length, then);

    for (const button of buttons) {
      const { action } = button.dataset;
      const mode = action === 'docked' || action === 'handheld';
      const pressed = mode && (action === 'docked') === (name === 'docked');
      if (action === 'cable') button.textContent = as === 'unplugged' ? 'Reconnect' : 'Unplug';
      if (mode) button.setAttribute('aria-pressed', pressed);
      // aria-disabled keeps keyboard focus on the faceplate while a control is unavailable.
      button.setAttribute('aria-disabled', !on[action] && !pressed);
    }
  }

  function send(action) {
    const next = STATES[current]?.on?.[action];
    if (next) enter(next);
  }

  for (const button of buttons) button.addEventListener('click', () => send(button.dataset.action));
  enter(dock.dataset.state);

  // Plain Q only: Firefox quits on Ctrl+Shift+Q. The key acts whenever the stage is on screen.
  const onScreen = () => {
    const { top, bottom } = dock.getBoundingClientRect();
    return bottom > 0 && top < innerHeight;
  };
  const release = () => stopKey?.removeAttribute('data-pressed');
  document.addEventListener('keydown', (event) => {
    if (event.key.toLowerCase() !== 'q' || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.repeat || !onScreen()) return;
    stopKey?.setAttribute('data-pressed', '');
    send('stop');
  });
  document.addEventListener('keyup', (event) => event.key.toLowerCase() === 'q' && release());
  addEventListener('blur', release);
}

// Theme: no data-theme means follow Windows. <picture> only knows the system scheme, so its media is rewritten.
const root = document.documentElement;
const system = matchMedia('(prefers-color-scheme: dark)');
const sources = [...document.querySelectorAll('source[media]')];
const chrome = [...document.querySelectorAll('meta[name=theme-color]')];
const toggle = document.querySelector('[data-theme-toggle]');
const effective = () => root.dataset.theme ?? (system.matches ? 'dark' : 'light');
function paintTheme() {
  const dark = effective() === 'dark';
  toggle?.setAttribute('aria-checked', dark);
  for (const source of sources) source.media = dark ? 'all' : 'not all';
  for (const meta of chrome) meta.content = getComputedStyle(document.body).backgroundColor;
}
toggle?.addEventListener('click', () => {
  const next = effective() === 'dark' ? 'light' : 'dark';
  const follow = next === (system.matches ? 'dark' : 'light');
  if (follow) delete root.dataset.theme;
  else root.dataset.theme = next;
  try {
    if (follow) localStorage.removeItem('thorddd-theme');
    else localStorage.setItem('thorddd-theme', next);
  } catch {}
  paintTheme();
});
system.addEventListener('change', paintTheme);
paintTheme();

for (const button of document.querySelectorAll('[data-copy]')) {
  const code = button.closest('.command')?.querySelector('pre');
  if (!code) continue;
  let timer;
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(code.textContent);
    } catch {
      // The browser refused the clipboard. Leave the commands selected for Ctrl+C.
      getSelection().selectAllChildren(code);
      return;
    }
    button.textContent = 'Copied';
    clearTimeout(timer);
    timer = setTimeout(() => (button.textContent = 'Copy'), 2000);
  });
}
