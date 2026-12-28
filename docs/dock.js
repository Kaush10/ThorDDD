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
    if (event.key.toLowerCase() !== 'q' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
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
const themeColors = document.querySelectorAll('meta[name=theme-color]');
const toggle = document.querySelector('[data-theme-toggle]');
const effective = () => root.dataset.theme ?? (system.matches ? 'dark' : 'light');
function paintTheme() {
  const dark = effective() === 'dark';
  toggle?.setAttribute('aria-checked', dark);
  for (const source of sources) source.media = dark ? 'all' : 'not all';
  for (const meta of themeColors) meta.content = getComputedStyle(document.body).backgroundColor;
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
function syncTheme() {
  try {
    const saved = localStorage.getItem('thorddd-theme');
    if (saved === 'dark' || saved === 'light') root.dataset.theme = saved;
    else delete root.dataset.theme;
  } catch {}
  paintTheme();
}
addEventListener('storage', ({ key }) => {
  if (key === 'thorddd-theme' || key === null) syncTheme();
});
addEventListener('pageshow', ({ persisted }) => {
  if (persisted) syncTheme();
});
syncTheme();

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

// About page: say which chapter is being read. This is state, so it runs with reduced motion too.
const chapters = new Map(
  [...document.querySelectorAll('.chapters a')].map((link) => [document.querySelector(link.hash), link]),
);
const reading = new IntersectionObserver(
  (entries) => {
    for (const { target, isIntersecting } of entries) {
      if (isIntersecting) chapters.get(target).setAttribute('aria-current', 'true');
      else chapters.get(target).removeAttribute('aria-current');
    }
  },
  { rootMargin: '-40% 0px -60% 0px' },
);
for (const [section, link] of chapters) {
  reading.observe(section);
  link.addEventListener('focus', () => {
    link.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'instant' });
  });
}

// About page: the app tour. While its monitor is pinned, scrolling picks the input and a tab jumps to its stop.
const tour = document.querySelector('.tour');
const still = matchMedia('(prefers-reduced-motion: reduce), print');
if (tour) {
  const stage = tour.querySelector('.wrap');
  const inputs = [...tour.querySelectorAll('[name=tour]')];
  const travel = () => tour.clientHeight - stage.offsetHeight;
  const travelled = () => stage.getBoundingClientRect().top - tour.getBoundingClientRect().top - tour.clientTop;
  const pinned = () => getComputedStyle(stage).position === 'sticky' && travel() > 0;
  function syncTour() {
    if (!pinned()) return;
    const index = Math.floor((travelled() / travel()) * inputs.length);
    const input = inputs[Math.max(0, Math.min(inputs.length - 1, index))];
    if (!input.checked) input.checked = true;
  }
  syncTour();
  addEventListener('scroll', syncTour, { passive: true });
  addEventListener('resize', syncTour);
  still.addEventListener('change', syncTour);
  tour.addEventListener('change', ({ target }) => {
    const done = travelled();
    if (!pinned() || done <= 0 || done >= travel()) return;
    const middle = (travel() * (inputs.indexOf(target) + 0.5)) / inputs.length;
    scrollBy({ top: middle - done, behavior: 'instant' });
  });
}

// About page: scroll-linked motion. Nothing is hidden or moved in CSS, so without this block the page is complete.
// Browsers with view timelines drive these themselves. The others get the same keyframes from one frame loop.
const NATIVE = 'ViewTimeline' in window && 'ScrollTimeline' in window && 'rangeStart' in Animation.prototype;
const settle = (rem) => [{ transform: `translateY(${rem}rem)` }, { transform: 'none' }];

// [selector, keyframes, start and end of the range, percent added per sibling, subject when it is not the element]
const SCORE = [
  ['.pitch', [{ transform: 'none' }, { transform: 'translateY(-4.5rem)' }], ['exit', 0, 100], 0, '.dock'],
  ['.highlights h2, .legacy, .flow h2, .bench-head, .workbench h3', settle(2), ['cover', 0, 30]],
  ['.arrange .pane path', [{ transform: 'translateY(-3rem)', opacity: 0 }, { transform: 'none', opacity: 1 }], ['cover', 12, 26], 7, '.arrange svg'],
  ['.tape ul', [{ transform: 'translateY(-101%)' }, { transform: 'none' }], ['cover', 14, 46], 0, '.tape'],
  ['.virtual-desk .front', [{ transform: 'translate(84px, -27px)' }, { transform: 'none' }], ['cover', 16, 46], 0, '.virtual-desk svg'],
  ['.screen', [{ transform: 'translateY(4rem) scale(.94)' }, { transform: 'none' }], ['entry', 10, 100], 0, '.tour'],
  ['.bench-text', settle(1.5), ['cover', 0, 34]],
  ['.console', settle(5), ['cover', 0, 38]],
  ['.schematic .wire', [{ opacity: 0.2 }, { opacity: 1 }], ['cover', 14, 26], 6, '.schematic'],
  ['.schematic .hops g', [{ opacity: 0 }, { opacity: 1 }], ['cover', 14, 22], 4, '.schematic'],
  ['.unit', settle(3), ['cover', 0, 34]],
];
let running = [];
let frame = 0;

// How far the subject is through a named range, measured as CSS measures it.
function progress(subject, [name, from, to], self) {
  const { top, height } = subject.getBoundingClientRect();
  // The settling elements include the previous frame's translation in their own bounds.
  const transform = self && getComputedStyle(subject).transform;
  const shift = transform && transform !== 'none' ? new DOMMatrixReadOnly(transform).m42 : 0;
  const all = innerHeight + height;
  const edge = Math.min(innerHeight, height);
  const [start, length] = { cover: [0, all], entry: [0, edge], exit: [all - edge, edge] }[name];
  const at = ((innerHeight - top + shift - start) / length) * 100;
  return Math.min(1, Math.max(0, (at - from) / (to - from)));
}

function link(element, keyframes, timeline, range, measure) {
  if (NATIVE) {
    const [rangeStart, rangeEnd] = range ? [`${range[0]} ${range[1]}%`, `${range[0]} ${range[2]}%`] : [];
    const animation = element.animate(keyframes, { timeline: timeline(), fill: 'both', rangeStart, rangeEnd });
    return { animation };
  }
  const animation = element.animate(keyframes, { duration: 1, fill: 'both' });
  animation.pause();
  return { animation, update: () => (animation.currentTime = measure()) };
}

function follow() {
  frame = 0;
  for (const { update } of running) update?.();
}
const schedule = () => (frame ||= requestAnimationFrame(follow));
const pageSize = NATIVE ? null : new ResizeObserver(schedule);

function choreograph() {
  for (const { animation } of running) animation.cancel();
  running = [];
  if (still.matches) {
    cancelAnimationFrame(frame);
    frame = 0;
    removeEventListener('scroll', schedule);
    removeEventListener('resize', schedule);
    pageSize?.disconnect();
    return;
  }
  if (!NATIVE) {
    pageSize.observe(document.body);
    addEventListener('scroll', schedule, { passive: true });
    addEventListener('resize', schedule);
  }
  for (const [selector, keyframes, [name, from, to], step = 0, within] of SCORE) {
    const elements = [...document.querySelectorAll(selector)];
    for (const element of elements) {
      const subject = within ? element.closest(within) : element;
      const order = elements.filter((other) => other.parentNode === element.parentNode).indexOf(element);
      const range = [name, from + order * step, to + order * step];
      running.push(link(element, keyframes, () => new ViewTimeline({ subject }), range, () => progress(subject, range, !within)));
    }
  }
  const cable = document.querySelector('.chapters i');
  const run = [{ transform: 'translateX(-100%)' }, { transform: 'none' }];
  const whole = () => scrollY / Math.max(1, root.scrollHeight - innerHeight);
  running.push(link(cable, run, () => new ScrollTimeline({ source: root }), null, whole));
  follow();
}

if (chapters.size) {
  choreograph();
  still.addEventListener('change', choreograph);

  // The faders wait at zero and run to the chosen preset when the console arrives.
  const strips = document.querySelector('.strips');
  if (strips && !still.matches) {
    strips.classList.add('parked');
    const release = () => {
      strips.classList.remove('parked');
      observer.disconnect();
      still.removeEventListener('change', release);
    };
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) release();
    }, { threshold: 0.3 });
    observer.observe(strips);
    still.addEventListener('change', release);
  }
}
