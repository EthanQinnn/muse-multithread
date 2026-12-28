// 八核十六线程自用版：简化版创作工作台画布（独立扩展，不改上游核心逻辑）。
// 节点串联 + 自动选有额度的号 + 撞限换号（后端 studio_mo 实现），串行执行。
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import type {
  DesktopExtension,
  DesktopExtensionContext,
} from "../index";
import type { AccountRecord } from "../../types";

type NodeKind = "ai_write" | "ai_image" | "pick_image" | "ai_video" | "export";

interface StudioMedia {
  kind: string;
  path: string;
  name: string;
  mimeType: string;
}

interface StudioNode {
  id: string;
  kind: NodeKind;
  title: string;
  prompt: string;
  x: number;
  y: number;
  accountUuid: string; // "" = 自动匹配
  status: "idle" | "running" | "done" | "error";
  statusText: string;
  outputText: string;
  media: StudioMedia[];
  selectedPath: string;
}

interface StudioEdge {
  from: string;
  to: string;
}

const KIND_LABEL: Record<NodeKind, string> = {
  ai_write: "文本/分镜",
  ai_image: "生图",
  pick_image: "选图",
  ai_video: "图生视频",
  export: "导出",
};

let seq = 0;
function nid(): string {
  seq += 1;
  return `n${Date.now().toString(36)}${seq}`;
}

function defaultNodes(): StudioNode[] {
  const base = (
    kind: NodeKind,
    title: string,
    prompt: string,
    x: number,
    y: number
  ): StudioNode => ({
    id: nid(),
    kind,
    title,
    prompt,
    x,
    y,
    accountUuid: "",
    status: "idle",
    statusText: "",
    outputText: "",
    media: [],
    selectedPath: "",
  });
  return [
    base("ai_write", "创意设定", "写下你的创意：", 30, 160),
    base("ai_write", "分镜脚本扩写", "根据上游创意扩写为电影级画面描述，输出中文生图提示词和视频提示词。", 300, 60),
    base("ai_image", "概念关键帧生图", "根据上游分镜生成一张高质量关键帧画面。", 300, 330),
    base("pick_image", "筛选关键帧", "", 570, 160),
    base("ai_video", "图生视频合成", "镜头缓慢推近，画面自然运动，电影质感。", 830, 330),
    base("export", "成片汇总导出", "", 830, 60),
  ];
}

let nodes: StudioNode[] = defaultNodes();
let edges: StudioEdge[] = nodes.slice(1).map((n, i) => ({
  from: nodes[i].id,
  to: n.id,
}));
let selectedId = nodes[0]?.id ?? "";
let running = false;
let loaded = false;
let lastAccounts: AccountRecord[] = [];
let hostRerender: (() => void) | null = null;
let toast: ((msg: string) => void) | null = null;

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function loadProjects(): Promise<void> {
  if (loaded) return;
  loaded = true;
  try {
    const raw = await invoke<string>("studio_mo_load_projects");
    if (!raw.trim()) return;
    const data = JSON.parse(raw) as { nodes?: StudioNode[]; edges?: StudioEdge[] };
    if (Array.isArray(data.nodes)) {
      nodes = data.nodes.map((n) => ({ ...n, status: "idle", statusText: "" }));
      edges = Array.isArray(data.edges) ? data.edges : [];
      selectedId = nodes[0]?.id ?? "";
      hostRerender?.();
    }
  } catch (err) {
    loaded = false;
    toast?.(`画布项目读取失败：${String(err)}`);
  }
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
function saveProjects(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    void invoke("studio_mo_save_projects", {
      content: JSON.stringify({ nodes, edges }),
    }).catch((err) => toast?.(`画布保存失败：${String(err)}`));
  }, 600);
}

function upstreamOf(node: StudioNode): StudioNode[] {
  return edges
    .filter((e) => e.to === node.id)
    .map((e) => nodes.find((n) => n.id === e.from))
    .filter((n): n is StudioNode => Boolean(n));
}

function topoOrder(): StudioNode[] {
  const done = new Set<string>();
  const out: StudioNode[] = [];
  let guard = nodes.length * nodes.length + 1;
  while (out.length < nodes.length && guard-- > 0) {
    for (const n of nodes) {
      if (done.has(n.id)) continue;
      if (upstreamOf(n).every((u) => done.has(u.id))) {
        done.add(n.id);
        out.push(n);
      }
    }
  }
  for (const n of nodes) if (!done.has(n.id)) out.push(n);
  return out;
}

interface RunResult {
  accountUuid: string;
  accountAlias: string;
  text: string;
  media: StudioMedia[];
  attempts: number;
}

async function runNode(node: StudioNode): Promise<boolean> {
  const ups = upstreamOf(node);
  if (node.kind === "pick_image") {
    const cands = ups.flatMap((u) => u.media);
    node.media = cands;
    if (!cands.some((m) => m.path === node.selectedPath) && cands.length) {
      node.selectedPath = cands[0].path;
    }
    node.status = cands.length ? "done" : "error";
    node.statusText = cands.length ? `共 ${cands.length} 张候选，点选一张` : "上游没有图片，先跑生图节点";
    return cands.length > 0;
  }
  if (node.kind === "export") {
    const paths = ups.flatMap((u) =>
      u.selectedPath ? [u.selectedPath] : u.media.map((m) => m.path)
    );
    if (!paths.length) {
      node.status = "error";
      node.statusText = "上游没有产物可导出";
      return false;
    }
    try {
      const dir = await invoke<string>("studio_mo_export_media", { paths });
      node.status = "done";
      node.statusText = `已导出到 ${dir}`;
      node.outputText = dir;
      return true;
    } catch (err) {
      node.status = "error";
      node.statusText = String(err);
      return false;
    }
  }
  const upstreamText = ups
    .map((u) => u.outputText.trim())
    .filter(Boolean)
    .join("\n\n");
  const prompt = [upstreamText, node.prompt.trim()].filter(Boolean).join("\n\n");
  if (!prompt) {
    node.status = "error";
    node.statusText = "提示词为空";
    return false;
  }
  const attachmentPaths = ups.flatMap((u) =>
    u.selectedPath ? [u.selectedPath] : u.media.slice(0, 1).map((m) => m.path)
  );
  node.status = "running";
  node.statusText = node.accountUuid ? "指定账号生成中…" : "自动匹配有额度账号生成中…";
  hostRerender?.();
  try {
    const result = await invoke<RunResult>("studio_mo_run_node", {
      request: {
        nodeKind: node.kind,
        prompt,
        accountUuid: node.accountUuid || null,
        attachmentPaths,
        sessionTitle: `创作工作台-${node.title}`,
      },
    });
    node.outputText = result.text;
    node.media = result.media;
    node.selectedPath = result.media[0]?.path ?? "";
    node.status = "done";
    node.statusText = `由 ${result.accountAlias} 完成${result.attempts > 1 ? `（换号 ${result.attempts - 1} 次）` : ""}`;
    return true;
  } catch (err) {
    node.status = "error";
    node.statusText = String(err);
    return false;
  }
}

async function runAll(): Promise<void> {
  if (running) return;
  running = true;
  hostRerender?.();
  try {
    for (const node of topoOrder()) {
      const ok = await runNode(node);
      saveProjects();
      hostRerender?.();
      if (!ok) {
        toast?.(`节点「${node.title}」失败，已停下`);
        break;
      }
    }
  } finally {
    running = false;
    saveProjects();
    hostRerender?.();
  }
}

function accountOptions(selected: string): string {
  const now = Date.now();
  const muse = lastAccounts.filter((a) => a.providerId === "muse");
  const opts = muse.map((a) => {
    const cooled =
      typeof a.videoQuotaCooldownUntilMs === "number" &&
      a.videoQuotaCooldownUntilMs > now;
    const state =
      a.authState !== "authenticated" ? "未登录" : cooled ? "视频冷却中" : "可用";
    return `<option value="${esc(a.uuid)}" ${a.uuid === selected ? "selected" : ""}>${esc(a.alias)}（${state}）</option>`;
  });
  return `<option value="" ${selected === "" ? "selected" : ""}>自动匹配有额度账号</option>${opts.join("")}`;
}

function mediaPreview(m: StudioMedia, selected: boolean): string {
  const src = convertFileSrc(m.path);
  const inner =
    m.kind === "video" || m.mimeType.startsWith("video/")
      ? `<video src="${src}" controls preload="metadata"></video>`
      : `<img src="${src}" alt="${esc(m.name)}" />`;
  return `<div class="smo-media ${selected ? "sel" : ""}" data-smo-pick="${esc(m.path)}" title="点选">${inner}</div>`;
}

function renderCanvas(): string {
  const nodeHtml = nodes
    .map((n) => {
      const thumb = n.media[0] ? mediaPreview(n.media[0], false) : "";
      return `
      <div class="smo-node ${n.id === selectedId ? "sel" : ""} st-${n.status}"
           data-smo-node="${n.id}" style="left:${n.x}px;top:${n.y}px">
        <div class="smo-node-head" data-smo-drag="${n.id}">
          <span class="smo-kind k-${n.kind}">${KIND_LABEL[n.kind]}</span>
          <span class="smo-node-title">${esc(n.title)}</span>
        </div>
        <div class="smo-node-body">
          ${thumb || `<div class="smo-node-prompt">${esc(n.prompt || n.outputText.slice(0, 80) || "（空）")}</div>`}
          ${n.statusText ? `<div class="smo-node-status">${esc(n.statusText)}</div>` : ""}
        </div>
      </div>`;
    })
    .join("");
  const lines = edges
    .map((e) => {
      const a = nodes.find((n) => n.id === e.from);
      const b = nodes.find((n) => n.id === e.to);
      if (!a || !b) return "";
      const x1 = a.x + 220;
      const y1 = a.y + 60;
      const x2 = b.x;
      const y2 = b.y + 60;
      const mx = Math.max(40, Math.abs(x2 - x1) / 2);
      return `<path d="M ${x1} ${y1} C ${x1 + mx} ${y1}, ${x2 - mx} ${y2}, ${x2} ${y2}" fill="none" stroke="#3b82f6" stroke-width="2"/>`;
    })
    .join("");
  return `
  <div class="smo-canvas" id="smo-canvas">
    <svg class="smo-lines" width="1600" height="900">${lines}</svg>
    ${nodeHtml}
  </div>`;
}

function renderPanel(): string {
  const n = nodes.find((x) => x.id === selectedId);
  if (!n) return `<aside class="smo-panel">点一个节点</aside>`;
  const cands =
    n.kind === "pick_image" || n.media.length
      ? `<div class="smo-label">输出版本（${n.media.length}）点选采用</div>
         <div class="smo-media-grid">${n.media.map((m) => mediaPreview(m, m.path === n.selectedPath)).join("") || "暂无"}</div>`
      : "";
  return `
  <aside class="smo-panel">
    <div class="smo-label">节点名称</div>
    <input class="smo-input" data-smo-field="title" value="${esc(n.title)}" />
    <div class="smo-label">执行账号</div>
    <select class="smo-input" data-smo-field="accountUuid">${accountOptions(n.accountUuid)}</select>
    <div class="smo-hint">自动匹配会排除未登录/视频冷却账号，撞限自动换号重发（上限 3 次），串行执行。</div>
    ${
      n.kind === "pick_image" || n.kind === "export"
        ? ""
        : `<div class="smo-label">提示词</div>
           <textarea class="smo-input smo-area" data-smo-field="prompt" rows="6">${esc(n.prompt)}</textarea>`
    }
    ${n.outputText ? `<div class="smo-label">输出文本</div><div class="smo-output">${esc(n.outputText.slice(0, 2000))}</div>` : ""}
    ${cands}
    <div class="smo-actions">
      <button class="smo-btn primary" data-smo-run-node ${running ? "disabled" : ""}>运行当前节点</button>
      <button class="smo-btn" data-smo-delete ${running ? "disabled" : ""}>删除节点</button>
    </div>
    ${n.statusText ? `<div class="smo-hint">${esc(n.statusText)}</div>` : ""}
  </aside>`;
}

const STYLE = `
<style>
.smo-wrap{display:flex;flex-direction:column;height:100%;background:#f6f8fc;color:#111827}
.smo-toolbar{display:flex;gap:8px;align-items:center;padding:10px 14px;background:#fff;border-bottom:1px solid #e3e8f0;flex-wrap:wrap}
.smo-toolbar b{font-size:15px;margin-right:6px}
.smo-btn{border:1px solid #d5dce8;background:#fff;border-radius:8px;padding:6px 12px;cursor:pointer;font-size:13px;color:#111827}
.smo-btn:hover{border-color:#3b82f6}
.smo-btn.primary{background:#2563eb;color:#fff;border-color:#2563eb}
.smo-btn:disabled{opacity:.5;cursor:default}
.smo-main{display:flex;flex:1;min-height:0}
.smo-canvas{position:relative;flex:1;overflow:auto;background-image:radial-gradient(#dbe3ef 1px,transparent 1px);background-size:22px 22px}
.smo-lines{position:absolute;left:0;top:0;pointer-events:none}
.smo-node{position:absolute;width:220px;background:#fff;border:1px solid #e3e8f0;border-radius:12px;box-shadow:0 2px 10px rgba(15,23,42,.06);cursor:pointer}
.smo-node.sel{border-color:#2563eb;box-shadow:0 0 0 2px rgba(37,99,235,.25)}
.smo-node.st-running{border-color:#f59e0b}
.smo-node.st-error{border-color:#dc2626}
.smo-node.st-done{border-color:#16a34a}
.smo-node-head{display:flex;gap:6px;align-items:center;padding:8px 10px;cursor:move;border-bottom:1px solid #eef2f7}
.smo-kind{font-size:11px;color:#fff;border-radius:5px;padding:2px 6px;background:#64748b;white-space:nowrap}
.smo-kind.k-ai_image{background:#d97706}.smo-kind.k-ai_video{background:#dc2626}
.smo-kind.k-pick_image{background:#7c3aed}.smo-kind.k-export{background:#0891b2}
.smo-node-title{font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.smo-node-body{padding:8px 10px}
.smo-node-prompt{font-size:12px;color:#475569;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.smo-node-status{font-size:11px;color:#64748b;margin-top:6px;word-break:break-all}
.smo-panel{width:320px;background:#fff;border-left:1px solid #e3e8f0;padding:14px;overflow:auto}
.smo-label{font-size:12px;color:#64748b;margin:12px 0 5px}
.smo-input{width:100%;box-sizing:border-box;border:1px solid #d5dce8;border-radius:8px;padding:7px 9px;font-size:13px;background:#fff;color:#111827}
.smo-area{resize:vertical}
.smo-hint{font-size:11px;color:#94a3b8;margin-top:6px;line-height:1.5}
.smo-output{font-size:12px;background:#f6f8fc;border:1px solid #e3e8f0;border-radius:8px;padding:8px;white-space:pre-wrap;max-height:180px;overflow:auto}
.smo-media-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.smo-media{border:2px solid transparent;border-radius:10px;overflow:hidden;cursor:pointer;background:#f1f5f9}
.smo-media.sel{border-color:#2563eb}
.smo-media img,.smo-media video{width:100%;display:block;max-height:160px;object-fit:cover}
.smo-node .smo-media{cursor:default}
.smo-actions{display:flex;gap:8px;margin-top:16px}
</style>`;

export const studioMoExtension: DesktopExtension = {
  id: "studio-mo",
  init(host) {
    hostRerender = () => host.rerender();
    void loadProjects();
  },
  patchOnSnapshot(_prev, ctx) {
    lastAccounts = ctx.snapshot.accounts;
    // 画布激活时吞掉宿主全量重渲染，保住节点拖拽/输入状态；账号状态下次渲染刷新。
    return ctx.activeTab === "studio-mo";
  },
  desktopTabs: [
    {
      id: "studio-mo",
      label: () => "创作工作台",
      railLabel: () => "创作",
      searchPlaceholder: () => "搜索节点",
      plusTitle: () => "新增节点",
      hidesNativeWebview: true,
      fullWidthStage: true,
      renderList: () => "",
      renderStage(ctx: DesktopExtensionContext) {
        lastAccounts = ctx.snapshot.accounts;
        toast = ctx.showToast;
        hostRerender = () => ctx.rerender();
        void loadProjects();
        const addBtns = (Object.keys(KIND_LABEL) as NodeKind[])
          .map(
            (k) =>
              `<button class="smo-btn" data-smo-add="${k}" ${running ? "disabled" : ""}>+ ${KIND_LABEL[k]}</button>`
          )
          .join("");
        return `${STYLE}
        <div class="smo-wrap">
          <div class="smo-toolbar">
            <b>创作工作台</b>${addBtns}
            <span style="flex:1"></span>
            <button class="smo-btn primary" data-smo-run-all ${running ? "disabled" : ""}>${running ? "运行中…" : "运行整条工作流"}</button>
          </div>
          <div class="smo-main">${renderCanvas()}${renderPanel()}</div>
        </div>`;
      },
      onPlusClick(ctx) {
        toast = ctx.showToast;
      },
    },
  ],
  bindEvents(ctx) {
    if (ctx.activeTab !== "studio-mo") return;
    toast = ctx.showToast;
    hostRerender = () => ctx.rerender();
    const root = document.querySelector(".smo-wrap");
    if (!root || (root as HTMLElement).dataset.smoBound) return;
    (root as HTMLElement).dataset.smoBound = "1";

    root.addEventListener("click", (ev) => {
      const t = ev.target as HTMLElement;
      const add = t.closest<HTMLElement>("[data-smo-add]");
      if (add) {
        const kind = add.dataset.smoAdd as NodeKind;
        const node: StudioNode = {
          id: nid(),
          kind,
          title: KIND_LABEL[kind],
          prompt: "",
          x: 60 + (nodes.length % 5) * 60,
          y: 60 + (nodes.length % 4) * 70,
          accountUuid: "",
          status: "idle",
          statusText: "",
          outputText: "",
          media: [],
          selectedPath: "",
        };
        const prev = nodes.find((n) => n.id === selectedId);
        nodes.push(node);
        if (prev) edges.push({ from: prev.id, to: node.id });
        selectedId = node.id;
        saveProjects();
        ctx.rerender();
        return;
      }
      if (t.closest("[data-smo-run-all]")) {
        void runAll();
        return;
      }
      if (t.closest("[data-smo-run-node]")) {
        const node = nodes.find((n) => n.id === selectedId);
        if (node && !running) {
          running = true;
          ctx.rerender();
          void runNode(node).finally(() => {
            running = false;
            saveProjects();
            ctx.rerender();
          });
        }
        return;
      }
      if (t.closest("[data-smo-delete]")) {
        nodes = nodes.filter((n) => n.id !== selectedId);
        edges = edges.filter((e) => e.from !== selectedId && e.to !== selectedId);
        selectedId = nodes[0]?.id ?? "";
        saveProjects();
        ctx.rerender();
        return;
      }
      const pick = t.closest<HTMLElement>("[data-smo-pick]");
      const panel = t.closest(".smo-panel");
      if (pick && panel) {
        const node = nodes.find((n) => n.id === selectedId);
        if (node) {
          node.selectedPath = pick.dataset.smoPick ?? "";
          saveProjects();
          ctx.rerender();
        }
        return;
      }
      const nodeEl = t.closest<HTMLElement>("[data-smo-node]");
      if (nodeEl && nodeEl.dataset.smoNode !== selectedId) {
        selectedId = nodeEl.dataset.smoNode ?? selectedId;
        ctx.rerender();
      }
    });

    root.addEventListener("input", (ev) => {
      const t = ev.target as HTMLInputElement;
      const field = t.dataset?.smoField;
      const node = nodes.find((n) => n.id === selectedId);
      if (!field || !node) return;
      if (field === "title") node.title = t.value;
      if (field === "prompt") node.prompt = t.value;
      if (field === "accountUuid") node.accountUuid = t.value;
      saveProjects();
    });
    root.addEventListener("change", (ev) => {
      const t = ev.target as HTMLSelectElement;
      const node = nodes.find((n) => n.id === selectedId);
      if (t.dataset?.smoField === "accountUuid" && node) {
        node.accountUuid = t.value;
        saveProjects();
      }
    });

    // 节点拖拽
    root.addEventListener("pointerdown", (ev: Event) => {
      const pev = ev as PointerEvent;
      const head = (ev.target as HTMLElement).closest<HTMLElement>("[data-smo-drag]");
      if (!head) return;
      const node = nodes.find((n) => n.id === head.dataset.smoDrag);
      const el = head.closest<HTMLElement>("[data-smo-node]");
      if (!node || !el) return;
      selectedId = node.id;
      const startX = pev.clientX - node.x;
      const startY = pev.clientY - node.y;
      const move = (e: PointerEvent) => {
        node.x = Math.max(0, e.clientX - startX);
        node.y = Math.max(0, e.clientY - startY);
        el.style.left = `${node.x}px`;
        el.style.top = `${node.y}px`;
      };
      const up = () => {
        document.removeEventListener("pointermove", move);
        document.removeEventListener("pointerup", up);
        saveProjects();
        ctx.rerender();
      };
      document.addEventListener("pointermove", move);
      document.addEventListener("pointerup", up);
    });
  },
};
