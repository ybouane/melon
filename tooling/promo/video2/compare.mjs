import { open } from "./cdp.mjs";
import fs from "node:fs";
const tl = JSON.parse(fs.readFileSync("tl.json","utf8")); const S = tl.S;
fs.writeFileSync("anim-built.html", fs.readFileSync(process.argv[2] || "anim.html", "utf8").replace("TIMELINE", JSON.stringify(tl)));
const p = await open({ width: 1920, height: 1080, scale: 2 });
await p.goto("file:///tmp/promo/v2/anim-built.html", 1500); await p.eval("window.ready");
const flat = `(()=>{const w=document.getElementById('win');w.style.transform='none';w.style.opacity=1;w.style.left='0px';w.style.top='0px';
  for(const id of ['caps','outro','phone','chaos','kin','head']){const e=document.getElementById(id); if(e) e.style.display='none'}; return 1})()`;
for (const [name, t] of [["tools", S[4] + 1.8], ["trip", S[2] + 1.5], ["agent", S[5] + 1.5], ["server", S[6] + .9]]) {
  await p.eval(`render(${t})`); await p.eval(flat); await p.shot(`cmp-${name}.png`, { clip: { x: 0, y: 0, width: 1500, height: 860 } });
}
await p.close();
