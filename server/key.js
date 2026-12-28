// The key that a page needs to use a chip. The server listens on this computer only, but every
// program and every user of the computer can reach it, and OpenOCD can run any command as the
// user who started it. So only somebody who can read the key may send it something.
'use strict';
const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const newKey = () => randomBytes(24).toString('base64url');

// The same key at every start, so that a page that has it goes on after the server was
// restarted. Nobody but the user can read the file.
function readKey(folder = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'esp-debug-lab')) {
  const file = path.join(folder, 'key');
  try {
    const { mode, uid } = fs.statSync(file);
    const key = fs.readFileSync(file, 'utf8').trim();
    // A key that somebody else could read or write is none.
    const mine = process.platform === 'win32' || ((mode & 0o077) === 0 && uid === process.getuid());
    if (mine && /^[\w-]{32}$/.test(key)) return key;
  } catch {
    // There is none yet.
  }
  const key = newKey();
  try {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    fs.rmSync(file, { force: true });
    fs.writeFileSync(file, `${key}\n`, { mode: 0o600, flag: 'wx' });
  } catch {
    // Without the file, the key holds until the server ends.
  }
  return key;
}

const digest = (text) => createHash('sha256').update(String(text)).digest();
const sameKey = (one, other) => timingSafeEqual(digest(one), digest(other));

module.exports = { newKey, readKey, sameKey };
