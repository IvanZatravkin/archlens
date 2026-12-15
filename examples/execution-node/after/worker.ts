import {parentPort} from 'node:worker_threads';
import {normalize} from './normalize';
parentPort.on('message', data => {
  const result = normalize(new Float64Array(data.source));
  parentPort.postMessage(result);
});
