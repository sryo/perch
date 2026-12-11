// Failures agents hit live on job forms (trabAGItos, 2026-12): a select whose
// trigger is a plain button opening a search box and button options, a
// react-select whose options carry no role, a phone mask that reformats a
// trusted fill, a field a later one clears, and the errors that name the next
// step after a stale ref or a navigation mid-await.
import { test } from "node:test";
import assert from "node:assert/strict";
import { page, run } from "./helpers/page.mjs";

function trustedEdits(w, mask) {
  w.document.execCommand = (_command, _ui, text) => {
    const el = w.document.activeElement;
    el.value = mask ? mask(text) : text;
    const ev = new w.Event("input", { bubbles: true });
    Object.defineProperty(ev, "isTrusted", { value: true });
    el.dispatchEvent(ev);
    return true;
  };
}
// The mask the svitla profile showed: "+54 3516116242" -> "+54 (35) 16116242".
const phoneMask = (t) => { const d = t.replace(/\D/g, ""); return `+${d.slice(0, 2)} (${d.slice(2, 4)}) ${d.slice(4)}`; };

test("R3 trusted_fill_background: a phone mask that reformats the same digits landed", () => {
  const w = page(`<label>Phone <input id=p type=tel></label>`);
  trustedEdits(w, phoneMask);
  const o = run(w, "trusted_fill_background", { selector: "#p", text: "+54 3516116242" });
  assert.equal(o.ok, true, JSON.stringify(o));
  assert.equal(o.value, "+54 (35) 16116242");
  assert.equal(o.error, undefined);
});

test("R3 trusted_fill_background: a mask that drops digits still misses", () => {
  const w = page(`<label>Phone <input id=p type=tel></label>`);
  trustedEdits(w, (t) => phoneMask(t).slice(0, -2));
  const o = run(w, "trusted_fill_background", { selector: "#p", text: "+54 3516116242" });
  assert.equal(o.ok, false, JSON.stringify(o));
});

// ---- select, fill and messages through handleCall on a fake browser ----
import { JXA_PRELUDE, DAEMONS, handleCall } from "../server.js";
import { makeWorld } from "./fakes/jxa-world.mjs";

function onPage(html, setup) {
  const dom = page(html);
  if (setup) dom.eval(setup);
  const world = makeWorld({
    browsers: [{ name: "Google Chrome", kind: "chrome", windows: [{ id: 1, active: 0, tabs: [{ url: "https://a.test/", id: "x", dom }] }] }],
    cg: [{ owner: "Google Chrome" }],
  });
  world.run(JXA_PRELUDE);
  DAEMONS.fast = DAEMONS.slow = world.daemon;
  dom.world = world;
  return dom;
}
const call = async (name, args) => {
  const r = await handleCall(name, args);
  const t = r.content.find((c) => c.type === "text").text;
  return r.isError ? { isError: true, text: t } : JSON.parse(t);
};
const $ = (dom, sel) => dom.document.querySelector(sel);

// joinready's apply form: each trigger is a plain <button>; a press opens a
// popover with a search box and one <button> per country, first five shown
// until the box filters. A pick writes the trigger's own format and closes it;
// Escape in the box or a second press closes it too.
const COUNTRIES = [["🇦🇷", "Argentina", "+54"], ["🇧🇴", "Bolivia", "+591"], ["🇧🇷", "Brasil", "+55"], ["🇨🇦", "Canadá", "+1"], ["🇨🇱", "Chile", "+56"],
  ["🇨🇴", "Colombia", "+57"], ["🇳🇱", "Países Bajos", "+31"], ["🇺🇾", "Uruguay", "+598"]];
const READY = `<form>
<label>Nombre completo * <input id=name></label>
<div class=phone><div class=rel><button type=button id=code>Código de país</button></div><input type=tel id=tel placeholder=3001234567></div>
<label id=lc>País *</label><div class=rel><button type=button id=country aria-labelledby=lc>Selecciona un país...</button></div>
<label>Ciudad * <input id=city></label>
</form>`;
const READY_JS = `
window.picks = [];
function popover(btn, withCode, shown) {
  const rel = btn.parentElement;
  let pop = null;
  function close() { if (pop) { pop.remove(); pop = null; } }
  function render(q) {
    const list = pop.querySelector('.list');
    const hits = COUNTRIES.filter(c => !q || (c[1] + ' ' + c[2]).toLowerCase().includes(q.toLowerCase()));
    list.innerHTML = '';
    (q ? hits : hits.slice(0, 5)).forEach(c => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = c[0] + ' ' + c[1] + (withCode ? ' ' + c[2] : '');
      b.addEventListener('click', () => { window.picks.push(btn.id + ':' + c[1]); btn.textContent = shown(c); close(); });
      list.appendChild(b);
    });
  }
  btn.addEventListener('click', () => {
    if (pop) return close();
    pop = document.createElement('div');
    pop.className = 'pop';
    pop.innerHTML = '<input placeholder="' + (withCode ? 'País o código...' : 'Buscar país...') + '"><div class=list></div>';
    rel.appendChild(pop);
    const box = pop.querySelector('input');
    box.addEventListener('input', () => render(box.value));
    box.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
    render('');
    box.focus();
  });
}
const COUNTRIES = ${JSON.stringify(COUNTRIES)};
popover(document.getElementById('code'), true, c => c[0] + ' ' + c[2]);
popover(document.getElementById('country'), false, c => c[0] + ' ' + c[1]);
`;

test("R1 select: a button that opens a search box and button options picks by name past the flag", async () => {
  const dom = onPage(READY, READY_JS);
  const o = await call("select", { selector: "#country", text: "Argentina" });
  assert.equal(o.ok, true, JSON.stringify(o));
  assert.equal(o.selected, "🇦🇷 Argentina");
  assert.deepEqual([...dom.window.picks], ["country:Argentina"]);
  assert.equal($(dom, ".pop"), null, "the popover closed");
});

test("R1 select: the code trigger shows its own format; the pick reads back", async () => {
  const dom = onPage(READY, READY_JS);
  const o = await call("select", { selector: "#code", text: "Argentina" });
  assert.equal(o.ok, true, JSON.stringify(o));
  assert.equal(o.selected, "🇦🇷 Argentina +54");
  assert.equal($(dom, "#code").textContent, "🇦🇷 +54");
});

test("R1 select: an option past the first five is found through the search box", async () => {
  const dom = onPage(READY, READY_JS);
  const o = await call("select", { selector: "#country", text: "Uruguay" });
  assert.equal(o.ok, true, JSON.stringify(o));
  assert.deepEqual([...dom.window.picks], ["country:Uruguay"]);
});

test("R1 select: a miss lists the popover's options, never the other trigger, and closes what it opened", async () => {
  const dom = onPage(READY, READY_JS);
  await call("select", { selector: "#country", text: "Argentina" });
  const o = await call("select", { selector: "#code", text: "Narnia" });
  assert.equal(o.ok, false, JSON.stringify(o));
  assert.match(o.error, /no option of this control matched/);
  assert.ok(o.candidates.includes("🇦🇷 Argentina +54"), JSON.stringify(o));
  assert.ok(!o.candidates.includes("🇦🇷 Argentina"), "the country trigger is no option");
  assert.equal($(dom, ".pop"), null, "the popover it opened is closed");
  assert.equal(o.open, undefined);
});

test("R1 select: a button that opens a plain form section is no option list", async () => {
  const dom = onPage(`<form><button type=button id=more>More fields</button><div id=sec></div><button type=submit>Send</button></form>`,
    `document.getElementById('more').addEventListener('click', () => { document.getElementById('sec').innerHTML = '<input placeholder="Company"><input placeholder="Role"><button type=button>Add</button><button type=button>Remove</button>'; });`);
  const o = await call("select", { selector: "#more", text: "Add" });
  assert.equal(o.ok, false, JSON.stringify(o));
  assert.equal(dom.window.document.querySelectorAll("#sec button").length, 2);
});

// react-select v3 (hiringroom's "Tipo de documento", mission.dev's years): the
// options are divs with ids and a class, no role; a mousedown on the control opens
// the menu. searchable: the input is react-select-<n>-input; else a readonly dummy.
const RS3 = (inputId, searchable) => `<label for=${inputId}>Tipo de documento</label>
<div class="hr-select-container"><div class="hr-select__control"><div class="hr-select__value-container"><div class="hr-select__placeholder">Seleccione una opción</div>
<input id=${inputId} ${searchable ? "" : "readonly"} tabindex=0 aria-autocomplete=list value=""></div><div class="hr-select__indicators"><div class="hr-select__dropdown-indicator">v</div></div></div></div>
<input type=hidden name=type_doc>`;
const RS3_JS = (n) => `
window.picks = [];
const ctl = document.querySelector('.hr-select__control');
let menu = null;
function close() { if (menu) { menu.remove(); menu = null; } }
ctl.addEventListener('mousedown', () => {
  if (menu) return close();
  menu = document.createElement('div');
  menu.className = 'hr-select__menu';
  menu.innerHTML = '<div class="hr-select__menu-list">' + ['DNI', 'Pasaporte', 'Cédula'].map((t, i) => '<div class="hr-select__option" id="react-select-${n}-option-' + i + '" tabindex=-1>' + t + '</div>').join('') + '</div>';
  ctl.parentElement.appendChild(menu);
  menu.querySelectorAll('.hr-select__option').forEach(o => o.addEventListener('click', () => {
    window.picks.push(o.textContent);
    const ph = document.querySelector('.hr-select__placeholder, .hr-select__single-value');
    ph.className = 'hr-select__single-value';
    ph.textContent = o.textContent;
    document.querySelector('input[name=type_doc]').value = o.textContent;
    close();
  }));
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
`;

test("R2 select: react-select v3 options without a role are this control's options", async () => {
  for (const [id, searchable] of [["type_doc", false], ["react-select-2-input", true]]) {
    const dom = onPage(RS3(id, searchable), RS3_JS(2));
    const o = await call("select", { selector: "#" + id, text: "DNI" });
    assert.equal(o.ok, true, id + " " + JSON.stringify(o));
    assert.deepEqual([...dom.window.picks], ["DNI"], id);
    const e = await call("select", { selector: "#" + id, text: "" });
    assert.deepEqual(e.candidates, ["DNI", "Pasaporte", "Cédula"], id + " " + JSON.stringify(e));
  }
});

// Workday's experience rows: date parts are role=spinbutton inputs, every
// entry trusted (so each runs between page passes); a later row's year
// re-renders its month empty once, and a second write holds.
const DATES = `<form>${[1, 2].map((n) => `<div role=group aria-label="From ${n}"><input id=m${n} role=spinbutton aria-label=Month><input id=y${n} role=spinbutton aria-label=Year></div>`).join("")}</form>`;
const TRUSTED_EDITS = `document.execCommand = (_c, _u, text) => {
  const el = document.activeElement; el.value = text;
  const ev = new Event('input', { bubbles: true }); Object.defineProperty(ev, 'isTrusted', { value: true }); el.dispatchEvent(ev); return true; };`;
const DATE_FIELDS = [["m1", "6"], ["y1", "2020"], ["m2", "6"], ["y2", "2024"]].map(([id, text]) => ({ selector: "#" + id, text, trusted: true }));

test("R4 fill {fields}: a date part a later entry emptied once is filled again and holds", async () => {
  const dom = onPage(DATES, TRUSTED_EDITS + `let once = false; document.getElementById('y2').addEventListener('input', () => { if (!once) { once = true; document.getElementById('m2').value = ''; } });`);
  const o = await call("fill", { fields: DATE_FIELDS });
  assert.equal(o.ok, true, JSON.stringify(o));
  assert.equal($(dom, "#m2").value, "6");
  assert.equal(o.results[2].refilled, true, JSON.stringify(o.results[2]));
  assert.equal(o.results[0].refilled, undefined);
});

test("R4 fill {fields}: a date part emptied again keeps its error", async () => {
  const dom = onPage(DATES, TRUSTED_EDITS + `document.getElementById('y2').addEventListener('input', () => { document.getElementById('m2').value = ''; });
    document.getElementById('m2').addEventListener('input', () => { if (document.getElementById('y2').value) document.getElementById('m2').value = ''; });`);
  const o = await call("fill", { fields: DATE_FIELDS });
  assert.equal(o.ok, false, JSON.stringify(o));
  assert.match(o.results[2].error, /was cleared after a later field changed/);
  assert.equal(o.results[2].refilled, undefined);
});

test("R5 a stale ref names what it was and the label_pattern to use instead", async () => {
  const dom = onPage(`<label for=s>Type to Add Skills</label><input id=s><button>Next</button>`);
  const snap = await handleCall("accessibility_snapshot", {});
  const line = snap.content[0].text.split("\n").find((l) => l.includes('"Type to Add Skills"'));
  const ref = line.split(" ")[0];
  // The widget re-renders its input: the ref's element is gone.
  const old = $(dom, "#s"); const fresh = old.cloneNode(); old.replaceWith(fresh);
  const o = await call("fill", { ref, text: "Figma" });
  assert.equal(o.isError, true);
  assert.equal(o.text, `error: ref ${ref} is stale or unknown; call accessibility_snapshot again (refs die on re-snapshot and navigation), or retry by its name with label_pattern:"^Type to Add Skills$" (it was textbox "Type to Add Skills")`);
  const f = await call("fill", { fields: [{ ref, text: "Figma" }] });
  assert.equal(f.results[0].error, `ref ${ref} is stale or unknown; call accessibility_snapshot again, or retry by its name with label_pattern:"^Type to Add Skills$" (it was textbox "Type to Add Skills")`);
  // A ref the page never named keeps the plain error.
  const u = await call("fill", { ref: "99999", text: "x" });
  assert.equal(u.text, "error: ref 99999 is stale or unknown; call accessibility_snapshot again (refs die on re-snapshot and navigation)");
});

test("R5 eval_js that loses its result to a navigation says to await the load with wait, in a new call", async () => {
  const world = makeWorld({
    browsers: [{ name: "Google Chrome", kind: "chrome", windows: [{ id: 1, active: 0, tabs: [{ url: "https://a.test/", id: "x" }] }] }],
    cg: [{ owner: "Google Chrome" }],
  });
  world.run(JXA_PRELUDE);
  DAEMONS.fast = DAEMONS.slow = DAEMONS.long = world.daemon;
  await handleCall("list_tabs", {});
  const pg = () => world.page("Google Chrome", 0, 0);
  let gone = false;
  world.state.onExecute = () => {
    if (gone) return;
    for (const k of Object.keys(pg())) if (k.startsWith("__perch_async_")) { delete pg()[k]; gone = true; }
  };
  const o = await call("eval_js", { script: "document.querySelector('button').click(); await new Promise(() => {})", awaitPromise: true, target: { tabId: "chrome:x" } });
  assert.equal(o.isError, true);
  assert.match(o.text, /^error: timeout: eval_js \(awaitPromise\) lost its result before the promise settled; it may have run, and the page may be navigating/);
  assert.match(o.text, /don't await across a click that navigates: click, then wait \{url\} or wait \{quiet\}, then read in a new call$/);
});
