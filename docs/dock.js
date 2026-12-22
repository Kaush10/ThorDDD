const STATES = {
  handheld: {
    status: 'USB connected',
    notes: ['Ayn Thor is ready'],
    on: { docked: 'docked' },
  },
  docked: {
    status: 'Dual-screen active',
    notes: [''],
    on: { handheld: 'stopping', cable: 'unplugged' },
  },
  stopping: {
    status: 'In progress',
    notes: [
      'Closing scrcpy windows…',
      'Restoring Ayn Thor display settings…',
      'Returning to your original Windows desktop…',
    ],
    then: 'handheld',
  },
  unplugged: {
    status: 'Not connected',
    notes: ['USB disconnected during session. Reconnect your Ayn Thor to reset its lower display.'],
    on: { cable: 'restoring' },
  },
  restoring: {
    status: 'In progress',
    notes: ['Restoring Ayn Thor display settings…'],
    then: 'handheld',
  },
};
const STEP_MS = 700;

const dock = document.querySelector('.dock');
const status = dock.querySelector('.status');
const note = dock.querySelector('.note');
const buttons = [...dock.querySelectorAll('[data-action]')];

function enter(name) {
  const { status: label, notes, on = {}, then } = STATES[name];
  dock.dataset.state = name;
  status.textContent = label;
  note.textContent = notes[0];
  notes.slice(1).forEach((text, i) => setTimeout(() => (note.textContent = text), STEP_MS * (i + 1)));
  if (then) setTimeout(enter, STEP_MS * notes.length, then);

  for (const button of buttons) {
    const { action } = button.dataset;
    if (action === 'cable') button.textContent = name === 'unplugged' ? 'Reconnect' : 'Unplug';
    else button.setAttribute('aria-pressed', (action === 'docked') === (name === 'docked'));
    // aria-disabled keeps keyboard focus in the figure while a control is unavailable.
    button.setAttribute('aria-disabled', !on[action] && button.getAttribute('aria-pressed') !== 'true');
  }
}

function send(action) {
  const next = STATES[dock.dataset.state].on?.[action];
  if (next) enter(next);
}

for (const button of buttons) button.addEventListener('click', () => send(button.dataset.action));

// Plain Q only: Firefox quits on Ctrl+Shift+Q.
document.addEventListener('keydown', (event) => {
  if (event.key.toLowerCase() !== 'q' || event.ctrlKey || event.metaKey || event.altKey) return;
  if (dock.matches(':hover, :focus-within')) send('handheld');
});

enter(dock.dataset.state);
dock.querySelector('.controls').hidden = false;
