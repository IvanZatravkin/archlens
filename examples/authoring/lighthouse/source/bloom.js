// Original author artwork. Run only to prepare the local stills and their source snapshot.
// This file has no input from a repository, report, image or plug-in.
function bloom() {
  const sea = coast()
  const lit = peaks(sea, 240)
  const fog = blur(lit, 24, 3)
  const glow = add(sea, fog)
  const soft = blur(sea, 24)
  return {sea, lit, fog, glow, soft}
}

function peaks(image, cutoff) {
  const out = image.cloneNode()
  const ctx = out.getContext('2d')
  const pixels = image.getContext('2d').getImageData(0, 0, out.width, out.height)
  const p = pixels.data
  for (let i = 0; i < p.length; i += 4) {
    if (Math.max(p[i], p[i+1], p[i+2]) < cutoff) {
      p[i] = p[i+1] = p[i+2] = 0
    }
  }
  ctx.putImageData(pixels, 0, 0)
  return out
}

function blur(image, sigma, gain = 1) {
  const out = image.cloneNode()
  const ctx = out.getContext('2d')
  ctx.filter = 'blur(' + sigma + 'px)'
  ctx.globalCompositeOperation = "lighter"
  for (let n = 0; n < gain; n++) ctx.drawImage(image, 0, 0)
  return out
}

function add(image, fog) {
  const out = image.cloneNode()
  const ctx = out.getContext('2d')
  ctx.drawImage(image, 0, 0)
  ctx.globalCompositeOperation = 'lighter'
  ctx.drawImage(fog, 0, 0)
  return out
}

function coast() {
  const canvas = document.createElement('canvas')
  canvas.width = 640
  canvas.height = 512
  const c = canvas.getContext('2d')
  let seed = 129
  const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296
  const rect = (fill, ...v) => { c.fillStyle=fill; c.fillRect(...v) }
  function shape(fill, p) {
    c.fillStyle=fill
    c.beginPath()
    for (let i=0;i<p.length;i+=2) c.lineTo(p[i], p[i+1])
    c.closePath()
    c.fill()
  }
  function grad(top, bottom, ...colors) {
    const g = c.createLinearGradient(0,top,0,bottom)
    colors.forEach((s,i)=>g.addColorStop(i/(colors.length-1),s))
    return g
  }
  function disc(color,x,y,r) {
    c.beginPath()
    c.arc(x,y,r,0,Math.PI*2)
    c.fillStyle=color
    c.fill()
  }
  // A small night print, with the horizon below the lantern.
  const ink='#0c1421', sea='#131f30', steel='#33445a', light='#a1b2c8', gold='#f0b44c'
  rect(grad(0,322,ink,'#173559','#37668a','#8ac2c8','#e5c998'),0,0,640,342)
  for (let i=0;i<140;i++) disc(light,rnd()*640,rnd()*200,rnd()*1.65)
  for(let i=0;i<85;i++) {
    const x=rnd()*840-100, y=95+rnd()*190, w=15+rnd()*175
    shape('rgba(187,221,233,0.08)',[x,y,x+w*.3,y-5,x+w,y-11,x+w*.65,y-5])
  }
  for(let k=0;k<3;k++) {
    const points=[0,340]
    for(let x=0;x<=640;x+=4) {
      const y=221+39*k+65*Math.sin(0.006*x+0.2*k)+13*Math.sin(.03*x-k)+4*Math.sin(.13*x)+rnd()*6
      points.push(x,y)
    }
    shape(['#668393','#42627c','#243b52'][k],[...points,640,340])
  }
  rect(grad(321,512,'#628fa0','#264662',sea),0,321,640,191)
  for(let i=0;i<1800;i++) {
    const x=rnd()*640,y=321+rnd()*192,w=2+rnd()*(y-280)*.26
    rect(rnd()>.46?'rgba(176,239,204,.25)':'rgba(12,20,33,.24)',x,y,w,1+rnd()*1.8)
  }
  for(let i=0;i<55;i++){
    const y=425+rnd()*87, x=365+(rnd()-.5)*(y-340)
    rect(i%2?'#d79d50':gold,x,y,5+rnd()*25,1+rnd()*3)
  }
  // The headland and its strata.
  shape(ink,[0,282,44,279,65,321,144,346,182,333,244,295,306,289,378,299,406,310,466,321,474,359,505,380,557,396,575,418,448,415,382,429,160,421,121,452,0,465])
  for(let i=0;i<80;i++){
    const x=rnd()*450,y=324+rnd()*Math.min(74,40+Math.abs(x-269)*.53)
    shape(i%2?steel:sea,[x,y,x+22,y+5,x+32,y+26,x+13,y+15])
  }
  for(let i=0;i<56;i++){
    const x=rnd()*180,y=332+16*Math.sin(x*.065),h=24+rnd()*95
    for(let j=0;j<4;j++) {
      const w=h*(.07+j*.031), t=y-h+h*j*.18
      shape(i%3?ink:sea,[x,t,x+w,t+h*.52,x-w,t+h*.52])
    }
  }
  // Keeper's cottage.
  rect(light,195,266,126,43)
  rect(steel,195,273,64,36)
  shape(ink,[178,274,204,240,295,240,321,274,291,274,272,249,248,274])
  rect(ink,213,231,10,23)
  for(let x of [207,226,268,286]) rect(gold,x,282,10,14)
  // The striped shaft.
  const x=349
  shape('#d3d9de',[322,141,376,141,399,308,298,308])
  shape('#405776',[322,141,339,141,327,308,298,308])
  shape('#788eab',[339,141,348,141,345,308,327,308])
  for(let y of [178,242]) {
    const w=27+(y-141)*.14
    shape('#17314f',[x-w,y,x+w,y,x+w+4,y+30,x-w-4,y+30])
    shape(ink,[x-w,y,x-13,y,x-16,y+30,x-w-4,y+30])
  }
  for(let y of [217,281]) rect(ink,356,y,9,16)
  shape(ink,[299,141,399,141,377,162,321,162])
  rect(ink,318,86,62,56)
  rect(gold,323,93,52,36)
  rect('#ffdb74',333,93,32,36)
  disc('#ffffff',349,111,13)
  for(let a of [327,369]) rect(ink,a,91,3,41)
  rect(ink,347,41,4,38)
  disc(ink,349,50,5)
  shape(ink,[306,88,349,57,392,88,392,93,306,93])
  shape(steel,[349,57,392,88,367,85])
  for(let a=297;a<=401;a+=13) rect(ink,a,122,3,21)
  for(let y of [121,132,141]) rect(ink,295,y,110,3)
  rect(ink,293,142,114,6)
  // Gulls.
  for (const [a,b,w] of [[114,178,27],[171,149,14],[492,167,19],[536,179,12]]) {
    shape(ink,[a-w,b-9,a-6,b-6,a,b,a+6,b-8,a+w,b-13,a+8,b-5,a,b+5,a-9,b-3])
  }
  // Grain on the print. Leave the lamp, windows and reflections intact.
  const pixels=c.getImageData(0,0,640,512), p=pixels.data
  for(let i=0;i<p.length;i+=4){
    const d=(rnd()-.5)*14
    if(p[i]<240) for(let j=i;j<i+3;j++) p[j]=Math.min(239,p[j]+d)
  }
  c.putImageData(pixels,0,0)
  return canvas
}
