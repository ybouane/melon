import { open } from "./cdp.mjs";
const S = {
  osm: "https://www.openstreetmap.org/#map=14/38.7139/-9.1394",
  visitlisboa: "https://www.visitlisboa.com/en",
  wikilisbon: "https://en.wikipedia.org/wiki/Lisbon",
  github: "https://github.com/calcom/cal.com",
  stripe: "https://docs.stripe.com/billing/subscriptions/usage-based",
  producthunt: "https://www.producthunt.com/",
  plausible: "https://plausible.io/",
  reedsy: "https://reedsy.com/",
  nextjs: "https://nextjs.org/docs",
};
const p = await open({ width: 1400, height: 860, scale: 4, port: 9530 });
for (const [k, u] of Object.entries(S)) {
  try {
    await p.goto(u, 6500);
    // dismiss obvious cookie/consent/welcome overlays
    await p.eval(`(()=>{for(const b of document.querySelectorAll('button,a')){const t=(b.innerText||'').trim().toLowerCase();if(/^(accept|accept all|agree|got it|ok|i agree|allow all|close)$/.test(t)){try{b.click()}catch{}}}; for(const s of ['#onetrust-banner-sdk','.cookie','[class*=cookie]','[id*=cookie]','.welcome']) document.querySelectorAll(s).forEach(e=>e.remove()); return 1})()`);
    await new Promise(r => setTimeout(r, 1500));
    await p.shot(`a/sites4/${k}.jpg`, { format: "jpeg", quality: 90 });
    console.log("ok", k);
  } catch (e) { console.log("fail", k, e.message); }
}
await p.close();
