import {FrameView} from '@studio/render';
const worker = new Worker(new URL('./render.worker.ts', import.meta.url), {type:'module'});
const preview = new FrameView({paused:false}, 'preview');
worker.postMessage({paused:false});
window.addEventListener('pagehide', () => worker.terminate());
