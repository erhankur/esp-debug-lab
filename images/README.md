# Pictures of the features

All of them come from the real page. The [README](../README.md) lists every feature. To see most of these on your own screen, open the [samples](../README.md#without-a-board).

## Crash

### Heap corruption analysis

![The line that wrote past the end of a block, its calls, and the blocks before the damage](heap-damage.png)

### Queues, semaphores, mutexes and event groups

![A full queue, a mutex that one task holds, and the tasks that wait](objects.png)

### Task stack usage

![How many bytes each task never used](stacks.png)

## Memory

### Live variables

![The depth of a queue and the lost samples over time](variables.png)

### Write tracking

![The line that counted the first lost sample, and its calls](changes.png)

### Heap

![The blocks of the heap, and a queue in one of them with its fields](heap.png)

## Instruction trace

### Calls

![The calls that the chip recorded, one below the other](trace.png)

### Source hotspots

![The lines that ran the most instructions](source-hotspots.png)

### Flame graph

![Which function ran inside which, by the number of instructions](flame-graph.png)

## Cache monitor

### Misses

![Accesses, misses and the miss ratio of each cache](cache.png)

### Functions that miss the cache

![The misses that one call of each function causes](hotspots.png)

## Problems

### Why OpenOCD does not connect

![An error of OpenOCD in plain words, with its possible causes](log.png)
