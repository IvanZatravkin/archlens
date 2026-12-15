import { mixBlock } from './dsp';
self.onmessage = (event) => {
    mixBlock(event.data.out);
};
