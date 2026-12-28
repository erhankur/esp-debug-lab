// Reads and decodes a capture beside the page, so that the page answers meanwhile.
'use strict';
importScripts('jtag.js', 'esp-traffic.js', 'esp-capture.js', 'esp-tree.js', 'esp-time.js');
onmessage = ({ data: { buffer, name } }) => {
  try {
    const file = EspCapture.read(buffer);
    const all = file.events.length || 1;
    const recording = EspCapture.decode(file, name, Traffic, (done) => postMessage({ share: done / all }));
    postMessage({ recording: EspTime.prepare(recording) });
  } catch (error) {
    postMessage({ error: error.message });
  }
};
