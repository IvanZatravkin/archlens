function lookup(key:string){return key;}
onconnect = event => {
 const port = event.ports[0];
 port.onmessage = message => port.postMessage(lookup(message.data.key));
 port.start();
};