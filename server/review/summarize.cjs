const fs=require('fs');
for (const f of process.argv.slice(2)) { const txt=fs.readFileSync(f,'utf8'); for (const m of txt.matchAll(/^\{\n[\s\S]*?^\}$/gm)) { const o=JSON.parse(m[0]); const tl=o.timeline; delete o.timeline;
 const s=JSON.stringify(o,(k,v)=>typeof v==='string'&&v.includes('┌')?v.split('\n').filter(l=>/'rev'/.test(l)).map(l=>l.replace(/\s+/g,' ')).join(' / '):v); console.log(s); console.log('  timeline: '+tl.map(e=>e.t_ms+'ms '+e.what+(e.out?' => '+e.out:'')).join(' | ')); console.log(); } }
