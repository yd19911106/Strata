/* Strata Monitor Pro — the Monitor tab's renderer (loaded after app.js).
   It replaces app.js's renderMonitor / renderCpuHw / renderFans with the redesigned layout.
   Data sources are unchanged: GET /metrics (app.js's poll) and GET /api/hw (hardware collector). */
"use strict";

(function () {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));
  const fmt = (n, d = 0) => (n == null || Number.isNaN(n) ? "–" : Number(n).toLocaleString(undefined, {maximumFractionDigits: d, minimumFractionDigits: d}));
  const gb = (b, d = 1) => (b == null ? "–" : fmt(b / 1073741824, d));
  const kfmt = (n) => (n == null ? "–" : n >= 1000 ? `${fmt(n / 1000, n >= 10000 ? 0 : 1)}k` : fmt(n));
  const ctxfmt = (n) => (n && n % 1024 === 0 ? `${fmt(n / 1024)}K` : kfmt(n));
  const icon = (name, cls = "st-icon st-icon--sm") => `<svg class="${cls}" aria-hidden="true"><use href="web/sprite.svg#i-${name}"/></svg>`;
  const setText = (id, v) => { const el = $(id); if (el && el.textContent !== String(v)) el.textContent = v; };
  const setHTML = (id, v) => { const el = $(id); if (el && el.innerHTML !== v) el.innerHTML = v; };
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  /* ------------------------------------------------------------ sparkline */
  function spark(id, values, max) {
    const svg = $(id);
    if (!svg) return;
    const v = (values || []).map((x) => (x == null ? 0 : x));
    const line = svg.querySelector(".line"), area = svg.querySelector(".area");
    if (!line || v.length < 2) { if (line) line.setAttribute("d", ""); if (area) area.setAttribute("d", ""); return; }
    const top = Math.max(max || 0, ...v, 1);
    const pts = v.map((x, i) => [(i / (v.length - 1)) * 100, 30 - (x / top) * 26]);
    const d = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(2)},${p[1].toFixed(2)}`).join("");
    line.setAttribute("d", d);
    area.setAttribute("d", `${d}L100,32L0,32Z`);
  }

  /* ------------------------------------------------------------ per-GPU history (the server only keeps the totals) */
  const HMAX = 90;
  const gpuHist = new Map();          // index -> {util:[], power:[], temp:[]}
  function pushGpuHist(gpus) {
    for (const g of gpus || []) {
      let h = gpuHist.get(g.index);
      if (!h) { h = {util: [], power: [], temp: []}; gpuHist.set(g.index, h); }
      h.util.push(g.util == null ? 0 : g.util);
      h.power.push(g.power == null ? 0 : g.power);
      h.temp.push(g.temp == null ? 0 : g.temp);
      for (const k of ["util", "power", "temp"]) if (h[k].length > HMAX) h[k].shift();
    }
  }

  /* ------------------------------------------------------------ disk read/write history (the server keeps reads only) */
  let diskWin = [];
  function pushDisk(hw, h) {
    if (!diskWin.length && Array.isArray(h.disk_read_mb) && h.disk_read_mb.length > 1) {
      diskWin = h.disk_read_mb.map((r) => [r, null]);
    }
    diskWin.push([hw.disk_read_mb, hw.disk_write_mb]);
    const keep = Math.max(60, (h.disk_read_mb || []).length);
    if (diskWin.length > keep) diskWin.splice(0, diskWin.length - keep);
  }

  /* ------------------------------------------------------------ GPU cards */
  const RING = 2 * Math.PI * 50;      // r = 50
  function toneFor(v, warn, danger) { return v == null ? "" : v >= danger ? "danger" : v >= warn ? "warn" : ""; }

  function gpuCardHTML(g, multi) {
    return `
      <div class="mp-glass mp-gpu" data-gpu="${g.index}">
        <div class="mp-head">
          <span class="mp-title">${icon("gpu")}GPU ${g.index}<span class="mp-sub" style="margin-left:2px">${esc(g.name || "")}</span></span>
          <span class="mp-chip" data-f="link">–</span>
        </div>
        <div class="mp-gpu__body">
          <div class="mp-ring">
            <svg viewBox="0 0 120 120" aria-hidden="true">
              <circle class="mp-ring__track" cx="60" cy="60" r="50" fill="none" stroke-width="10"/>
              <circle class="mp-ring__fill" data-f="ring" cx="60" cy="60" r="50" fill="none" stroke-width="10" stroke-linecap="round"
                      stroke-dasharray="0 ${RING.toFixed(2)}" transform="rotate(-90 60 60)"/>
            </svg>
            <div class="mp-ring__label">
              <span class="mp-ring__pct" data-f="util">–</span>
              <span class="mp-ring__cap">负载</span>
            </div>
          </div>
          <div class="mp-rows">
            <div>
              <div class="mp-row__top"><span class="mp-row__k">${icon("layers")}显存</span><span class="mp-row__v" data-f="vram">–</span></div>
              <div class="mp-bar"><i data-f="vram-bar"></i></div>
            </div>
            <div>
              <div class="mp-row__top"><span class="mp-row__k">${icon("thermometer")}温度</span><span class="mp-row__v" data-f="temp2">–</span></div>
              <div class="mp-bar"><i data-f="temp-bar"></i></div>
            </div>
            <div>
              <div class="mp-row__top"><span class="mp-row__k">${icon("bolt")}功耗</span><span class="mp-row__v" data-f="power">–</span></div>
              <div class="mp-bar"><i data-f="power-bar"></i></div>
            </div>
            <div>
              <div class="mp-row__top"><span class="mp-row__k">${icon("clock")}核心频率</span><span class="mp-row__v" data-f="clk-sm">–</span></div>
              <div class="mp-bar"><i data-f="clk-sm-bar"></i></div>
            </div>
            <div>
              <div class="mp-row__top"><span class="mp-row__k">${icon("clock")}显存频率</span><span class="mp-row__v" data-f="clk-mem">–</span></div>
              <div class="mp-bar"><i data-f="clk-mem-bar"></i></div>
            </div>
          </div>
        </div>
        <div class="mp-gpu__foot">
          <span class="mp-sub" style="white-space:nowrap">负载趋势</span>
          <svg class="mp-kpi__spark" data-f="spark" viewBox="0 0 100 32" preserveAspectRatio="none" style="flex:1;min-width:90px;height:30px">
            <path class="area" fill="currentColor" opacity=".14"/><path class="line" fill="none" stroke="currentColor" stroke-width="1.6"
                  stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
          </svg>
          <span class="mp-chip" data-f="io">–</span>
        </div>
      </div>`;
  }

  function renderGpus(hw) {
    const wrap = $("mp-gpus");
    if (!wrap) return;
    const gpus = [...(hw.gpus || [])].sort((a, b) => (a.index || 0) - (b.index || 0));
    const sig = gpus.map((g) => `${g.index}:${g.name}`).join("|");
    if (wrap.dataset.sig !== sig) {
      wrap.innerHTML = gpus.map((g) => gpuCardHTML(g, gpus.length > 1)).join("");
      wrap.dataset.sig = sig;
    }
    pushGpuHist(gpus);
    for (const g of gpus) {
      const card = wrap.querySelector(`[data-gpu="${g.index}"]`);
      if (!card) continue;
      const f = (name) => card.querySelector(`[data-f="${name}"]`);
      const set = (name, v) => { const el = f(name); if (el && el.textContent !== String(v)) el.textContent = v; };
      const bar = (name, pct, tone) => {
        const el = f(name); if (!el) return;
        el.style.width = `${clamp(pct, 0, 100)}%`;
        const host = el.parentElement;
        if (tone) host.dataset.tone = tone; else delete host.dataset.tone;
      };

      // load ring
      const util = g.util;
      set("util", util == null ? "–" : `${fmt(util)}%`);
      const ring = f("ring");
      if (ring) {
        ring.setAttribute("stroke-dasharray", `${(RING * clamp(util == null ? 0 : util, 0, 100) / 100).toFixed(2)} ${RING.toFixed(2)}`);
        ring.style.opacity = util == null || util <= 0 ? "0" : "1";     // a round cap on a zero-length arc would draw a stray dot
        const t = toneFor(util, 80, 95);
        if (t) ring.dataset.tone = t; else delete ring.dataset.tone;
      }

      // VRAM
      const memPct = g.mem_total ? (100 * g.mem_used) / g.mem_total : null;
      set("vram", g.mem_used == null ? "–" : `${gb(g.mem_used)} / ${gb(g.mem_total, 0)} GB`);
      bar("vram-bar", memPct == null ? 0 : memPct, toneFor(memPct, 85, 93));

      // temperature — one figure per card, in its own row
      set("temp2", g.temp == null ? "–" : `${fmt(g.temp)} °C`);
      bar("temp-bar", g.temp == null ? 0 : g.temp, toneFor(g.temp, 76, 85));

      // power — shown once, with its limit
      const pPct = g.power_limit ? (100 * g.power) / g.power_limit : null;
      set("power", g.power == null ? "–" : `${fmt(g.power, 1)} W${g.power_limit ? ` / ${fmt(g.power_limit, 0)} W` : ""}`);
      bar("power-bar", pPct == null ? 0 : pPct, toneFor(pPct, 80, 92));
      // core / memory clocks
      set("clk-sm", g.clk_sm == null ? "–" : `${fmt(g.clk_sm)} MHz${g.clk_sm_max ? ` / ${fmt(g.clk_sm_max)}` : ""}`);
      set("clk-mem", g.clk_mem == null ? "–" : `${fmt(g.clk_mem)} MHz${g.clk_mem_max ? ` / ${fmt(g.clk_mem_max)}` : ""}`);
      const smPct = (g.clk_sm_max && g.clk_sm != null) ? (100 * g.clk_sm) / g.clk_sm_max : null;
      const memPct2 = (g.clk_mem_max && g.clk_mem != null) ? (100 * g.clk_mem) / g.clk_mem_max : null;
      bar("clk-sm-bar", smPct == null ? 0 : smPct, toneFor(smPct, 80, 92));
      bar("clk-mem-bar", memPct2 == null ? 0 : memPct2, toneFor(memPct2, 80, 92));

      // PCIe link (head chip) + traffic (foot chip)
      const gen = g.pcie_gen_max || g.pcie_gen;
      const link = gen ? `PCIe Gen${gen}${g.pcie_width ? ` x${g.pcie_width}` + (g.pcie_width_max > g.pcie_width ? ` of x${g.pcie_width_max}` : "") : ""}` : "–";
      set("link", link);
      const io = (g.pcie_rx_mb == null && g.pcie_tx_mb == null) ? "–"
               : `↓${fmt(g.pcie_rx_mb || 0, (g.pcie_rx_mb || 0) < 10 ? 1 : 0)} ↑${fmt(g.pcie_tx_mb || 0, (g.pcie_tx_mb || 0) < 10 ? 1 : 0)} MB/s`;
      set("io", io);

      const hist = gpuHist.get(g.index);
      if (hist) sparkSvg(f("spark"), hist.util, 100);
    }
  }

  function sparkSvg(svg, values, max) {
    if (!svg) return;
    const v = (values || []).map((x) => (x == null ? 0 : x));
    const line = svg.querySelector(".line"), area = svg.querySelector(".area");
    if (!line || v.length < 2) { if (line) line.setAttribute("d", ""); if (area) area.setAttribute("d", ""); return; }
    const top = Math.max(max || 0, ...v, 1);
    const pts = v.map((x, i) => [(i / (v.length - 1)) * 100, 30 - (x / top) * 26]);
    const d = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(2)},${p[1].toFixed(2)}`).join("");
    line.setAttribute("d", d);
    area.setAttribute("d", `${d}L100,32L0,32Z`);
  }

  /* ------------------------------------------------------------ hero + KPI tiles */
  const TOOL_ZH = {
    write_file: "写文件", read_file: "读文件", read_many_files: "批量读文件", edit_file: "编辑文件",
    create_file: "创建文件", delete_file: "删除文件", append_file: "追加文件", move_file: "移动文件",
    replace: "替换文本", apply_patch: "应用补丁", patch: "应用补丁",
    run_shell: "执行命令", shell: "执行命令", bash: "执行命令", execute_command: "执行命令", run_command: "执行命令",
    grep: "搜索内容", search: "搜索内容", search_files: "搜索内容", glob: "查找文件", find_files: "查找文件",
    list_dir: "列出目录", list_directory: "列出目录", ls: "列出目录",
    web_search: "联网搜索", web_fetch: "读取网页", fetch_url: "读取网页", http_get: "读取网页",
    todo_write: "更新待办", update_todo: "更新待办", plan: "制定计划",
    task: "派发子任务", agent: "派发子任务", spawn_agent: "派发子任务",
    think: "思考", save_memory: "保存记忆", read_memory: "读取记忆",
    enter_plan_mode: "进入计划模式", exit_plan_mode: "退出计划模式",
    image_gen: "生成图片", generate_image: "生成图片", view_image: "查看图片",
    mcp: "调用外部工具", use_tool: "调用工具"
  };

  function toolZh(name) {
    const k = String(name || "").trim().toLowerCase();
    return TOOL_ZH[k] || String(name || "").trim();
  }

  function phaseLabel(phase) {
    if (!phase) return "生成回答";
    const p = String(phase).trim();
    const low = p.toLowerCase();
    if (low === "thinking" || low === "reasoning") return "思考中";
    if (low === "answering" || low === "writing") return "生成回答";
    if (low === "tool call complete") return "工具调用完成";
    if (low === "saving the session") return "正在保存会话";
    const m = low.match(/^writing a tool call:\s*(.+)$/);
    if (m) return `正在调用工具：${toolZh(m[1])}`;
    if (low.startsWith("running a tool call:")) return `正在执行工具：${toolZh(p.slice(p.indexOf(":") + 1))}`;
    if (low === "prefill") return "读取提示词";
    if (low === "decode") return "生成回答";
    return p[0].toUpperCase() + p.slice(1);
  }

  function renderState(live, last, cc, busy, modelOp, imageNow) {
    const starting = modelOp === "load" || imageNow || (busy != null && live.state === "unloaded");
    const on = !modelOp && live.queued > 0 ? "queued" : live.state;
    for (const b of document.querySelectorAll("#state-badges .st-badge")) {
      const lit = (b.dataset.s === on || b.dataset.s === live.state) && !(starting && b.dataset.s === "unloaded");
      b.classList.toggle("on", lit);
    }
    const prog = $("state-progress");
    let label = "等待请求", detail = "", pct = 0, tone = "";
    if (modelOp === "load" || (busy != null && live.state === "unloaded" && !imageNow)) {
      label = "加载中"; detail = "模型正在加载。";
    } else if (imageNow && ["unloaded", "reading", "generating", "idle"].includes(live.state)) {
      label = live.state === "unloaded" ? "加载中" : "生成图片";
      detail = live.state === "unloaded" ? "模型正在载入。" : "图片生成中，结束后自动停止。";
    } else if (modelOp === "unload") {
      label = "卸载中"; detail = "正在释放显卡。";
    } else if (live.state === "reading") {
      label = "读取提示词"; tone = "info";
      if (live.prompt_total) {
        pct = (100 * live.prompt_read) / live.prompt_total;
        detail = `${fmt(live.prompt_read)} / ${fmt(live.prompt_total)} tokens · ${fmt(pct)}%`;
      } else detail = `${fmt(live.prompt_tokens)} tokens`;
    } else if (live.state === "generating") {
      label = phaseLabel(live.phase);
      const elapsed = live.elapsed_s == null ? "" : ` · ${fmt(live.elapsed_s, 1)} s`;
      detail = `${fmt(live.generated)} tokens · ${fmt(live.tok_s, 1)} tok/s${elapsed}`;
    } else if (live.state === "unloaded") {
      label = "已卸载"; detail = "点「加载」或发一条消息即可恢复。";
    } else if (last) {
      detail = last.decode_tok_s ? `上次：${fmt(last.output_tokens)} tokens @ ${fmt(last.decode_tok_s, 1)} tok/s`
                                 : `上次：${fmt(last.output_tokens)} tokens`;
    }
    setText("state-label", label);
    setText("state-detail", detail);
    const barEl = $("state-bar");
    if (barEl) barEl.style.width = `${clamp(pct, 0, 100)}%`;
    if (prog) {
      if (tone) prog.dataset.tone = tone; else delete prog.dataset.tone;
      if (live.state === "generating" && !modelOp) prog.dataset.indeterminate = "1"; else delete prog.dataset.indeterminate;
    }
    const running = live.state && live.state !== "idle" && live.state !== "unloaded" ? 1 : 0;
    const conc = [`${fmt(running)} 运行中`];
    if (live.queued > 0) conc.push(`${fmt(live.queued)} 排队`);
    if (cc && cc.enabled) conc.push(`已暂存 ${fmt(cc.parked)} / ${fmt(cc.slots)}`);
    setText("state-conc", conc.join(" · "));
  }

  function renderHeroNumbers(live, eng, last, totals, ctxParts) {
    const avgDecode = totals && totals.decode_ms > 0 && totals.output_tokens > 0 ? totals.output_tokens / (totals.decode_ms / 1000) : null;
    const read = totals ? totals.prompt_tokens - (totals.reused || 0) : 0;
    const avgPrefill = totals && totals.prompt_ms > 0 && read > 0 ? read / (totals.prompt_ms / 1000) : null;
    const decode = live.state === "generating" ? live.tok_s : avgDecode != null ? avgDecode : last ? last.decode_tok_s : null;
    const prefill = live.state !== "idle" ? live.prefill_tok_s_mean
                  : avgPrefill != null ? avgPrefill
                  : last && last.prompt_ms > 0 ? Math.max(0, last.prompt_tokens - (last.reused || 0)) / (last.prompt_ms / 1000) : null;
    setHTML("mp-decode", decode == null ? "–" : `${fmt(decode, 1)}<small>t/s</small>`);
    setText("mp-decode-sub", live.state === "generating" ? "当前实时" : avgDecode != null ? "本次运行平均" : last ? "上次请求" : "");
    setHTML("mp-prefill", prefill == null ? "–" : `${fmt(prefill)}<small>t/s</small>`);
    setText("mp-prefill-sub", live.state === "reading" ? "当前实时" : live.state === "generating" ? "本次请求" : avgPrefill != null ? "本次运行平均" : "");
    setHTML("mp-ctxpct", ctxParts.pct == null ? "–" : `${ctxParts.pct}<small>%</small>`);
    setText("mp-ctxsub", ctxParts.ctx ? `${kfmt(ctxParts.used)} / ${ctxfmt(ctxParts.ctx)} tokens` : "");
    setText("ctx-model", eng.model || "–");
  }

  function renderKpis(hw, st, h, hwSnap) {
    // whole-machine power
    const SYS = (typeof SYS_POWER !== "undefined") ? SYS_POWER : null;
    if (SYS) {
      const gm = (hw.gpus || []).map((g) => g.power).filter((v) => typeof v === "number");
      const gh = ((hwSnap && hwSnap.gpus) || []).map((g) => g.power_w).filter((v) => typeof v === "number");
      const gpuW = (gm.length ? gm : gh).reduce((a, b) => a + b, 0);
      const cpuRaw = hwSnap && hwSnap.cpu && typeof hwSnap.cpu.power_w === "number" ? hwSnap.cpu.power_w : null;
      const cpuW = cpuRaw == null ? null : cpuRaw * SYS.cpuVrm;
      const ramW = SYS.ramCount * SYS.ramEachW;
      const fan = (typeof fanPower === "function") ? fanPower(hwSnap) : {n: 0, w: 0, rpms: [], groups: []};
      const platW = SYS.boardW + ramW + SYS.nvmeW + fan.w + SYS.ioW;
      const dc = gpuW + (cpuW == null ? 0 : cpuW) + platW;
      const psuEff = (typeof psuEffAt === "function") ? psuEffAt(dc) : (SYS.psuEff || 0.868);
      const psuW = SYS.psuW || 750;
      const psuPct = (100 * dc) / psuW;
      const wall = dc / psuEff;
      setHTML("mp-wall", `${fmt(wall)}<small>W</small>`);
      setText("mp-psu-load", `电源负载 ${fmt(dc)} / ${psuW} W（${fmt(psuPct, 1)}%）· 效率 ${fmt(psuEff * 100, 1)}%`);
      const seg = (id, v) => { const el = $(id); if (el) el.style.width = `${dc > 0 ? (100 * v) / dc : 0}%`; };
      seg("mp-pw-gpu", gpuW); seg("mp-pw-cpu", cpuW == null ? 0 : cpuW); seg("mp-pw-plat", platW);
      setText("mp-pw-gpu-t", `${fmt(gpuW)} W`);
      setText("mp-pw-cpu-t", cpuW == null ? "读取中" : `${fmt(cpuW)} W`);
      setText("mp-pw-plat-t", `${fmt(platW)} W`);
      const tip = [
        "整机功耗估算（墙插）",
        `GPU ${fmt(gpuW)} W（实测，含显存）`,
        cpuRaw == null ? "CPU 读取中…" : `CPU ${fmt(cpuRaw, 1)} W × ${SYS.cpuVrm}（含 VRM 损耗）= ${fmt(cpuW)} W`,
        `主板 / 芯片组 ≈ ${SYS.boardW} W`,
        `内存 ${SYS.ramCount} × 32GB DDR3-1600R（PC3-12800R）ECC RDIMM ≈ ${fmt(ramW, 1)} W`,
        `NVMe ≈ ${SYS.nvmeW} W`,
        fan.n ? `风扇 ${fan.n} 个（${(fan.groups || []).map((g) => `${g.n}×${g.rpm}`).join(" + ") || fan.rpms.join("/")} rpm）≈ ${fmt(fan.w, 1)} W` : "风扇：未读到转速 ≈ 0 W",
        `网卡 / 声卡 / USB 外设 ≈ ${SYS.ioW} W`,
        `电源 ${SYS.psuName || "Corsair RM750x"}：直流负载 ${fmt(dc)} W / ${psuW} W（${fmt(psuPct, 1)}% 额定），效率 ${fmt(psuEff * 100, 1)}% → 墙插 ${fmt(wall)} W`,
        "粗略估算（±10%）",
      ].join("\n");
      const wallEl = $("mp-wall");
      if (wallEl) wallEl.title = tip;
    }

    // VRAM
    const vramPct = hw.gpu_mem_total ? (100 * hw.gpu_mem_used) / hw.gpu_mem_total : null;
    setHTML("mp-vram", hw.gpu_mem_used == null ? "–" : `${gb(hw.gpu_mem_used)}<small>/ ${gb(hw.gpu_mem_total, 0)} GB</small>`);
    const vb = $("mp-vram-bar");
    if (vb) {
      vb.style.width = `${vramPct == null ? 0 : clamp(vramPct, 0, 100)}%`;
      const t = toneFor(vramPct, 85, 93);
      if (t) vb.parentElement.dataset.tone = t; else delete vb.parentElement.dataset.tone;
    }
    setText("mp-vram-sub", vramPct == null ? "–" : `已用 ${fmt(vramPct)}%${st.gpu_count > 1 ? ` · ${st.gpu_count} 张卡合计` : ""}`);

    // RAM
    const ramPct = hw.ram_total ? (100 * hw.ram_used) / hw.ram_total : null;
    setHTML("mp-ram", hw.ram_used == null ? "–" : `${gb(hw.ram_used)}<small>/ ${gb(hw.ram_total, 0)} GB</small>`);
    const rb = $("mp-ram-bar");
    if (rb) {
      rb.style.width = `${ramPct == null ? 0 : clamp(ramPct, 0, 100)}%`;
      const t = toneFor(ramPct, 82, 92);
      if (t) rb.parentElement.dataset.tone = t; else delete rb.parentElement.dataset.tone;
    }
    setText("mp-ram-sub", ramPct == null ? "–" : `已用 ${fmt(ramPct)}%`);

    // CPU
    setHTML("mp-cpu", hw.cpu == null ? "–" : `${fmt(hw.cpu, 1)}<small>%</small>`);
    spark("mp-sp-cpu", h.cpu, 100);
    setText("mp-cpu-sub", st.threads ? (st.cores ? `${st.cores} 核 · ${st.threads} 线程` : `${st.threads} 线程`) : "");

    // Disk
    const dv = (v) => v == null ? "–" : (v >= 1000 ? `${fmt(v / 1024, 2)}<small>GB/s</small>` : `${fmt(v, v < 10 ? 1 : 0)}<small>MB/s</small>`);
    setHTML("mp-disk", dv(hw.disk_write_mb == null && hw.disk_read_mb == null ? null : (hw.disk_read_mb || 0) + (hw.disk_write_mb || 0)));
    pushDisk(hw, h);
    spark("mp-sp-disk", diskWin.map((x) => (x[0] || 0) + (x[1] || 0)));
    setText("mp-disk-sub", hw.disk_read_mb == null ? (st.psutil ? "" : "需要 psutil") : `读 ${fmt(hw.disk_read_mb, hw.disk_read_mb < 10 ? 1 : 0)} · 写 ${fmt(hw.disk_write_mb, hw.disk_write_mb < 10 ? 1 : 0)} MB/s`);
  }

  /* ------------------------------------------------------------ context window */
  function renderContextCard(live, eng, last, on, cc) {
    const c = (typeof contextParts === "function") ? contextParts(live, eng, last, on) : null;
    if (!c) return c;
    const ARC = 235.6;
    let at = 0;
    for (const k of ["cached", "read", "answer"]) {
      const len = c.ctx ? (ARC * c[k] * c.scale) / c.ctx : 0;
      const el = $(`ctx-seg-${k}`);
      if (!el) continue;
      el.setAttribute("stroke-dasharray", `${len.toFixed(1)} 314.2`);
      el.setAttribute("stroke-dashoffset", `${(-at).toFixed(1)}`);
      el.style.opacity = len >= 1 ? "1" : "0";
      at += len;
    }
    setText("ctx-pct", c.pct == null ? "–" : `${c.pct}%`);
    const p = $("ctx-pct");
    if (p) { if (c.tone) p.dataset.tone = c.tone; else delete p.dataset.tone; }
    setText("ctx-sub", c.ctx ? `${kfmt(c.used)} / ${ctxfmt(c.ctx)}` : "–");
    for (const k of ["cached", "read", "answer", "free"]) {
      setText(`ctx-leg-${k}`, c.ctx || k !== "free" ? kfmt(c[k]) : "–");
      const row = $(`ctx-row-${k}`);
      if (row) row.classList.toggle("is-now", c.now === k);
    }
    const note = $("ctx-note");
    if (note) note.hidden = !c.queued;

    // experts resident in VRAM
    const cacheBytes = (eng.expert_cache_mib || 0) * 1048576;
    setText("slots-text", eng.expert_slots ? `${fmt(eng.expert_slots)} 个 · ${gb(cacheBytes)} GB` : "–");
    const sb = $("slots-bar");
    if (sb) sb.style.width = hw0(eng, cacheBytes);

    // conversation cache on disk
    const cd = cc && cc.disk_on ? cc : null;
    setText("mp-cc-disk", cd ? `${fmt(cd.disk_mib || 0, 0)} / ${fmt(cd.disk_cap_mib || 0, 0)} MB` : (cc ? "未启用" : "–"));
    const cb = $("mp-cc-disk-bar");
    if (cb) cb.style.width = cd && cd.disk_cap_mib ? `${clamp((100 * (cd.disk_mib || 0)) / cd.disk_cap_mib, 0, 100)}%` : "0%";
    return c;
  }

  /* ------------------------------------------------------------ model & engine facts */
  function renderEngineFacts(eng, totals) {
    const el = $("mp-engine-facts");
    if (!el) return;
    const kv = {int8: "8-bit", q4_0: "4-bit", fp16: "16-bit"}[eng.kv] || eng.kv;
    const rows = [
      ["模型", eng.model],
      ["引擎", eng.version ? `v${eng.version}` : null],
      ["上下文窗口", eng.max_context ? `${fmt(eng.max_context)} tokens` : null],
      ["KV 缓存", kv ? `${kv}${eng.kv_resident ? ` · 常驻 ${fmt(eng.kv_resident)}` : ""}` : null],
      ["专家槽位", eng.expert_slots ? `${fmt(eng.expert_slots)} / ${fmt(eng.experts || 0)}` : null],
      ["推测解码", eng.spec ? `MTP ${fmt(eng.spec)}` : null],
    ];
    if (totals && totals.requests) {
      const read = totals.prompt_tokens - (totals.reused || 0);
      rows.push(["平均预填充", totals.prompt_ms > 0 && read > 0 ? `${fmt(read / (totals.prompt_ms / 1000))} t/s` : "–"]);
      rows.push(["提示词复用率", totals.prompt_tokens ? `${fmt((100 * totals.reused) / totals.prompt_tokens)}%` : "–"]);
      rows.push(["累计请求", `${fmt(totals.requests)} 次`]);
    }
    el.innerHTML = rows.filter((r) => r[1] != null && r[1] !== "")
      .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("");
  }
  // the VRAM share the expert cache takes (needs the last hardware sample)
  let lastHw = null;
  function hw0(eng, cacheBytes) {
    if (!lastHw || !lastHw.gpu_mem_total) return "0%";
    return `${clamp((100 * cacheBytes) / lastHw.gpu_mem_total, 0, 100)}%`;
  }

  /* ------------------------------------------------------------ requests table */
  // "show all" is app.js's own switch (it also widens the poll to ?requests=all); this renderer just follows it
  const allOn = () => (typeof reqShowAll !== "undefined" ? reqShowAll : false);
  function renderRequests(requests, totals, kept) {
    const body = $("req-body");
    if (!body) return;
    const showAll = allOn();
    const anyHit = requests.some((r) => r.hit_rate != null);
    const hitTh = $("req-hit");
    if (hitTh) hitTh.hidden = !anyHit;
    if (!requests.length) {
      body.innerHTML = `<tr><td colspan="${anyHit ? 9 : 8}" class="muted">暂无请求</td></tr>`;
    } else {
      const badge = {stop: ["", "完成"], length: ["", "达到上限"], cancel: ["st-badge--queued", "已停止"],
                     disconnect: ["st-badge--queued", "连接断开"], error: ["st-badge--error", "错误"], timeout: ["st-badge--queued", "超时"]};
      body.innerHTML = requests.slice(0, showAll ? requests.length : 12).map((r) => {
        const [cls, text] = badge[r.finish] || ["", r.finish || "–"];
        const t = new Date(r.time * 1000).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit", second: "2-digit"});
        const hit = r.hit_rate == null ? "–" : `${(r.hit_rate * 100).toFixed(1)}%` +
          (r.pcie_share ? ` <span class="muted" title="走 PCIe 读取或由另一张卡计算的专家占比">+${(r.pcie_share * 100).toFixed(1)}% PCIe</span>` : "");
        const fresh = r.prompt_tokens == null ? null : Math.max(0, r.prompt_tokens - (r.reused || 0));
        const prefillRate = fresh > 0 && r.prompt_ms > 0 ? fresh / (r.prompt_ms / 1000) : null;
        return `<tr><td>${esc(t)}</td><td><span class="st-badge ${cls}">${esc(text)}</span></td><td class="num">${fmt(r.prompt_tokens)}</td>
          <td class="num">${fmt(r.reused)}</td><td class="num">${fmt(r.output_tokens)}</td><td class="num">${fmt(prefillRate)}</td><td class="num">${fmt(r.decode_tok_s, 1)}</td>
          ${anyHit ? `<td class="num">${hit}</td>` : ""}<td class="num">${fmt(r.duration_s, 1)} s</td></tr>`;
      }).join("");
    }
    const all = $("req-all");
    if (all) {
      const k = kept == null ? requests.length : kept;
      all.hidden = k <= 12;
      all.textContent = showAll ? "收起" : `显示全部 (${fmt(k)})`;
    }
    const wrap = $("req-wrap");
    if (wrap) wrap.classList.toggle("all", showAll);
    const tot = $("req-totals");
    if (tot && typeof renderTotals === "function") {
      const s = renderTotals(totals);
      tot.textContent = s || "";
    }
  }

  /* ------------------------------------------------------------ the whole Monitor, from one /metrics sample */
  // app.js calls renderMonitor(live, hw, st, eng, h, last, requests, totals, kept, cc) — keep that signature
  let lastArgs = null;
  function renderMonitorPro(live, hw, st, eng, h, last, requests, totals, kept, cc) {
    lastArgs = [live, hw, st, eng, h, last, requests, totals, kept, cc];
    live = live || {}; hw = hw || {}; st = st || {}; eng = eng || {}; h = h || {}; requests = requests || [];
    lastHw = hw;
    const busyV = (typeof busy !== "undefined") ? busy : null;
    const modelOpV = (typeof modelOp !== "undefined") ? modelOp : null;
    const imageNow = (typeof imageLive === "function") ? imageLive(live) : false;

    renderState(live, last, cc, busyV, modelOpV, imageNow);
    const on = !modelOpV && live.queued > 0 ? "queued" : live.state;
    const ctxParts = renderContextCard(live, eng, last, on, cc) || {ctx: 0, used: 0, pct: null};
    renderHeroNumbers(live, eng, last, totals, ctxParts);
    renderKpis(hw, st, h, (typeof hwmonSnap !== "undefined") ? hwmonSnap : null);
    renderGpus(hw);
    renderEngineFacts(eng, totals);
    renderRequests(requests, totals, kept);
  }

  /* ------------------------------------------------------------ hardware collector (/api/hw): CPU threads, fans, disks */
  function renderCpuHwPro(hw) {
    if (!hw || hw.error || !hw.cpu) return;
    // app.js keeps the last hardware snapshot here; the power estimate reads it
    if (typeof hwmonSnap !== "undefined") hwmonSnap = hw;
    const cpu = hw.cpu || {};
    setText("cpu-detail-temp", cpu.temp_c == null ? "—" : `${cpu.temp_c} °C`);
    setText("cpu-detail-power", cpu.power_w == null ? "读取中…" : `${cpu.power_w} W`);
    setText("cpu-detail-freq", cpu.freq_mhz == null ? "—" : `${fmt(cpu.freq_mhz)} MHz`);
    setText("cpu-detail-model", (cpu.model ? cpu.model.replace("Intel(R) ", "").replace(" @ 2.30GHz", "").replace(" @ 2.00GHz", "") : "—") +
                                 ` · ${cpu.cores || "—"} 线程`);
    const grid = $("cpu-cores");
    const cores = cpu.per_core || [];
    if (!grid) return;
    if (grid.childElementCount !== cores.length) {
      grid.replaceChildren();
      for (const c of cores) {
        const el = document.createElement("div");
        el.className = "mp-core";
        el.innerHTML = `<span class="mp-core__pct">–</span><div class="mp-core__bar"><i></i></div><span class="mp-core__id"></span>`;
        el.querySelector(".mp-core__id").textContent = String(c.cpu + 1).padStart(2, "0");
        grid.append(el);
      }
    }
    cores.forEach((c, i) => {
      const el = grid.children[i];
      if (!el) return;
      const pct = c.pct == null ? 0 : c.pct;
      el.querySelector("i").style.height = `${clamp(pct, 0, 100)}%`;
      // the number on every bar is the percentage itself
      el.querySelector(".mp-core__pct").textContent = `${Math.round(pct)}%`;
      el.dataset.tone = pct >= 85 ? "hot" : pct >= 60 ? "warm" : "";
      el.title = `线程 ${c.cpu + 1}：${fmt(pct, 1)}%`;
    });
    setText("cpu-detail-updated", `更新于 ${new Date().toLocaleTimeString()}`);
    renderFansPro(hw);
  }

  function renderFansPro(hw) {
    const FAN_BOARD_AUTO = new Set([2]); // FAN2 由主板自动温控，不在此处控制
    if (!hw) return;
    const disks = hw.storage || [];
    if (disks.length) {
      setText("disk-temp", disks[0].temp_c == null ? "—" : `${disks[0].temp_c} °C`);
      setText("disk-name", disks[0].name || "disk");
    }
    const fans = hw.fans || [];
    const list = $("fan-list");
    if (!list) return;
    fans.forEach((f) => {
      let row = list.querySelector(`[data-pwm="${f.id}"]`);
      if (!row) {
        row = document.createElement("div");
        row.className = "mp-fan";
        row.setAttribute("data-pwm", f.id);
        row.innerHTML = `<span class="mp-fan__name"></span><input type="range" min="0" max="100" step="1" value="${f.duty_pct || 0}"><span class="mp-fan__val"></span>`;
        row.querySelector(".mp-fan__name").innerHTML = `${esc(f.label)}<span class="mp-fan__mode"></span>`;
        const slider = row.querySelector("input");
        slider.addEventListener("change", () => { if (typeof applyFan === "function") applyFan(f.id, +slider.value); });
        list.append(row);
      }
      const boardAuto = FAN_BOARD_AUTO.has(f.id);
      const slider = row.querySelector("input");
      slider.disabled = boardAuto;
      slider.style.opacity = boardAuto ? "0.45" : "";
      if (document.activeElement !== slider) slider.value = f.duty_pct == null ? 0 : f.duty_pct;
      row.querySelector(".mp-fan__val").textContent = `${f.duty_pct == null ? "—" : f.duty_pct + "%"} · ${f.rpm ? f.rpm + " rpm" : "未读到转速"}`;
      row.querySelector(".mp-fan__mode").textContent = boardAuto ? "主板自动" : f.mode === "manual" ? "手动" : f.mode === "auto" ? "自动" : f.mode;
      row.classList.toggle("off", !f.rpm);
      row.title = boardAuto ? `${f.label} · 主板自动温控（不在此处控制） · PWM ${f.pwm}` : `${f.label} · 模式 ${f.mode === "manual" ? "手动" : f.mode === "auto" ? "自动" : f.mode} · PWM ${f.pwm}`;
    });
    setText("fan-updated", `更新于 ${new Date().toLocaleTimeString()}`);
  }

  /* ------------------------------------------------------------ take over from app.js */
  window.renderMonitor = renderMonitorPro;
  window.renderCpuHw = renderCpuHwPro;
  window.renderFans = renderFansPro;
  // app.js's own helpers write to elements the redesign does not have; keep them harmless
  window.fillSpeedRange = function () {};
  window.renderSysPower = function () {};
  window.sampleHw = function () {};
})();
