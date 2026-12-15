import {FrameView} from './view/FrameView';
const coordinator = new Worker(new URL('./workers/coordinator.ts', import.meta.url), {type:'module'});
const previewState = { paused: false };
const preview = new FrameView(previewState, 'preview');
coordinator.postMessage({type:'start'});
window.addEventListener('pagehide', () => coordinator.terminate());
