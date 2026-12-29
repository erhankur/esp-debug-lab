// Finds a task whose TCB was overwritten, the struct that FreeRTOS has for each task. The crash comes later,
// when FreeRTOS uses it, and often in another task. Also says how much of its stack a task never used.
'use strict';

const fill = 0xa5a5a5a5; // FreeRTOS writes it over a new stack.

// The largest piece of memory with some bytes. A core dump has each TCB alone too, without what lies before it.
const pieceOf = (pieces, at, size) => pieces.filter(({ address, bytes }) => at >= address && at + size <= address + bytes.length).sort((one, other) => other.bytes.length - one.bytes.length)[0];

// The usual core dump has only the used part of a stack, so then there is nothing to say.
function stacksOf(tasks, pieces) {
  return tasks.flatMap(({ name, stack, end }) => {
    const size = end - stack;
    const piece = size > 0 && stack % 4 === 0 && pieceOf(pieces, stack, size);
    if (!piece) return [];
    let left = 0;
    while (left + 4 <= size && piece.bytes.readUInt32LE(stack - piece.address + left) === fill) left += 4;
    return [{ task: name, size, left }];
  }).sort((one, other) => one.left - other.left);
}

const isText = (byte) => byte >= 0x20 && byte < 0x7f;

// The TCBs that are damaged, with the text that lies over the start of one and the variable that has it or
// ends just before it. `known` are the TCBs of the report, since a broken list can lead to anything.
function damagedTasks(tasks, pieces, symbols, known) {
  return tasks.filter(({ task, top, stack, end, owned }) => {
    // A stack that is a bit too full is an overflow and no damage of the TCB.
    const overflow = stack < end && top < stack && stack - top <= end - stack;
    return known.has(task) && (!owned || !(top >= stack && top <= end || overflow));
  }).map(({ task, name, top, stack, end }) => {
    const piece = pieceOf(pieces, task, 4);
    let [from, to] = [task - (piece?.address ?? 0), task - (piece?.address ?? 0)];
    while (piece && from > 0 && isText(piece.bytes[from - 1]) && to - from < 200) from -= 1;
    while (piece && to < piece.bytes.length && isText(piece.bytes[to]) && to - from < 400) to += 1;
    const start = piece ? from + piece.address : task;
    const text = piece && to + piece.address >= task + 4 ? piece.bytes.toString('latin1', from, to) : null;
    // The linker can leave some bytes free between two variables.
    const near = symbols.filter((one) => one.object && one.size && one.address < task && one.address + one.size > task - 16).sort((one, other) => other.address - one.address);
    const before = near.find((one) => one.address + one.size > task) ?? near[0];
    return { task: name, at: task, top, stack, end, text, ahead: text === null ? 0 : task - start,
      before: before ? { name: before.name.slice(0, 200), address: before.address, inside: before.address + before.size > task } : null };
  });
}

module.exports = { damagedTasks, stacksOf };
