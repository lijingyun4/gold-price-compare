(function () {
  "use strict";

  function formatTimeLabel(ts, spanMs) {
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, "0");
    if (spanMs > 12 * 3600 * 1000) {
      return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
    if (spanMs > 90 * 60 * 1000) {
      return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function formatFullTime(ts) {
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  class LineChart {
    constructor(canvas, tooltipEl, options) {
      this.canvas = canvas;
      this.tooltip = tooltipEl;
      this.options = options;
      this.data = [];
      this.hoverIndex = -1;
      this.padding = { top: 18, right: 20, bottom: 28, left: 60 };

      this._bindEvents();
      this._observeResize();
    }

    _observeResize() {
      if (typeof ResizeObserver !== "undefined") {
        this._ro = new ResizeObserver(() => this.draw());
        this._ro.observe(this.canvas.parentElement);
      } else {
        window.addEventListener("resize", () => this.draw());
      }
    }

    _bindEvents() {
      this.canvas.addEventListener("mousemove", (e) => {
        if (!this.data.length) return;
        const rect = this.canvas.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const plotW = rect.width - this.padding.left - this.padding.right;
        if (x < this.padding.left || x > rect.width - this.padding.right || plotW <= 0) {
          this.hoverIndex = -1;
          this.tooltip.hidden = true;
          this.draw();
          return;
        }
        const ratio = (x - this.padding.left) / plotW;
        const idx = Math.max(0, Math.min(this.data.length - 1, Math.round(ratio * (this.data.length - 1))));
        this.hoverIndex = idx;
        this.draw();
        this._renderTooltip(idx, rect);
      });

      this.canvas.addEventListener("mouseleave", () => {
        this.hoverIndex = -1;
        this.tooltip.hidden = true;
        this.draw();
      });
    }

    setData(points) {
      this.data = points || [];
      if (this.hoverIndex >= this.data.length) {
        this.hoverIndex = -1;
        this.tooltip.hidden = true;
      }
      this.draw();
    }

    _renderTooltip(idx, rect) {
      const pt = this.data[idx];
      if (!pt) return;
      this.tooltip.innerHTML = this.options.formatTooltip(pt, formatFullTime(pt.ts));
      this.tooltip.hidden = false;

      const plotW = rect.width - this.padding.left - this.padding.right;
      const x = this.data.length > 1
        ? this.padding.left + (idx / (this.data.length - 1)) * plotW
        : this.padding.left + plotW / 2;

      const tipW = this.tooltip.offsetWidth || 180;
      let left = x + 12;
      if (left + tipW > rect.width - 6) {
        left = x - tipW - 12;
      }
      this.tooltip.style.left = `${Math.max(6, left)}px`;
      this.tooltip.style.top = "10px";
    }

    draw() {
      const parent = this.canvas.parentElement;
      const w = parent.clientWidth;
      const h = parent.clientHeight;
      if (!w || !h) return;

      const dpr = window.devicePixelRatio || 1;
      if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
        this.canvas.width = Math.round(w * dpr);
        this.canvas.height = Math.round(h * dpr);
      }

      const ctx = this.canvas.getContext("2d");
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const { top, right, bottom, left } = this.padding;
      const plotW = w - left - right;
      const plotH = h - top - bottom;
      if (plotW <= 10 || plotH <= 10) return;

      if (!this.data.length) {
        ctx.fillStyle = "#68758a";
        ctx.font = "13px -apple-system, PingFang SC, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText("等待实时行情数据...", w / 2, h / 2);
        return;
      }

      // Compute Y bounds
      let yMin = Infinity;
      let yMax = -Infinity;
      for (const pt of this.data) {
        for (const s of this.options.series) {
          const v = pt[s.key];
          if (Number.isFinite(v)) {
            if (v < yMin) yMin = v;
            if (v > yMax) yMax = v;
          }
        }
      }
      if (this.options.includeZero) {
        yMin = Math.min(yMin, 0);
        yMax = Math.max(yMax, 0);
      }
      if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) return;

      const span = yMax - yMin;
      const padVal = span < 1e-6 ? Math.max(Math.abs(yMax) * 0.002, 0.2) : span * 0.14;
      yMin -= padVal;
      yMax += padVal;

      const xAt = (i) =>
        this.data.length > 1 ? left + (i / (this.data.length - 1)) * plotW : left + plotW / 2;
      const yAt = (v) => top + (1 - (v - yMin) / (yMax - yMin)) * plotH;

      // Horizontal grid & Y labels
      const ticks = 4;
      ctx.font = "11px SF Mono, ui-monospace, Menlo, monospace";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      for (let i = 0; i <= ticks; i++) {
        const ratio = i / ticks;
        const val = yMax - ratio * (yMax - yMin);
        const y = top + ratio * plotH;

        ctx.strokeStyle = "rgba(255,255,255,0.06)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(left, y);
        ctx.lineTo(w - right, y);
        ctx.stroke();

        ctx.fillStyle = "#7b889e";
        ctx.fillText(val.toFixed(this.options.yDecimals ?? 2), left - 8, y);
      }

      // Zero reference line for spread chart
      if (this.options.includeZero && yMin <= 0 && yMax >= 0) {
        const y0 = yAt(0);
        ctx.save();
        ctx.strokeStyle = "rgba(255,255,255,0.28)";
        ctx.setLineDash([4, 4]);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(left, y0);
        ctx.lineTo(w - right, y0);
        ctx.stroke();
        ctx.restore();
      }

      // X axis labels
      const spanMs = this.data[this.data.length - 1].ts - this.data[0].ts;
      const xTickCount = Math.min(5, this.data.length);
      ctx.textBaseline = "top";
      ctx.fillStyle = "#7b889e";
      for (let i = 0; i < xTickCount; i++) {
        const idx = xTickCount === 1 ? 0 : Math.round((i / (xTickCount - 1)) * (this.data.length - 1));
        const x = xAt(idx);
        if (xTickCount > 1 && i === 0) ctx.textAlign = "left";
        else if (xTickCount > 1 && i === xTickCount - 1) ctx.textAlign = "right";
        else ctx.textAlign = "center";
        ctx.fillText(formatTimeLabel(this.data[idx].ts, spanMs), x, h - bottom + 8);
      }

      // Spread area shading (positive red, negative green)
      if (this.options.spreadFill) {
        const key = this.options.series[0].key;
        const y0 = yAt(0);

        // Positive fill
        ctx.save();
        ctx.beginPath();
        ctx.rect(left, top, plotW, Math.max(0, y0 - top));
        ctx.clip();
        ctx.beginPath();
        ctx.moveTo(xAt(0), y0);
        for (let i = 0; i < this.data.length; i++) {
          ctx.lineTo(xAt(i), yAt(this.data[i][key]));
        }
        ctx.lineTo(xAt(this.data.length - 1), y0);
        ctx.closePath();
        const gradPos = ctx.createLinearGradient(0, top, 0, y0);
        gradPos.addColorStop(0, "rgba(242, 92, 84, 0.34)");
        gradPos.addColorStop(1, "rgba(242, 92, 84, 0.02)");
        ctx.fillStyle = gradPos;
        ctx.fill();
        ctx.restore();

        // Negative fill
        ctx.save();
        ctx.beginPath();
        ctx.rect(left, y0, plotW, Math.max(0, top + plotH - y0));
        ctx.clip();
        ctx.beginPath();
        ctx.moveTo(xAt(0), y0);
        for (let i = 0; i < this.data.length; i++) {
          ctx.lineTo(xAt(i), yAt(this.data[i][key]));
        }
        ctx.lineTo(xAt(this.data.length - 1), y0);
        ctx.closePath();
        const gradNeg = ctx.createLinearGradient(0, y0, 0, top + plotH);
        gradNeg.addColorStop(0, "rgba(34, 197, 139, 0.02)");
        gradNeg.addColorStop(1, "rgba(34, 197, 139, 0.34)");
        ctx.fillStyle = gradNeg;
        ctx.fill();
        ctx.restore();
      }

      // Draw series lines
      for (const s of this.options.series) {
        ctx.save();
        ctx.lineWidth = s.width || 2;
        ctx.lineJoin = "round";
        ctx.lineCap = "round";
        ctx.strokeStyle = s.color;
        ctx.beginPath();
        for (let i = 0; i < this.data.length; i++) {
          const x = xAt(i);
          const y = yAt(this.data[i][s.key]);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();

        // Latest point dot
        const lastIdx = this.data.length - 1;
        const lx = xAt(lastIdx);
        const ly = yAt(this.data[lastIdx][s.key]);
        ctx.fillStyle = s.color;
        ctx.beginPath();
        ctx.arc(lx, ly, 3.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      // Hover crosshair
      if (this.hoverIndex >= 0 && this.hoverIndex < this.data.length) {
        const hx = xAt(this.hoverIndex);
        ctx.save();
        ctx.strokeStyle = "rgba(255,255,255,0.28)";
        ctx.setLineDash([3, 3]);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(hx, top);
        ctx.lineTo(hx, top + plotH);
        ctx.stroke();
        ctx.restore();

        for (const s of this.options.series) {
          const hy = yAt(this.data[this.hoverIndex][s.key]);
          ctx.fillStyle = s.color;
          ctx.strokeStyle = "#0b0e13";
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(hx, hy, 4.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }
    }
  }

  window.GoldLineChart = LineChart;
})();
