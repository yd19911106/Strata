/* Monitor Pro extension: manual GPU power limit / core & mem clock offset panel. */
"use strict";
(function () {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const fmt = (n, d = 0) => (n == null || Number.isNaN(n) ? "–" : Number(n).toLocaleString(undefined, {maximumFractionDigits:d, minimumFractionDigits:d}));
  const status = (msg, tone) => { const el = $("goc-status"); if (el) { el.textContent = msg || ""; el.dataset.tone = tone || ""; } };
  let snap = null, syncAll = true, lastFetch = 0, inFlight = false;

  function cardHTML(g) {
    const i = g.index;
    return `<div class="goc-gpu" data-gpu="${i}">
      <div class="goc-gpu__name"><span>GPU ${i} · ${esc(g.name || "")}</span>
        <small>${fmt(g.power_draw, 0)}W / ${fmt(g.temp, 0)}°C · ${fmt(g.max_core)} / ${fmt(g.max_mem)} MHz</small></div>
      <div class="goc-row"><span class="goc-row__k">功耗上限</span>
        <input type="range" min="${g.power_min || 100}" max="${g.power_max || 325}" step="5" value="${g.power_limit}" data-k="power_limit">
        <input type="number" min="${g.power_min || 100}" max="${g.power_max || 325}" step="5" value="${g.power_limit}" data-k="power_limit"><span class="goc-row__unit">W</span></div>
      <div class="goc-row"><span class="goc-row__k">核心偏移</span>
        <input type="range" min="-300" max="300" step="15" value="${g.core_offset ?? 0}" data-k="core_offset">
        <input type="number" min="-300" max="300" step="15" value="${g.core_offset ?? 0}" data-k="core_offset"><span class="goc-row__unit">MHz</span></div>
      <div class="goc-row"><span class="goc-row__k">显存偏移</span>
        <input type="range" min="-2000" max="5000" step="100" value="${g.mem_offset ?? 0}" data-k="mem_offset">
        <input type="number" min="-2000" max="5000" step="100" value="${g.mem_offset ?? 0}" data-k="mem_offset"><span class="goc-row__unit">MHz</span></div>
    </div>`;
  }

  function build(sig) {
    const wrap = $("goc-grid");
    if (!wrap || wrap.dataset.sig === sig) return;
    wrap.dataset.sig = sig;
    wrap.innerHTML = snap.gpus.map(cardHTML).join("");
    wrap.querySelectorAll(".goc-row").forEach((row) => {
      const range = row.querySelector("input[type=range]"), num = row.querySelector("input[type=number]");
      range.addEventListener("input", () => { num.value = range.value; if (syncAll) mirror(range.dataset.k, range.value); });
      num.addEventListener("change", () => { range.value = num.value; if (syncAll) mirror(num.dataset.k, num.value); });
    });
  }

  function mirror(key, value) {
    document.querySelectorAll(`.goc-row [data-k="${key}"]`).forEach((el) => { el.value = value; });
  }

  function readValues(gpu) {
    const root = $("goc-grid");
    if (!root) return {};
    const card = gpu === "all" ? root : root.querySelector(`.goc-gpu[data-gpu="${gpu}"]`);
    if (!card) return {};
    const out = {};
    for (const k of ["power_limit", "core_offset", "mem_offset"]) {
      const el = card.querySelector(`input[type=number][data-k="${k}"]`);
      if (el && el.value !== "") out[k] = Number(el.value);
    }
    return out;
  }

  async function fetchState(force) {
    const now = Date.now();
    if (inFlight || (!force && now - lastFetch < 3000)) return;
    lastFetch = now;
    inFlight = true;
    try {
      const r = await fetch("api/gpu-oc", {headers: {"X-Strata-Page": "1"}});
      if (!r.ok) throw new Error("HTTP " + r.status);
      snap = await r.json();
      if (snap.error) throw new Error(snap.error);
      build((snap.gpus || []).map((g) => `${g.index}:${g.name}:${g.power_limit}:${g.core_offset}:${g.mem_offset}`).join("|"));
      if (!force) status("已同步当前设置 · " + new Date().toLocaleTimeString());
    } catch (e) {
      status("读取 GPU 设置失败: " + e.message, "error");
    } finally { inFlight = false; }
  }

  async function apply(gpu, preset) {
    const vals = preset || readValues(gpu);
    if (!Object.keys(vals).length) { status("没有可应用的设置", "error"); return; }
    status("正在应用…");
    try {
      const r = await fetch("api/gpu-oc", {
        method: "POST", headers: {"Content-Type": "application/json", "X-Strata-Page": "1"},
        body: JSON.stringify({gpu: gpu, persist: true, ...vals}),
      });
      const d = await r.json();
      if (!r.ok || d.error) throw new Error(d.error || "HTTP " + r.status);
      snap = d;
      build((snap.gpus || []).map((g) => `${g.index}:${g.name}:${g.power_limit}:${g.core_offset}:${g.mem_offset}`).join("|"));
      status("已应用并保存到开机配置 · " + new Date().toLocaleTimeString(), "ok");
      if (typeof toast === "function") toast("success", "GPU 设置", "功耗/频率已应用并持久化");
    } catch (e) {
      status("应用失败: " + e.message, "error");
      if (typeof toast === "function") toast("error", "GPU 设置", e.message);
    }
  }

  function init() {
    const host = $("gpu-oc-card");
    if (!host || host.dataset.ready) return;
    host.dataset.ready = "1";
    host.className = "mp-glass goc-card";
    host.innerHTML = `<div class="goc-head">
        <span class="mp-title"><svg class="st-icon st-icon--sm" aria-hidden="true"><use href="web/sprite.svg#i-bolt"/></svg>GPU 功耗 / 频率手动调节</span>
        <div class="goc-tools">
          <label class="goc-label"><input type="checkbox" id="goc-sync" checked> 双卡同步</label>
          <button class="goc-btn" id="goc-refresh" type="button">读取当前</button>
          <button class="goc-btn" id="goc-reset" type="button">恢复默认 (250W/+90/+2400)</button>
          <button class="goc-btn goc-btn--primary" id="goc-apply" type="button">应用</button>
        </div>
      </div>
      <div class="goc-grid" id="goc-grid"></div>
      <div class="goc-status" id="goc-status">读取中…</div>`;
    $("goc-sync").addEventListener("change", (e) => { syncAll = e.target.checked; });
    $("goc-refresh").addEventListener("click", () => fetchState(true));
    $("goc-apply").addEventListener("click", () => apply(syncAll ? "all" : "0"));
    $("goc-reset").addEventListener("click", () => apply("all", {power_limit:250, core_offset:90, mem_offset:2400}));
    fetchState(true);
    setInterval(() => fetchState(false), 6000);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
