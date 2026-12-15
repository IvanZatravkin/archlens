const { buildViews, snapshotFromText } = require('../dist/review/build');
const { writeReviewReport } = require('../dist/review/stored');
const before = `
declare function first():string;declare function second():string;declare function other():string;
export function both(flag:boolean){if(flag){first();}else{second();}}
export function terminal(flag:boolean){if(flag)return first();else return second();}
export function nested(flag:boolean,other:boolean){if(flag){if(other)first();else second();first();}}
export function removed(flag:boolean){if(flag)first();}
export function noGate(x:number){return x;}
export function moved(flag:boolean){first();}
export function loop(flag:boolean){if(flag)first();}
export function defaultChanged(useCache=false){if(useCache)return first();return second();}
export function useDefault(){return defaultChanged();}
export function value(flag:boolean){return flag ? first() : second();}
export function hostile(flag:string){if(flag === '</script><img src=x onerror=alert(1)>')first();}
export function insideCatch(flag:boolean){try{first();}catch{if(flag)second();}}
export function reordered(flag:boolean){if(flag){first();second();}}
export function untouchedCaller(){return both(true);}
export function changedCaller(){return both(false);}
export function long(flag:boolean){if(flag){
${'first();\n'.repeat(40)}}}
`;
const after = `
declare function first():string;declare function second():string;declare function other():string;
export function both(flag:boolean){if(flag){other();}else{second();}}
export function terminal(flag:boolean){if(flag)return other();else return second();}
export function nested(flag:boolean,other:boolean){if(flag){if(other)first();else other();second();}}
export function removed(flag:boolean){}
export function noGate(x:number,enabled?:boolean){return x;}
export function moved(flag:boolean){if(flag)first();}
export function loop(flag:boolean){if(flag){for(const x of [1,2,3])first();}}
export function defaultChanged(useCache=true){if(useCache)return first();return second();}
export function useDefault(){return defaultChanged();}
export function value(flag:boolean){return flag ? other() : second();}
export function hostile(flag:string){if(flag === '</script><img src=x onerror=alert(1)>changed')first();}
export function insideCatch(flag:boolean){try{first();}catch{if(flag)other();}}
export function reordered(flag:boolean){if(flag){second();first();}}
export function untouchedCaller(){return both(true);}
export function changedCaller(){return both(true);}
export function long(flag:boolean){if(flag){
${'second();\n'.repeat(40)}}}
`;
const base = {
    'tsconfig.json': '{"compilerOptions":{"noLib":true}}',
    'cases.ts': before,
    'README.md': '# Contract\nStatic previews.\n',
    'config.json': '{"enabled":false}',
};
const head = {
    ...base,
    'cases.ts': after,
    'README.md': '# Contract\nNew optional flag.\n',
    'config.json': '{"enabled":true}',
};
const d = buildViews(snapshotFromText(base, 'Before'), snapshotFromText(head, 'After'));
d.initialFunction = 'cases.ts#function:both';
d.title = 'Flow regression cases';
writeReviewReport('out/flow-fixtures', d, { replace: true });
console.log(Object.keys(d.decisions.head.functions).length, 'fixture functions');
