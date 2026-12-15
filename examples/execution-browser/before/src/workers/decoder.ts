self.onmessage = event => {
  const port = event.data.port;
  if (port) {
    const pixels = new ArrayBuffer(64);
    port.postMessage({paused:false, pixels}, [pixels]);
  }
};
