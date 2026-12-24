import type { VercelRequest, VercelResponse } from "@vercel/node";
import { applyCors } from "../../_lib/cors";
import { checkAdminAuth, requireAdmin } from "../../_lib/auth";
import { getSupabase } from "../../../src/db/supabase-client";
import { StateRepository } from "../../../src/state/repository";
import { WhatsAppClient } from "../../../src/whatsapp/client";
import { config } from "../../../src/config";
import { logger } from "../../../src/logger";
import { lembrarJanelaDono } from "../../../src/handoff/owner-consult";

// Duas leituras do painel numa função só: /api/admin/analytics/topics e
// /api/admin/analytics/templates.
//
// POR QUE JUNTAS: o plano Hobby da Vercel aceita no máximo 12 Serverless
// Functions e o projeto já está no teto — uma rota nova derruba o deploy
// inteiro (o build passa e a publicação falha). Mesma solução já usada em
// api/jobs/[job].ts.

// ── topics ───────────────────────────────────────────────────────────────────
// Reclassificação por regex é set-based e barata, mas não precisa rodar a cada
// request. Limita a 1x/min por function warm. (O upgrade futuro pra LLM roda
// num Vercel Cron separado e grava source='llm', que o regex não sobrescreve.)
const RECLASSIFY_EVERY_MS = 60_000;
let lastClassifyAt = 0;

async function maybeReclassify(sb: ReturnType<typeof getSupabase>) {
  if (Date.now() - lastClassifyAt < RECLASSIFY_EVERY_MS) return;
  const { error } = await sb.rpc("classify_conversations_regex");
  if (error) {
    logger.warn(
      { error },
      "classify_conversations_regex indisponível (rode supabase-conversation-topics.sql)"
    );
    return;
  }
  lastClassifyAt = Date.now();
}

async function handleTopics(req: VercelRequest, res: VercelResponse) {
  if (!checkAdminAuth(req, res)) return;
  const sb = getSupabase();
  await maybeReclassify(sb);

  const topic = (req.query.topic as string) || "";

  // Drill-down: conversas de um assunto específico.
  if (topic) {
    const { data, error } = await sb.rpc("conversations_by_topic", { p_topic: topic });
    if (error) {
      res.status(200).json({ topic, conversations: [], unavailable: true });
      return;
    }
    res.status(200).json({ topic, conversations: data || [] });
    return;
  }

  // Distribuição de assuntos (nº de conversas por tópico).
  const { data, error } = await sb.rpc("topics_distribution");
  if (error) {
    // Migração não rodada — não quebra o dashboard, sinaliza indisponível.
    res.status(200).json({ distribution: [], total: 0, unavailable: true });
    return;
  }
  const distribution = (data || []) as { topic: string; conversations: number }[];
  const total = distribution.reduce((s, d) => s + Number(d.conversations || 0), 0);
  res.status(200).json({ distribution, total });
}

// ── templates ────────────────────────────────────────────────────────────────
// Modelos de mensagem da conta do WhatsApp, lidos direto da Meta.
//
// SOMENTE ADMIN (requireAdmin → 403 para atendente de unidade): disparar
// template é a única mensagem PAGA do WhatsApp — uma cobrança por destinatário
// — então a tela não fica ao alcance de quem não decide gasto.
//
// Usa WHATSAPP_MANAGEMENT_TOKEN, separado do token de envio do bot: se este
// vencer ou for revogado, o atendimento continua funcionando.
const GRAPH = "https://graph.facebook.com/v22.0";
const TEMPLATES_TTL_MS = 60_000;
let templatesCache: { at: number; payload: unknown } | null = null;

// ── imagem do cabeçalho ──────────────────────────────────────────────────────
// Modelo com imagem precisa da foto DUAS vezes e em lugares diferentes:
//
//   1. na criação, como exemplo pra Meta analisar — vai como "handle", um
//      código que só a Resumable Upload API devolve (URL não serve);
//   2. em cada envio, como URL pública que o servidor da Meta baixa na hora.
//
// Por isso o arquivo sobe pros dois: Meta (exemplo) e bucket do Supabase
// (fonte do disparo). O nome do modelo é a chave — templates/<nome>.<ext> —
// o que evita uma tabela só pra guardar esse de-para.
const BUCKET_MIDIA = "whatsapp-media";
const PASTA_TEMPLATES = "templates";
const IMG_EXT: Record<string, string> = { "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png" };
// A Vercel corta o corpo do request em 4.5MB e base64 infla ~33%: o limite
// real de arquivo fica perto de 3MB. A tela trava em 2MB antes de chegar aqui.
const IMG_MAX_BYTES = 3_000_000;

let midiaCache: { at: number; mapa: Record<string, string> } | null = null;
let appIdCache: string | null = null;

function limparCacheTemplates() {
  templatesCache = null;
  midiaCache = null;
}

// O App ID só é exigido pela Resumable Upload API. Em vez de pedir mais uma
// variável de ambiente (e o deploy quebrar quando alguém esquecer), lemos do
// próprio token de gestão.
async function descobrirAppId(token: string): Promise<string | null> {
  if (appIdCache) return appIdCache;
  const t = encodeURIComponent(token);
  const r = await fetch(`${GRAPH}/debug_token?input_token=${t}&access_token=${t}`);
  const body: any = await r.json();
  const id = body?.data?.app_id;
  if (!id) {
    logger.warn({ erro: body?.error }, "Não consegui descobrir o App ID da Meta pelo token");
    return null;
  }
  appIdCache = String(id);
  return appIdCache;
}

// Upload em duas etapas da Meta: abre a sessão, manda os bytes, recebe o
// handle. Note o "OAuth <token>" — este endpoint não aceita "Bearer".
async function subirExemploParaMeta(
  buffer: Buffer,
  mime: string,
  nomeArquivo: string,
  token: string
): Promise<string | null> {
  const appId = await descobrirAppId(token);
  if (!appId) return null;
  const qs = `file_name=${encodeURIComponent(nomeArquivo)}&file_length=${buffer.length}&file_type=${encodeURIComponent(mime)}`;
  const abertura = await fetch(`${GRAPH}/${appId}/uploads?${qs}`, {
    method: "POST",
    headers: { Authorization: `OAuth ${token}` },
  });
  const sessao: any = await abertura.json();
  if (!sessao?.id) {
    logger.warn({ erro: sessao?.error }, "Falha ao abrir sessão de upload na Meta");
    return null;
  }
  const envio = await fetch(`${GRAPH}/${sessao.id}`, {
    method: "POST",
    headers: { Authorization: `OAuth ${token}`, file_offset: "0", "Content-Type": "application/octet-stream" },
    body: new Uint8Array(buffer),
  });
  const resultado: any = await envio.json();
  if (!resultado?.h) {
    logger.warn({ erro: resultado?.error }, "Falha ao enviar a imagem de exemplo pra Meta");
    return null;
  }
  return String(resultado.h);
}

async function guardarImagemDoTemplate(nome: string, buffer: Buffer, mime: string): Promise<string | null> {
  const caminho = `${PASTA_TEMPLATES}/${nome}.${IMG_EXT[mime]}`;
  const sb = getSupabase();
  const { error } = await sb.storage
    .from(BUCKET_MIDIA)
    .upload(caminho, buffer, { contentType: mime, upsert: true });
  if (error) {
    logger.error({ error, nome }, "Upload da imagem do modelo pro Storage falhou");
    return null;
  }
  midiaCache = null;
  return sb.storage.from(BUCKET_MIDIA).getPublicUrl(caminho).data.publicUrl;
}

async function imagensDosTemplates(): Promise<Record<string, string>> {
  if (midiaCache && Date.now() - midiaCache.at < TEMPLATES_TTL_MS) return midiaCache.mapa;
  const mapa: Record<string, string> = {};
  try {
    const sb = getSupabase();
    const { data } = await sb.storage.from(BUCKET_MIDIA).list(PASTA_TEMPLATES, { limit: 500 });
    for (const arquivo of data || []) {
      const nome = arquivo.name.replace(/\.[^.]+$/, "");
      mapa[nome] = sb.storage
        .from(BUCKET_MIDIA)
        .getPublicUrl(`${PASTA_TEMPLATES}/${arquivo.name}`).data.publicUrl;
    }
  } catch (e) {
    logger.warn({ e }, "Não consegui listar as imagens dos modelos no Storage");
  }
  midiaCache = { at: Date.now(), mapa };
  return mapa;
}

// URL que vai no disparo. Preferimos a nossa cópia; se o modelo foi criado
// fora deste painel (direto no Business Manager), caímos no link do exemplo
// que a própria Meta devolve — não é eterno, mas é melhor que falhar o envio.
async function resolverImagemDoTemplate(nome: string): Promise<string | null> {
  const mapa = await imagensDosTemplates();
  if (mapa[nome]) return mapa[nome];
  const token = config.whatsapp.managementToken;
  const waba = config.whatsapp.wabaId;
  if (!token || !waba) return null;
  try {
    const r = await fetch(`${GRAPH}/${waba}/message_templates?name=${encodeURIComponent(nome)}&fields=components`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const body: any = await r.json();
    const comps = body?.data?.[0]?.components || [];
    const header = comps.find((c: any) => c.type === "HEADER" && c.format === "IMAGE");
    return header?.example?.header_handle?.[0] || null;
  } catch {
    return null;
  }
}

function contarVariaveis(texto: string): number {
  const achadas = new Set((texto.match(/\{\{\s*\d+\s*\}\}/g) || []).map((v) => v.replace(/\s/g, "")));
  return achadas.size;
}

async function handleTemplates(req: VercelRequest, res: VercelResponse) {
  if (!requireAdmin(req, res)) return;

  const token = config.whatsapp.managementToken;
  const waba = config.whatsapp.wabaId;
  if (!token || !waba) {
    res.status(200).json({
      configured: false,
      templates: [],
      aviso: "Faltam as variáveis WHATSAPP_MANAGEMENT_TOKEN e WHATSAPP_WABA_ID.",
    });
    return;
  }

  const cached = templatesCache;
  // fresh=1: a tela usa enquanto acompanha uma análise, pra não ficar 60s
  // mostrando "em análise" depois de a Meta já ter aprovado.
  if (cached && !req.query.fresh && Date.now() - cached.at < TEMPLATES_TTL_MS) {
    res.setHeader("X-Cache", "HIT");
    res.status(200).json(cached.payload);
    return;
  }

  const campos = "name,status,category,language,components,quality_score,rejected_reason";
  const r = await fetch(`${GRAPH}/${waba}/message_templates?limit=100&fields=${campos}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body: any = await r.json();
  if (!r.ok) {
    // Erro da Meta (token revogado, permissão faltando) não é erro nosso:
    // devolve 200 com a mensagem pra tela explicar em vez de ficar vazia.
    logger.warn({ erro: body?.error }, "Falha ao listar templates na Meta");
    res.status(200).json({
      configured: true,
      templates: [],
      erro: body?.error?.message || "Não consegui ler os templates na Meta.",
    });
    return;
  }

  const imagens = await imagensDosTemplates();
  const templates = (body.data || []).map((t: any) => {
    const comps = t.components || [];
    const corpo = comps.find((c: any) => c.type === "BODY")?.text || "";
    const header = comps.find((c: any) => c.type === "HEADER");
    const temImagem = header?.format === "IMAGE";
    const botoes = comps
      .filter((c: any) => c.type === "BUTTONS")
      .flatMap((c: any) => (c.buttons || []).map((b: any) => b.text))
      .filter(Boolean);
    return {
      id: t.id,
      nome: t.name,
      status: t.status,
      categoria: t.category,
      idioma: t.language,
      corpo,
      temImagem,
      // Miniatura da tela: a nossa cópia, ou o exemplo que a Meta guardou
      // (modelos criados fora daqui).
      imagemUrl: temImagem
        ? imagens[t.name] || header?.example?.header_handle?.[0] || null
        : null,
      botoes,
      variaveis: contarVariaveis(corpo),
      qualidade: t.quality_score?.score || null,
      motivoRejeicao: t.rejected_reason && t.rejected_reason !== "NONE" ? t.rejected_reason : null,
    };
  });

  const payload = { configured: true, templates };
  templatesCache = { at: Date.now(), payload };
  res.setHeader("X-Cache", "MISS");
  res.status(200).json(payload);
}


// ── campanhas ────────────────────────────────────────────────────────────────
// Disparo de template em massa, SOMENTE ADMIN. O estado vive no banco
// (public/admin/supabase-campanhas.sql) porque a função da Vercel morre em 60s
// e o WhatsApp limita as conversas iniciadas por 24h: a campanha anda em
// lotes, sobrevive a fechar a aba e nunca manda duas vezes pra mesma pessoa.

// Trava abaixo do teto de conversas iniciadas por 24h do número (10.000,
// informado pelo dono em 26/11/2026; antes era 2.000). Os 200 de folga são pros
// templates que saem fora de campanha: eles consomem a mesma cota e não
// entram no enviadosNasUltimas24h, que só conta linha de campanha.
// Só suba junto com o limite do painel — estourar derruba a qualidade do número.
const LIMITE_24H = 9800;
// Envios simultâneos dentro de uma rodada do worker. A Meta aguenta bem mais
// (80/s); 5 deixa ~1.300 mensagens em uns 10 minutos sem forçar o número.
const PARALELO = 5;
// Quanto uma rodada trabalha antes de passar o bastão (maxDuration é 60s).
const ORCAMENTO_MS = 40_000;
// Linha "enviando" mais velha que isso é de uma rodada que morreu no meio.
const RESERVA_VENCIDA_MS = 3 * 60_000;
// Sem nenhum envio há mais que isso numa campanha "enviando": corrente parada.
const PARADA_MS = 90_000;

// Rótulo do público → filtro. Espelha a lista da tela (templates-audience).
const PUBLICOS: Record<string, (q: any) => any> = {
  "seletiva-realizaram": (q) => q.eq("seletiva_status", "realizou"),
  "seletiva-resultado-recebeu": (q) => q.eq("seletiva_resultado", "recebeu"),
  "seletiva-resultado-nao-recebeu": (q) => q.eq("seletiva_resultado", "nao_recebeu"),
  "seletiva-agendadas": (q) => q.eq("seletiva_status", "agendada"),
  "seletiva-pendentes": (q) => q.eq("seletiva_status", "pendente"),
  "seletiva-inscritos": (q) => q.eq("seletiva_status", "inscrito"),
  "seletiva-interessados": (q) => q.not("seletiva_status", "is", null).neq("seletiva_status", "matriculado"),
  matriculados: (q) => q.eq("seletiva_status", "matriculado"),
  // Soma acumulada (supabase-contact-interesse.sql): não perde quem mudou de
  // assunto. Matrícula = Seletiva + Matrícula, sem quem já se matriculou.
  "interessados-matricula": (q) =>
    q.or("interesse_matricula.is.true,seletiva_status.not.is.null")
      .or("seletiva_status.is.null,seletiva_status.neq.matriculado"),
  "interessados-eixo": (q) =>
    q.or("interesse_eixo.is.true,tag.eq.eixo")
      .or("seletiva_status.is.null,seletiva_status.neq.matriculado"),
  "tag-matricula": (q) => q.eq("tag", "matricula"),
  "tag-rematricula": (q) => q.eq("tag", "rematricula"),
  "tag-eixo": (q) => q.eq("tag", "eixo"),
  "tag-esporte": (q) => q.eq("tag", "esporte"),
  todos: (q) => q,
};

async function waIdsDoPublico(sb: any, publico: string): Promise<string[]> {
  const filtro = PUBLICOS[publico];
  if (!filtro) return [];
  const PAGE = 1000; // teto do PostgREST: sem paginar, a campanha pararia em 1000
  const ids: string[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await filtro(
      sb.from("contacts").select("wa_id").neq("optout_marketing", true)
    ).range(from, from + PAGE - 1);
    if (error) throw error;
    const lote = (data || []) as { wa_id: string }[];
    ids.push(...lote.map((r) => r.wa_id).filter(Boolean));
    if (lote.length < PAGE) return ids;
  }
}

// Quem já RECEBEU (status enviado) alguma das campanhas dadas. É o que deixa
// mandar um modelo novo só pra quem ficou de fora de um disparo interrompido.
async function jaReceberam(sb: any, campanhaIds: number[]): Promise<Set<string>> {
  const set = new Set<string>();
  if (!campanhaIds.length) return set;
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await sb
      .from("campanha_envios")
      .select("wa_id")
      .in("campanha_id", campanhaIds)
      .eq("status", "enviado")
      .order("id")
      .range(from, from + PAGE - 1);
    if (error) throw error;
    const lote = (data || []) as { wa_id: string }[];
    for (const r of lote) set.add(r.wa_id);
    if (lote.length < PAGE) return set;
  }
}

function lerIdsCampanhas(v: unknown): number[] {
  if (!Array.isArray(v)) return [];
  return v.map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 50);
}

async function montarPublico(
  sb: any, publico: string, excluirCampanhas: number[]
): Promise<{ ids: string[]; excluidos: number }> {
  const unicos = [...new Set(await waIdsDoPublico(sb, publico))];
  const ja = await jaReceberam(sb, excluirCampanhas);
  const ids = unicos.filter((id) => !ja.has(id));
  return { ids, excluidos: unicos.length - ids.length };
}

async function enviadosNasUltimas24h(sb: any): Promise<number> {
  const desde = Date.now() - 24 * 60 * 60 * 1000;
  const { count } = await sb
    .from("campanha_envios")
    .select("*", { count: "exact", head: true })
    .eq("status", "enviado")
    .gte("enviado_em", desde);
  return count || 0;
}

function novoClienteWhatsApp(): WhatsAppClient {
  return new WhatsAppClient(
    config.whatsapp.accessToken,
    config.whatsapp.phoneNumberId,
    config.whatsapp.businessAccountId
  );
}

// Cria um modelo e manda pra análise da Meta. Só admin: modelo aprovado é o
// que habilita disparo pago. A Meta responde com o status inicial (quase sempre
// PENDING) e a tela passa a acompanhar sozinha.
async function handleCriarTemplate(req: VercelRequest, res: VercelResponse) {
  if (!requireAdmin(req, res)) return;
  const token = config.whatsapp.managementToken;
  const waba = config.whatsapp.wabaId;
  if (!token || !waba) {
    res.status(200).json({ erro: "Faltam WHATSAPP_MANAGEMENT_TOKEN e WHATSAPP_WABA_ID." });
    return;
  }
  const b: any = req.body || {};
  const nome = String(b.nome || "").trim().toLowerCase();
  const corpo = String(b.corpo || "").trim();
  const categoria = String(b.categoria || "MARKETING").toUpperCase();
  const idioma = String(b.idioma || "pt_BR");
  // A Meta só aceita minúsculas, números e _ no nome; erra aqui e a resposta
  // vem como erro genérico de parâmetro.
  if (!/^[a-z0-9_]{3,60}$/.test(nome)) {
    res.status(200).json({ erro: "Nome inválido: use só letras minúsculas, números e _ (3 a 60)." });
    return;
  }
  if (corpo.length < 10) {
    res.status(200).json({ erro: "Escreva o texto da mensagem." });
    return;
  }

  const components: any[] = [];

  // Cabeçalho de imagem (opcional). Sobe pra Meta como exemplo da análise e
  // pro Storage como a imagem que cada disparo vai usar. Se qualquer um dos
  // dois falhar, paramos antes de criar o modelo: modelo aprovado sem imagem
  // no bucket é uma armadilha — só quebra na hora do disparo pago.
  const imagemBase64 = String(b.imagemBase64 || "");
  if (imagemBase64) {
    const mime = String(b.imagemTipo || "").toLowerCase().trim();
    if (!IMG_EXT[mime]) {
      res.status(200).json({ erro: "A imagem precisa ser JPG ou PNG." });
      return;
    }
    const bruto = imagemBase64.includes(",") ? imagemBase64.split(",").pop() || "" : imagemBase64;
    const buffer = Buffer.from(bruto, "base64");
    if (!buffer.length) {
      res.status(200).json({ erro: "Não consegui ler a imagem. Tente escolher o arquivo de novo." });
      return;
    }
    if (buffer.length > IMG_MAX_BYTES) {
      res.status(200).json({ erro: "Imagem grande demais. Use um arquivo de até 2MB." });
      return;
    }
    const handle = await subirExemploParaMeta(buffer, mime, `${nome}.${IMG_EXT[mime]}`, token);
    if (!handle) {
      res.status(200).json({ erro: "A Meta não aceitou a imagem de exemplo. Tente outro arquivo." });
      return;
    }
    const guardada = await guardarImagemDoTemplate(nome, buffer, mime);
    if (!guardada) {
      res.status(200).json({ erro: "Não consegui guardar a imagem. Confira o bucket whatsapp-media no Supabase." });
      return;
    }
    components.push({ type: "HEADER", format: "IMAGE", example: { header_handle: [handle] } });
  }

  components.push({ type: "BODY", text: corpo });
  const botaoTexto = String(b.botaoTexto || "").trim();
  const botaoUrl = String(b.botaoUrl || "").trim();
  if (botaoTexto && botaoUrl) {
    components.push({ type: "BUTTONS", buttons: [{ type: "URL", text: botaoTexto, url: botaoUrl }] });
  }

  const r = await fetch(`${GRAPH}/${waba}/message_templates`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: nome, language: idioma, category: categoria, components }),
  });
  const body: any = await r.json();
  if (!r.ok) {
    logger.warn({ erro: body?.error }, "Falha ao criar template na Meta");
    res.status(200).json({ erro: body?.error?.error_user_msg || body?.error?.message || "A Meta recusou o modelo." });
    return;
  }
  limparCacheTemplates(); // a lista precisa mostrar o novo agora, não em 60s
  res.status(200).json({ ok: true, id: body.id, status: body.status || "PENDING" });
}

async function handleCampanha(req: VercelRequest, res: VercelResponse) {
  const user = requireAdmin(req, res);
  if (!user) return;

  const sb = getSupabase();
  const corpoReq: any = req.body || {};
  const acao = String(corpoReq.acao || "");

  // TESTE: um número só, pra conferir o texto antes de gastar com a lista.
  if (acao === "teste") {
    const { template, idioma, numero } = corpoReq;
    if (!template || !idioma || !numero) {
      res.status(400).json({ error: "Informe template, idioma e numero." });
      return;
    }
    try {
      const imagem = await resolverImagemDoTemplate(String(template));
      const r = await novoClienteWhatsApp().sendTemplate(
        String(numero), String(template), String(idioma), [], imagem
      );
      res.status(200).json({ ok: true, messageId: r.messageId });
    } catch (e: any) {
      res.status(200).json({ ok: false, erro: e?.message || "Falha no envio." });
    }
    return;
  }

  // PRÉVIA: quantos vão receber de fato, já tirando quem recebeu as campanhas
  // marcadas. É o número que a tela mostra e pede confirmação.
  if (acao === "previa") {
    const publico = String(corpoReq.publico || "");
    if (!PUBLICOS[publico]) {
      res.status(400).json({ error: "Público inválido." });
      return;
    }
    const { ids, excluidos } = await montarPublico(sb, publico, lerIdsCampanhas(corpoReq.excluirCampanhas));
    res.status(200).json({ total: ids.length, excluidos });
    return;
  }

  if (acao === "criar") {
    const { template, idioma, publico, corpo } = corpoReq;
    if (!template || !idioma || !PUBLICOS[String(publico)]) {
      res.status(400).json({ error: "Informe template, idioma e um público válido." });
      return;
    }
    const excluir = lerIdsCampanhas(corpoReq.excluirCampanhas);
    const { ids, excluidos } = await montarPublico(sb, String(publico), excluir);
    if (!ids.length) {
      res.status(200).json({
        error: excluidos
          ? "Todo esse público já recebeu as campanhas marcadas. Ninguém para enviar."
          : "Esse público não tem ninguém (ou todos pediram descadastro).",
      });
      return;
    }
    // Nasce "montando": o worker só pega "enviando", então nenhuma rodada
    // começa com a fila pela metade (e conclui achando que acabou).
    const { data: camp, error: errCamp } = await sb
      .from("campanhas")
      .insert({
        criada_em: Date.now(),
        criada_por: user.name || user.uid,
        template: String(template),
        idioma: String(idioma),
        publico: excluir.length ? `${publico} (sem quem recebeu #${excluir.join(", #")})` : String(publico),
        corpo: corpo ? String(corpo) : null,
        // Resolvida uma vez na criação: a campanha anda em lotes por horas e
        // não pode depender do bucket responder a cada mensagem.
        imagem_url: await resolverImagemDoTemplate(String(template)),
        total: ids.length,
        status: "montando",
      })
      .select("id")
      .single();
    if (errCamp) {
      logger.error({ errCamp }, "Falha ao criar campanha");
      res.status(200).json({ error: "Rode public/admin/supabase-campanhas.sql no Supabase antes." });
      return;
    }
    const campanhaId = (camp as any).id;
    for (let i = 0; i < ids.length; i += 500) {
      const linhas = ids.slice(i, i + 500).map((wa_id) => ({ campanha_id: campanhaId, wa_id }));
      const { error } = await sb.from("campanha_envios").insert(linhas);
      if (error) {
        // Fila incompleta não sai: melhor não mandar nada do que mandar pra
        // metade e a tela dizer que mandou pra todos.
        logger.error({ error, campanhaId }, "Falha ao gravar a fila da campanha");
        await sb.from("campanhas").update({ status: "cancelada" }).eq("id", campanhaId);
        res.status(200).json({ error: "Não consegui montar a fila no banco. Nada foi enviado; tente de novo." });
        return;
      }
    }
    await sb.from("campanhas").update({ status: "enviando" }).eq("id", campanhaId);
    const religou = await passarBastao(req);
    res.status(200).json({ campanhaId, total: ids.length, excluidos, religou });
    return;
  }

  // Controle de uma campanha já criada. "retomar" também serve pras antigas,
  // que ficaram "ativa" quando o envio ainda dependia da aba aberta.
  if (acao === "pausar" || acao === "retomar" || acao === "cancelar") {
    const campanhaId = Number(corpoReq.campanhaId);
    if (!campanhaId) {
      res.status(400).json({ error: "Informe campanhaId." });
      return;
    }
    const de: Record<string, string[]> = {
      pausar: ["enviando"],
      retomar: ["pausada", "ativa"],
      cancelar: ["enviando", "pausada", "ativa", "montando"],
    };
    const para: Record<string, string> = { pausar: "pausada", retomar: "enviando", cancelar: "cancelada" };
    const { data, error } = await sb
      .from("campanhas")
      .update({ status: para[acao] })
      .eq("id", campanhaId)
      .in("status", de[acao])
      .select("id");
    if (error || !data?.length) {
      res.status(200).json({ error: "Essa campanha não está num estado que permita isso." });
      return;
    }
    if (acao === "retomar") await passarBastao(req);
    res.status(200).json({ ok: true, status: para[acao] });
    return;
  }

  res.status(400).json({ error: "Ação desconhecida." });
}

// ── worker de campanha ───────────────────────────────────────────────────────
// Quem envia é o SERVIDOR, não a tela: dá pra disparar, fechar tudo e
// acompanhar pelo celular. Cada rodada trabalha ~40s (a função morre em 60s) e,
// se sobrou fila, chama a próxima rodada por HTTP antes de terminar — uma
// corrente de rodadas que anda sozinha até a fila acabar.
//
// Se a corrente quebrar (deploy no meio, erro de rede), qualquer pessoa que
// abrir o andamento no painel religa (religarSeParado), e o GitHub Actions
// também chama /campanha-worker quando roda.
//
// Duplicidade: cada linha é RESERVADA com UPDATE ... WHERE status='pendente'
// antes do envio. Duas rodadas ao mesmo tempo nunca pegam a mesma pessoa.

async function liberarReservasVencidas(sb: any, campanhaId: number) {
  // Reservada há mais de 3 min = a rodada morreu no meio. Não dá pra saber se
  // a Meta chegou a entregar, então NÃO reenvia: marca como falha explicada.
  await sb
    .from("campanha_envios")
    .update({ status: "falhou", erro: "Envio interrompido no meio; não reenviado para não duplicar." })
    .eq("campanha_id", campanhaId)
    .eq("status", "enviando")
    .lt("enviado_em", Date.now() - RESERVA_VENCIDA_MS);
}

async function reservar(sb: any, ids: number[]): Promise<{ id: number; wa_id: string }[]> {
  const { data, error } = await sb
    .from("campanha_envios")
    .update({ status: "enviando", enviado_em: Date.now() })
    .in("id", ids)
    .eq("status", "pendente")
    .select("id, wa_id");
  if (error) throw error;
  return (data || []) as { id: number; wa_id: string }[];
}

async function enviarUm(
  sb: any, wa: WhatsAppClient, repo: StateRepository, camp: any, alvo: { id: number; wa_id: string }
): Promise<boolean> {
  try {
    const r = await wa.sendTemplate(alvo.wa_id, camp.template, camp.idioma, [], camp.imagem_url);
    await sb
      .from("campanha_envios")
      .update({ status: "enviado", message_id: r.messageId, enviado_em: Date.now(), erro: null })
      .eq("id", alvo.id);
    // Grava no histórico pra a mensagem aparecer na conversa do CRM.
    if (camp.corpo) await repo.appendMessage(alvo.wa_id, "assistant", camp.corpo).catch(() => {});
    return true;
  } catch (e: any) {
    await sb
      .from("campanha_envios")
      .update({ status: "falhou", erro: String(e?.message || "erro").slice(0, 300) })
      .eq("id", alvo.id);
    return false;
  }
}

// Uma rodada: envia até o prazo. `continuar` diz se vale chamar a próxima.
async function rodadaDeEnvio(sb: any, prazo: number) {
  let enviados = 0;
  let falhas = 0;
  const wa = novoClienteWhatsApp();
  const repo = new StateRepository();
  while (Date.now() < prazo) {
    const { data: camps } = await sb
      .from("campanhas")
      .select("id, template, idioma, corpo, imagem_url")
      .eq("status", "enviando")
      .order("id")
      .limit(1);
    const camp = (camps || [])[0];
    if (!camp) return { enviados, falhas, continuar: false };

    await liberarReservasVencidas(sb, camp.id);
    const folga = LIMITE_24H - (await enviadosNasUltimas24h(sb));
    if (folga <= 0) return { enviados, falhas, continuar: false, motivo: "limite-24h" };

    const { data: alvos, error } = await sb
      .from("campanha_envios")
      .select("id")
      .eq("campanha_id", camp.id)
      .eq("status", "pendente")
      .order("id")
      .limit(Math.min(PARALELO * 4, folga));
    if (error) throw error;

    if (!alvos?.length) {
      // Fila vazia. Só conclui se nenhuma outra rodada ainda está enviando
      // alguém dela; se estiver, aquela rodada (ou a próxima religada) conclui.
      const { count } = await sb
        .from("campanha_envios")
        .select("*", { count: "exact", head: true })
        .eq("campanha_id", camp.id)
        .eq("status", "enviando");
      if (count) return { enviados, falhas, continuar: false };
      await sb.from("campanhas").update({ status: "concluida" }).eq("id", camp.id).eq("status", "enviando");
      continue; // pode haver outra campanha na fila
    }

    const reservados = await reservar(sb, alvos.map((a: any) => a.id));
    for (let i = 0; i < reservados.length; i += PARALELO) {
      const r = await Promise.all(
        reservados.slice(i, i + PARALELO).map((alvo) => enviarUm(sb, wa, repo, camp, alvo))
      );
      for (const ok of r) ok ? enviados++ : falhas++;
    }
  }
  return { enviados, falhas, continuar: true };
}

// Chama a próxima rodada e solta depois de 2,5s: a Vercel não cancela uma
// função quando quem chamou desiste de esperar, então a rodada nova segue
// sozinha. Usa o CRON_SECRET; sem ele, repassa o login de quem pediu.
async function passarBastao(req: VercelRequest): Promise<boolean> {
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "");
  if (!host) return false;
  const proto = String(req.headers["x-forwarded-proto"] || "https").split(",")[0];
  const segredo = process.env.CRON_SECRET;
  const auth = segredo ? `Bearer ${segredo}` : String(req.headers.authorization || "");
  if (!auth) return false;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 2500);
  try {
    await fetch(`${proto}://${host}/api/admin/analytics/campanha-worker`, {
      method: "POST",
      headers: { Authorization: auth },
      signal: ctl.signal,
    });
  } catch {
    // Abort esperado: a rodada nova já recebeu o pedido e segue sozinha.
  } finally {
    clearTimeout(timer);
  }
  return true;
}

function autorizadoNoWorker(req: VercelRequest, res: VercelResponse): boolean {
  const segredo = process.env.CRON_SECRET;
  if (segredo && req.headers.authorization === `Bearer ${segredo}`) return true;
  return requireAdmin(req, res) !== null;
}

async function handleCampanhaWorker(req: VercelRequest, res: VercelResponse) {
  if (!autorizadoNoWorker(req, res)) return;
  const sb = getSupabase();
  // O GitHub Actions chama esta rota: aproveita pra lembrar o dono antes da
  // janela de 24h dele fechar (owner-consult.ts).
  await lembrarJanelaDono(novoClienteWhatsApp(), { forcar: true });
  const r = await rodadaDeEnvio(sb, Date.now() + ORCAMENTO_MS);
  if (r.continuar) await passarBastao(req);
  logger.info({ ...r }, "Rodada de campanha");
  res.status(200).json(r);
}

// Corrente parada (nenhum envio há PARADA_MS numa campanha "enviando")?
// Religa. Roda quando alguém olha o andamento — é o que faz abrir o painel no
// celular bastar para destravar um envio.
async function religarSeParado(req: VercelRequest, sb: any, camps: any[]) {
  const agora = Date.now();
  for (const c of camps) {
    if (c.status !== "enviando") continue;
    const { data } = await sb
      .from("campanha_envios")
      .select("enviado_em")
      .eq("campanha_id", c.id)
      .not("enviado_em", "is", null)
      .order("enviado_em", { ascending: false })
      .limit(1);
    const ultimo = Math.max(Number((data || [])[0]?.enviado_em || 0), Number(c.criada_em || 0));
    if (agora - ultimo > PARADA_MS) {
      await passarBastao(req);
      return true;
    }
  }
  return false;
}

async function contarEnvios(sb: any, campanhaId: number) {
  const conta = async (status?: string) => {
    let q = sb.from("campanha_envios").select("*", { count: "exact", head: true }).eq("campanha_id", campanhaId);
    if (status) q = q.eq("status", status);
    return (await q).count || 0;
  };
  const [total, enviados, falhas, pendentes, enviando] = await Promise.all([
    conta(), conta("enviado"), conta("falhou"), conta("pendente"), conta("enviando"),
  ]);
  return { total, enviados, falhas, pendentes: pendentes + enviando };
}

async function handleCampanhaStatus(req: VercelRequest, res: VercelResponse) {
  if (!requireAdmin(req, res)) return;
  const sb = getSupabase();

  // ?lista=1 → as campanhas recentes com o andamento de cada uma (a tela de
  // acompanhamento, inclusive no celular).
  if (req.query.lista) {
    const { data } = await sb
      .from("campanhas")
      .select("id, criada_em, criada_por, template, publico, total, status")
      .order("id", { ascending: false })
      .limit(8);
    const camps = (data || []) as any[];
    const religou = await religarSeParado(req, sb, camps);
    await lembrarJanelaDono(novoClienteWhatsApp());
    const comContagem = await Promise.all(
      camps.map(async (c) => ({ ...c, ...(await contarEnvios(sb, c.id)), total: c.total }))
    );
    res.status(200).json({
      campanhas: comContagem,
      jaHoje: await enviadosNasUltimas24h(sb),
      limite24h: LIMITE_24H,
      religou,
    });
    return;
  }

  const campanhaId = Number(req.query.campanhaId || 0);
  res.status(200).json({ ...(await contarEnvios(sb, campanhaId)), jaHoje: await enviadosNasUltimas24h(sb) });
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (!applyCors(req, res)) return;
  // POST só existe para campanha (criar/disparar/testar); o resto é leitura.
  const tipoReq = String(req.query.tipo || "");
  const metodoOk =
    req.method === "GET" ||
    (req.method === "POST" &&
      (tipoReq === "campanha" || tipoReq === "templates" || tipoReq === "campanha-worker"));
  if (!metodoOk) {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }
  const tipo = String(req.query.tipo || "");
  try {
    if (tipo === "campanha") {
      if (req.method === "POST") return await handleCampanha(req, res);
      return await handleCampanhaStatus(req, res);
    }
    if (tipo === "campanha-worker") return await handleCampanhaWorker(req, res);
    if (tipo === "topics") return await handleTopics(req, res);
    if (tipo === "templates") {
      if (req.method === "POST") return await handleCriarTemplate(req, res);
      return await handleTemplates(req, res);
    }
    res.status(404).json({ error: "Not found" });
  } catch (error) {
    logger.error({ error, tipo }, "Erro em GET /api/admin/analytics/[tipo]");
    res.status(500).json({ error: "Internal error" });
  }
}
