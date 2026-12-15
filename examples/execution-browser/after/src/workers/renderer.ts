import {FrameView} from '../view/FrameView';
self.onmessage = event => {
  const port = event.data.port;
  port.onmessage = message => {
    const receivedFrame = message.data;
    const view = new FrameView(receivedFrame, 'live', {animate:true});
  };
  port.start();
};
