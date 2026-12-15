import {Worker} from 'node:worker_threads';
const worker = new Worker(new URL('./worker.ts', import.meta.url));
const source = new ArrayBuffer(24);
worker.postMessage({source},[source]);
worker.on('message', result => { console.log(result); worker.terminate(); });
