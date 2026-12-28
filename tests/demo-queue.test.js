// The queue demo of tools/demo-app as a simulation, with the numbers and the rule of its own header.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const header = fs.readFileSync(path.join(__dirname, '..', 'tools', 'demo-app', 'main', 'demo_queue.h'), 'utf8');
const number = (name) => Number(new RegExp(`#define ${name} (\\d+)`).exec(header)[1]);
const size = number('DEMO_QUEUE_SIZE');
const phase = number('DEMO_QUEUE_PHASE');
const [, body] = /demo_queue_budget\(uint32_t tick\)\n\{([^}]*)\}/.exec(header);
const budget = new Function('tick', 'DEMO_QUEUE_PHASE', body);

// Goes through the ticks up to `end`, as the task does.
function play(end) {
  const all = { received: 0, processed: 0, waiting: 0, dropped: 0, first: null };
  for (let tick = 0; tick < end; ++tick) {
    all.received += 1;
    if (all.waiting < size) all.waiting += 1;
    else {
      all.dropped += 1;
      all.first ??= tick;
    }
    const taken = Math.min(all.waiting, budget(tick, phase));
    all.waiting -= taken;
    all.processed += taken;
    assert.equal(all.received, all.processed + all.waiting + all.dropped);
  }
  return all;
}

test('the queue demo drops samples only while its consumer is slow', () => {
  assert.deepEqual([size, phase], [64, 500]);
  assert.deepEqual(play(500), { received: 500, processed: 500, waiting: 0, dropped: 0, first: null });
  assert.deepEqual(play(1000), { received: 1000, processed: 750, waiting: 63, dropped: 187, first: 627 });
  assert.deepEqual(play(1500), { received: 1500, processed: 1313, waiting: 0, dropped: 187, first: 627 });
});
