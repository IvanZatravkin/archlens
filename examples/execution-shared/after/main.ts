const cache = new SharedWorker(new URL('./cache.ts', import.meta.url));
cache.port.postMessage({key:'image'});
cache.port.onmessage = event => console.log(event.data);
cache.port.start();