const decoder = new Worker(new URL('./decoder.ts', import.meta.url), {type:'module'});
const renderer = new Worker(new URL('./renderer.ts', import.meta.url), {type:'module'});
const channel = new MessageChannel();
decoder.postMessage({port:channel.port1}, [channel.port1]);
renderer.postMessage({port:channel.port2}, [channel.port2]);
self.onmessage = event => { decoder.postMessage(event.data); };
