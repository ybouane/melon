// Vector (HTML) rebuilds of Melon's tool panes, matched to real captures — crisp at any camera zoom.
const MONO = `'SF Mono', ui-monospace, Menlo, monospace`;
const PC = { bg: "#1a1b1e", ink: "#e6e7ea", muted: "#9a9ba3", faint: "#6b6c74", line: "rgba(255,255,255,.07)",
  kw: "#b9a1dd", str: "#a3c695", type: "#89c5d1", num: "#e2b36d", com: "#6b7474", b1: "#e2c36a", b2: "#c79bd8", b3: "#78b4e4",
  green: "#8bdcae", yellow: "#e0b05c", cyan: "#7fdbe8", red: "#e07a7a", blue: "#7aa8f0" };
const sv = (d, w = 14, extra = "") => `<svg width="${w}" height="${w}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" ${extra}>${d}</svg>`;
const I = {
  folder: sv(`<path d="M1.8 4.2c0-.8.6-1.4 1.4-1.4h3l1.4 1.6h5.2c.8 0 1.4.6 1.4 1.4v6.4c0 .8-.6 1.4-1.4 1.4H3.2c-.8 0-1.4-.6-1.4-1.4z"/>`),
  branch: sv(`<circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="11.5" cy="5.5" r="1.5"/><path d="M4.5 5v6M11.5 7c0 2.5-3 3-7 4"/>`),
  chev: sv(`<path d="M6 4l4 4-4 4"/>`, 12), back: sv(`<path d="M10 3 5 8l5 5"/>`), fwd: sv(`<path d="M6 3l5 5-5 5"/>`), up: sv(`<path d="M8 13V3M4 7l4-4 4 4"/>`),
  search: sv(`<circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5 14 14"/>`, 13), list: sv(`<path d="M3 4h10M3 8h10M3 12h10"/>`), grid4: sv(`<rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="9" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="2.5" y="9" width="4.5" height="4.5" rx="1"/><rect x="9" y="9" width="4.5" height="4.5" rx="1"/>`),
  filter: sv(`<path d="M2.5 4h11M4.5 8h7M6.5 12h3"/>`), panel: sv(`<rect x="2" y="2.5" width="12" height="11" rx="2"/><path d="M10 2.5v11"/>`), refresh: sv(`<path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.5V5h-2.5"/>`), plus: sv(`<path d="M8 3v10M3 8h10"/>`),
  file: sv(`<path d="M4 1.8h5.2L12.5 5v9.2H4z"/><path d="M9 1.8V5h3.5"/>`), doc: sv(`<path d="M4 1.8h5.2L12.5 5v9.2H4z"/><path d="M6 8h4.5M6 10.5h4.5"/>`),
  clip: sv(`<path d="M12.5 7.5 8 12a3 3 0 0 1-4.2-4.2l5-5a2 2 0 0 1 2.8 2.8l-5 5a1 1 0 0 1-1.4-1.4L9.5 5"/>`), shield: sv(`<path d="M8 1.8 13 3.6v4.1c0 3-2.2 5.3-5 6.5-2.8-1.2-5-3.5-5-6.5V3.6z"/>`, 13),
  arrowUp: sv(`<path d="M8 13V3M4 7l4-4 4 4"/>`), cdown: sv(`<path d="M4 6l4 4 4-4"/>`, 11), dots: `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><circle cx="3" cy="8" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="13" cy="8" r="1.3"/></svg>`,
  changes: sv(`<rect x="3" y="1.8" width="10" height="12.4" rx="1.6"/><path d="M6 6h4M8 4v4M6 11h4"/>`, 13),
};
const CLAUDE = (s = 16) => `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="#d97757"><path d="M4.7 15.9 9.3 13.3l.1-.2-.1-.1H9l-.8-.1-2.6-.1-2.3-.1-2.2-.1-.6-.1L0 11.9l.1-.3.5-.3h.6l1.5.1 2.2.2 1.6.1 2.4.2h.4l.1-.2-.1-.1-.1-.1-2.3-1.6-2.5-1.6-1.3-1-.7-.5-.4-.5-.2-1 .7-.7h.9l.2.1.9.7 1.9 1.4 2.4 1.8.4.3.1-.1v-.1l-.2-.3-1.3-2.4-1.4-2.4-.6-1-.2-.6c-.1-.3-.1-.5-.1-.7l.7-1 .4-.1 1 .1.4.4.6 1.4 1 2.2 1.5 3 .5.9.2.8.1.3h.2v-.1l.1-1.6.2-2.1.2-2.7.1-.8.4-.9.7-.5.6.3.5.7-.1.4-.3 1.9-.6 3-.4 2.1h.2l.3-.3 1.1-1.4 1.8-2.3.8-.9.9-1 .6-.5h1.1l.8 1.2-.4 1.3-1.1 1.4-1 1.2-1.3 1.8-.8 1.4.1.1h.2l3.1-.6 1.7-.3 2-.3.9.4.1.4-.4.9-2.1.5-2.5.5-3.7.9h-.1l.1.1 1.7.1.7.1h1.8l3.3.2.9.6.5.7-.1.5-1.3.7-1.8-.4-4.2-1-1.4-.4h-.2v.1l1.2 1.2 2.2 2 2.8 2.6.1.6-.4.5-.4-.1-2.5-1.9-1-.8-2.2-1.9h-.1v.2l.5.7 2.7 4 .1 1.2-.2.4-.7.2-.8-.1-1.6-2.2-1.6-2.5-1.3-2.2-.2.1-.8 8.2-.4.4-.8.3-.7-.5-.4-.9.4-1.8.5-2.4.4-1.9.3-2.4.2-.8v-.1h-.2l-1.9 2.6-2.8 3.8-2.3 2.4-.5.2-.9-.5.1-.9.5-.8 3.1-3.9 1.9-2.4 1.2-1.4v-.2h-.1l-8.1 5.3-1.4.2-.6-.6.1-.9.3-.3 2.5-1.7z"/></svg>`;
const SB = (left, right) => `<div style="position:absolute;left:0;right:0;bottom:0;height:27px;border-top:1px solid ${PC.line};display:flex;align-items:center;justify-content:space-between;padding:0 12px;font:500 11.5px 'Inter Variable';color:${PC.faint}">${left}<span style="display:flex;gap:14px;align-items:center">${right}</span></div>`;
const RUN = `<span>zsh</span><span style="display:flex;gap:5px;align-items:center"><i style="width:6px;height:6px;border-radius:50%;background:#3ddc84;display:inline-block"></i>Running</span>`;
const pane = (inner) => `<div style="position:absolute;inset:0;background:${PC.bg};color:${PC.ink};overflow:hidden;-webkit-font-smoothing:antialiased">${inner}</div>`;

/* ---------- editor: usage.ts ---------- */
function editorPane() {
  const k = (s) => `<span style="color:${PC.kw}">${s}</span>`, ty = (s) => `<span style="color:${PC.type}">${s}</span>`, st = (s) => `<span style="color:${PC.str}">${s}</span>`,
    n = (s) => `<span style="color:${PC.num}">${s}</span>`, cm = (s) => `<span style="color:${PC.com};font-style:italic">${s}</span>`, b1 = (s) => `<span style="color:${PC.b1}">${s}</span>`,
    b2 = (s) => `<span style="color:${PC.b2}">${s}</span>`, b3 = (s) => `<span style="color:${PC.b3}">${s}</span>`;
  const L = [
    `${k("import")} ${b1("{")} db ${b1("}")} ${k("from")} ${st('"../db"')};`, ``,
    `${k("export")} ${k("interface")} ${ty("UsageWindow")} ${b1("{")} accountId: ${ty("string")}; from: ${ty("Date")}; to: ${ty("Date")} ${b1("}")}`, ``,
    cm("/** Events counted against the plan, per account, per billing window. */"),
    `${k("export")} ${k("async")} ${k("function")} ${ty("countEvents")}${b1("(")}${b2("{")} accountId, from, to ${b2("}")}: ${ty("UsageWindow")}${b1(")")}: ${ty("Promise")}${b1("&lt;")}${ty("number")}${b1("&gt;")} ${b1("{")}`,
    `  ${k("const")} row = ${k("await")} db.${ty("one")}${b2("(")}`,
    `    ${st('"select count(*)::int as n from events where account_id = $1 and at &gt;= $2 and at &lt; $3"')},`,
    `    ${b3("[")}accountId, from, to${b3("]")},`, `  ${b2(")")};`, `  ${k("return")} row.n;`, b1("}"), ``,
    `${k("export")} ${k("function")} ${ty("overage")}${b1("(")}plan: ${b2("{")} includedEvents: ${ty("number")}; perThousand: ${ty("number")} ${b2("}")}, used: ${ty("number")}${b1(")")}: ${ty("number")} ${b1("{")}`,
    `  ${k("const")} extra = ${ty("Math")}.${ty("max")}${b2("(")}${n("0")}, used - plan.includedEvents${b2(")")};`,
    `  ${cm("// Stripe meters bill in whole units of 1,000 events.")}`,
    `  ${k("return")} ${ty("Math")}.${ty("ceil")}${b2("(")}extra / ${n("1000")}${b2(")")} * plan.perThousand;`, b1("}"), ``];
  const crumbs = ["tideline-app", "api", "src", "billing"].map(c => `<span>${c}</span><span style="opacity:.55;display:flex">${I.chev}</span>`).join("");
  return pane(`
   <div style="position:absolute;left:0;right:0;top:0;height:33px;border-bottom:1px solid ${PC.line};display:flex;align-items:center;gap:8px;padding:0 13px;font:500 12px 'Inter Variable';color:${PC.muted}">
     <span style="display:flex;color:${PC.blue}">${I.folder}</span>${crumbs}<span style="color:${PC.ink}">usage.ts</span></div>
   <div style="position:absolute;left:0;top:47px;font:400 13px/20px ${MONO}">${L.map((l, i) => `<div style="display:flex"><span style="width:38px;text-align:right;color:${i === 0 ? PC.muted : PC.faint};flex:none">${i + 1}</span><span style="padding-left:18px;white-space:pre">${l}</span></div>`).join("")}</div>
   ${SB(`<span style="width:7px;height:7px;border-radius:50%;background:${PC.faint};opacity:.7"></span>`, `<span>Ln 1, Col 1</span><span>Spaces: 2</span><span>UTF-8</span><span>LF</span><span>TypeScript</span>`)}`);
}
/* ---------- terminal (tideline) ---------- */
function termPane() {
  const g = (s) => `<span style="color:${PC.green};font-weight:700">${s}</span>`;
  return pane(`<div style="position:absolute;left:11px;top:13px;right:8px;font:400 13px/19.5px ${MONO};white-space:pre"><span style="color:${PC.yellow}">69ffb66</span> <span style="color:${PC.yellow}">(</span><span style="color:${PC.cyan};font-weight:700">HEAD -&gt; </span>${g("feat/usage-based-billing")}<span style="color:${PC.yellow}">, </span>${g("main")}<span style="color:${PC.yellow}">)</span> Usage counting and overage
 <span style="color:${PC.red}">M</span> api/src/billing/usage.test.ts
 <span style="color:${PC.red}">M</span> api/src/billing/usage.ts
<span style="color:${PC.ink}">➜</span> tideline % <span style="display:inline-block;width:8px;height:16px;background:${PC.blue};vertical-align:-3px"></span></div>
   ${SB(`<span style="display:flex;gap:6px;align-items:center">${I.folder}tideline-app<span style="margin-left:8px;display:flex;gap:5px;align-items:center">${I.branch}feat/usage-based-billing</span></span>`, RUN)}`);
}
/* ---------- server terminal ---------- */
function serverTermPane() {
  const P = `<span style="color:${PC.green}">deploy@prod-eu-1</span>:<span style="color:${PC.blue}">~/orchard-api</span>$`;
  return pane(`<div style="position:absolute;left:11px;top:13px;right:8px;font:400 13px/19.5px ${MONO};white-space:pre">${P} ~/status
<span style="color:#3ddc84">●</span> orchard-api.service - Orchard API
   Active: <span style="color:${PC.green}">active (running)</span> since Mon 2026-10-19 08:12:44 UTC; 6 weeks 2 days a
go
   Main PID: 2210 (node)   Tasks: 11   Memory: 184.2M

 12:04:11 up 44 days,  3:51,  1 user,  load average: 0.12, 0.09, 0.08

POST /v1/shifts       201  14ms
GET  /v1/crews        200   9ms
GET  /health          200   2ms
${P} <span style="display:inline-block;width:8px;height:16px;background:${PC.blue};vertical-align:-3px"></span></div>
   ${SB(`<span style="display:flex;gap:6px;align-items:center">${I.folder}orchard-api<span style="margin-left:8px;display:flex;gap:5px;align-items:center">${I.branch}main</span></span>`, RUN)}`);
}
/* ---------- files ---------- */
function filesPane() {
  const tb = (h) => `<span style="width:26px;height:24px;display:grid;place-items:center;color:${PC.muted}">${h}</span>`;
  const row = (icon, name, chev) => `<div style="display:flex;align-items:center;height:28px;padding:0 12px;font:500 13px 'Inter Variable'">
     <span style="width:16px;color:${PC.faint};display:flex">${chev ? I.chev : ""}</span><span style="width:22px;display:flex;color:${icon === "folder" ? "#6fd0c5" : PC.muted}">${I[icon]}</span>
     <span style="flex:1">${name}</span><span style="width:120px;color:${PC.muted};font-size:12.5px">Today, 11:07 AM</span></div>`;
  return pane(`<div style="position:absolute;left:0;right:0;top:0;height:42px;display:flex;align-items:center;gap:4px;padding:0 8px;color:${PC.muted}">
     <span style="opacity:.45;display:flex">${tb(I.back)}${tb(I.fwd)}</span>${tb(I.up)}
     <span style="display:flex;align-items:center;gap:7px;padding:0 8px;font:600 13px 'Inter Variable';color:${PC.ink}"><span style="color:#6fd0c5;display:flex">${I.folder}</span>orchard-…</span>
     <span style="display:flex;align-items:center;gap:7px;height:27px;width:176px;border-radius:7px;background:rgba(255,255,255,.06);padding:0 9px;font:500 12.5px 'Inter Variable';color:${PC.faint}">${I.search}Search files</span>
     <span style="display:flex;border-radius:7px;background:rgba(255,255,255,.06);padding:1px;margin-left:6px"><span style="background:rgba(255,255,255,.12);border-radius:6px;display:flex">${tb(I.list)}</span>${tb(I.grid4)}</span>
     <span style="margin-left:auto;display:flex;gap:2px">${tb(I.filter)}${tb(I.panel)}${tb(I.refresh)}${tb(I.plus)}</span></div>
   <div style="position:absolute;left:0;right:0;top:42px;height:28px;border-bottom:1px solid ${PC.line};display:flex;align-items:center;padding:0 12px;font:600 12px 'Inter Variable';color:${PC.muted}">
     <span style="flex:1">Name ↑</span><span style="width:40px">Git</span><span style="width:120px">Modified</span></div>
   <div style="position:absolute;left:0;right:0;top:74px">${row("folder", "src", true)}${row("file", "orchard-api.service")}${row("doc", "README.md")}</div>`);
}
/* ---------- Claude agent ---------- */
function agentPane() {
  const code = (s) => `<span style="font:400 11.8px ${MONO};background:rgba(255,255,255,.08);border-radius:4px;padding:1px 5px">${s}</span>`;
  const mu = PC.muted;
  return pane(`<div style="font-family:'Inter Variable'">
   <div style="position:absolute;left:0;right:0;top:0;height:42px;border-bottom:1px solid ${PC.line};display:flex;align-items:center;gap:8px;padding:0 14px;font-size:13.5px">
     ${CLAUDE(16)}<b style="font-weight:650">Claude</b><span style="display:flex;align-items:center;gap:5px;color:${mu};font-size:12.5px"><i style="width:7px;height:7px;border-radius:50%;background:#3ddc84;display:inline-block"></i>Ready</span>
     <span style="margin-left:auto;display:flex;align-items:center;gap:26px;color:${mu};font-size:12.5px"><span>Usage</span><span style="display:flex;align-items:center;gap:6px">${I.changes}Changes <span style="background:rgba(217,119,87,.25);color:#f0a184;border-radius:99px;padding:0 6px;font-size:11px">2</span></span><span style="display:flex">${I.dots}</span></span></div>
   <div style="position:absolute;left:314px;width:663px;top:66px;border-radius:12px;background:rgba(255,255,255,.07);padding:9px 14px;font-size:13px;line-height:19.5px">Add flat-rate EU shipping to checkout: free over 80 EUR, otherwise the Stripe rate in STRIPE_RATE_EU. Add a test for the free-shipping rule.</div>
   <div style="position:absolute;left:266px;width:712px;top:172px;font-size:13px;line-height:21px">
     <p>I'll start with how checkout sessions are created.</p>
     <p style="margin-top:23px;display:flex;align-items:center;gap:8px;color:${mu};font-size:12.5px"><span style="display:flex">${I.chev}</span><span style="color:#c9cad0">Worked for 1m 17s</span> Read stripe.ts, edited 3 files, ran 1 command</p>
     <p style="margin-top:23px">Checkout already takes a shipping rate, but it is always charged. I'll move the choice into a small helper so the free-shipping rule can be tested without Stripe.</p>
     <p style="margin-top:27px">Now the test run.</p>
     <p style="margin-top:27px">Free shipping for EU orders over 80 EUR is in, and both tests pass.</p>
     <ul style="margin:6px 0 0 18px;line-height:23px">
       <li>${code("lib/shipping.ts")} has ${code("shippingRate(subtotal, rateId)")}: it returns ${code("null")} at 8,000 cents or more, otherwise the rate id.</li>
       <li>${code("lib/stripe.ts")} now passes that to Checkout as ${code("shipping_options")}, so a free order shows no shipping line.</li>
       <li>${code("lib/shipping.test.ts")} covers both sides of the 80 EUR line.</li></ul>
     <p style="margin-top:6px">One thing to check: ${code("createCheckout")} still needs to pass ${code("rate")} in. I haven't wired the subtotal through from the cart yet. Want me to do that next?</p></div>
   <div style="position:absolute;left:266px;width:711px;top:579px;height:40px;border-radius:10px;border:1px solid rgba(255,255,255,.1);display:flex;align-items:center;gap:8px;padding:0 14px;font-size:13.5px;color:#c9cad0">
     <span style="display:flex;color:${mu}">${I.chev}</span>3 files changed<span style="margin-left:auto;color:#e8916f">Review changes</span></div>
   <div style="position:absolute;left:266px;width:711px;top:677px;height:83px;border-radius:14px;border:1.5px solid rgba(217,119,87,.55);background:rgba(255,255,255,.03);box-shadow:0 0 0 3px rgba(217,119,87,.08)">
     <div style="position:absolute;left:15px;top:13px;color:${PC.faint};font-size:14.5px">Reply</div>
     <div style="position:absolute;left:14px;bottom:12px;display:flex;align-items:center;gap:16px;font-size:13px;color:${mu}">
       <span style="display:flex">${I.clip}</span><span style="display:flex;gap:5px;align-items:center">${I.shield}Auto ${I.cdown}</span>
       <span style="display:flex;gap:6px;align-items:center">${CLAUDE(14)}<b style="color:${PC.ink};font-weight:600">Opus 5.5</b> High ${I.cdown}</span></div>
     <div style="position:absolute;right:12px;bottom:10px;width:30px;height:30px;border-radius:50%;background:rgba(255,255,255,.08);display:grid;place-items:center;color:${mu}">${I.arrowUp}</div></div>
   <div style="position:absolute;left:276px;right:270px;top:771px;display:flex;align-items:center;gap:18px;font-size:12.5px;color:${PC.faint}">
     <span style="display:flex;gap:5px;align-items:center">${I.branch}feat/shipping-rates</span><span style="display:flex;gap:5px;align-items:center">${I.changes}2 changed files</span>
     <span style="margin-left:auto;display:flex;gap:6px;align-items:center"><kbd style="border:1px solid rgba(255,255,255,.18);border-radius:4px;padding:0 5px;font:11px ${MONO}">/</kbd>commands<kbd style="border:1px solid rgba(255,255,255,.18);border-radius:4px;padding:0 5px;font:11px ${MONO};margin-left:8px">@</kbd>files</span></div>
  </div>`);
}
/* ---------- connection popover ---------- */
function popoverHTML() {
  return `<div style="position:absolute;inset:0;border-radius:14px;background:#28292e;border:1px solid rgba(255,255,255,.1);font-family:'Inter Variable';color:#ececef">
    <div style="position:absolute;left:14px;top:12px;width:30px;height:30px;border-radius:8px;background:rgba(61,220,132,.16);display:grid;place-items:center;color:#4fe08f">
      <svg width="17" height="17" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2" y="2.5" width="12" height="11" rx="1.8"/><path d="M2 6.2h12M2 9.8h12"/><circle cx="4.5" cy="4.4" r=".5" fill="currentColor"/></svg></div>
    <div style="position:absolute;left:53px;top:12px;font-size:14px;font-weight:650">prod-eu-1</div>
    <div style="position:absolute;left:53px;top:31px;font-size:11.5px;display:flex;gap:5px;align-items:center;color:#9a9ba3"><i style="width:6px;height:6px;border-radius:50%;background:#3ddc84;display:inline-block"></i><b style="color:#4fe08f;font-weight:600">Connected</b> · Melon Server</div>
    <div style="position:absolute;left:14px;right:14px;top:54px;height:45px;border-radius:9px;background:rgba(255,255,255,.05);display:flex;align-items:center;gap:10px;padding:0 10px">
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="#9a9ba3" stroke-width="1.3"><path d="M4.5 12.5h7.2a2.8 2.8 0 0 0 .3-5.6A4 4 0 0 0 4.3 7a2.8 2.8 0 0 0 .2 5.5z"/></svg>
      <div><div style="font-size:12.5px;font-weight:600">Cloudflare tunnel</div><div style="font-size:11px;color:#9a9ba3;margin-top:1px">Through Cloudflare</div></div>
      <div style="margin-left:auto;font-size:11px;font-weight:650;color:#f2b74c;background:rgba(242,183,76,.16);border-radius:99px;padding:3px 8px">⚡ 92 ms</div></div>
    <div style="position:absolute;left:14px;right:14px;top:110px;height:1px;background:rgba(255,255,255,.08)"></div>
    <div style="position:absolute;left:14px;right:14px;top:120px;display:flex;justify-content:space-between;font-size:11px;color:#77787f"><span>🔒 End-to-end encrypted</span><span>Click for options</span></div></div>`;
}
