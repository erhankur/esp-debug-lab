// Finds tasks that wait for each other. A waiting task leads to its mutex, and the mutex to the task that
// holds it. If this comes back to where it began, none of them can go on.
'use strict';

// FreeRTOS and the libraries that take a lock for the app. The call before them says more.
const library = /(^|\/)components\/(freertos|esp_libc|newlib|pthread|cxx|heap|esp_system|riscv|hal|esp_hal_[a-z0-9_]+|esp_hw_support)\//;

function circlesOf(tasks) {
  const all = new Map(tasks.map((one) => [one.task, one]));
  const seen = new Set();
  const circles = [];
  for (const first of tasks) {
    const path = [];
    let task = first;
    for (; task?.mutex && !seen.has(task); task = all.get(task.holder)) {
      seen.add(task);
      path.push(task);
    }
    if (path.includes(task)) circles.push(path.slice(path.indexOf(task)));
  }
  return circles;
}

// The variable that has a mutex in it, or else points to it, the smallest if there are more.
function nameOf(mutex, pieces, symbols) {
  const points = ({ address, size }) => {
    const piece = pieces.find((one) => address >= one.address && address + size <= one.address + one.bytes.length);
    for (let at = address + (-address & 3); piece && at + 4 <= address + size; at += 4) if (piece.bytes.readUInt32LE(at - piece.address) === mutex) return true;
    return false;
  };
  const has = ({ address, size }) => mutex >= address && mutex < address + size;
  const known = symbols.filter((one) => one.object && one.size <= 4096 && !/^(xIsrStack|task_stats|prstatus(\.\d+)?)$/.test(one.name)).sort((one, other) => one.size - other.size);
  return (known.find(has) ?? known.find(points))?.name.slice(0, 200) ?? null;
}

// The call of the app that a task is in. `report` has the calls of the tasks with their code. `look` is the
// place in it, as the numbers of the task and of the call.
function placeOf(task, { tasks, functions }) {
  const index = tasks.findIndex((one) => one.task === task);
  const call = tasks[index]?.frames.findIndex((one) => one.file && !library.test(one.file)) ?? -1;
  const frame = tasks[index]?.frames[call];
  // The report has the line where the call returns to, which can be the next one.
  const code = functions.find((one) => one.address === frame?.code)?.code.find((one) => one.address === frame.at);
  return { name: frame?.name ?? null, ...(code?.line ? { file: code.file, line: code.line } : { file: frame?.file ?? null, line: frame?.line ?? null }), look: frame ? [index, call] : null };
}

// The circles for the page. A circle `ends` if a task waits with a timeout.
function readWaits(tasks, pieces, symbols, report) {
  return circlesOf(tasks).map((circle) => ({
    ends: circle.some((one) => !one.forever),
    steps: circle.map(({ task, name, mutex }) => ({ task: name, mutex: nameOf(mutex, pieces, symbols), at: mutex, ...placeOf(task, report) })),
  }));
}

module.exports = { circlesOf, nameOf, placeOf, readWaits };
