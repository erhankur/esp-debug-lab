// The commands in the menu of the ESP debug page, each with what it does. The page leaves out
// those that this OpenOCD does not have, and suggests all others from OpenOCD's own help.
'use strict';
const espCommands = {
  'Registers': [
    ['reg', 'All registers that OpenOCD knows. This sends little or nothing'],
    ['reg a0', 'Read a register. OpenOCD may answer from memory and send nothing'],
    ['reg a0 force', 'Read it from the chip, even if OpenOCD remembers a value'],
  ],
  'Memory': [
    ['mdw 0x40800000 16', 'Read 16 words. mdh reads halfwords and mdb bytes. Reading a peripheral can change its state'],
    ['read_memory 0x40800000 32 4', 'Read four values of 32 bits as a plain list'],
    ['disassemble 0x40800000 8', 'Read 8 instructions and show them as assembly, if OpenOCD was built for that'],
  ],
  'Flash': [
    ['flash banks', 'The flash areas that OpenOCD knows. This sends nothing'],
    ['flash list', 'The same as a list for scripts'],
    ['flash probe 0', 'Find out which flash the chip has. Send reset halt before any flash command, since a running application can lock the RAM that it needs. OpenOCD runs a small program in the chip\'s RAM for this and then puts the old content back'],
    ['flash info 0', 'Size and blocks of the flash. The first time this also probes it'],
    ['flash mdw 0x0 16', 'Read 16 words from flash. mdh reads halfwords and mdb bytes'],
    ['flash erase_check 0', 'Look which sectors are empty. It reads the whole flash and can take long'],
  ],
  'Chip': [
    ['targets', 'What OpenOCD believes about the chip'],
    ['poll', 'Ask for the state now'],
    ['wait_halt 1000', 'Wait up to 1000 ms until the chip halts by itself'],
    ['scan_chain', 'The TAPs on the JTAG wire, with their ID codes'],
    ['esp_get_mac format', 'The chip\'s MAC address'],
    ['esp halted_event_handler', 'Why the target halted, if an exception was the reason'],
    ['esp riscv_trace info', 'What the trace encoder of the chip can do, if it has one. The application must have started while OpenOCD was connected'],
  ],
  'Debug Module': [
    ['riscv info', 'Width, triggers, program buffer and system bus of the hart'],
    ['riscv dmi_read 0x11', 'Read one debug register directly. 0x11 is dmstatus, 0x16 abstractcs, 0x38 sbcs'],
    ['riscv dm_read 0x11', 'The same, counted from the start of this Debug Module'],
  ],
  'Speed': [
    ['adapter speed', 'Show the JTAG clock'],
    ['adapter speed 5000', 'Set the JTAG clock in kHz. Then compare two steps. An ESP USB Bridge ignores this'],
    ['riscv mem_access', 'Show how OpenOCD reaches memory'],
    ['riscv mem_access sysbus progbuf', 'Reach memory over the system bus first. Then compare two steps. It lasts until the session ends'],
    ['riscv mem_access progbuf sysbus abstract', 'Back to the program buffer first, as OpenOCD starts'],
    ['esp flash_stub_clock_boost off', 'Do not raise the CPU clock while the flash program runs. This needs reset halt first, like a flash command'],
    ['esp stub_log on', 'Show the messages of the flash program'],
  ],
  'Breakpoints': [
    ['bp', 'List the breakpoints'],
    ['bp 0x40800000 2 hw', 'Halt at this instruction. Put its address and its length, 2 or 4, there. If the chip has no trigger left, OpenOCD writes the breakpoint into flash'],
    ['rbp all', 'Remove all breakpoints. Do this before you end the session'],
    ['wp', 'List the watchpoints'],
    ['wp 0x40800000 4 w', 'Halt when the program writes these 4 bytes. r is for reads and a for both'],
    ['rwp 0x40800000', 'Remove the watchpoint at this address. rwp all removes every one'],
  ],
  'Write': [
    ['reg a0 0x5', 'Write a register. The program goes on with this value'],
    ['mww 0x40800000 0x0', 'Write a word to memory. mwh writes a halfword and mwb a byte. The program may be using that memory'],
    ['riscv dmi_write 0x10 0x1', 'Write one debug register directly. 0x10 is dmcontrol. OpenOCD does not notice, so it can lose track of the chip'],
    ['flash erase_address 0x3f0000 0x1000', 'Erase flash from this address on, in whole sectors. What was there is gone'],
    ['flash fillw 0x3f0000 0x12345678 4', 'Write a word into flash four times. Erase the sector first'],
  ],
  'Files': [
    ['dump_image /tmp/ram.bin 0x40800000 0x1000', 'Read memory into a file on this computer. Use full paths'],
    ['flash read_bank 0 /tmp/flash.bin 0x0 0x10000', 'Read flash into a file, here the first 64 KB'],
    ['load_image /tmp/ram.bin 0x40800000 bin', 'Write a file into memory'],
    ['verify_image /tmp/ram.bin 0x40800000 bin', 'Compare memory with a file'],
    ['program_esp /tmp/app.bin 0x10000 verify', 'Write an application into flash and check it. It replaces what is there. Add reset to start it'],
  ],
  'Help': [
    ['version', 'The version of OpenOCD'],
    ['help flash', 'What OpenOCD says about its flash commands. help alone lists everything'],
  ],
};
if (typeof module !== 'undefined') module.exports = espCommands;
