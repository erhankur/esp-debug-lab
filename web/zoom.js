// The part of an axis that a drawing shows. The plus and minus keys, a drag, and the wheel with Ctrl
// or Command change it, the same way for the timeline and for the heap.
'use strict';
const Zoom = {};
// `source` has these functions.
//   length()     Where the axis ends. It begins at 0.
//   draw()       Draws the part in `view`.
//   sides(width) The room without an axis, on the left and on the right.
//   chosen()     The stretch that is chosen, as its two ends, or nothing.
//   choose(event), step(move)
//   ready()      Whether there is something to move.
Zoom.create = (box, source, least) => {
  const zoom = { view: null };
  const most = () => Math.max(1, source.length());
  let waiting = false;
  function drawSoon() {
    if (waiting) return;
    waiting = true;
    requestAnimationFrame(() => {
      waiting = false;
      source.draw();
    });
  }
  function show(from, size) {
    const start = Math.min(Math.max(0, from), most() - size);
    zoom.view = { from: start, to: start + size };
    drawSoon();
  }
  // Zooming keeps the place `at`. Without one it keeps the chosen stretch, if that can be seen.
  function by(factor, at) {
    const { from, to } = zoom.view;
    const size = Math.min(most(), Math.max(least, (to - from) * factor));
    const [first, last] = source.chosen() ?? [];
    const kept = at === undefined && first >= from && last <= to;
    const middle = at ?? (kept ? first + last : from + to) / 2;
    const start = middle - (middle - from) / (to - from) * size;
    show(kept && last - first <= size ? Math.min(first, Math.max(last - size, start)) : start, size);
  }
  zoom.all = () => {
    zoom.view = { from: 0, to: most() };
    source.draw();
  };
  zoom.press = (name) => (name === 'all' ? zoom.all() : by(name === 'in' ? 0.5 : 2));

  // How much of the axis one pixel is, and the place under the pointer.
  const scale = () => {
    const { left, width } = box.getBoundingClientRect();
    const [before, after] = source.sides(width);
    return { start: left + before, each: (zoom.view.to - zoom.view.from) / (width - before - after) };
  };
  zoom.at = ({ clientX }) => zoom.view.from + (clientX - scale().start) * scale().each;
  let drag = null;
  box.addEventListener('pointerdown', (event) => {
    if (event.button === 0 && source.ready()) drag = { x: event.clientX, from: zoom.view.from, moved: false };
  });
  box.addEventListener('pointermove', (event) => {
    if (!drag) return;
    if (!event.buttons) {
      drag = null;
      return;
    }
    if (!drag.moved && Math.abs(event.clientX - drag.x) < 4) return;
    // From here on the box gets the pointer, also outside of it.
    if (!drag.moved) box.setPointerCapture(event.pointerId);
    drag.moved = true;
    show(drag.from - (event.clientX - drag.x) * scale().each, zoom.view.to - zoom.view.from);
  });
  box.addEventListener('pointerup', (event) => {
    const old = drag;
    drag = null;
    if (old && !old.moved) source.choose(event);
  });
  box.addEventListener('pointercancel', () => { drag = null; });
  box.addEventListener('wheel', (event) => {
    if (!source.ready() || (!event.ctrlKey && !event.metaKey)) return;
    event.preventDefault();
    by(2 ** (event.deltaY / 100), zoom.at(event));
  }, { passive: false });
  box.addEventListener('keydown', (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey || !source.ready()) return;
    const move = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (move) source.step(move);
    else if (event.key === '+' || event.key === '=') by(0.5);
    else if (event.key === '-') by(2);
    else if (event.key === '0') zoom.all();
    else return;
    event.preventDefault();
  });
  new ResizeObserver(source.draw).observe(box);
  return zoom;
};
