// Checks which lines of the ESP-IDF tools are marked. The lines are from a real ESP32-C5.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const ToolText = require('../web/tool-text.js');

const kind = (line) => /^\s*<span class="tool-(\w+)">/.exec(ToolText.paint(line))?.[1] ?? null;

test('only the lines that matter are marked', () => {
  const lines = {
    fault: ['Crash: Store access fault (store fault)', '  in write_null() at main/main.c:16', '  in 0x4003aca8', '  stack sp outside bounds', '  > 16 | static void write_null(void) { *s_nowhere = 42; }', '  => 0x4200e39c <+230>:  j  0x4200e39c <crash+230>',
      '      !! Store access fault in write_null() at main/main.c:16', '  !! interrupt 40 in crash() at main/main.c:34', 'CRASH  Task main on core 0', '  Cause      mcause 0x7 Store access fault, mtval 0x0', '> #0  0x4200e256  write_null  main/main.c:16', '#0  0x4200e256 in write_null () at main.c:16', '>1  main  0x40812314     1     144  3936  write_null',
      '0x4200edea        0      !! store/AMO access fault in write_null  epc=0x4200edea', '--- trap cause=7 async=0 handler=0x408001dc epc=0x4200ee14 tval=0x0 ---'],
    interrupt: ['0x4200ee14       36    interrupt 21 in much_work {     main.c', '--- trap cause=21 async=1 handler=0x408001dc epc=0x4200ee14 tval=none ---'],
    quiet: ['# summary           instructions=154343', '#', '                  0  -- gap untraced', '--- gap untraced "the jump" ---', '--- sync pc=0x4201237c priv=1 ---', '  ... 58 earlier steps'],
    title: ['Findings:', 'Called from:', 'Disassembly around 0x4200e256 (the faulting instruction):', 'Tasks, 2 captured ──────────────'],
    found: ['  [confirmed] A store through a5 faulted.', '  [found]     The bad address 0x00000000 is a NULL pointer.'],
    null: ['', "  core 0, task 'main' (task:0), PC 0x4200e256", '  stack ok (SP uses 144 of 4080 bytes)', '  crash() at main/main.c:28', '    -> strcmp() from main/main.c:28, returned', '    14 | static int x;', '  #1  0x4200e33a  crash       main/main.c:28', ' 2  IDLE  0x4081297c     0     256  1272  esp_cpu_wait_for_intr', '0x4200ee42        1    } much_work', '0x4200af22        5      } esp_cpu_wait_for_intr  !! return address does not match the call', '0x408001dc  _interrupt_handler()    vectors.S:494', '              a5 holds 0x00000000'],
  };
  for (const [wanted, all] of Object.entries(lines)) for (const one of all) assert.equal(String(kind(one)), wanted, one);
});

test('the last five functions of the app are marked in the calls', () => {
  const calls = [...'abcdefg'].map((name) => `0x4200ef16        3    ${name}() {     /app/main.c:1`);
  const text = [...calls, '0x4200ef16        3    } g     /app/main.c:1', '0x4200edea        0      !! store/AMO access fault in g  epc=0x4200edea', '0x4200ae08        7    stop_core() {    /idf/components/esp_riscv_trace/src/a.c:2'].join('\n');
  const html = ToolText.calls(text).split('\n');
  assert.deepEqual(html.map((one) => /tool-(\w+)/.exec(one)?.[1] ?? ''), ['', '', 'call', 'call', 'call', 'call', 'call', '', 'fault', '']);
});

test('a long line without an end does not hold the page up', () => {
  const begin = Date.now();
  ToolText.paint('interrupt 1 in '.repeat(200000));
  assert.ok(Date.now() - begin < 1000);
});

test('the text stays the same, and nothing in it becomes markup', () => {
  const text = '  in <b>x</b>() at a&b.c:1\n  [found] <i>"one"</i>\n\nplain <s>';
  const html = ToolText.paint(text);
  assert.doesNotMatch(html, /<[bis]>/);
  const plain = html.replace(/<[^>]*>/g, '').replace(/&#(\d+);/g, (_, code) => String.fromCharCode(code));
  assert.equal(plain, text);
});
