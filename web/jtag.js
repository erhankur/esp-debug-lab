// The states of a JTAG TAP. In each state TMS 0 leads to the first and TMS 1 to the second
// of the next ones.
'use strict';
const Jtag = {
  next: [[1, 0], [1, 2], [3, 9], [4, 5], [4, 5], [6, 8], [6, 7], [4, 8], [1, 2], [10, 0], [11, 12], [11, 12], [13, 15], [13, 14], [11, 15], [1, 2]],
  names: ['Test-Logic-Reset', 'Run-Test/Idle', 'Select-DR', 'Capture-DR', 'Shift-DR', 'Exit1-DR', 'Pause-DR', 'Exit2-DR', 'Update-DR',
    'Select-IR', 'Capture-IR', 'Shift-IR', 'Exit1-IR', 'Pause-IR', 'Exit2-IR', 'Update-IR'],
  shiftDr: 4,
  shiftIr: 11,
};
if (typeof module !== 'undefined') module.exports = Jtag;
