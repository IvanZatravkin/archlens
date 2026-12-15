import {FrameView} from '@studio/render';
declare const self: DedicatedWorkerGlobalScope;
self.onmessage = event => {
  const view = new FrameView(event.data, 'live', {enabled:true, speed:2});
  self.postMessage({ready:true});
};
