// Reads a log that OpenOCD printed. From debug level 3 on, each line says when it was written
// and by which function, and each command has a line. Below that there are only the words.
'use strict';
const OpenOcdLog = {};
{
  const most = 1500000; // A browser cannot draw a list much longer than this.
  const levels = ['Debug', 'User ', 'Info ', 'Warn ', 'Error'];
  const header = /^(Debug|User |Info |Warn |Error) *: ?(?:\d+ (\d+) (\S+):\d+ (\w+)\(\)[^:]*: ?)?/;
  OpenOcdLog.warning = 3;
  OpenOcdLog.error = 4;

  // Gives the lines as they are, the level and the time in ms of each, and where each command
  // begins. A line without a level goes on with the one before.
  OpenOcdLog.read = (text) => {
    const lines = text.split(/\r?\n/);
    if (lines.at(-1) === '') lines.pop();
    if (lines.length > most) throw new Error(`The log has ${lines.length} lines. ESP Debug Lab can show ${most}.`);
    const log = { lines, level: new Uint8Array(lines.length), time: new Int32Array(lines.length).fill(-1), commands: [], version: null, errors: 0, warnings: 0, timed: false, polled: false };
    let known = false;
    let level = 1;
    let time = -1;
    const banners = []; // Where OpenOCD was started again.
    let started = -1; // Where somebody connected first. All before that is the start.
    lines.forEach((line, at) => {
      const found = header.exec(line);
      if (found) {
        known = true;
        level = levels.indexOf(found[1]);
        if (level === OpenOcdLog.error) ++log.errors;
        if (level === OpenOcdLog.warning) ++log.warnings;
        if (found[2] !== undefined) {
          log.timed = true;
          time = Number(found[2]);
          const words = line.slice(found[0].length);
          if (found[4] === 'script_debug' && words.startsWith('command - ')) log.commands.push({ at, time, text: words.slice(10) });
          // Only level 4 logs the regular looks at the chip.
          if (found[3] === 'bitq.c' || found[4] === 'riscv_openocd_poll') log.polled = true;
        }
        if (started < 0 && line.includes("accepting '")) started = at;
      } else {
        const version = /^Open On-Chip Debugger (.+)$/.exec(line);
        if (version) {
          if (known) banners.push(at);
          time = -1;
          known = true;
          log.version ??= version[1];
          level = 1;
        }
      }
      log.level[at] = level;
      log.time[at] = time;
    });
    if (!known) throw new Error('This is no recording and no log of OpenOCD. A recording usually ends in .oujt, and the lines of a log begin with words such as "Debug:" or "Info :".');

    const first = log.commands.findIndex((one) => one.at > started);
    if (started > 0 && first !== 0) log.commands.splice(0, first < 0 ? log.commands.length : first, { at: 0, time: Math.max(0, log.time[0]), text: 'Start of OpenOCD', start: true });
    log.commands.forEach((one, index) => {
      const end = Math.min(log.commands[index + 1]?.at ?? lines.length, banners.find((at) => at > one.at) ?? lines.length);
      one.failed = log.level.subarray(one.at, end).includes(OpenOcdLog.error);
      // The log does not say when a command ended, only when its last line was written. With the
      // looks at the chip in between, not even that is known. The start ends with a wait.
      one.took = log.polled || one.start ? null : log.time[end - 1] - one.time;
    });
    return log;
  };

  // The places of the lines that have the text and at least this level.
  OpenOcdLog.find = (log, text, level = 0) => {
    const wanted = text && new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const found = [];
    for (let at = 0; at < log.lines.length; ++at) if (log.level[at] >= level && (!wanted || wanted.test(log.lines[at]))) found.push(at);
    return found;
  };
}
if (typeof module !== 'undefined') module.exports = OpenOcdLog;
