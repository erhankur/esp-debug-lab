// What lies where in the memory of each chip, from soc.h of ESP-IDF. It keeps a wrong address
// from being sent. The map can miss a place, or a newer chip can have more, so an address
// outside of it is only questioned. What a place can never do is refused.
'use strict';
const EspMap = {};
{
  const internal = [[0x20000000, 0x30000000, 'peripherals'], [0x60000000, 0x60100000, 'peripherals']];
  const older = [[0x20000000, 0x28000000, 'peripherals'], [0x60000000, 0x60100000, 'peripherals']];
  // Each place from its first address up to the one after its last. Flash and PSRAM share one
  // range on some chips, and only the running program knows which is where.
  const maps = {
    esp32c2: [[0x3c000000, 0x3c400000, 'flash'], [0x3fca0000, 0x3fce0000, 'RAM'], [0x3ff00000, 0x3ff50000, 'ROM'], [0x40000000, 0x40090000, 'ROM'], [0x4037c000, 0x403c0000, 'RAM'], [0x42000000, 0x42400000, 'flash'], ...older],
    esp32c3: [[0x3c000000, 0x3c800000, 'flash'], [0x3fc80000, 0x3fce0000, 'RAM'], [0x3ff00000, 0x3ff20000, 'ROM'], [0x40000000, 0x40060000, 'ROM'], [0x4037c000, 0x403e0000, 'RAM'], [0x42000000, 0x42800000, 'flash'], [0x50000000, 0x50002000, 'RAM'], ...older],
    esp32c5: [[0x40000000, 0x40050000, 'ROM'], [0x40800000, 0x40860000, 'RAM'], [0x42000000, 0x44000000, 'flash or PSRAM'], [0x50000000, 0x50004000, 'RAM'], ...internal],
    esp32c6: [[0x40000000, 0x40050000, 'ROM'], [0x40800000, 0x40880000, 'RAM'], [0x42000000, 0x43000000, 'flash'], [0x50000000, 0x50004000, 'RAM'], ...internal],
    esp32c61: [[0x40000000, 0x40040000, 'ROM'], [0x40800000, 0x40850000, 'RAM'], [0x42000000, 0x44000000, 'flash or PSRAM'], ...internal],
    esp32h2: [[0x40000000, 0x40020000, 'ROM'], [0x40800000, 0x40850000, 'RAM'], [0x42000000, 0x43000000, 'flash'], [0x50000000, 0x50001000, 'RAM'], ...internal],
    esp32h21: [[0x40000000, 0x40020000, 'ROM'], [0x40800000, 0x40850000, 'RAM'], [0x42000000, 0x43000000, 'flash'], [0x50000000, 0x50001000, 'RAM'], ...internal],
    esp32h4: [[0x40000000, 0x40020000, 'ROM'], [0x40810000, 0x40860000, 'RAM'], [0x42000000, 0x44000000, 'flash or PSRAM'], [0x50000000, 0x50004000, 'RAM'], ...internal],
    esp32p4: [[0x20000000, 0x30000000, 'peripherals'], [0x30100000, 0x30102000, 'RAM'], [0x40000000, 0x44000000, 'flash'], [0x48000000, 0x4c000000, 'PSRAM'], [0x4fc00000, 0x4fc20000, 'ROM'], [0x4ff00000, 0x4ffc0000, 'RAM'], [0x50000000, 0x50100000, 'peripherals'], [0x50100000, 0x50104000, 'ROM'], [0x50108000, 0x50110000, 'RAM'], [0x50110000, 0x50130000, 'peripherals']],
    esp32s31: [[0x10000000, 0x20000000, 'peripherals'], [0x20100000, 0x2e000000, 'peripherals'], [0x2e000000, 0x2e008000, 'RAM'], [0x2f000000, 0x2f080000, 'RAM'], [0x2f800000, 0x2f850000, 'ROM'], [0x40000000, 0x44000000, 'flash'], [0x50000000, 0x54000000, 'PSRAM']],
  };

  EspMap.knows = (chip) => Object.hasOwn(maps, chip);
  // Whether the chip has the trace encoder, as SOC_RISCV_TRACE_SUPPORTED of ESP-IDF says.
  EspMap.traces = (chip) => chip !== 'esp32c2' && chip !== 'esp32c3';

  // The place that holds all of these bytes, or null.
  EspMap.at = (chip, address, bytes = 1) => (EspMap.knows(chip) ? maps[chip] : []).find(([low, high]) => address >= low && address + bytes <= high)?.[2] ?? null;

  // The first address of the place that holds this one, and the one after its last. Or null.
  EspMap.range = (chip, address) => maps[chip]?.find(([low, high]) => address >= low && address < high)?.slice(0, 2) ?? null;

  // What a place can never do, or null.
  const never = (place, action) => {
    if (action === 'write' && place === 'ROM') return 'is in ROM, which nothing can write.';
    if (action === 'write' && place === 'flash') return 'is in flash. A write to memory does not change it. Use the flash commands in the console.';
    if (action === 'sw' && /^(ROM|flash)$/.test(place)) return `is in ${place}, where a software breakpoint cannot be written. Choose a hardware breakpoint.`;
    if (/^[hs]w$/.test(action) && place === 'peripherals') return 'belongs to the peripherals. The chip runs no code there.';
    return null;
  };

  // Why something cannot work there (`refuse`), or why it is doubtful (`ask`). `action` is
  // read, write, hw or sw, the last two for breakpoints. A chip without a map is not checked.
  EspMap.check = (chip, action, address, bytes) => {
    if (!maps[chip]) return {};
    const text = (value) => `0x${value.toString(16).padStart(8, '0')}`;
    // One byte in a forbidden place is enough, also if the others lie elsewhere.
    for (const [low, high, place] of maps[chip]) {
      const reason = address < high && address + bytes > low ? never(place, action) : null;
      if (reason) return { refuse: `${text(Math.max(address, low))} ${reason}` };
    }
    const place = EspMap.at(chip, address, bytes);
    if (!place) {
      const begins = EspMap.at(chip, address);
      return { ask: begins ? `${bytes} bytes from ${text(address)} go past the end of the ${begins}.` : `${text(address)} is in no memory that ESP Debug Lab knows on the ${chip.toUpperCase().replace('ESP32', 'ESP32-')}.` };
    }
    if (action === 'write' && place === 'flash or PSRAM') return { ask: `${text(address)} can be flash, which a write to memory does not change, or PSRAM.` };
    return {};
  };
}
if (typeof module !== 'undefined') module.exports = EspMap;
