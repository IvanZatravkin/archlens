import {FrameView} from '@studio/render';
declare const self: DedicatedWorkerGlobalScope;
self.onmessage = event => {
  const view = new FrameView(event.data, 'live');
  self.postMessage({ready:true});
};
