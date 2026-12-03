(function () {
  "use strict";

  const TROY_OZ_TO_GRAM = 31.1034768;
  const FX_MODE_LABELS = { ask: "销售", last: "最新", mid: "中间" };
  const METRIC_LABELS = {
    spread: "实时价差 (元/克)",
    spreadPct: "溢价率 (%)",
    auAsk: "黄金9999销售价 (元/克)",
    xauRmb: "伦敦金折合价 (元/克)",
    xauUsd: "伦敦金美元价 (USD/oz)",
  };
  const RANGE_MS = {
    "5m": 5 * 60 * 1000,
    "30m": 30 * 60 * 1000,
    "2h": 2 * 3600 * 1000,
    "24h": 24 * 3600 * 1000,
    all: null,
  };

  const state = {
    fxMode: localStorage.getItem("gold_fx_mode") || "ask",
    range: localStorage.getItem("gold_chart_range") || "30m",
    soundEnabled: localStorage.getItem("gold_sound_enabled") !== "false",
    snapshot: null,
    rawHistory: [],
    totalInDb: 0,
    prevValues: { auAsk: null, xauRmb: null, spread: null },
    calcTouched: false,
    rules: loadJSON("gold_alert_rules", [
      { id: "preset-1", metric: "spread", op: "gte", threshold: 5.0, cooldown: 30, enabled: false, lastFired: 0 },
      { id: "preset-2", metric: "spread", op: "lte", threshold: -2.0, cooldown: 30, enabled: false, lastFired: 0 },
    ]),
    alertLogs: loadJSON("gold_alert_logs", []),
  };

  let ws = null;
  let wsReconnectTimer = null;
  let audioCtx = null;

  const $ = (id) => document.getElementById(id);

  function loadJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function saveJSON(key, val) {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch {}
  }

  function fmt(num, digits = 2, signed = false) {
    if (num === null || num === undefined || Number.isNaN(Number(num))) return "--";
    const n = Number(num);
    const prefix = signed && n > 0 ? "+" : "";
    return prefix + n.toFixed(digits);
  }

  function formatClock(ms) {
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function fxValueFromPoint(pt, mode) {
    if (mode === "last") return pt.fxLast;
    if (mode === "mid") return pt.fxMid;
    return pt.fxAsk;
  }

  function computeChartPoints() {
    const mode = state.fxMode;
    return state.rawHistory.map((pt) => {
      const rate = fxValueFromPoint(pt, mode);
      const xauRmb = (pt.xauAsk * rate) / TROY_OZ_TO_GRAM;
      const spread = pt.auAsk - xauRmb;
      const spreadPct = xauRmb ? (spread / xauRmb) * 100 : 0;
      return {
        ts: pt.ts,
        auAsk: pt.auAsk,
        xauUsd: pt.xauAsk,
        fxRate: rate,
        xauRmb,
        spread,
        spreadPct,
      };
    });
  }

  // Charts
  const priceChart = new window.GoldLineChart($("priceChart"), $("priceTooltip"), {
    yDecimals: 2,
    includeZero: false,
    series: [
      { key: "auAsk", color: "#f0b90b", width: 2.2 },
      { key: "xauRmb", color: "#38bdf8", width: 2.2 },
    ],
    formatTooltip: (pt, timeStr) => `
      <div style="color:#98a4b8;margin-bottom:4px;">${timeStr}</div>
      <div><span style="color:#f0b90b;">● 黄金9999销售：</span><strong>${pt.auAsk.toFixed(2)}</strong> 元/克</div>
      <div><span style="color:#38bdf8;">● 伦敦金折合：</span><strong>${pt.xauRmb.toFixed(2)}</strong> 元/克</div>
      <div style="margin-top:4px;border-top:1px solid rgba(255,255,255,0.1);padding-top:4px;">
        价差：<strong class="${pt.spread >= 0 ? "rise" : "fall"}">${fmt(pt.spread, 2, true)} 元/克 (${fmt(pt.spreadPct, 2, true)}%)</strong>
      </div>
    `,
  });

  const spreadChart = new window.GoldLineChart($("spreadChart"), $("spreadTooltip"), {
    yDecimals: 2,
    includeZero: true,
    spreadFill: true,
    series: [{ key: "spread", color: "#e2e8f0", width: 1.8 }],
    formatTooltip: (pt, timeStr) => `
      <div style="color:#98a4b8;margin-bottom:4px;">${timeStr}</div>
      <div>实时价差：<strong class="${pt.spread >= 0 ? "rise" : "fall"}">${fmt(pt.spread, 2, true)} 元/克</strong></div>
      <div>溢价率：<strong class="${pt.spreadPct >= 0 ? "rise" : "fall"}">${fmt(pt.spreadPct, 2, true)}%</strong></div>
      <div style="color:#98a4b8;margin-top:3px;">伦敦金 $${pt.xauUsd.toFixed(2)} × 汇率 ${pt.fxRate.toFixed(4)}</div>
    `,
  });

  function flashIfChanged(el, prev, next) {
    if (prev === null || next === null || Math.abs(prev - next) < 1e-6) return;
    el.classList.remove("flash-up", "flash-down");
    void el.offsetWidth;
    el.classList.add(next > prev ? "flash-up" : "flash-down");
  }

  function renderConnectionStatus(status) {
    const pill = $("connectionPill");
    const txt = $("connectionText");
    pill.classList.remove("connected", "error");
    if (status === "connected") {
      pill.classList.add("connected");
      txt.textContent = "实时推送中";
    } else if (status === "reconnecting" || status === "disconnected") {
      pill.classList.add("error");
      txt.textContent = status === "reconnecting" ? "上游重连中..." : "连接中断，重连中...";
    } else {
      txt.textContent = "连接中...";
    }
  }

  function renderSnapshot() {
    const snap = state.snapshot;
    if (!snap) return;

    renderConnectionStatus(snap.status);
    if (snap.serverTime) {
      $("lastUpdateTime").textContent = formatClock(snap.serverTime);
    }

    const au = snap.quotes && snap.quotes["Au99.99"];
    const xau = snap.quotes && snap.quotes["XAU"];
    const derived = snap.derived;

    if (au) {
      const el = $("auAskPrice");
      el.textContent = fmt(au.ask, 2);
      flashIfChanged(el, state.prevValues.auAsk, au.ask);
      state.prevValues.auAsk = au.ask;

      $("auBidPrice").textContent = fmt(au.bid, 2);
      $("auHighPrice").textContent = fmt(au.high, 2);
      $("auLowPrice").textContent = fmt(au.low, 2);

      const badge = $("auChangeBadge");
      badge.classList.remove("rise", "fall");
      if (au.updown !== null && au.updown !== undefined) {
        badge.textContent = `${fmt(au.updown, 2, true)} (${fmt(au.updownRate, 2, true)}%)`;
        if (au.updown > 0) badge.classList.add("rise");
        else if (au.updown < 0) badge.classList.add("fall");
      }
    }

    if (xau && derived && derived.modes) {
      const m = derived.modes[state.fxMode] || derived.modes.ask;
      const xauEl = $("xauRmbPrice");
      xauEl.textContent = fmt(m.xauRmbAsk, 2);
      flashIfChanged(xauEl, state.prevValues.xauRmb, m.xauRmbAsk);
      state.prevValues.xauRmb = m.xauRmbAsk;

      $("xauUsdAsk").textContent = `$${fmt(xau.ask, 2)}`;
      $("fxActiveRate").textContent = fmt(m.fxRate, 4);
      $("fxModeShort").textContent = FX_MODE_LABELS[state.fxMode] || "销售";
      $("xauUsdHighLow").textContent = `${fmt(xau.high, 2)} / ${fmt(xau.low, 2)}`;
      $("xauInlineFormula").textContent = `伦敦金 $${fmt(xau.ask, 2)}/oz × 汇率 ${fmt(m.fxRate, 4)} ÷ 31.1035`;

      const xauBadge = $("xauChangeBadge");
      xauBadge.classList.remove("rise", "fall");
      if (xau.updown !== null && xau.updown !== undefined) {
        xauBadge.textContent = `${fmt(xau.updown, 2, true)} (${fmt(xau.updownRate, 2, true)}%)`;
        if (xau.updown > 0) xauBadge.classList.add("rise");
        else if (xau.updown < 0) xauBadge.classList.add("fall");
      }

      // Spread Card
      const spreadEl = $("spreadValue");
      spreadEl.textContent = fmt(m.spread, 2, true);
      spreadEl.classList.remove("rise", "fall");
      if (m.spread > 0.005) spreadEl.classList.add("rise");
      else if (m.spread < -0.005) spreadEl.classList.add("fall");
      flashIfChanged(spreadEl, state.prevValues.spread, m.spread);
      state.prevValues.spread = m.spread;

      const pctBadge = $("spreadPctBadge");
      pctBadge.textContent = `${fmt(m.spreadPct, 2, true)}%`;
      pctBadge.classList.remove("rise", "fall");
      if (m.spreadPct > 0.001) pctBadge.classList.add("rise");
      else if (m.spreadPct < -0.001) pctBadge.classList.add("fall");

      const stateTag = $("spreadStateTag");
      stateTag.className = "tag";
      if (m.spread > 0.05) {
        stateTag.classList.add("tag-rise");
        stateTag.textContent = "国内黄金9999 溢价";
      } else if (m.spread < -0.05) {
        stateTag.classList.add("tag-fall");
        stateTag.textContent = "国内黄金9999 折价";
      } else {
        stateTag.classList.add("tag-neutral");
        stateTag.textContent = "内外盘基本平价";
      }

      // Spread bar (+/- 15 yuan visual scale)
      const bar = $("spreadBarFill");
      const clamped = Math.max(-15, Math.min(15, m.spread));
      const pctWidth = (Math.abs(clamped) / 15) * 50;
      if (clamped >= 0) {
        bar.style.left = "50%";
        bar.style.width = `${pctWidth}%`;
        bar.style.background = "var(--rise)";
      } else {
        bar.style.left = `${50 - pctWidth}%`;
        bar.style.width = `${pctWidth}%`;
        bar.style.background = "var(--fall)";
      }

      // Breakdown table for all 3 FX modes
      $("liveFormulaExpr").innerHTML =
        `$${fmt(xau.ask, 2)} / oz × ${fmt(m.fxRate, 4)} (${FX_MODE_LABELS[state.fxMode]}) ÷ 31.1034768 = <strong>${fmt(m.xauRmbAsk, 4)} 元/克</strong>`;

      for (const key of ["ask", "last", "mid"]) {
        const cap = key[0].toUpperCase() + key.slice(1);
        const rowData = derived.modes[key];
        $(`tblFx${cap}`).textContent = fmt(rowData.fxRate, 4);
        $(`tblXau${cap}`).textContent = fmt(rowData.xauRmbAsk, 4);
        const spCell = $(`tblSpread${cap}`);
        spCell.textContent = `${fmt(rowData.spread, 4, true)} (${fmt(rowData.spreadPct, 2, true)}%)`;
        spCell.className = rowData.spread >= 0 ? "rise" : "fall";
      }
      document.querySelectorAll("tr[data-fx-row]").forEach((tr) => {
        tr.classList.toggle("active-fx-row", tr.dataset.fxRow === state.fxMode);
      });

      // Auto-populate calculator on very first quote if untouched
      if (!state.calcTouched && au && au.ask) {
        fillCalculatorFromLive();
      }

      // Evaluate alert rules
      evaluateAlerts({
        spread: m.spread,
        spreadPct: m.spreadPct,
        auAsk: au.ask,
        xauRmb: m.xauRmbAsk,
        xauUsd: xau.ask,
      });
    }
  }

  function renderChartsAndStats() {
    const pts = computeChartPoints();
    priceChart.setData(pts);
    spreadChart.setData(pts);

    if (pts.length) {
      let minS = Infinity;
      let maxS = -Infinity;
      let sumS = 0;
      for (const p of pts) {
        if (p.spread < minS) minS = p.spread;
        if (p.spread > maxS) maxS = p.spread;
        sumS += p.spread;
      }
      const avgS = sumS / pts.length;
      const setStat = (id, v) => {
        const el = $(id);
        el.textContent = `${fmt(v, 2, true)} 元/克`;
        el.className = `meta-val ${v >= 0 ? "rise" : "fall"}`;
      };
      setStat("statMaxSpread", maxS);
      setStat("statMinSpread", minS);
      setStat("statAvgSpread", avgS);
    }

    $("historyStatsLabel").textContent =
      `当前视图 ${pts.length} 点 · 本地 SQLite 累计记录 ${state.totalInDb} 条`;
  }

  async function loadHistory(rangeKey) {
    try {
      const resp = await fetch(`/api/history?range=${encodeURIComponent(rangeKey)}&maxPoints=600`);
      const data = await resp.json();
      state.rawHistory = data.points || [];
      state.totalInDb = data.totalInDb || state.rawHistory.length;
      renderChartsAndStats();
    } catch (err) {
      console.error("Failed to load history:", err);
    }
  }

  function appendLiveTick(tickPoint) {
    if (!tickPoint) return;
    const last = state.rawHistory[state.rawHistory.length - 1];
    if (last && last.ts === tickPoint.ts) {
      state.rawHistory[state.rawHistory.length - 1] = tickPoint;
    } else {
      state.rawHistory.push(tickPoint);
      state.totalInDb += 1;
    }

    const windowMs = RANGE_MS[state.range];
    if (windowMs) {
      const cutoff = Date.now() - windowMs;
      while (state.rawHistory.length > 2 && state.rawHistory[0].ts < cutoff) {
        state.rawHistory.shift();
      }
    }
    if (state.rawHistory.length > 750) {
      state.rawHistory = state.rawHistory.filter((_, idx) => idx % 2 === 0 || idx === state.rawHistory.length - 1);
    }
    renderChartsAndStats();
  }

  function connectWS() {
    if (wsReconnectTimer) {
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${proto}//${location.host}/ws`;
    ws = new WebSocket(url);

    ws.onopen = () => {
      renderConnectionStatus("connecting");
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "snapshot") {
          state.snapshot = msg;
          renderSnapshot();
          if (msg.tickPoint) {
            appendLiveTick(msg.tickPoint);
          }
        }
      } catch (e) {
        console.error("Bad WS message:", e);
      }
    };

    ws.onclose = () => {
      renderConnectionStatus("disconnected");
      wsReconnectTimer = setTimeout(connectWS, 2000);
    };

    ws.onerror = () => {
      try { ws.close(); } catch {}
    };
  }

  // ---- Calculator ----
  function fillCalculatorFromLive() {
    const snap = state.snapshot;
    if (!snap || !snap.derived) return;
    const au = snap.quotes["Au99.99"];
    const xau = snap.quotes["XAU"];
    const m = snap.derived.modes[state.fxMode] || snap.derived.modes.ask;
    $("calcXauUsd").value = xau.ask.toFixed(2);
    $("calcFxRate").value = m.fxRate.toFixed(4);
    $("calcAuRmb").value = au.ask.toFixed(2);
    recalcSimulator();
  }

  function recalcSimulator() {
    const xauUsd = parseFloat($("calcXauUsd").value);
    const fxRate = parseFloat($("calcFxRate").value);
    const auRmb = parseFloat($("calcAuRmb").value);
    const grams = parseFloat($("calcGrams").value) || 0;

    if (!Number.isFinite(xauUsd) || !Number.isFinite(fxRate) || !Number.isFinite(auRmb) || xauUsd <= 0 || fxRate <= 0) {
      return;
    }

    const xauRmb = (xauUsd * fxRate) / TROY_OZ_TO_GRAM;
    const spread = auRmb - xauRmb;
    const pct = xauRmb ? (spread / xauRmb) * 100 : 0;
    const totalDiff = spread * grams;
    const impliedFx = (auRmb * TROY_OZ_TO_GRAM) / xauUsd;
    const ounces = grams / TROY_OZ_TO_GRAM;

    $("calcOutXauRmb").textContent = `${xauRmb.toFixed(4)} 元/克`;
    const spEl = $("calcOutSpread");
    spEl.textContent = `${fmt(spread, 4, true)} 元/克 (${fmt(pct, 2, true)}%)`;
    spEl.className = spread >= 0 ? "rise" : "fall";

    const totEl = $("calcOutTotalDiff");
    totEl.textContent = `${fmt(totalDiff, 2, true)} 元`;
    totEl.className = totalDiff >= 0 ? "rise" : "fall";

    $("calcOutImpliedFx").textContent = impliedFx.toFixed(4);
    $("calcOutOunces").textContent = `${ounces.toFixed(4)} oz`;
  }

  // ---- Audio & Notifications ----
  function playAlertTone() {
    if (!state.soundEnabled) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === "suspended") audioCtx.resume();

      const now = audioCtx.currentTime;
      [880, 1174.66].forEach((freq, i) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, now + i * 0.14);
        gain.gain.setValueAtTime(0.001, now + i * 0.14);
        gain.gain.exponentialRampToValueAtTime(0.18, now + i * 0.14 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.14 + 0.22);
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start(now + i * 0.14);
        osc.stop(now + i * 0.14 + 0.24);
      });
    } catch {}
  }

  function showToast(title, body) {
    const stack = $("toastStack");
    const div = document.createElement("div");
    div.className = "toast";
    div.innerHTML = `<div class="toast-title">${title}</div><div>${body}</div>`;
    stack.appendChild(div);
    setTimeout(() => {
      div.style.opacity = "0";
      div.style.transition = "opacity 0.25s ease";
      setTimeout(() => div.remove(), 260);
    }, 5500);
  }

  function sendBrowserNotification(title, body) {
    if ("Notification" in window && Notification.permission === "granted") {
      try {
        new Notification(title, { body });
      } catch {}
    }
  }

  function updateNotifyButton() {
    const btn = $("requestNotifyBtn");
    if (!("Notification" in window)) {
      btn.textContent = "浏览器不支持通知";
      btn.disabled = true;
      return;
    }
    if (Notification.permission === "granted") {
      btn.textContent = "✓ 浏览器通知已开启";
    } else if (Notification.permission === "denied") {
      btn.textContent = "浏览器通知已被拒绝";
    } else {
      btn.textContent = "开启浏览器通知";
    }
  }

  function evaluateAlerts(values) {
    const now = Date.now();
    let dirty = false;
    for (const rule of state.rules) {
      if (!rule.enabled) continue;
      const actual = values[rule.metric];
      if (!Number.isFinite(actual)) continue;
      const hit = rule.op === "gte" ? actual >= rule.threshold : actual <= rule.threshold;
      const cooldownMs = Math.max(5, Number(rule.cooldown) || 30) * 1000;
      if (hit && now - (rule.lastFired || 0) >= cooldownMs) {
        rule.lastFired = now;
        dirty = true;
        const opTxt = rule.op === "gte" ? "≥" : "≤";
        const msg = `${METRIC_LABELS[rule.metric]} 当前 ${actual.toFixed(2)}，已触发 ${opTxt} ${rule.threshold}`;
        playAlertTone();
        showToast("金价阈值告警", msg);
        sendBrowserNotification("金价阈值告警", msg);
        state.alertLogs.unshift({ ts: now, msg });
        if (state.alertLogs.length > 30) state.alertLogs.length = 30;
        saveJSON("gold_alert_logs", state.alertLogs);
        renderAlertLogs();
      }
    }
    if (dirty) {
      saveJSON("gold_alert_rules", state.rules);
      renderRules();
    }
  }

  function renderRules() {
    const list = $("rulesList");
    $("rulesCount").textContent = String(state.rules.length);
    if (!state.rules.length) {
      list.innerHTML = `<li class="empty-tip">暂无告警规则，可在上方添加</li>`;
      return;
    }
    list.innerHTML = "";
    for (const rule of state.rules) {
      const li = document.createElement("li");
      li.className = "rule-item" + (rule.lastFired && Date.now() - rule.lastFired < 10000 ? " triggered" : "");
      const opTxt = rule.op === "gte" ? "≥" : "≤";
      li.innerHTML = `
        <div class="rule-main">
          <strong>${METRIC_LABELS[rule.metric]} ${opTxt} ${rule.threshold}</strong>
          <span class="rule-meta">冷却 ${rule.cooldown}s ${rule.lastFired ? "· 上次触发 " + formatClock(rule.lastFired) : "· 未触发"}</span>
        </div>
        <div class="rule-actions">
          <button type="button" class="rule-toggle ${rule.enabled ? "on" : ""}" data-toggle="${rule.id}">
            ${rule.enabled ? "监控中" : "已暂停"}
          </button>
          <button type="button" class="rule-del" data-del="${rule.id}" title="删除规则">×</button>
        </div>
      `;
      list.appendChild(li);
    }
  }

  function renderAlertLogs() {
    const list = $("alertLogsList");
    if (!state.alertLogs.length) {
      list.innerHTML = `<li class="empty-tip">暂无告警触发记录</li>`;
      return;
    }
    list.innerHTML = "";
    for (const item of state.alertLogs) {
      const li = document.createElement("li");
      li.className = "log-item";
      li.innerHTML = `
        <span class="log-time">${formatClock(item.ts)}</span>
        <span>${item.msg}</span>
      `;
      list.appendChild(li);
    }
  }

  // ---- Event Wiring ----
  function initUI() {
    // FX Mode selector
    document.querySelectorAll("#fxModeGroup .seg-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.mode === state.fxMode);
      btn.addEventListener("click", () => {
        state.fxMode = btn.dataset.mode;
        localStorage.setItem("gold_fx_mode", state.fxMode);
        document.querySelectorAll("#fxModeGroup .seg-btn").forEach((b) =>
          b.classList.toggle("active", b.dataset.mode === state.fxMode)
        );
        renderSnapshot();
        renderChartsAndStats();
      });
    });

    // Range selector
    document.querySelectorAll("#rangeGroup .seg-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.range === state.range);
      btn.addEventListener("click", () => {
        state.range = btn.dataset.range;
        localStorage.setItem("gold_chart_range", state.range);
        document.querySelectorAll("#rangeGroup .seg-btn").forEach((b) =>
          b.classList.toggle("active", b.dataset.range === state.range)
        );
        loadHistory(state.range);
      });
    });

    // Sound toggle
    const updateSoundBtn = () => {
      $("soundToggleBtn").textContent = state.soundEnabled ? "🔔 声音: 开" : "🔕 声音: 关";
    };
    updateSoundBtn();
    $("soundToggleBtn").addEventListener("click", () => {
      state.soundEnabled = !state.soundEnabled;
      localStorage.setItem("gold_sound_enabled", String(state.soundEnabled));
      updateSoundBtn();
    });

    // Export CSV
    $("exportCsvBtn").addEventListener("click", () => {
      window.location.href = `/api/export.csv?range=${encodeURIComponent(state.range)}&fxMode=${encodeURIComponent(state.fxMode)}`;
    });

    // Calculator
    $("fillLiveCalcBtn").addEventListener("click", () => {
      state.calcTouched = false;
      fillCalculatorFromLive();
    });

    ["calcXauUsd", "calcFxRate", "calcAuRmb", "calcGrams"].forEach((id) => {
      $(id).addEventListener("input", () => {
        state.calcTouched = true;
        recalcSimulator();
      });
    });

    document.querySelectorAll(".chip-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".chip-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        $("calcGrams").value = btn.dataset.grams;
        recalcSimulator();
      });
    });

    // Alerts
    updateNotifyButton();
    $("requestNotifyBtn").addEventListener("click", async () => {
      if (!("Notification" in window)) return;
      await Notification.requestPermission();
      updateNotifyButton();
    });

    $("testSoundBtn").addEventListener("click", () => {
      const prev = state.soundEnabled;
      state.soundEnabled = true;
      playAlertTone();
      state.soundEnabled = prev;
      showToast("告警测试", "提示音与页面弹窗工作正常。");
    });

    $("alertForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const metric = $("alertMetric").value;
      const op = $("alertOp").value;
      const threshold = parseFloat($("alertThreshold").value);
      const cooldown = Math.max(5, parseInt($("alertCooldown").value, 10) || 30);
      if (!Number.isFinite(threshold)) return;

      state.rules.unshift({
        id: "r-" + Date.now(),
        metric,
        op,
        threshold,
        cooldown,
        enabled: true,
        lastFired: 0,
      });
      saveJSON("gold_alert_rules", state.rules);
      $("alertThreshold").value = "";
      renderRules();
    });

    $("rulesList").addEventListener("click", (e) => {
      const toggleId = e.target.dataset.toggle;
      const delId = e.target.dataset.del;
      if (toggleId) {
        const rule = state.rules.find((r) => r.id === toggleId);
        if (rule) {
          rule.enabled = !rule.enabled;
          saveJSON("gold_alert_rules", state.rules);
          renderRules();
        }
      } else if (delId) {
        state.rules = state.rules.filter((r) => r.id !== delId);
        saveJSON("gold_alert_rules", state.rules);
        renderRules();
      }
    });

    $("clearLogsBtn").addEventListener("click", () => {
      state.alertLogs = [];
      saveJSON("gold_alert_logs", state.alertLogs);
      renderAlertLogs();
    });

    renderRules();
    renderAlertLogs();
  }

  initUI();
  loadHistory(state.range);
  connectWS();
})();
