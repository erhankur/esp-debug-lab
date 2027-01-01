// What the debug registers are for and what their fields mean, written after the RISC-V
// debug specification.
'use strict';
const debugRegisters = {
  dmcontrol: {
    about: 'The control register of the debug module. The debugger asks for a halt or a resume here.',
    fields: [
      ['haltreq', 31, 31, 'Please halt. The hart stops before its next instruction, and dmstatus tells when it has.'],
      ['resumereq', 30, 30, 'Please run again. It only counts if haltreq is 0.'],
      ['hartreset', 29, 29, 'Reset the chosen hart.'],
      ['ackhavereset', 28, 28, 'I have seen that the hart was reset.'],
      ['hasel', 26, 26, 'Choose several harts at once.'],
      ['hartsello', 25, 16, 'The number of the chosen hart, low part.'],
      ['hartselhi', 15, 6, 'The number of the chosen hart, high part.'],
      ['setresethaltreq', 3, 3, 'Halt right after the next reset.'],
      ['clrresethaltreq', 2, 2, 'Do not halt after a reset.'],
      ['ndmreset', 1, 1, 'Reset everything but the debug module.'],
      ['dmactive', 0, 0, 'The debug module is switched on. While this is 0, nothing else works.'],
    ],
  },
  dmstatus: {
    about: 'The status of the chosen hart. The debugger reads it until the hart has done what was asked.',
    rest: 'The even bits 8 to 18 say the same as their left neighbour, but of any chosen hart instead of all. Bit 22 says that the program buffer ends with an ebreak by itself.',
    fields: [
      ['ndmresetpending', 24, 24, 'A reset is still going on.'],
      ['havereset', 19, 19, 'The hart was reset, and nobody has acknowledged it yet.'],
      ['resumeack', 17, 17, 'The hart has obeyed the last request to resume. This stays 1 until the next one.'],
      ['nonexistent', 15, 15, 'There is no hart with this number.'],
      ['unavailable', 13, 13, 'The hart cannot be reached.'],
      ['running', 11, 11, 'The hart runs.'],
      ['halted', 9, 9, 'The hart has halted. This is the proof that a halt worked.'],
      ['authenticated', 7, 7, 'The debugger is allowed in.'],
      ['hasresethaltreq', 5, 5, 'The hart can be halted right after a reset.'],
      ['version', 3, 0, 'The version of the debug specification. 3 means 1.0.'],
    ],
  },
  abstractcs: {
    about: 'The status of the last command. The debugger reads it after each one.',
    fields: [
      ['progbufsize', 28, 24, 'How many instructions fit into the program buffer.'],
      ['busy', 12, 12, 'The command is still going on.'],
      ['cmderr', 10, 8, 'Why the command failed. 0 none, 1 busy, 2 not supported, 3 exception, 4 wrong state, 5 bus error, 7 other. 6 is reserved. Writing ones clears it.'],
      ['datacount', 3, 0, 'How many data registers there are.'],
    ],
  },
  command: {
    about: 'Writing here starts an abstract command. It moves one register of the halted hart to or from data0, runs the program buffer, or both.',
    fields: [
      ['cmdtype', 31, 24, '0 is access to a register.'],
      ['aarsize', 22, 20, 'The size. 2 is 32 bits.'],
      ['postexec', 18, 18, 'Then run the program buffer.'],
      ['transfer', 17, 17, 'Move the register.'],
      ['write', 16, 16, '1 goes from data0 to the register, 0 the other way.'],
      ['regno', 15, 0, 'Which register. A CSR has its own number, and x0 to x31 are 0x1000 to 0x101f.'],
    ],
  },
  sbcs: {
    about: 'Control of the system bus access. With it the debug module reads memory itself, even while the hart runs.',
    fields: [
      ['sbbusyerror', 22, 22, 'The debugger was too fast. Writing one clears it.'],
      ['sbbusy', 21, 21, 'An access is still going on.'],
      ['sbreadonaddr', 20, 20, 'Writing sbaddress0 starts a read.'],
      ['sbaccess', 19, 17, 'The size. 2 is 32 bits.'],
      ['sbautoincrement', 16, 16, 'The address moves on after each access.'],
      ['sbreadondata', 15, 15, 'Reading sbdata0 starts the next read.'],
      ['sberror', 14, 12, 'Why the access failed. 0 none, 1 timeout, 2 bad address, 3 wrong alignment, 4 wrong size, 7 other. 5 and 6 are reserved. Writing ones clears it.'],
    ],
  },
  dtmcs: {
    about: 'It describes the debug transport, the part between JTAG and the debug module.',
    fields: [
      ['dtmhardreset', 17, 17, 'Reset the transport completely.'],
      ['dmireset', 16, 16, 'Clear the error of the transport.'],
      ['idle', 14, 12, 'How many clocks the debugger should wait between accesses.'],
      ['dmistat', 11, 10, 'The error of the transport. 0 is none.'],
      ['abits', 9, 4, 'How many address bits a dmi scan has. With 32 bits of data and 2 of operation, 7 make 41 and 10 make 44.'],
      ['version', 3, 0, 'The version of the transport. 1 means the debug specification 0.13 or 1.0.'],
    ],
  },
  hawindowsel: { about: 'Which 32 harts hawindow shows. 0 is hart 0 to 31.' },
  hawindow: { about: 'One bit for each hart. With hasel in dmcontrol, a request goes to all of them at once.' },
  dmcs2: {
    about: 'Puts harts into groups. All harts of a halt group halt when one of them does.',
    fields: [
      ['grouptype', 11, 11, 'Which kind of group is meant. 0 is a halt group, 1 a resume group.'],
      ['dmexttrigger', 10, 7, 'The number of the external trigger, if hgselect is 1.'],
      ['group', 6, 2, 'The number of the group. 0 is no group.'],
      ['hgwrite', 1, 1, 'Move the chosen hart or trigger to this group.'],
      ['hgselect', 0, 0, 'What to move. 0 is the chosen hart, 1 an external trigger.'],
    ],
  },
  data0: { about: 'The mailbox between the debugger and the abstract commands. It holds one plain word.' },
  sbaddress0: { about: 'The address that the debug module accesses on the system bus.' },
  sbdata0: { about: 'The word that was read from, or goes to, the address in sbaddress0.' },
  hartinfo: { about: 'Optional facts about the hart. It reads as 0 where it does not exist.' },
  abstractauto: { about: 'Lets an access to data0 or to the program buffer repeat the last command.' },
  progbuf: { about: 'One instruction of the program buffer, which the halted hart can run for the debugger.' },
};
if (typeof module !== 'undefined') module.exports = { debugRegisters };
