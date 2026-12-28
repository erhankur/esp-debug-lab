// The app in the moving pictures of the README. It does what it is told on the UART.
//   measure  a task that reads, filters and checks samples all the time
//   small    reads 8 KB of PSRAM again and again, which fits in the cache
//   large    the same with 512 KB, which does not fit
//   busy     does much harmless work, and reads 512 KB of PSRAM bit by bit in scan_log
//   queue    15 seconds of a queue whose consumer is too slow for 5 of them, for Live variables
//   bench    60 seconds of a counter that goes up twice a second, beside work that is timed
//   stop     ends any of these
//   crash    draws a text that is not there
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "driver/uart.h"
#include "driver/uart_vfs.h"
#include "demo_queue.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"

#define NOINLINE __attribute__((noinline))
#define LARGE (512 * 1024)

static const char *TAG = "demo";
static volatile enum { STOP, MEASURE, SMALL, LARGE_READS, BUSY } s_work;
static uint32_t *s_buffer;
static volatile uint32_t s_result;
static uint32_t s_samples[64];
static char s_screen[32];

static NOINLINE void read_samples(void)
{
    for (int i = 0; i < 64; i++) s_samples[i] = s_samples[i] * 1103515245 + 12345;
}

static NOINLINE uint32_t weigh(int at)
{
    uint32_t sum = 0;
    for (int i = 0; i < 8; i++) sum += s_samples[(at + i) & 63] >> i;
    return sum;
}

static NOINLINE void filter_samples(void)
{
    for (int i = 0; i < 64; i++) s_samples[i] = weigh(i);
}

static NOINLINE void checksum(void)
{
    uint32_t sum = 0;
    for (int i = 0; i < 64; i++) sum = (sum << 1) ^ s_samples[i];
    s_result = sum;
}

static NOINLINE void measure(void)
{
    read_samples();
    filter_samples();
    checksum();
}

static NOINLINE void read_buffer(size_t size)
{
    // One word of every line of the cache, which has 32 bytes.
    for (size_t i = 0; i < size / 4; i += 8) s_result = ((volatile uint32_t *)s_buffer)[i];
}

// A busy app. Four parts are harmless, and only scan_log reads more than the cache holds.
static NOINLINE void blink_leds(void) { for (int i = 0; i < 6000; i++) s_result ^= i; }
static NOINLINE void look_up_table(void) { for (int n = 0; n < 60; n++) for (size_t i = 0; i < 2048; i += 8) s_result += ((volatile uint32_t *)s_buffer)[i]; }
static NOINLINE void handle_samples(void) { for (int n = 0; n < 40; n++) measure(); }
static NOINLINE uint32_t read_entry(size_t at) { return ((volatile uint32_t *)s_buffer)[at]; }
static NOINLINE void scan_log(void)
{
    static size_t s_at;
    for (int i = 0; i < 2500; i++, s_at = (s_at + 8) % (LARGE / 4)) s_result += read_entry(s_at);
}
static NOINLINE void busy_app(void)
{
    for (int n = 0; n < 8; n++) blink_leds();
    for (int n = 0; n < 4; n++) look_up_table();
    for (int n = 0; n < 4; n++) handle_samples();
    scan_log();
    vTaskDelay(1);
}

static void worker(void *arg)
{
    while (1) {
        if (s_work == MEASURE) measure();
        else if (s_work == SMALL) read_buffer(8 * 1024);
        else if (s_work == LARGE_READS) read_buffer(LARGE);
        else if (s_work == BUSY) busy_app();
        else vTaskDelay(1);
    }
}

// The queue demo. Only its task changes the counters, and they keep their values after the end.
static volatile uint32_t demo_samples_received, demo_samples_processed, demo_queue_depth, demo_dropped_samples;
static volatile bool s_queue_runs, s_queue_stops;
static QueueHandle_t s_queue;

static void queue_task(void *arg)
{
    static const char *const phases[] = {"the consumer keeps up", "the consumer is slow", "the consumer catches up"};
    if (!s_queue) s_queue = xQueueCreate(DEMO_QUEUE_SIZE, sizeof(uint32_t));
    assert(s_queue);
    xQueueReset(s_queue);
    demo_samples_received = demo_samples_processed = demo_queue_depth = demo_dropped_samples = 0;
    int64_t start = esp_timer_get_time();
    TickType_t wake = xTaskGetTickCount();
    for (uint32_t tick = 0; tick < DEMO_QUEUE_TICKS && !s_queue_stops; tick++) {
        if (tick % DEMO_QUEUE_PHASE == 0) ESP_LOGI(TAG, "queue at %lld ms, %s", (esp_timer_get_time() - start) / 1000, phases[tick / DEMO_QUEUE_PHASE]);
        uint32_t item = tick;
        demo_samples_received++;
        if (xQueueSend(s_queue, &item, 0) != pdTRUE) demo_dropped_samples++;
        for (uint32_t left = demo_queue_budget(tick); left > 0 && xQueueReceive(s_queue, &item, 0) == pdTRUE; left--) demo_samples_processed++;
        demo_queue_depth = uxQueueMessagesWaiting(s_queue);
        xTaskDelayUntil(&wake, pdMS_TO_TICKS(10));
    }
    ESP_LOGI(TAG, "queue %s at %lld ms, received %lu processed %lu waiting %lu dropped %lu", s_queue_stops ? "stopped" : "done", (esp_timer_get_time() - start) / 1000,
             demo_samples_received, demo_samples_processed, demo_queue_depth, demo_dropped_samples);
    s_queue_runs = false;
    vTaskDelete(NULL);
}

// The measurement. One task counts slowly and notes when, and another repeats the same work and
// times each batch. All of it is printed at the end, so that no output disturbs it.
#define BENCH_TICKS 120
#define BENCH_BATCHES 6000 // One in each tick of the minute, at most.
static volatile uint32_t demo_bench_tick;
static volatile bool s_bench_runs, s_bench_stops;
static int64_t s_tick_at[BENCH_TICKS];
static uint32_t s_batch_took[BENCH_BATCHES];

static void bench_tick_task(void *arg)
{
    TickType_t wake = xTaskGetTickCount();
    for (int at = 0; at < BENCH_TICKS && !s_bench_stops; at++) {
        xTaskDelayUntil(&wake, pdMS_TO_TICKS(500));
        s_tick_at[at] = esp_timer_get_time();
        demo_bench_tick++;
    }
    s_bench_runs = false;
    vTaskDelete(NULL);
}

static int compare_times(const void *one, const void *other)
{
    uint32_t a = *(const uint32_t *)one, b = *(const uint32_t *)other;
    return (a > b) - (a < b);
}

static void bench_task(void *arg)
{
    int64_t start = esp_timer_get_time();
    int batches = 0;
    while (s_bench_runs) {
        int64_t begin = esp_timer_get_time();
        for (int i = 0; i < 100; i++) measure();
        if (batches < BENCH_BATCHES) s_batch_took[batches++] = esp_timer_get_time() - begin;
        vTaskDelay(1);
    }
    uint32_t ticks = demo_bench_tick;
    qsort(s_batch_took, batches, sizeof(s_batch_took[0]), compare_times);
    if (batches) ESP_LOGI(TAG, "bench %s, ticks %lu batches %d median %lu us p95 %lu us most %lu us result %08lx", s_bench_stops ? "stopped" : "done", ticks, batches,
                          s_batch_took[batches / 2], s_batch_took[batches * 95 / 100], s_batch_took[batches - 1], s_result);
    for (uint32_t at = 0; at < ticks; at++) printf("%s%lld%s", at % 10 ? " " : "bench at ", (s_tick_at[at] - start) / 1000, at % 10 == 9 || at + 1 == ticks ? "\n" : "");
    vTaskDelete(NULL);
}

static NOINLINE void draw_text(const char *text)
{
    for (size_t i = 0; i < sizeof(s_screen) - 1 && text[i]; i++) s_screen[i] = text[i];
}

static NOINLINE void update_display(const char *title)
{
    memset(s_screen, 0, sizeof(s_screen));
    draw_text(title);
}

static NOINLINE void run_command(const char *command)
{
    if (!strcmp(command, "queue") || !strcmp(command, "bench")) {
        // Nothing else works beside these two.
        s_work = STOP;
        if (s_queue_runs || s_bench_runs) {
            ESP_LOGW(TAG, "one of them runs already");
        } else if (command[0] == 'q') {
            s_queue_stops = false;
            s_queue_runs = true;
            xTaskCreate(queue_task, "queue", 3072, NULL, 5, NULL);
        } else {
            s_bench_stops = false;
            s_bench_runs = true;
            demo_bench_tick = 0;
            xTaskCreate(bench_tick_task, "tick", 3072, NULL, 6, NULL);
            xTaskCreate(bench_task, "bench", 3072, NULL, 2, NULL);
        }
        return;
    }
    s_queue_stops = s_bench_stops = true;
    if (!strcmp(command, "measure")) s_work = MEASURE;
    else if (!strcmp(command, "small")) s_work = SMALL;
    else if (!strcmp(command, "large")) s_work = LARGE_READS;
    else if (!strcmp(command, "busy")) s_work = BUSY;
    else if (!strcmp(command, "stop")) s_work = STOP;
    else if (!strcmp(command, "crash")) update_display(NULL);
}

void app_main(void)
{
    ESP_ERROR_CHECK(uart_driver_install(UART_NUM_0, 256, 0, 0, NULL, 0));
    uart_vfs_dev_use_driver(UART_NUM_0);
    s_buffer = heap_caps_malloc(LARGE, MALLOC_CAP_SPIRAM);
    assert(s_buffer);
    memset(s_buffer, 0x5a, LARGE);
    xTaskCreate(worker, "worker", 3072, NULL, 0, NULL);
    ESP_LOGI(TAG, "ready");
    char line[32];
    while (fgets(line, sizeof(line), stdin)) {
        line[strcspn(line, "\r\n")] = 0;
        if (!line[0]) continue;
        ESP_LOGI(TAG, "%s", line);
        vTaskDelay(pdMS_TO_TICKS(20));
        run_command(line);
    }
}
