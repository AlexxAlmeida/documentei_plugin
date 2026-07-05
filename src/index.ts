#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const API_BASE = process.env.DOCUMENTEI_API_BASE ?? "https://documentei-app.vercel.app";
const API_KEY = process.env.DOCUMENTEI_API_KEY;
const TIMEOUT_MS = Number(process.env.DOCUMENTEI_API_TIMEOUT_MS) || 15000;

if (!API_KEY) {
  console.error("Falta DOCUMENTEI_API_KEY (a apiKey do seu projeto no Documentei).");
  process.exit(1);
}
// Base não definida usa a prod hospedada — avisa no boot p/ quem roda self-hosted saber.
if (!process.env.DOCUMENTEI_API_BASE) {
  console.error(
    `DOCUMENTEI_API_BASE não definido — usando o padrão ${API_BASE}. Defina só se rodar uma instância própria.`,
  );
}

/** Status transitórios: vale 1 retry (honra Retry-After quando presente). */
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Uma tentativa com timeout via AbortController. */
async function once(path: string, init?: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetch(`${API_BASE}${path}`, {
      ...init,
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        "Content-Type": "application/json",
        ...init?.headers,
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

/** Mensagem de rede/timeout amigável (E7). */
function networkError(path: string, error: unknown): Error {
  const isAbort = error instanceof Error && error.name === "AbortError";
  return new Error(
    isAbort
      ? `Documentei API: tempo esgotado (${TIMEOUT_MS}ms) em ${path}. Verifique DOCUMENTEI_API_BASE e a conectividade.`
      : `Documentei API: falha de rede em ${path}: ${(error as Error).message}`,
  );
}

/**
 * Chamada à API: timeout + 1 retry em 429/5xx (respeitando `Retry-After`). 4xx
 * (≠429) sobe direto. Respostas de publish/delete podem vir sem corpo.
 */
async function api(path: string, init?: RequestInit): Promise<any> {
  // ponytail: máx 2 tentativas (1 retry); o `attempt===0` evita loop infinito.
  for (let attempt = 0; attempt < 2; attempt++) {
    let res: Response;
    try {
      res = await once(path, init);
    } catch (error) {
      throw networkError(path, error);
    }

    if (attempt === 0 && RETRY_STATUS.has(res.status)) {
      const retryAfter = Number(res.headers.get("retry-after"));
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 500);
      continue;
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Documentei API ${res.status} em ${path}: ${body || res.statusText}`);
    }
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  }
  throw new Error(`Documentei API: esgotadas as tentativas em ${path}.`);
}

const ok = (text: string) => ({ content: [{ type: "text" as const, text }] });
const okJson = (data: unknown) => ok(JSON.stringify(data, null, 2));
const qs = (params: Record<string, string | number | undefined>) => {
  const parts = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`);
  return parts.length ? `?${parts.join("&")}` : "";
};
/** publish/unpublish por id (changelog|docs). */
async function setPublished(kind: "changelog" | "docs", id: string, published: boolean) {
  await api(`/api/v1/${kind}/${id}/${published ? "publish" : "unpublish"}`, { method: "POST" });
}

const server = new McpServer(
  { name: "documentei", version: "2.0.0" },
  {
    instructions:
      "CRUD completo do conteúdo Documentei (changelog, páginas de doc, seções, " +
      "termos/privacidade). Antes de editar, use *_list/*_get para ver o estado atual. " +
      "Tudo nasce rascunho (publish=false). Os updates são parciais: mande só o que muda; " +
      "OMITIR publish PRESERVA a publicação atual (não despublica). Para publicar/despublicar " +
      "explicitamente use *_set_published. Só publique após o usuário confirmar.",
  },
);

// ── Changelog ──────────────────────────────────────────────────────────────--

server.registerTool(
  "changelog_list",
  {
    title: "Listar changelog",
    description: "Lista entradas (enxuto, sem conteúdo) com paginação por cursor.",
    inputSchema: {
      limit: z.number().int().min(1).max(100).optional(),
      cursor: z.string().optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async (a) => okJson(await api(`/api/v1/changelog${qs({ limit: a.limit, cursor: a.cursor })}`)),
);

server.registerTool(
  "changelog_get",
  {
    title: "Ler entrada de changelog",
    description: "Retorna a entrada completa (com conteúdo em Markdown).",
    inputSchema: { id: z.string() },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async (a) => okJson(await api(`/api/v1/changelog/${a.id}`)),
);

server.registerTool(
  "changelog_create",
  {
    title: "Criar changelog",
    description: "Cria entrada. Nasce rascunho; publish=true publica.",
    inputSchema: {
      version: z.string().describe("ex: 1.2.0"),
      title: z.string(),
      category: z.string().min(1).optional().describe("livre; ex: Recurso, Correção, Melhoria, Breaking"),
      content: z.string().describe("markdown"),
      publish: z.boolean().optional(),
      sendToWidget: z.boolean().optional().describe("default: segue publish"),
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  async (a) => {
    const e = await api("/api/v1/changelog", {
      method: "POST",
      body: JSON.stringify({ ...a, format: "MARKDOWN" }),
    });
    return ok(`Entrada ${a.version} criada (${a.publish ? "publicada" : "rascunho"}). id=${e.id}`);
  },
);

server.registerTool(
  "changelog_update",
  {
    title: "Editar changelog",
    description: "Atualização parcial. Omitir publish PRESERVA a publicação atual.",
    inputSchema: {
      id: z.string(),
      version: z.string().optional(),
      title: z.string().optional(),
      category: z.string().min(1).optional(),
      content: z.string().optional().describe("markdown"),
      publish: z.boolean().optional(),
      sendToWidget: z.boolean().optional(),
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  async ({ id, ...rest }) => {
    await api(`/api/v1/changelog/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ ...rest, format: "MARKDOWN" }),
    });
    return ok(`Entrada atualizada. id=${id}`);
  },
);

server.registerTool(
  "changelog_delete",
  {
    title: "Excluir changelog",
    description: "Remove a entrada permanentemente.",
    inputSchema: { id: z.string() },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  async (a) => {
    await api(`/api/v1/changelog/${a.id}`, { method: "DELETE" });
    return ok(`Entrada removida. id=${a.id}`);
  },
);

server.registerTool(
  "changelog_set_published",
  {
    title: "Publicar/despublicar changelog",
    description: "Define a publicação da entrada (true publica, false despublica).",
    inputSchema: { id: z.string(), published: z.boolean() },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  async (a) => {
    await setPublished("changelog", a.id, a.published);
    return ok(`Entrada ${a.published ? "publicada" : "despublicada"}. id=${a.id}`);
  },
);

// ── Docs ───────────────────────────────────────────────────────────────────--

server.registerTool(
  "doc_list",
  {
    title: "Listar páginas",
    description: "Lista a árvore (páginas + grupos) enxuta, com paginação por cursor.",
    inputSchema: {
      section: z.string().optional().describe("slug da seção; default 1ª DOCUMENTATION"),
      limit: z.number().int().min(1).max(100).optional(),
      cursor: z.string().optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async (a) =>
    okJson(await api(`/api/v1/docs${qs({ section: a.section, limit: a.limit, cursor: a.cursor })}`)),
);

server.registerTool(
  "doc_get",
  {
    title: "Ler página",
    description: "Retorna a página completa (com conteúdo em Markdown).",
    inputSchema: { id: z.string() },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async (a) => okJson(await api(`/api/v1/docs/${a.id}`)),
);

server.registerTool(
  "doc_create",
  {
    title: "Criar página/grupo",
    description: "Cria página (ou grupo). Nasce rascunho; publish=true publica.",
    inputSchema: {
      title: z.string(),
      content: z.string().describe("markdown (vazio para grupos)"),
      section: z.string().optional().describe("slug da seção alvo; default 1ª DOCUMENTATION"),
      slug: z.string().optional().describe("override do slug; default derivado do título"),
      kind: z.enum(["page", "group"]).optional(),
      parentId: z.string().optional().describe("id do grupo pai, p/ posicionar na árvore"),
      publish: z.boolean().optional(),
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  async (a) => {
    const r = await api("/api/v1/docs", {
      method: "POST",
      body: JSON.stringify({ ...a, format: "MARKDOWN" }),
    });
    return ok(`"${a.title}" criado (${a.publish ? "publicado" : "rascunho"}). id=${r.id}`);
  },
);

server.registerTool(
  "doc_update",
  {
    title: "Editar página",
    description: "Atualização parcial. Omitir publish PRESERVA a publicação atual.",
    inputSchema: {
      id: z.string(),
      title: z.string().optional(),
      content: z.string().optional().describe("markdown"),
      slug: z.string().optional(),
      publish: z.boolean().optional(),
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  async ({ id, ...rest }) => {
    await api(`/api/v1/docs/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ ...rest, format: "MARKDOWN" }),
    });
    return ok(`Página atualizada. id=${id}`);
  },
);

server.registerTool(
  "doc_delete",
  {
    title: "Excluir página",
    description: "Remove a página/grupo (subárvore em cascata).",
    inputSchema: { id: z.string() },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  async (a) => {
    await api(`/api/v1/docs/${a.id}`, { method: "DELETE" });
    return ok(`Página removida. id=${a.id}`);
  },
);

server.registerTool(
  "doc_move",
  {
    title: "Mover página",
    description: "Reposiciona na árvore (parentId/sortOrder), dentro da mesma seção.",
    inputSchema: {
      id: z.string(),
      parentId: z.string().nullable().optional().describe("null/omitido = raiz da seção"),
      sortOrder: z.number().int().min(0).optional(),
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  async ({ id, ...rest }) => {
    await api(`/api/v1/docs/${id}/move`, { method: "POST", body: JSON.stringify(rest) });
    return ok(`Página movida. id=${id}`);
  },
);

server.registerTool(
  "doc_set_published",
  {
    title: "Publicar/despublicar página",
    description: "Define a publicação da página (true publica, false despublica).",
    inputSchema: { id: z.string(), published: z.boolean() },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  async (a) => {
    await setPublished("docs", a.id, a.published);
    return ok(`Página ${a.published ? "publicada" : "despublicada"}. id=${a.id}`);
  },
);

// ── Seções ─────────────────────────────────────────────────────────────────--

server.registerTool(
  "section_list",
  {
    title: "Listar seções",
    description: "Lista as seções do projeto (tipo, título, slug, ordem).",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async () => okJson(await api("/api/v1/sections")),
);

server.registerTool(
  "section_create",
  {
    title: "Criar seção",
    description: "Cria uma seção (TERMS/PRIVACY são únicas por projeto).",
    inputSchema: {
      type: z.enum(["DOCUMENTATION", "TERMS", "PRIVACY", "CHANGELOG", "CUSTOM"]),
      title: z.string(),
      slug: z.string().optional(),
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  async (a) => {
    const r = await api("/api/v1/sections", { method: "POST", body: JSON.stringify(a) });
    return ok(`Seção "${a.title}" criada. id=${r.id}`);
  },
);

server.registerTool(
  "section_update",
  {
    title: "Editar seção",
    description: "Atualização parcial de título/slug/layout de navegação.",
    inputSchema: {
      id: z.string(),
      title: z.string().optional(),
      slug: z.string().optional(),
      navLayout: z.enum(["sidebar", "navbar", "single", "portal", "tabs"]).optional(),
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  async ({ id, ...rest }) => {
    await api(`/api/v1/sections/${id}`, { method: "PATCH", body: JSON.stringify(rest) });
    return ok(`Seção atualizada. id=${id}`);
  },
);

server.registerTool(
  "section_delete",
  {
    title: "Excluir seção",
    description: "Remove a seção e seu conteúdo (cascata).",
    inputSchema: { id: z.string() },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  async (a) => {
    await api(`/api/v1/sections/${a.id}`, { method: "DELETE" });
    return ok(`Seção removida. id=${a.id}`);
  },
);

server.registerTool(
  "section_reorder",
  {
    title: "Reordenar seções",
    description: "Define a nova ordem completa das seções por lista de ids.",
    inputSchema: { ids: z.array(z.string()).min(1) },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  async (a) => {
    await api("/api/v1/sections/reorder", { method: "POST", body: JSON.stringify({ ids: a.ids }) });
    return ok(`Seções reordenadas (${a.ids.length}).`);
  },
);

// ── Políticas (termos / privacidade) ─────────────────────────────────────────

server.registerTool(
  "policy_get",
  {
    title: "Ler termos/privacidade",
    description: "Retorna a política (com conteúdo em Markdown) ou erro se não existe.",
    inputSchema: { type: z.enum(["terms", "privacy"]) },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async (a) => okJson(await api(`/api/v1/${a.type}`)),
);

server.registerTool(
  "policy_upsert",
  {
    title: "Atualizar termos/privacidade",
    description: "Grava a política. Parcial: omitir publish PRESERVA a publicação atual.",
    inputSchema: {
      type: z.enum(["terms", "privacy"]),
      content: z.string().optional().describe("markdown"),
      publish: z.boolean().optional(),
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  async ({ type, ...rest }) => {
    await api(`/api/v1/${type}`, {
      method: "PUT",
      body: JSON.stringify({ ...rest, format: "MARKDOWN" }),
    });
    return ok(`${type === "terms" ? "Termos" : "Privacidade"} atualizado.`);
  },
);

server.registerTool(
  "policy_set_published",
  {
    title: "Publicar/despublicar termos/privacidade",
    description: "Define a publicação da política sem alterar o conteúdo.",
    inputSchema: { type: z.enum(["terms", "privacy"]), published: z.boolean() },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  async (a) => {
    await api(`/api/v1/${a.type}`, {
      method: "PUT",
      body: JSON.stringify({ publish: a.published, format: "MARKDOWN" }),
    });
    return ok(`${a.type === "terms" ? "Termos" : "Privacidade"} ${a.published ? "publicado" : "despublicado"}.`);
  },
);

await server.connect(new StdioServerTransport());
