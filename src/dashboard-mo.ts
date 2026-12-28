// 八核十六线程自用指挥舱首页（Mo 混搭版）
import { invoke } from "@tauri-apps/api/core";
// 与上游隔离：独立模块，只读账号列表 DOM、点击时转发给原行，
// 不碰上游状态逻辑。上游改版式时最多指挥舱不显示，不影响主功能。

interface DashAccount {
  key: string;
  name: string;
  brand: string;
  preview: string;
  quotaText: string;
  extraText: string;
  resetText: string;
  pct: number | null;
  avatarImg: string;
  avatarText: string;
  warn: boolean;
  row: HTMLElement;
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

function collect(): DashAccount[] {
  const rows = Array.from(document.querySelectorAll<HTMLElement>(".wx-chat-row[data-switch-uuid]"));
  const seen = new Set<string>();
  const out: DashAccount[] = [];
  for (const row of rows) {
    const key = `${row.dataset.providerId ?? ""}:${row.dataset.switchUuid ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const name = row.querySelector(".wx-chat-name")?.textContent?.trim() || "未命名账号";
    const brand = row.querySelector(".wx-brand-tag")?.textContent?.trim() || "";
    const preview = row.querySelector(".wx-chat-preview")?.textContent?.trim() || "";
    const quotaText = row.querySelector(".wx-quota-text-wide")?.textContent?.trim() || "";
    const strip = row.querySelector<HTMLElement>(".wx-quota-strip");
    const extraText = strip?.dataset.moExtraText?.trim() || "";
    const resetText = row.querySelector(".wx-quota-reset")?.textContent?.trim() || "";
    const bar = row.querySelector<HTMLElement>(".wx-quota-bar > i");
    let pct: number | null = null;
    const weekRaw = strip?.dataset.moWeekPct ?? "";
    if (weekRaw !== "" && Number.isFinite(Number(weekRaw))) {
      pct = Math.max(0, Math.min(100, Math.round(Number(weekRaw))));
    }
    const w = pct === null ? (bar?.style.width ?? "") : "";
    const m = w.match(/([\d.]+)%/);
    if (m) pct = Math.max(0, Math.min(100, Math.round(parseFloat(m[1]))));
    if (pct === null) {
      const tm = quotaText.match(/(\d+)\s*%/);
      if (tm) pct = Math.max(0, Math.min(100, parseInt(tm[1], 10)));
    }
    const img = row.querySelector<HTMLImageElement>(".wx-avatar-img");
    // 头像自愈：Muse 自定义头像是 data:image，点进会话恢复时自动缓存；
    // 后台刷新覆盖成默认头像后，用缓存顶回去。手动换的头像优先级最高。
    if (img && img.src.startsWith("data:image/")) {
      try { localStorage.setItem(`mo_avatar_cache_${key}`, img.src); } catch { /* 存不下就算了 */ }
    }
    const override = localStorage.getItem(`mo_avatar_${key}`) || localStorage.getItem(`mo_avatar_cache_${key}`) || "";
    if (override && img && img.src !== override && !img.src.startsWith("data:image/")) img.src = override;
    const avatarText = row.querySelector(".wx-chat-avatar span")?.textContent?.trim() || name.slice(0, 1);
    const warn = row.classList.contains("is-limited") || (pct !== null && pct >= 85);
    out.push({ key, name, brand, preview, quotaText, extraText, resetText, pct, avatarImg: override || img?.src || "", avatarText, warn, row });
  }
  return out;
}

function ring(pct: number | null, warn: boolean): string {
  const r = 42;
  const c = 2 * Math.PI * r;
  const p = pct ?? 0;
  const color = warn ? "#f87171" : "url(#moGrad)";
  return `<div class="mo-ring">
    <svg width="96" height="96" viewBox="0 0 96 96">
      <defs><linearGradient id="moGrad" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#38bdf8"/><stop offset="100%" stop-color="#818cf8"/>
      </linearGradient></defs>
      <circle cx="48" cy="48" r="${r}" fill="none" stroke="rgba(148,184,255,.16)" stroke-width="9"/>
      <circle cx="48" cy="48" r="${r}" fill="none" stroke="${color}" stroke-width="9" stroke-linecap="round"
        stroke-dasharray="${((c * p) / 100).toFixed(1)} ${c.toFixed(1)}"/>
    </svg>
    <div class="mo-ring-num">${pct === null ? "—" : pct + "%"}<small>周已用</small></div>
  </div>`;
}

let overlay: HTMLElement | null = null;
let refreshTimer: number | null = null;
let modalGuard = 0;
let lastSig = "";

function render(): void {
  if (!overlay) return;
  const accs = collect();
  const sig = accs.map((a) => `${a.key}|${a.pct}|${a.quotaText}|${a.resetText}|${a.preview}`).join(";");
  if (sig === lastSig) return;
  lastSig = sig;
  const known = accs.filter((a) => a.pct !== null);
  const avg = known.length ? Math.round(known.reduce((s, a) => s + (a.pct ?? 0), 0) / known.length) : null;
  const hot = accs.filter((a) => a.warn).length;
  const sub = accs.length
    ? `${accs.length} 个账号${avg !== null ? ` · 周额度平均已用 ${avg}%` : ""}${hot ? ` · ${hot} 个额度告急` : " · 额度都还行"}`
    : "还没读到账号，等列表加载完再打开";
  const cards = accs.map((a, i) => `
    <div class="mo-card" data-mo-idx="${i}">
      <div class="mo-card-top">
        <div class="mo-avatar">${a.avatarImg ? `<img src="${esc(a.avatarImg)}" alt="">` : esc(a.avatarText)}</div>
        <div><div class="mo-name">${esc(a.name)}</div>
        <div class="mo-meta">${esc(a.brand || "Muse")}</div></div>
        <span class="mo-dot${a.warn ? " warn" : ""}"></span>
      </div>
      <div class="mo-card-mid">
        ${ring(a.pct, a.warn)}
        <div class="mo-lines">
          <div class="${a.warn ? "hot" : "ok"}">${a.pct !== null ? `周额度已用 ${a.pct}%` : esc(a.quotaText || "额度未知")}</div>
          ${a.extraText ? `<div>${esc(a.extraText)}</div>` : ""}
          ${a.resetText ? `<div>重置 ${esc(a.resetText)}</div>` : ""}
          ${a.preview ? `<div>${esc(a.preview.slice(0, 42))}</div>` : ""}
        </div>
      </div>
      <span class="mo-enter">进入对话</span> <span class="mo-enter mo-set-avatar" data-mo-avatar="${i}">换头像</span>
    </div>`).join("");
  overlay.innerHTML = `
    <div class="mo-dash-head">
      <div><h1>魔法公会 · 指挥舱</h1><div class="mo-dash-sub">${esc(sub)}</div></div>
      <button class="mo-dash-close" type="button">进入工作台</button>
    </div>
    ${accs.length ? `<div class="mo-dash-grid">${cards}</div>` : `<div class="mo-dash-empty">账号列表还没加载出来，稍等几秒点左下角「指挥舱」再打开。</div>`}`;
  overlay.querySelector(".mo-dash-close")?.addEventListener("click", close);
  overlay.querySelectorAll<HTMLElement>("[data-mo-avatar]").forEach((btnEl) => {
    btnEl.addEventListener("click", (e) => {
      e.stopPropagation();
      const idx = Number(btnEl.dataset.moAvatar ?? -1);
      const target = collect()[idx];
      if (!target) return;
      const input = document.createElement("input");
      input.type = "file";
      input.accept = "image/*";
      input.onchange = () => {
        const file = input.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
          try { localStorage.setItem(`mo_avatar_${target.key}`, String(reader.result)); } catch { /* 图片太大存不下 */ }
          lastSig = "";
          render();
        };
        reader.readAsDataURL(file);
      };
      input.click();
    });
  });
  overlay.querySelectorAll<HTMLElement>(".mo-card").forEach((card) => {
    card.addEventListener("click", () => {
      const idx = Number(card.dataset.moIdx ?? -1);
      const target = collect()[idx];
      close();
      target?.row.click();
    });
  });
}

function open(): void {
  if (!overlay) return;
  // 原生会话 webview 压在网页层之上，必须藏起来。上游前端会把
  // set_modal_active 覆盖回 false，所以开着期间持续压住。
  void invoke<void>("set_modal_active", { active: true }).catch(() => {});
  if (modalGuard) window.clearInterval(modalGuard);
  modalGuard = window.setInterval(() => {
    if (overlay && !overlay.hidden) {
      void invoke<void>("set_modal_active", { active: true }).catch(() => {});
    }
  }, 250);
  lastSig = "";
  render();
  overlay.hidden = false;
  if (refreshTimer !== null) window.clearInterval(refreshTimer);
  refreshTimer = window.setInterval(render, 4000);
}

function close(): void {
  if (!overlay) return;
  overlay.hidden = true;
  if (modalGuard) { window.clearInterval(modalGuard); modalGuard = 0; }
  void invoke<void>("set_modal_active", { active: false }).catch(() => {});
  if (refreshTimer !== null) {
    window.clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

export function initMoDashboard(): void {
  if (document.getElementById("mo-dashboard")) return;
  overlay = document.createElement("div");
  overlay.id = "mo-dashboard";
  overlay.hidden = true;
  document.body.appendChild(overlay);

  const btn = document.createElement("button");
  btn.id = "mo-dash-btn";
  btn.type = "button";
  btn.innerHTML = "◈<br>指挥舱";
  btn.addEventListener("click", () => (overlay && !overlay.hidden ? close() : open()));
  document.body.appendChild(btn);

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && overlay && !overlay.hidden) close();
  });

  window.setInterval(() => { collect(); }, 5000);

  // 启动自动打开一次（等账号列表渲染出来）；localStorage 设 mo_dash_home=off 可关
  if (localStorage.getItem("mo_dash_home") !== "off") {
    let tries = 0;
    const wait = window.setInterval(() => {
      tries += 1;
      if (collect().length > 0) {
        window.clearInterval(wait);
        open();
      } else if (tries > 30) {
        window.clearInterval(wait);
      }
    }, 600);
  }
}
