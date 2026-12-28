// How the queue demo goes on, one tick after the other. A test reads this file too.
#pragma once
#include <stdint.h>

#define DEMO_QUEUE_SIZE 64
#define DEMO_QUEUE_PHASE 500 // Ticks of 10 ms, so 5 seconds.
#define DEMO_QUEUE_TICKS (3 * DEMO_QUEUE_PHASE)

// How many items the consumer can take in this tick. One comes in every tick.
static inline uint32_t demo_queue_budget(uint32_t tick)
{
    if (tick < DEMO_QUEUE_PHASE) return 1;
    if (tick < 2 * DEMO_QUEUE_PHASE) return tick % 2;
    return 2;
}
