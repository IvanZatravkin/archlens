'use strict';
/** Made-up small parity cases covering execution, decision, number notation and parser edge cases. */
function huntInputs() {
    return {
        '01-type-level-computed-getter': [
            {
                'main.ts':
                    "function getKey(): 'run' {\n  return 'run';\n}\nconst holder = {\n  get key(): 'run' {\n    return getKey();\n  },\n};\nconst dyn: Record<string, string> = {};\ndeclare const k: string;\nexport interface Api {\n  [holder.key](): void;\n  [dyn[k]](): void;\n}\nexport type Handler = (arg: { [holder.key]: number }) => void;\n",
            },
        ],
        '02-node-modules-undefined': [
            {
                'tsconfig.json': '{"files":["node_modules/pkg/index.d.ts","main.ts"]}',
                'node_modules/pkg/index.d.ts': 'declare var undefined: undefined;\n',
                'main.ts':
                    'export function check(x?: number) {\n  if (x === undefined) return 1;\n  return 0;\n}\nexport function shadowed(x: number) {\n  const undefined = x;\n  if (undefined) return 1;\n  return 0;\n}\n',
            },
        ],
        '03-jsx-escaped-dom-prop': [
            {
                'main.tsx':
                    'function handleClick() {}\nexport function App() {\n  return <button on\\u0043lick={handleClick} />;\n}\nApp();\n',
            },
            { execution: { entries: [{ file: 'main.tsx', kind: 'browser-main' }], callbackPresets: ['react'] } },
        ],
        '04-decision-large-numbers': [
            {
                'main.ts':
                    'export function checkNumbers(x: number) {\n  if (x === 1e20) return 1;\n  if (x === 1e21) return 2;\n  if (x === 9007199254740993) return 3;\n  if (x === 0x10 || x === 0b10 || x === 0o10 || x === 1_000) return 4;\n  if (x === 1e309 || x === 1e-400) return 5;\n  return 0;\n}\n',
            },
        ],
        '05-decision-truncate-astral-87': [
            {
                'main.ts':
                    'export function astralBoundary() {\n  return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa😀bbbb";\n}\n',
            },
        ],
        '06-omitted-expr-depth-40': [
            { 'main.ts': 'export const sparseAtDepth40 = !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!([,]);\n' },
        ],
        '07-decision-invalid-stmt-kind': [
            {
                'main.ts':
                    'export function brokenStatements() {\n  export;\n  export as namespace Foo;\n  return 1;\n}\n',
            },
        ],
        '08-worker-mjsx-stem': [
            {
                'foo.mjsx': 'self.onmessage = () => {};\n',
                'main.ts': "export const foo = new Worker(new URL('./foo.mjsx', import.meta.url));\n",
            },
            { execution: { entries: [{ file: 'main.ts', kind: 'browser-main' }] } },
        ],
        '09-non-ascii-locale-order': [
            {
                'ä.html': '<script type="module" src="./a.ts"></script>\n',
                'z.html': '<script type="module" src="./z.ts"></script>\n',
                'a.ts': 'export function ä() { return 1; }\nexport function z() { return 2; }\nä(); z();\n',
                'z.ts': 'export const ok = 1;\n',
            },
            { execution: { discoverHtml: true } },
        ],
        '10-decision-logical-short-circuit': [
            {
                'main.ts':
                    'declare function fallback(): number;\ndeclare function sideEffect(): void;\nexport function logicals(a: boolean, b: number | null | undefined, c: number) {\n  const x = a && b || c;\n  const y = b ?? fallback();\n  a && sideEffect();\n  return b ?? x + y;\n}\n',
            },
        ],
        '11-decision-ternary-and-call-arg': [
            {
                'main.ts':
                    'function combine(a: number, b: number) {\n  return a + b;\n}\nclass Box {\n  constructor(public v: number) {}\n}\nexport function ternaries(flag: boolean, alt: boolean) {\n  const pick = flag ? (alt ? 1 : 2) : 3;\n  combine(flag ? 10 : 20, (alt ? 30 : 40));\n  new Box(flag ? 5 : 6);\n  return flag ? pick : 0;\n}\n',
            },
        ],
        '12-decision-else-if-continuation': [
            {
                'main.ts':
                    "declare function log(s: string): void;\nexport function classify(x: number, y: boolean) {\n  if (x < 0) {\n    return -1;\n  } else if (x === 0) {\n    throw new Error('zero');\n  }\n  log('positive');\n  if (y) {\n    return 1;\n  } else {\n    throw new Error('no');\n  }\n  log('unreachable');\n}\n",
            },
        ],
        '13-decision-try-catch-finally-regions': [
            {
                'main.ts':
                    'declare function step(n: number): void;\nexport function regions(a: boolean, b: boolean) {\n  try {\n    if (a) return 1;\n    step(1);\n  } catch (err) {\n    try {\n      if (b) throw err;\n    } finally {\n      step(2);\n    }\n  } finally {\n    step(3);\n  }\n  try {\n    step(4);\n  } finally {\n    if (!a) return 5;\n  }\n  return 0;\n}\n',
            },
        ],
        '14-decision-switch-loops-labels': [
            {
                'main.ts':
                    'declare function touch(n: number): void;\nexport function control(x: number, xs: number[], obj: Record<string, number>) {\n  switch (x) {\n    case 0:\n    case 1:\n      if (xs.length > 0) return 1;\n      break;\n    default:\n      touch(x);\n  }\n  outer: for (let i = 0; i < xs.length; i++) {\n    while (x > 0) {\n      x--;\n      continue outer;\n    }\n    do {\n      break outer;\n    } while (false);\n  }\n  for (const k in obj) {\n    touch(obj[k]);\n  }\n  return 0;\n}\n',
            },
        ],
        '15-decision-param-writes-all-forms': [
            {
                'main.ts':
                    'export function paramWrites(\n  a: number,\n  b: number,\n  c: number,\n  d: { x?: number },\n  e: { k: number },\n  f: number,\n  g: number,\n  h: number,\n) {\n  a = 1;\n  b += 2;\n  c++;\n  delete d?.x;\n  ({ k: e.k } = { k: 3 });\n  {\n    let f = 10;\n    f = 20;\n  }\n  const cb = () => {\n    g = 4;\n    var h = 5;\n    return h;\n  };\n  if (a || b || c || d.x || e.k || f || g || h) return cb();\n  return 0;\n}\n',
            },
        ],
        '16-decision-object-keys-and-proto': [
            {
                'main.ts':
                    "export function sink(v: unknown) {\n  return v;\n}\nexport function objectKeys(__proto__: number, a: number) {\n  sink({ b: 1, 4294967295: 2, 4294967294: 3, 0: 4, '01': 5, '': 6, 0b10n: 7, b: a, __proto__ });\n  sink({ __proto__: null, a: 1 });\n  sink({ ...{ a }, get x() { return a; } });\n}\n",
            },
        ],
        '17-decision-optional-chain-and-element': [
            {
                'main.ts':
                    "export class Secret {\n  #flag = true;\n  read(other?: Secret) {\n    if (other?.#flag) return 1;\n    return 0;\n  }\n}\nexport function chains(\n  a: any,\n  { nested }: { nested?: { ok?: boolean } },\n  fn?: () => boolean,\n) {\n  if ((a as any)?.['x'] || a!?.[`y`] || a?.[0] || a?.p.q || nested?.ok || fn?.()) {\n    return 1;\n  }\n  return 0;\n}\n",
            },
        ],
        '18-decision-destructuring-and-defaults': [
            {
                'main.ts':
                    "const dyn = 'k';\nexport function destructured(\n  [, second, ...rest]: number[],\n  { ['x']: x, [0]: zero, [dyn]: d, y = 1 }: Record<string, any> = {},\n  z = second,\n) {\n  if (second || rest.length || x || zero || d || y || z) return 1;\n  return 0;\n}\n",
            },
        ],
        '19-decision-declared-properties-depth': [
            {
                'main.ts':
                    "export function declaredProps(\n  this: { active?: boolean },\n  opts: {\n    a: { b: { c: { d: number } } };\n    'k-1'?: string;\n    0: boolean;\n  },\n) {\n  if (this.active || opts['k-1'] || opts[0] || opts.a.b.c.d) return 1;\n  return 0;\n}\n",
            },
        ],
        '20-decision-const-alias-and-prior-call': [
            {
                'main.ts':
                    'declare function mutate(): void;\nexport function aliasAndCalls(o: { flag: boolean; other: boolean }) {\n  const c = o.flag;\n  let m = o.other;\n  const deferred = () => mutate();\n  if (c && o.flag) {\n    class C {\n      static {\n        mutate();\n      }\n    }\n    void C;\n    if (o.flag) return 1;\n  }\n  mutate();\n  if (o.flag || m) return deferred();\n  return 0;\n}\n',
            },
        ],
        '21-decision-written-declarations': [
            {
                'main.ts':
                    'export let modState = 0;\nexport namespace NS {\n  export let nsState = 0;\n}\nexport class Store {\n  pub = 0;\n  #priv = 0;\n  get val() {\n    return this.#priv;\n  }\n  set val(v: number) {\n    this.#priv = v;\n  }\n  update(v: number) {\n    let local = 0;\n    modState = v;\n    NS.nsState = v;\n    this.pub = v;\n    this.#priv = v;\n    this.val = v;\n    local = v;\n    modState += v;\n    return local;\n  }\n}\n',
            },
        ],
        '22-decision-call-resolution-and-currying': [
            {
                'main.ts':
                    "export function target(x: string): number;\nexport function target(x: number): number;\nexport function target(x: string | number) {\n  return x ? 1 : 0;\n}\nexport class Item {\n  constructor(public ok: boolean) {}\n}\nfunction make() {\n  return target;\n}\nexport function caller(flag: boolean, d = target(1)) {\n  const alias = target;\n  const typed = alias as typeof target;\n  const Make = Item;\n  typed('a');\n  new Make(flag);\n  make()(d);\n  target(...([d] as [number]));\n  [1].map(() => target(2));\n}\nexport class Holder {\n  x = target(3);\n  static {\n    target(4);\n  }\n}\n",
            },
        ],
        '23-decision-depth-18-boundary': [
            {
                'main.ts':
                    "export function depthAndObserved(opts: any, ...args: number[]) {\n  if (!!!!!!!!!!!!!!!!!!opts['a.b']) return 1;\n  if (!!!!!!!!!!!!!!!!!!!opts['a.b']) return 2;\n  if (args.length > 0) return 3;\n  return 0;\n}\n",
            },
        ],
        '24-exec-add-event-listener-and-timers': [
            {
                'main.ts':
                    "function onMsg(e: MessageEvent) {\n  void e.data;\n}\nfunction onClick() {}\nfunction onInterval() {}\nfunction onFrame() {}\nfunction onMicrotask() {}\nconst ch = new MessageChannel();\nch.port2.addEventListener('message', onMsg);\nch.port1.postMessage('ping');\nwindow.addEventListener('click', onClick);\ndocument.addEventListener('keydown', onClick);\nsetInterval(onInterval, 100);\nrequestAnimationFrame(onFrame);\nqueueMicrotask(onMicrotask);\n",
            },
        ],
        '25-exec-promise-all-reject-catch-new': [
            {
                'main.ts':
                    "async function makePort() {\n  return new MessageChannel().port1;\n}\nfunction onErr() {}\nfunction onDone(p: MessagePort) {\n  p.postMessage('ok');\n}\nconst exec = new Promise<void>((resolve) => {\n  setTimeout(resolve, 0);\n});\nconst both = Promise.all([makePort(), Promise.resolve(new ArrayBuffer(8))]);\nboth.then(([p]) => onDone(p), onErr).catch(onErr);\nPromise.reject('boom').catch(onErr);\nvoid exec;\n",
            },
        ],
        '26-exec-this-lexical-arrow-and-class': [
            {
                'main.ts':
                    "function staticInit() {}\nfunction staticBlock() {}\nclass Hub {\n  static boot = staticInit();\n  static {\n    staticBlock();\n  }\n  constructor(public readonly port: MessagePort = new MessageChannel().port1) {}\n  wire() {\n    return () => () => {\n      this.port.postMessage('via-lexical-this');\n    };\n  }\n}\n(new Hub).wire()()();\n",
            },
        ],
        '27-exec-getters-setters-and-bracket': [
            {
                'main.ts':
                    "const ch = new MessageChannel();\nclass Box {\n  #p?: MessagePort;\n  set port(_: MessagePort) {}\n  get port() {\n    return ch.port1;\n  }\n  attach(p: MessagePort) {\n    this.#p ??= p;\n    this.#p['onmessage'] = () => {};\n  }\n}\nconst b = new Box();\nb.attach(ch.port2);\nb.port.postMessage('via-dot-getter');\nb['port'].postMessage('via-bracket-getter');\n",
            },
        ],
        '28-exec-destructuring-and-holes': [
            {
                'main.ts':
                    "const ch = new MessageChannel();\nfunction dispatch(\n  [, { 0: p1, 'a-b': p2 }]: [undefined, { 0: MessagePort; 'a-b': MessagePort }],\n  fallback = ch.port2,\n) {\n  p1.postMessage('hi');\n  p2.onmessage = () => {};\n  fallback.onmessage = () => {};\n}\ndispatch([, { 0: ch.port1, 'a-b': ch.port2 }], undefined);\n",
            },
        ],
        '29-exec-shared-worker-multi-client': [
            {
                'main.ts':
                    "const sw = new SharedWorker(new URL('./sw.ts', import.meta.url), { name: 'hub' });\nconst ch = new MessageChannel();\nsw.port.postMessage({ p: ch.port2 }, [ch.port2]);\nsw.port.close();\nch.port1.postMessage('direct');\n",
                'sw.ts':
                    "self.addEventListener('connect', (e: MessageEvent) => {\n  const client = e.ports[0];\n  client.addEventListener('message', (msg: MessageEvent) => {\n    msg.data.p.addEventListener('message', () => {});\n  });\n});\n",
            },
            { execution: { entries: [{ file: 'main.ts', kind: 'browser-main' }] } },
        ],
        '30-exec-node-worker-once-and-aliases': [
            {
                'main.ts':
                    "import { Worker as NodeWorker, 'MessageChannel' as MC } from 'node:worker_threads';\nconst { port1, port2 } = new MC();\nconst w = new NodeWorker(new URL('./nw.ts', import.meta.url), {\n  workerData: { port: port2 },\n  transferList: [port2],\n});\nw.once('message', (payload) => { void payload; });\nport1.postMessage('start');\n",
                'nw.ts':
                    "import * as wt from 'node:worker_threads';\nwt.workerData.port.once('message', (d: unknown) => wt.parentPort?.postMessage(d));\n",
            },
            { execution: { entries: [{ file: 'main.ts', kind: 'node-main' }] } },
        ],
        '31-exec-dynamic-import-namespace': [
            {
                'dep.ts': 'export function ping() {}\nexport const ch = new MessageChannel();\nexport default ch;\n',
                'main.ts':
                    "export async function load(dyn: string) {\n  const ns = await import('./dep');\n  ns.ping();\n  ns.default.port1.postMessage('hi');\n  await import(dyn);\n}\nload('./unknown');\n",
            },
            { execution: { entries: [{ file: 'main.ts', kind: 'browser-main' }] } },
        ],
        '32-exec-jsx-spread-member-children': [
            {
                'main.tsx':
                    'function onTap() {}\nfunction Child() { return <span />; }\nconst UI = { Child };\nexport function App(props: Record<string, unknown>, show: boolean) {\n  return (\n    <>\n      <button {...props} onClick={onTap} on={onTap} />\n      {show && <UI.Child />}\n    </>\n  );\n}\nApp({}, true);\n',
            },
            { execution: { entries: [{ file: 'main.tsx', kind: 'browser-main' }], callbackPresets: ['react'] } },
        ],
        '33-exec-walk-flow-try-switch-loops': [
            {
                'main.ts':
                    'function reachedTry() {}\nfunction reachedCatch() {}\nfunction reachedFinally() {}\nfunction deadAfterTrueReturn() {}\nfunction reachedLoop() {}\nfunction run(n: number) {\n  try {\n    if (true) {\n      reachedTry();\n      return;\n    }\n    deadAfterTrueReturn();\n  } catch {\n    reachedCatch();\n  } finally {\n    reachedFinally();\n  }\n  switch (n) {\n    case 1:\n      for (let i = 0; i < n; i++) reachedLoop();\n      return;\n  }\n}\nrun(1);\n',
            },
        ],
        '34-exec-postmessage-transfer-variants': [
            {
                'main.ts':
                    "class Payload {\n  sab = new SharedArrayBuffer(8);\n  self?: Payload;\n}\nconst p = new Payload();\np.self = p;\nconst ch = new MessageChannel();\nconst buf = new ArrayBuffer(8);\nch.port2.addEventListener('message', (e) => {\n  void e.data.sab;\n});\nch.port1.postMessage(p);\nch.port1.postMessage({ buf }, [buf, , p.sab]);\nch.port1.postMessage({ port: ch.port2 }, { transfer: [ch.port2] });\nch.port1.postMessage({ a: 1 }, { targetOrigin: '*' });\nch.port1.postMessage({ a: 2 }, [Promise.resolve(1) as any]);\n",
            },
        ],
        '35-exec-optional-calls-and-shorthand': [
            {
                'main.ts':
                    "function ping() {}\nconst ch = new MessageChannel();\nconst port = ch.port1;\nconst bag = { port };\nconst copy = { ...bag };\nconst fn: (() => void) | undefined = ping;\nfn?.();\ncopy?.['port']?.postMessage('via-shorthand');\ndeclare const canvas: HTMLCanvasElement;\nconst off = canvas.transferControlToOffscreen();\nch.port1.postMessage({ off }, [off]);\n",
            },
        ],
        '36-exec-html-inert-and-urls': [
            {
                'index.html':
                    '<!-- <script type="module" src="./commented.ts"></script> -->\n<template><script type="module" src="./inert.ts"></script></template>\n<noscript><script type="module" src="./noscript.ts"></script></noscript>\n<style><script type="module" src="./in-style.ts"></script></style>\n<script type="module" data-x="a>b" src="/src/main.ts" src="./ignored-dup.ts"></script>\n<script type="module" src="https://cdn.example.com/a.js"></script>\n<script type="module" src="//cdn.example.com/b.js"></script>\n<script type="module" src="./missing.ts"></script>\n',
                'src/main.ts': 'export const ok = 1;\n',
                'commented.ts': 'export const bad1 = 1;\n',
                'inert.ts': 'export const bad2 = 1;\n',
                'noscript.ts': 'export const bad3 = 1;\n',
                'in-style.ts': 'export const bad4 = 1;\n',
                'ignored-dup.ts': 'export const bad5 = 1;\n',
            },
            { execution: { discoverHtml: true } },
        ],
        'small-number-notation': [
            {
                'main.ts':
                    'export function checkSmall(x: number) {\n  if (x === 0.000001) return 1;\n  if (x === 1e-7) return 2;\n  if (x === 1e21) return 3;\n  return 0;\n}\n',
            },
        ],
        'tsconfig-paths-string-entry': [
            {
                'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { 'a/*': 'one/*' } } }),
                'main.ts': "import { x } from 'a/foo';\nexport { x };\n",
            },
        ],
        'jsx-unclosed-attribute': [
            { 'a.tsx': 'export const el = <p t="abc;\nf("//a");\n' },
            undefined,
            { 'a.tsx': 'export const el = <p t="abc;\nf("//b");\n' },
        ],
    };
}
module.exports = { huntInputs };
