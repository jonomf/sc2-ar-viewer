// What to say about a unit, shared by the desktop tooltip (command.js) and the MR info card (xr.js).
// info comes from main.js unitInfo(id): { name, owner, ownerName, color, hp (fraction), flags, structure, detail }
// detail (from the bridge, for units being inspected): { hp:[cur,max], shield, energy, orders:[{name,progress}],
//   build, workers:[have,ideal], cargo:[used,max], resources }

const FLAG_BUILDING = 4, FLAG_CLOAKED = 16, FLAG_BURROWED = 2, FLAG_SNAPSHOT = 8;
const pct = (v) => Math.round(v * 100) + "%";

export function describe(info) {
  const d = info.detail;
  const bars = [];
  if (d?.hp && d.hp[1]) bars.push({ label: "Health", cur: d.hp[0], max: d.hp[1], color: "#5ad16a" });
  if (d?.shield) bars.push({ label: "Shields", cur: d.shield[0], max: d.shield[1], color: "#5fb4ff" });
  if (d?.energy) bars.push({ label: "Energy", cur: d.energy[0], max: d.energy[1], color: "#c98bff" });
  if (!d && info.owner >= 1 && info.owner <= 8) bars.push({ label: "Health", frac: info.hp, color: "#5ad16a" });

  const lines = [];
  const state = [];
  if (info.flags & FLAG_BUILDING) state.push(d?.build != null ? `building ${pct(d.build)}` : "under construction");
  if (info.flags & FLAG_BURROWED) state.push("burrowed");
  if (info.flags & FLAG_CLOAKED) state.push("cloaked");
  if (info.flags & FLAG_SNAPSHOT) state.push("last seen");
  if (state.length) lines.push(state.join(" · "));
  if (d?.orders?.length) {
    const [first, ...rest] = d.orders;
    lines.push(first.progress > 0 ? `${first.name} ${pct(first.progress)}` : first.name);
    if (rest.length) lines.push(`then ${rest.map((o) => o.name).join(", ")}`);
  }
  // what a building is making, from the replay's timeline (every player, not just the observed one)
  if (!d?.orders?.length && info.producing?.length) {
    for (const o of info.producing.slice(0, 3)) lines.push(`${o.name} ${pct(o.progress)}`);
    if (info.producing.length > 3) lines.push(`+${info.producing.length - 3} more`);
  }
  if (d?.workers) lines.push(`Workers ${d.workers[0]}/${d.workers[1]}`);
  if (d?.cargo && d.cargo[1]) lines.push(`Cargo ${d.cargo[0]}/${d.cargo[1]}`);
  if (d?.resources) lines.push(`${d.resources} left`);
  return { title: info.name, sub: info.ownerName, color: info.color, bars, lines };
}

/** One-line-ish HTML for the desktop tooltip. */
export function describeHTML(info) {
  const c = describe(info);
  const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
  const bars = c.bars.map((b) => {
    const f = b.frac ?? b.cur / b.max;
    const txt = b.frac != null ? pct(b.frac) : `${b.cur}/${b.max}`;
    return `<div class="tb"><span>${b.label}</span><i><b style="width:${(f * 100).toFixed(0)}%;background:${b.color}"></b></i><span>${txt}</span></div>`;
  }).join("");
  return `<div class="tt"><b>${esc(c.title)}</b>${c.sub ? ` <span style="color:${c.color}">· ${esc(c.sub)}</span>` : ""}</div>${bars}` +
    c.lines.map((l) => `<div class="tl">${esc(l)}</div>`).join("");
}
