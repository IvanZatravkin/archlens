// @feature standalone-code-atlas

import { elkInput, flattenLayout } from '../atlas/projection';
import type { LayoutResult, Projection } from '../atlas/model';
// @topic elk-graph-layout
/** A layout timeout really terminates computation; it is not a Promise.race around a busy UI thread. */
export class LayoutService {
    private cache = new Map<string, LayoutResult>();
    private current?: Worker;
    private cancelCurrent?: () => void;
    async run(projection: Projection): Promise<LayoutResult> {
        return this.runInput(projection.key, elkInput(projection));
    }
    async runInput(key: string, input: object): Promise<LayoutResult> {
        this.cancel();
        const cached = this.cache.get(key);
        if (cached) return structuredClone(cached);
        const code = JSON.parse(document.getElementById('elk-source')!.textContent!) as string;
        // Supply GWT's Error/Math global while hiding self so ELK exports its in-process worker adapter.
        const workerSource = `var module={exports:{}};var exports=module.exports;function require(id){throw new Error('External worker module blocked: '+id)}\n(function(){var global=globalThis;var self=undefined;var document=undefined;\n${code}\n})();\nself.onmessage=async function(e){try{var elk=new module.exports();var result=await elk.layout(e.data);self.postMessage({ok:true,result})}catch(err){self.postMessage({ok:false,error:String(err)})}};`;
        const url = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
        return new Promise((resolve, reject) => {
            let worker: Worker;
            try {
                worker = new Worker(url);
            } catch (err) {
                URL.revokeObjectURL(url);
                reject(err);
                return;
            }
            URL.revokeObjectURL(url);
            this.current = worker;
            let settled = false;
            const cleanup = () => {
                if (settled) return false;
                settled = true;
                clearTimeout(timer);
                worker.terminate();
                if (this.current === worker) {
                    this.current = undefined;
                    this.cancelCurrent = undefined;
                }
                return true;
            };
            const timer = setTimeout(() => {
                if (cleanup())
                    reject(
                        new Error(
                            'Layout exceeded 15 seconds. Collapse some containers; the full index and list remain available.',
                        ),
                    );
            }, 15000);
            this.cancelCurrent = () => {
                if (cleanup()) reject(new Error('Layout superseded'));
            };
            worker.onerror = (e) => {
                if (cleanup()) reject(new Error(e.message || 'Layout worker failed. Use the List view.'));
            };
            worker.onmessage = (e) => {
                if (!cleanup()) return;
                if (!e.data.ok) {
                    reject(new Error(e.data.error));
                    return;
                }
                const result = flattenLayout(e.data.result);
                this.cache.set(key, structuredClone(result));
                if (this.cache.size > 12) this.cache.delete(this.cache.keys().next().value!);
                resolve(result);
            };
            worker.postMessage(input);
        });
    }
    cancel() {
        this.cancelCurrent?.();
    }
}
