# ESP Debug Lab

**See what your ESP chip is really doing.** Live debugging, tracing and crash analysis for Espressif's RISC-V chips, in one web page.

![One single step, from the time it took down to the bits on the wire](images/traffic.gif)

## Features

**Find out why it crashed**

- **Explain a crash**: the reason, the source line, the calls that led there, and the code and registers of each task.
- **Analyse a crash from the field, without a board**: from a core dump file, or from a UART log with the registers and the stack.
- **Find who damaged the heap**: the damaged block, and in many cases the line that wrote into it.
- **Find a deadlock**: which task waits for which mutex, who holds it, and the line where it waits. Also on a chip that you halt by hand.
- **Find who overwrote a task (TCB) or a return address on the stack**: what was damaged, and the line that wrote it.
- **Continue from a core dump on a board** with the same build, to find the line that did the damage.
- **See the stack of each task**: how much was never used, which one is full, and a function that calls itself without end.
- **See the queues, semaphores, mutexes and event groups**: how full they are, what is in them, who holds them and which task waits. From a core dump file or a halted chip.

**Look into the running app**

- **Watch variables live** while the app runs: global and static ones, also those inside a function, and fields of a struct.
- **Find who changes a variable**, or halt when it becomes a certain value.
- **See the heap**: every block, what it holds and who points to it.
- **Trace instructions**: the last calls and instructions before a stop or a crash.
- **Profile a running app**: hot lines and a flame graph, which can be saved for speedscope.
- **Monitor the cache**: accesses and misses, live, and the functions that cause them.

**Look inside the debugger**

- **USB traffic**: every transfer that OpenOCD sends (TX) and that the chip's USB-Serial-JTAG answers (RX), on a timeline.
- **JTAG commands**: each scan of a command, the debug registers it reads or writes, and what their fields and error codes mean.
- **JTAG signals**: TCK, TMS, TDI and TDO, bit by bit.
- **Timing**: where the time of a command went, and two commands side by side.
- **Problems**: failed commands and OpenOCD errors in plain words, with possible causes. Your `sdkconfig` makes them more exact.

**Debug as usual**

- **Control**: halt, step, resume, reset, hardware and software breakpoints.
- **Code**: source and assembly at the place where the chip stands.
- **Registers and memory**: read any register, read and write memory by address or by name.
- **Consoles**: OpenOCD's telnet console, its log, and the UART of the app.

**Keep and share**

- **Save a session** in one file, and open all of it later without the chip.
- **Open files** of many kinds, such as core dumps, logs and USB/JTAG recordings. See [Files that open](#files-that-open).

## See it work

### Why did my app crash?

![An app crashes, and the page shows the reason, the line and the calls](images/crash.gif)

### Who damaged my heap?

![A crash in malloc, the damaged heap, the search, and the line that did it](images/heap.gif)

### Who changes my variable?

![The code that writes to a function pointer, then a halt when a variable becomes 0](images/changes.gif)

### What does my variable do right now?

![The depth of a queue and the lost samples over time, while the app runs](images/variables.gif)

### Where do the instructions go?

![The calls, the instructions and the statistics of a trace, then the hot lines and the flame graph of a profile](images/trace.gif)

### Does my data fit in the cache?

![The table of cache misses while the app changes the size of its data](images/cache.gif)

### Which function causes the misses?

![The suspects, what one call of each costs, and the code of the first](images/hotspots.gif)

### Why does OpenOCD not connect?

![An OpenOCD log with the error explained, its causes and the line that says it](images/log.gif)

## Try it

### Without a board

1. Download the sample [esp32c5-session.zip](https://github.com/erhankur/esp-debug-lab/raw/master/samples/esp32c5-session.zip), a real session with an ESP32-C5.
2. Open <https://erhankur.github.io/esp-debug-lab/>, press **Open a file** and choose it.

| Look at | What you see |
| --- | --- |
| Timeline and Traffic | eleven debugger commands, such as a halt and a single step, down to the bits on the wire |
| Memory, Live variables | a queue that fills up and loses 187 samples |
| Memory, Who changes it | the line that counts the first lost sample, and its calls |
| Memory, Heap | the blocks of the heap at that moment, who owns them and what they hold |
| Instruction trace | the last calls and instructions, the hot lines and a flame graph |
| Cache monitor | the misses of the app, and in Hotspots the function `scan_log`, which causes most of them |
| Crash | a null pointer in `draw_text()`, and the calls that led there |

### Files that open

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

1. Install [Node](https://nodejs.org) 22 or newer and Espressif's OpenOCD, on macOS or Linux.
2. Get ESP Debug Lab and start it.

   ```sh
   pip install openocd-esp32
   git clone https://github.com/erhankur/esp-debug-lab.git
   cd esp-debug-lab
   node server/server.js
   ```

3. Open the link that it prints. It has a key, so that no other page can use your board.
4. Plug in the board, press **Connect a board** and add the ELF file of your app.

The board needs a USB port that leads to the chip's own USB/JTAG, or an ESP USB Bridge.

### Not released yet

Some parts need changes to OpenOCD and `esp-riscv-trace` that are still in internal review. Their branches are not merged and not public yet. The rest works with the released tools.

| Needs | For |
| --- | --- |
| Custom OpenOCD branch | making new USB/JTAG recordings (`.oujt`). Opening them works without it |
| Custom `esp-riscv-trace` branch | the hot lines of a profile, and the statistics of a whole trace |

If you have the OpenOCD branch, build it and start the server with `ESP_OPENOCD=/path/to/openocd-esp32 node server/server.js`. Install the `esp-riscv-trace` branch into the Python environment of ESP-IDF.

## What each feature needs

| Feature | Chips | Also needs |
| --- | --- | --- |
| Live variables, who changes a variable | all RISC-V | |
| Crash explanation, heap, deadlocks, stacks | all RISC-V | ESP-IDF with `esp-coredump` 1.18 or newer |
| Instruction trace, profile | all RISC-V except ESP32-C2 and ESP32-C3 | `esp-riscv-trace` 0.4.0 or newer, and an app built with `CONFIG_ESP_RISCV_TRACE_ENABLE` and `CONFIG_ESP_RISCV_TRACE_OPENOCD` |
| Cache monitor | ESP32-C5, ESP32-P4 | |
| Functions that miss the cache | ESP32-C5 | the same as for a trace |

Tested on the ESP32-C5, ESP32-P4 and ESP32-S31. Xtensa chips are not supported yet.

## Good to know

- Live variables and the cache monitor do not halt your app. The other tools halt it for short moments, which changes its timing.
- A saved session can hold memory of the chip and what your app printed, such as passwords. Look before you share it.

## License

MIT, see [LICENSE](LICENSE). `web/messages.json` comes from [OpenOCD](https://github.com/espressif/openocd-esp32) and is [GPL-2.0-or-later](LICENSES/GPL-2.0-or-later.txt). The recordings in `tests/esp/captures` have [their own MIT notice](tests/esp/captures/LICENSE-MIT).
