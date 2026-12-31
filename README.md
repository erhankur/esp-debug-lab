# ESP Debug Lab

**See what your ESP chip is really doing.** Live debugging, tracing and crash analysis for Espressif's RISC-V chips, in one web page.

![One resume command on the timeline, its USB transfers, its JTAG commands and the bits on the wire](images/traffic.gif)

**[Try it in your browser](#without-a-board)** with a recorded session. No board needed.

- Everything runs on your own computer. No account, no cloud and no npm packages.
- Tested with the ESP32-C5, ESP32-P4 and ESP32-S31 on macOS. The automated tests pass on Linux too. Xtensa chips such as the ESP32 and ESP32-S3 are not supported yet.

### Find out why it crashed

![A crash on a connected board, the damaged heap, the block with the text that was too long, and the line that wrote it](images/crash.gif)

More in the [pictures of the other features](images/README.md).

## Features

**Find out why it crashed**

- **Explain a crash**: the reason, the source line, the calls that led there, and the code and registers of each task.
- **See how sure each finding is**: confirmed, likely or estimated, and why.
- **Analyze a crash from the field, without a board**: from a core dump file, or from a UART log with the registers and the stack.
- **Analyze heap corruption**: a block written past its end, used after it was freed or freed twice, and in many cases the line that did it.
- **Find a deadlock**: which task waits for which mutex, who holds it, and the line where it waits. Also on a chip that you halt by hand.
- **Find who overwrote a task (TCB) or a return address on the stack**: what was damaged, and the line that wrote it.
- **Go from a field core dump to the line that did the damage**: run the same build on your own board, and a hardware watchpoint catches the write when it happens again.
- **Find out why a watchdog fired**: which task kept the CPU, which one waited too long, or what kept the interrupts off.
- **Explain a reset without a core dump**: a CPU lockup, an exception that repeats, a hardware watchdog, a low supply voltage, or a core dump that did not fit into its partition. With a board, Lab halts the target before that and shows its cause.
- **See the stack of each task**: how much was never used, which one is full, and a function that calls itself without end.
- **See the queues, semaphores, mutexes and event groups**: how full they are, what is in them, who holds them and which task waits. From a core dump file or a halted chip.

**Look into the running app**

- **Watch variables live**, without halting the app: global and static variables, static ones inside a function (`fn::count`), struct fields and array elements.
- **Track the writes to a variable** with a hardware watchpoint: the lines that write it and their calls. Or halt when it becomes a certain value.
- **See the heap**: a map of every block, what it holds, the task or variable that leads to it, blocks that nothing points to, and how fragmented the heap is.
- **Trace instructions** with the trace hardware of the chip: the last calls and instructions before a stop or a crash, even if the stack is damaged.
- **Profile a running app**: source hotspots and a flame graph, which can be saved for speedscope.
- **Monitor the cache**: accesses and misses, live and without halting the app, and the functions with the most line fills.

**Debug the debugger**

- **USB traffic**: every transfer that OpenOCD sends (TX) and that the chip's USB-Serial-JTAG answers (RX), on a timeline.
- **JTAG commands**: each scan of a command, the debug registers it reads or writes, what their fields and error codes mean, and the instructions that OpenOCD runs on the chip.
- **JTAG signals**: TCK, TMS, TDI and TDO, bit by bit.
- **Timing**: where the time of a command went.
- **Compare two commands** step by step: the first difference, and how much longer one took.
- **Diagnostics**: failed commands and OpenOCD errors in plain words, with possible causes. Your `sdkconfig` makes them more exact.

**Debug as usual**

- **Control**: halt, step, resume, reset, hardware and software breakpoints.
- **Code**: source and assembly at the place where the chip stands.
- **Check of the ELF file**: a warning if it is not from the app on the chip.
- **Registers and memory**: read any register, read and write memory by address or by name.
- **Consoles**: the commands sent to OpenOCD with their answers, its log, and the UART of the app.

**Keep and share**

- **Save a session** in one file, and open all of it later without the chip.
- **Open files** of many kinds, such as core dumps, logs and USB/JTAG recordings. See [Supported file formats](#supported-file-formats).

## Try it

### Without a board

Open <https://erhankur.github.io/esp-debug-lab/> and choose one of the examples. They come from a real ESP32-C5.

Two show the crash of the second picture above, once live with a watchpoint and once from its core dump alone. The others open different places of one debug session, which has all of this:

| Look at | What you see |
| --- | --- |
| Timeline and Transaction log | eleven debugger commands, such as a halt and a single step, down to the bits on the wire |
| Memory, Recorded variables | a queue that fills up and loses 187 samples |
| Memory, Write watchpoint | the line that counts the first lost sample, and its calls |
| Memory, Heap | the blocks of the heap at that moment, who owns them and what they hold |
| Instruction trace | the last calls and instructions, the source hotspots and a flame graph |
| Cache monitor | the misses of the app, and in Hotspots the function `busy_app`, which has the most line fills |
| Crash analysis | a null pointer in `draw_text()`, and the calls that led there |

### Supported file formats

Press **Open a file** on the start page, or drop the file there. Everything stays on your computer.

| File | Usual name | Needs the server below |
| --- | --- | --- |
| Saved session | `.zip` | no |
| USB/JTAG recording of OpenOCD | `.oujt` | no |
| OpenOCD log | `.log`, `.txt` | no |
| Core dump as an ELF file, also as read from the flash partition | `.elf`, `.core`, `.bin`, `.dmp` | yes |
| Core dump as base64 | `.b64`, `.txt` | yes |
| UART log of a crash, with a core dump or with only the registers and the stack | `.log`, `.txt` | yes |

A crash also needs the ELF file of the same build and an installed ESP-IDF. A core dump shows more than the registers and the stack. Build the app with `CONFIG_ESP_COREDUMP_CAPTURE_DRAM` to see heap damage, deadlocks and the stack that each task has left. The result can be saved as a session that opens everywhere.

### With a board

A live session needs a small server on your own computer. The page on github.io only opens files.

1. Install [Node](https://nodejs.org) 22 or newer, on macOS or Linux.
2. Open a terminal where ESP-IDF is active, so that `idf.py` works. ESP Debug Lab uses its tools to read your ELF file.
3. Install Espressif's OpenOCD, get ESP Debug Lab and start it.

   ```sh
   pip install openocd-esp32
   git clone https://github.com/erhankur/esp-debug-lab.git
   cd esp-debug-lab
   node server/server.js
   ```

4. Open the link that it prints. It has a key, so that no other page can use your board.
5. Plug in the board, press **Connect a board** and add the ELF file of your app.

The board needs a USB port that leads to the chip's own USB/JTAG, or an ESP USB Bridge.

### Not released yet

Some parts need changes to OpenOCD and `esp-riscv-trace` that are still in internal review. Their branches are not merged and not public yet. The rest works with the released tools.

| Needs | For |
| --- | --- |
| Custom OpenOCD branch | making new USB/JTAG recordings (`.oujt`). Opening them works without it |
| Custom `esp-riscv-trace` branch | the source hotspots of a profile, and the statistics of a whole trace |

If you have the OpenOCD branch, build it and start the server with `ESP_OPENOCD=/path/to/openocd-esp32 node server/server.js`. Install the `esp-riscv-trace` branch into the Python environment of ESP-IDF.

## What each feature needs

| Feature | Chips | Also needs |
| --- | --- | --- |
| Live variables, write watchpoint | all RISC-V | |
| Crash explanation, heap, deadlocks, stacks | all RISC-V | ESP-IDF with `esp-coredump` 1.18 or newer |
| Instruction trace, profile | all RISC-V except ESP32-C2 and ESP32-C3 | `esp-riscv-trace` 0.4.0 or newer, and an app built with `CONFIG_ESP_RISCV_TRACE_ENABLE` and `CONFIG_ESP_RISCV_TRACE_OPENOCD` |
| Cache monitor | ESP32-C5, ESP32-P4 | |
| Cache hotspots | ESP32-C5 | the same as for a trace |

## Good to know

- Live variables and the cache monitor do not halt your app. The other tools halt it for short moments, which changes its timing.
- A saved session can hold memory of the chip and what your app printed, such as passwords. Review it before sharing.

## License

MIT, see [LICENSE](LICENSE). `web/messages.json` comes from [OpenOCD](https://github.com/espressif/openocd-esp32) and is [GPL-2.0-or-later](LICENSES/GPL-2.0-or-later.txt). The recordings in `tests/esp/captures` have [their own MIT notice](tests/esp/captures/LICENSE-MIT).
