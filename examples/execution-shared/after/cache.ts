function lookup(key:string){return key.toLowerCase();}
onconnect = event => {
 const port = event.ports[0];
 port.onmessage = message => port.postMessage(lookup(message.data.key));
 port.start();
};