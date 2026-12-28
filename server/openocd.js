// Runs OpenOCD and talks to it over its Tcl port. The session with a chip builds on
// this. It ends as a whole when one of its programs ends.
'use strict';
const { spawn } = require('node:child_process');
const net = require('node:net');

const longest = 15000;

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.on('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});
const delay = (time) => new Promise((resolve) => { setTimeout(resolve, time); });

// Runs a program that must not outlive ESP Debug Lab. The shell waits for the end of its input,
// which comes when this process closes it or ends in any way, even by a crash.
const guard = `exec 3<&0
"$@" 3<&- &
program=$!
{
  read -r _ <&3
  kill $program
  for n in 1 2 3 4 5 6 7 8 9 10; do
    sleep 0.2
    kill -0 $program || exit
  done
  kill -9 $program
} >/dev/null 2>&1 &
guard=$!
exec 3<&-
wait $program
code=$?
kill $guard 2>/dev/null
exit $code`;

class OpenOcd {
  constructor() {
    this.processes = [];
    this.turn = Promise.resolve();
  }

  // Starts a program whose end is the end of the whole session. `ending` gives the reason
  // that the reader gets then. Ctrl+C in the terminal goes to a whole group of programs, so it
  // gets a group of its own. The session can then end in order.
  run(file, options, missing, ending) {
    const started = spawn('/bin/sh', ['-c', guard, 'sh', file, ...options], { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    this.processes.push(started);
    started.stdin.on('error', () => {});
    started.stdout.on('error', () => {});
    started.on('error', () => this.fail(missing));
    // The shell answers 126 or 127 if it cannot start the program.
    started.on('exit', (code) => this.fail(code === 126 || code === 127 ? missing : ending()));
    return started;
  }

  fail(problem) {
    this.problem ??= problem;
    this.stop?.(new Error(this.problem));
  }

  // The promise, or an error if a program ends or the time is over.
  async within(promise, time = longest) {
    if (this.problem) throw new Error(this.problem);
    let timer;
    const failed = new Promise((_, reject) => {
      this.stop = reject;
      // An answer that comes too late would be taken for the next one, so nothing is sent after this.
      timer = setTimeout(() => this.fail('OpenOCD did not answer in time, so the session was ended. Start it again.'), time);
    });
    try {
      return await Promise.race([promise, failed]);
    } finally {
      clearTimeout(timer);
      this.stop = null;
    }
  }

  // OpenOCD opens this port after it has found the target.
  async reach(port) {
    while (!this.problem) {
      const socket = net.connect(port, '127.0.0.1');
      const open = await new Promise((resolve) => {
        socket.once('connect', () => resolve(true));
        socket.once('error', () => resolve(false));
      });
      if (open) {
        socket.on('error', () => {});
        return socket;
      }
      await delay(50);
    }
    return new Promise(() => {});
  }

  // Something has happened to the chip that no answer tells.
  turned() {
    this.changed = true;
  }

  // Listens to the port. OpenOCD ends every message with this character. If it was asked to, it
  // also sends messages about the chip that answer nothing.
  listen() {
    let rest = '';
    this.socket.setEncoding('utf8').on('data', (part) => {
      const all = (rest + part).split('\x1a');
      rest = all.pop();
      for (const text of all) {
        if (/^type target_/.test(text)) this.turned(text);
        else this.answered?.(text);
      }
    });
  }

  // Sends one line as it is. OpenOCD prints the result of a line in its own log too, which
  // does not happen on its telnet port.
  talk(line) {
    return new Promise((resolve) => {
      this.answered = resolve;
      this.socket.write(`${line}\x1a`);
    });
  }

  // The first word of the answer says whether the command succeeded.
  send(command) {
    return this.talk(`set lab_failed [catch {capture {${command}}} lab_text]; return "$lab_failed $lab_text"`);
  }

  // The same in two parts, so that the log of the command does not have its result.
  begin(command) {
    return this.talk(`set lab_failed [catch {capture {${command}}} lab_text]; set lab_done {}`);
  }

  result() {
    return this.talk('return "$lab_failed $lab_text"');
  }

  close() {
    this.problem ??= 'This session was closed.';
    this.socket?.destroy();
    for (const one of this.processes) one.stdin.end();
  }
}

module.exports = { OpenOcd, delay, freePort };
