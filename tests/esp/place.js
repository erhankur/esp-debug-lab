// Where the server finds the stand-in, in the form of the installed package. The board
// files only have to exist.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

module.exports = (folder) => {
  fs.mkdirSync(path.join(folder, 'scripts', 'board'), { recursive: true });
  for (const name of ['esp32c5-builtin', 'esp32c5-lpcore-builtin', 'esp32s3-builtin', 'esp32c2-bridge']) fs.writeFileSync(path.join(folder, 'scripts', 'board', `${name}.cfg`), '');
  fs.writeFileSync(path.join(folder, 'secret.cfg'), '');
  const file = path.join(__dirname, 'stand-in.js');
  return { file, python: process.execPath, detect: file, scripts: path.join(folder, 'scripts') };
};
