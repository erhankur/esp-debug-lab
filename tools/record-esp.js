// Records what Espressif's OpenOCD sends to a real chip and what comes back, for the tests. It
// halts, steps and resets the chip and writes nothing to it. OpenOCD's own scripts still
// disable the watchdogs, so the last command is a reset that lets the chip run.
//
//   node tools/record-esp.js OUTPUT.json [timing|details|hold]
'use strict';
const fs = require('node:fs');
const { Esp, find, installed } = require('../server/esp.js');
const { delay } = require('../server/openocd.js');

const [output, kind = 'timing'] = process.argv.slice(2);
const plans = {
  timing: ['idle 1000', 'halt', 'idle 500', 'reg pc', 'mdh [lindex [reg pc] 2] 4', ...Array(5).fill('step'), 'resume', 'idle 500', 'halt', 'step', 'resume', 'idle 300',
    'reset halt', 'idle 300', 'step', 'resume', 'idle 300'],
  details: ['debug_level 4', 'halt', 'reg pc', 'step', 'step', 'resume', 'reset halt', 'step', 'resume', 'debug_level 2'],
  hold: ['halt', 'reg pc', 'mdh [lindex [reg pc] 2] 4', 'idle 60000', 'reg pc', 'step', 'resume'],
};
if (!output || !plans[kind]) {
  console.error('Usage is node tools/record-esp.js OUTPUT.json [timing|details|hold]');
  process.exit(2);
}
const now = () => Number(process.hrtime.bigint() / 1000n);

async function main() {
  const place = await installed();
  const [board] = await find(place);
  if (!board) throw new Error('No Espressif chip with a USB JTAG adapter was found.');
  console.log(`Found ${board.name}, ${board.files.join(' ')}`);
  const session = new Esp(place);
  const commands = [];
  try {
    await session.start(board);
    for (const command of [...plans[kind], 'reset run']) {
      const begin = now();
      const [name, time] = command.split(' ');
      const answer = name === 'idle' ? '0 ' : await session.within(session.send(command));
      if (name === 'idle') await delay(Number(time));
      const end = now();
      commands.push({ command, begin, end, failed: answer[0] === '1', answer: answer.slice(2).trim() });
      console.log(`${command.padEnd(12)} ${((end - begin) / 1000).toFixed(1).padStart(8)} ms  ${answer.slice(2).trim().split('\n').at(-1)}`);
      // Separates two commands, so that the last entry of one can arrive.
      await delay(20);
    }
  } finally {
    await session.end();
  }
  const start = commands[0].begin;
  const from = (one) => ({ ...one, t: one.t - start });
  const { entries } = session.log;
  fs.writeFileSync(output, `${JSON.stringify({ kind, board: board.files, openocd: `Open On-Chip Debugger ${session.version}`,
    commands: commands.map((one) => ({ ...one, begin: one.begin - start, end: one.end - start })), entries: entries.map(from), log: session.lines.map(from) })}\n`);
  console.log(`${entries.length} entries, ${entries.filter((one) => one.bad).length} unreadable, ${entries.filter((one) => one.done !== one.size).length} partial`);
}

main().then(() => process.exit(0), (error) => {
  console.error(error.message);
  process.exit(1);
});
