# Pictures of the features

All of them come from the real page. The [README](../README.md) lists every feature. To see most of these on your own screen, open the [samples](../README.md#without-a-board).

## Crash analysis

### Heap corruption analysis

![The block that overflowed, the line that wrote past its end, and its calls](heap-damage.png)

### FreeRTOS objects

![A full queue, a mutex that one task holds, and the tasks that wait](objects.png)

### Task stack high-water marks

![How many bytes each task never used](stacks.png)

## Memory

### Live variables

![The depth of a queue and the lost samples over time](variables.png)

### Write watchpoint

![The line that counted the first lost sample, and its calls](changes.png)

### Heap

![The blocks of the heap, and a queue in one of them with its fields](heap.png)

## Instruction trace

### Call history

![The calls that the chip recorded, one below the other](trace.png)

### Source hotspots

![The lines that ran the most instructions](source-hotspots.png)

### Flame graph

![Which function ran inside which, by the number of instructions](flame-graph.png)

## Cache monitor

### Counters

![Accesses, misses and the miss rate of each cache](cache.png)

### Hotspots

![The misses that one call of each function causes](hotspots.png)

## Diagnostics

### Why OpenOCD does not connect

![An error of OpenOCD in plain words, with its possible causes](log.png)
