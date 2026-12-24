import { getSupabase, isSupabaseEnabled } from "../db/supabase-client";
import type { WhatsAppClient } from "../whatsapp/client";
import type { StateRepository } from "../state/repository";
import type { LLMProvider } from "../llm/provider";
import { logger } from "../logger";

/**
 * CONSULTA AO DONO PELO WHATSAPP.
 *
 * Quando o bot passa uma conversa pro time (handoff) ou abre um alerta grave,
 * a dúvida do cliente vira uma PENDÊNCIA do dono. Fluxo (pedido do dono,
 * 21/12/2026):
 *
 *   1. O dono manda qualquer coisa pro número do colégio ("oi"). Isso abre o
 *      ATENDIMENTO por 1h e ele recebe a lista de pendências das últimas 24h.
 *   2. Ele responde pelo NOME (ou número/posição na lista), várias de uma vez
 *      se quiser: "Rodrigo: pode vir amanhã às 9h". O Haiku separa a quem cada
 *      trecho se dirige, redige a mensagem pro cliente só com o que o dono
 *      disse, envia, volta o bot ao automático e confirma pro dono.
 *   3. Com o atendimento aberto, dúvida nova chega na hora. Fechado (passou
 *      1h da última mensagem do dono), ela espera a próxima mensagem dele.
 *
 * Citar (arrastar) a mensagem de uma dúvida também responde direto a ela.
 * Só as mensagens que chegam DO número do dono entram aqui (o webhook desvia
 * antes do orquestrador) — o dono nunca é tratado como cliente.
 *
 * Estado em bot_state (chave/valor), sem migração:
 *   consultor_wa_id          → número do dono (só dígitos, com 55)
 *   consultor_visto_em       → última mensagem do dono (janela de 24h da Meta)
 *   consultor_sessao_ate     → até quando o atendimento do dono está aberto
 *   consulta:<id>            → JSON da consulta (pendência)
 *   consulta-msg:<wamid>     → id da consulta daquele aviso (resposta citando)
 *   consulta-cliente:<wa_id> → quando esse cliente gerou a última consulta
 *   perfil:<wa_id>           → nome do perfil de WhatsApp do cliente
 *
 * RAIZES DE BUG (21/12/2026, não reintroduzir):
 *   - Fora da janela de 24h a Meta ACEITA o envio (devolve id) e só falha
 *     depois, num status assíncrono: esperar erro do sendMessage perdia o
 *     aviso calado. Por isso nada é mandado sem o atendimento aberto.
 *   - Mensagem do dono só vai pra cliente quando dá pra saber A QUEM: "Mande
 *     as últimas solicitações de atendimento" tinha virado mensagem pro
 *     Rodrigo. Saudação/pedido de lista nunca vira resposta.
 */

const KEY_DONO = "consultor_wa_id";
const KEY_VISTO = "consultor_visto_em";
const KEY_SESSAO = "consultor_sessao_ate";
const P_CONSULTA = "consulta:";
const P_MSG = "consulta-msg:";
const P_CLIENTE = "consulta-cliente:";
const P_PERFIL = "perfil:";

// O mesmo cliente não gera duas pendências seguidas (o handoff e o alerta do
// mesmo turno não viram dois avisos).
const INTERVALO_MESMO_CLIENTE_MS = 30 * 60_000;
// Atendimento do dono: aberto por 1h a partir da última mensagem dele.
export const SESSAO_DONO_MS = 60 * 60_000;
// Pendência mais velha que isso some da lista: o cliente já passou da própria
// janela de 24h e não dá mais pra responder por texto livre.
const ABERTA_MAX_MS = 24 * 60 * 60_000;
// Uma mensagem de WhatsApp aguenta ~4.000 caracteres: a lista mostra até 10.
const LISTA_MAX = 10;
const DONO_CACHE_MS = 60_000;

export interface Consulta {
  cliente: string;
  nome?: string | null;
  pergunta: string;
  contexto: string;
  motivo: string;
  criada: number;
  respondida?: number;
}

type Msg = { role: string; content: string };
type Aberta = { key: string; c: Consulta };

export function soDigitos(s: string | null | undefined): string {
  return String(s || "").replace(/\D/g, "");
}

async function ler(key: string): Promise<string | null> {
  const { data } = await getSupabase().from("bot_state").select("value").eq("key", key).maybeSingle();
  return (data as { value?: string } | null)?.value ?? null;
}

async function gravar(key: string, value: string): Promise<void> {
  const { error } = await getSupabase()
    .from("bot_state")
    .upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: "key" });
  if (error) throw error;
}

async function apagar(key: string): Promise<void> {
  await getSupabase().from("bot_state").delete().eq("key", key);
}

let donoCache: { valor: string | null; at: number } | null = null;

/** Número do dono: bot_state.consultor_wa_id, ou CONSULTOR_WHATSAPP no ambiente. */
export async function getDonoWaId(): Promise<string | null> {
  if (donoCache && Date.now() - donoCache.at < DONO_CACHE_MS) return donoCache.valor;
  let valor = soDigitos(process.env.CONSULTOR_WHATSAPP) || null;
  try {
    if (isSupabaseEnabled()) valor = soDigitos(await ler(KEY_DONO)) || valor;
  } catch (err) {
    logger.warn({ err }, "consulta: não consegui ler o número do dono");
  }
  donoCache = { valor, at: Date.now() };
  return valor;
}

/** O WhatsApp às vezes manda o número BR sem o 9 do celular: compara os dois. */
export function mesmoNumero(a: string, b: string): boolean {
  const x = soDigitos(a);
  const y = soDigitos(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const sem9 = (n: string) => (n.length === 13 && n.startsWith("55") && n[4] === "9" ? n.slice(0, 4) + n.slice(5) : n);
  return sem9(x) === sem9(y);
}

export async function ehDono(waId: string): Promise<boolean> {
  const dono = await getDonoWaId();
  return !!dono && mesmoNumero(dono, waId);
}

// Nome do perfil de WhatsApp do cliente, pra o dono responder pelo nome. O
// webhook chama a cada mensagem; o cache evita gravar o mesmo nome toda hora.
const perfisGravados = new Map<string, string>();
export async function registrarNomePerfil(waId: string, nome: string | undefined): Promise<void> {
  const n = (nome || "").trim();
  if (!n || perfisGravados.get(waId) === n || !isSupabaseEnabled() || emTesteSemPermissao()) return;
  try {
    await gravar(P_PERFIL + waId, n);
    perfisGravados.set(waId, n);
  } catch (err) {
    logger.warn({ err, waId }, "consulta: não gravei o nome do perfil");
  }
}

function corta(s: string, n: number): string {
  const t = (s || "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

function hora(ms: number): string {
  return new Date(ms).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit", timeZone: "America/Belem" });
}

function haQuanto(ms: number): string {
  const min = Math.max(1, Math.round((Date.now() - ms) / 60_000));
  return min < 60 ? `há ${min} min` : `há ${Math.round(min / 60)}h`;
}

/** "+55 91 98888-7777" a partir de 5591988887777. */
export function numeroBonito(waId: string): string {
  const d = soDigitos(waId);
  const m = d.match(/^55(\d{2})(\d{4,5})(\d{4})$/);
  return m ? `+55 ${m[1]} ${m[2]}-${m[3]}` : `+${d}`;
}

/** As mensagens do cliente desde a última fala do bot = a dúvida atual. */
export function extrairPergunta(history: Msg[]): string {
  const ultimas: string[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role === "tool" || m.role === "system") continue;
    if (m.role !== "user") break;
    ultimas.unshift(m.content);
    if (ultimas.length >= 3) break;
  }
  if (ultimas.length) return ultimas.join("\n");
  const ultimaDoCliente = [...history].reverse().find((m) => m.role === "user");
  return ultimaDoCliente?.content ?? "";
}

export function montarContexto(history: Msg[]): string {
  return history
    .filter((m) => m.role === "user" || m.role === "assistant")
    .slice(-6)
    .map((m) => `${m.role === "user" ? "👤" : "🤖"} ${corta(m.content, 220)}`)
    .join("\n");
}

function rotulo(c: Consulta): string {
  return `${c.nome ? `*${c.nome}*` : "*Sem nome*"} · ${numeroBonito(c.cliente)}`;
}

/** Aviso de UMA dúvida nova, mandado na hora com o atendimento aberto. */
export function textoDoAviso(c: Consulta, sessaoAte?: number): string {
  const fecha =
    sessaoAte && sessaoAte > Date.now() && sessaoAte - Date.now() < 15 * 60_000
      ? `\n\n⏳ Seu atendimento fecha às ${hora(sessaoAte)}. Depois disso guardo as próximas até você mandar mensagem.`
      : "";
  return (
    `❓ *Dúvida nova* · ${rotulo(c)}\n` +
    `_${corta(c.motivo, 140)}_\n\n` +
    `*Mensagem:*\n${corta(c.pergunta, 700)}\n\n` +
    `*Conversa até aqui:*\n${c.contexto}\n\n` +
    `Para responder: *${c.nome || "nome ou número"}: sua resposta*. Para deixar com o time: *ignorar ${c.nome || "nome"}*.` +
    fecha
  );
}

/** Lista de pendências, mandada quando o dono escreve. */
export function textoDaLista(abertas: Consulta[], sessaoAte: number): string {
  const itens = abertas.slice(0, LISTA_MAX).map(
    (c, i) =>
      `*${i + 1}.* ${rotulo(c)} · ${haQuanto(c.criada)}\n` +
      `_${corta(c.motivo, 90)}_\n` +
      `💬 ${corta(c.pergunta, 280)}`
  );
  const resto = abertas.length > LISTA_MAX ? `\n\n…e mais ${abertas.length - LISTA_MAX}. Responda estas que eu mostro as outras.` : "";
  return (
    `📋 *Pendências* (${abertas.length}) · atendimento aberto até ${hora(sessaoAte)}\n\n` +
    itens.join("\n\n") +
    resto +
    `\n\nPara responder, escreva o nome e a resposta, ex.: *Rodrigo: pode vir amanhã às 9h*. ` +
    `Pode responder várias na mesma mensagem. *ignorar Rodrigo* deixa com o time.`
  );
}

// ── estado do atendimento do dono ───────────────────────────────────────────

async function sessaoAte(): Promise<number> {
  return Number((await ler(KEY_SESSAO)) || 0);
}

/** Pendências das últimas 24h, uma por cliente (a mais recente), mais antigas primeiro. */
async function listarAbertas(): Promise<Aberta[]> {
  const { data } = await getSupabase().from("bot_state").select("key, value").like("key", P_CONSULTA + "%");
  const porCliente = new Map<string, Aberta>();
  for (const row of (data || []) as { key: string; value: string }[]) {
    let c: Consulta;
    try {
      c = JSON.parse(row.value) as Consulta;
    } catch {
      continue; // chave antiga que não é consulta
    }
    if (!c?.cliente || c.respondida || Date.now() - c.criada > ABERTA_MAX_MS) continue;
    const atual = porCliente.get(c.cliente);
    if (!atual || atual.c.criada < c.criada) porCliente.set(c.cliente, { key: row.key, c });
  }
  return [...porCliente.values()].sort((a, b) => a.c.criada - b.c.criada);
}

async function marcarRespondida(cliente: string): Promise<void> {
  const { data } = await getSupabase().from("bot_state").select("key, value").like("key", P_CONSULTA + "%");
  for (const row of (data || []) as { key: string; value: string }[]) {
    try {
      const c = JSON.parse(row.value) as Consulta;
      if (c?.cliente === cliente && !c.respondida) {
        await gravar(row.key, JSON.stringify({ ...c, respondida: Date.now() }));
      }
    } catch {
      /* chave antiga */
    }
  }
}

/**
 * A dúvida do cliente vira pendência do dono; com o atendimento dele aberto,
 * chega na hora. Best-effort: nunca lança (handoff e alerta seguem iguais).
 */
export async function consultarDono(
  wa: WhatsAppClient,
  p: {
    cliente: string;
    motivo: string;
    history: Msg[];
    /**
     * Avisa o dono NA HORA mesmo com o atendimento de 1h fechado (basta a
     * janela de 24h aberta). Ex.: pergunta de valor na matrícula online.
     */
    urgente?: boolean;
  }
): Promise<void> {
  try {
    if (!isSupabaseEnabled() || emTesteSemPermissao()) return;
    const dono = await getDonoWaId();
    if (!dono || mesmoNumero(dono, p.cliente)) return;

    const ultimo = Number((await ler(P_CLIENTE + p.cliente)) || 0);
    if (Date.now() - ultimo < INTERVALO_MESMO_CLIENTE_MS) return;

    const pergunta = extrairPergunta(p.history);
    if (!pergunta.trim()) return;
    const c: Consulta = {
      cliente: p.cliente,
      nome: await ler(P_PERFIL + p.cliente),
      pergunta,
      contexto: montarContexto(p.history),
      motivo: p.motivo,
      criada: Date.now(),
    };
    const id = `${c.criada}-${p.cliente}`;
    await gravar(P_CONSULTA + id, JSON.stringify(c));
    await gravar(P_CLIENTE + p.cliente, String(c.criada));

    const ate = await sessaoAte();
    if (Date.now() >= ate) {
      const janela = await janelaDoDonoAberta();
      if (!(p.urgente && janela)) {
        logger.info({ cliente: p.cliente }, "consulta: atendimento do dono fechado — fica pendente");
        // Janela de 24h já fechou: só um MODELO aprovado chega até o dono.
        if (!janela) await chamarDonoPorModelo(wa, dono);
        return;
      }
    }
    const r = await wa.sendMessage(dono, textoDoAviso(c, ate));
    await gravar(P_MSG + r.messageId, id);
    logger.info({ cliente: p.cliente }, "consulta: dúvida enviada ao dono na hora");
  } catch (err) {
    logger.warn({ err }, "consulta: falhou (ignorado)");
  }
}

// ── janela de 24h do dono: lembrete antes de fechar e modelo depois ─────────
//
// O WhatsApp só deixa mandar texto livre pra quem escreveu nas últimas 24h.
// Fechou, o dono para de receber as dúvidas sem perceber (pedido do dono,
// 24/12/2026: "me avise quando o sistema parar antes das 24h"). Duas defesas:
//   1. LEMBRETE ~2h antes de fechar: "responda qualquer coisa pra manter".
//      Sem cron de minuto no plano grátis, ele é checado em toda mensagem de
//      cliente que chega (o dia todo), na rodada de campanha e no GitHub
//      Actions. Uma vez por janela.
//   2. Fechou e chegou dúvida nova: manda o MODELO aprovado (o único tipo de
//      mensagem que sai fora da janela). O dono responde e a lista chega.

const KEY_LEMBRETE = "consultor_lembrete_para";
const KEY_MODELO = "consultor_template";
const KEY_MODELO_EM = "consultor_template_em";
const JANELA_META_MS = 24 * 60 * 60_000;
const LEMBRETE_ANTES_MS = 2 * 60 * 60_000;
// Folga: perto do fim a Meta já pode recusar o texto livre.
const JANELA_FOLGA_MS = 10 * 60_000;
// Nome do modelo que o dono cria no painel (Utilidade, sem variáveis).
export const MODELO_AVISO_DONO = "aviso_pendencias";
const MODELO_INTERVALO_MS = 3 * 60 * 60_000;
const LEMBRETE_CHECAGEM_MS = 5 * 60_000;

async function janelaDoDonoAberta(): Promise<boolean> {
  const visto = Number((await ler(KEY_VISTO)) || 0);
  return Date.now() < visto + JANELA_META_MS - JANELA_FOLGA_MS;
}

let ultimaChecagemLembrete = 0;

/**
 * Lembra o dono antes da janela de 24h fechar. Barato de chamar a toda hora:
 * lê o banco no máximo a cada 5 min por instância. Nunca lança.
 */
export async function lembrarJanelaDono(wa: WhatsAppClient, opts: { forcar?: boolean } = {}): Promise<boolean> {
  try {
    if (!isSupabaseEnabled() || emTesteSemPermissao()) return false;
    if (!opts.forcar && Date.now() - ultimaChecagemLembrete < LEMBRETE_CHECAGEM_MS) return false;
    ultimaChecagemLembrete = Date.now();

    const dono = await getDonoWaId();
    const visto = Number((await ler(KEY_VISTO)) || 0);
    if (!dono || !visto) return false;
    const fecha = visto + JANELA_META_MS;
    const falta = fecha - Date.now();
    if (falta <= JANELA_FOLGA_MS || falta > LEMBRETE_ANTES_MS) return false;
    if ((await ler(KEY_LEMBRETE)) === String(visto)) return false;

    await gravar(KEY_LEMBRETE, String(visto));
    const pend = (await listarAbertas()).length;
    await wa.sendMessage(
      dono,
      `⏰ Às *${hora(fecha)}* o WhatsApp fecha o nosso canal (regra das 24h): depois disso eu não consigo mais te mandar as dúvidas dos clientes.\n\n` +
        `*Responda qualquer coisa aqui* para manter aberto por mais 24h.` +
        (pend ? `\n\nVocê tem ${pend} pendência${pend > 1 ? "s" : ""} agora.` : "")
    );
    logger.info({ fecha }, "consulta: lembrete da janela de 24h enviado ao dono");
    return true;
  } catch (err) {
    logger.warn({ err }, "consulta: lembrete da janela falhou");
    return false;
  }
}

/** Janela fechada: chama o dono pelo modelo aprovado (no máximo a cada 3h). */
async function chamarDonoPorModelo(wa: WhatsAppClient, dono: string): Promise<void> {
  try {
    const ultimo = Number((await ler(KEY_MODELO_EM)) || 0);
    if (Date.now() - ultimo < MODELO_INTERVALO_MS) return;
    const modelo = (await ler(KEY_MODELO)) || MODELO_AVISO_DONO;
    await gravar(KEY_MODELO_EM, String(Date.now()));
    await wa.sendTemplate(dono, modelo, "pt_BR", []);
    logger.info({ modelo }, "consulta: dono chamado por modelo (janela fechada)");
  } catch (err) {
    // Quase sempre: o modelo ainda não foi criado/aprovado no painel.
    logger.warn({ err }, "consulta: não consegui chamar o dono por modelo");
    await registrarErroDono(`Modelo "${MODELO_AVISO_DONO}" não saiu: ${mensagemDeErro(err)}`);
  }
}

// ── diagnóstico: falhas de entrega pro dono ficam registradas ───────────────

const KEY_ULTIMO_ERRO = "consultor_ultimo_erro";

function mensagemDeErro(err: unknown): string {
  const e = err as any;
  return String(e?.response?.data?.error?.message || e?.message || err).slice(0, 300);
}

async function registrarErroDono(texto: string): Promise<void> {
  try {
    await gravar(KEY_ULTIMO_ERRO, JSON.stringify({ em: Date.now(), erro: texto }));
  } catch {
    /* diagnóstico é best-effort */
  }
}

/**
 * Status assíncrono da Meta (webhook `statuses`). A Meta aceita o envio e só
 * depois avisa que falhou — sem isto a falha some calada. Nunca lança.
 */
export async function registrarStatusDeEnvio(st: any): Promise<void> {
  try {
    if (st?.status !== "failed" || !isSupabaseEnabled() || emTesteSemPermissao()) return;
    const erro = (st.errors || [])
      .map((e: any) => `${e.code} ${e.title || ""} ${e.error_data?.details || ""}`.trim())
      .join("; ");
    logger.warn({ recipient: st.recipient_id, erro }, "WhatsApp: mensagem não entregue");
    if (await ehDono(String(st.recipient_id || ""))) await registrarErroDono(`Entrega falhou: ${erro}`);
  } catch {
    /* best-effort */
  }
}

// ── mensagem do dono ────────────────────────────────────────────────────────

const SYSTEM_RESPOSTA = `Você escreve, em nome do Colégio Ideal, a mensagem de WhatsApp que vai para um responsável (pai, mãe) ou interessado.
A coordenação leu a dúvida do cliente e te passou a resposta ou a instrução dela.

Regras:
- Use SOMENTE as informações da resposta da coordenação. Não invente valores, datas, horários, nomes, descontos nem promessas.
- Responda à dúvida do cliente de forma direta, cordial e curta (até 4 frases), em português do Brasil.
- Se a resposta da coordenação já for uma mensagem pronta para o cliente, mantenha o sentido e mexa o mínimo.
- Se for uma instrução ("diz que sim", "manda ele ir na unidade"), transforme em mensagem para o cliente.
- Não diga que é robô, não mencione "a coordenação me disse", não assine. Pode usar *negrito* do WhatsApp com moderação e no máximo 1 emoji.
- Devolva apenas o texto da mensagem, sem aspas e sem comentários.`;

const SYSTEM_ROTEADOR = `Você recebe a mensagem que o dono do Colégio Ideal mandou e a lista de dúvidas de clientes em aberto.
Decida a quem cada parte da mensagem se dirige.

Responda APENAS com um JSON, sem texto em volta:
{"itens":[{"n":<número do cliente na lista>,"acao":"responder"|"ignorar","texto":"<o trecho da mensagem do dono para esse cliente, fiel, sem reescrever>"}],"ambiguo":<true|false>}

Regras:
- Inclua um cliente SÓ se a mensagem o identifica com clareza: pelo nome, pelo número (ou os últimos dígitos), pela posição na lista ("o 2") ou por um assunto que só ele tem na lista.
- "ignorar <nome>", "deixa o <nome> com o time" → acao "ignorar".
- Saudação, "oi", "atualiza", pedido de lista/pendências/solicitações → itens vazio e ambiguo false.
- Parece uma resposta, mas não dá pra saber a quem se dirige → itens vazio e ambiguo true.
- Nunca use um número que não está na lista.`;

type Roteamento = { itens: { n: number; acao: "responder" | "ignorar"; texto: string }[]; ambiguo: boolean };

export function lerRoteamento(bruto: string, total: number): Roteamento {
  const ini = bruto.indexOf("{");
  const fim = bruto.lastIndexOf("}");
  if (ini < 0 || fim <= ini) return { itens: [], ambiguo: true };
  try {
    const j = JSON.parse(bruto.slice(ini, fim + 1));
    const itens = (Array.isArray(j.itens) ? j.itens : [])
      .map((i: any) => ({
        n: Number(i?.n),
        acao: i?.acao === "ignorar" ? ("ignorar" as const) : ("responder" as const),
        texto: String(i?.texto || "").trim(),
      }))
      .filter((i: { n: number; acao: string; texto: string }) =>
        Number.isInteger(i.n) && i.n >= 1 && i.n <= total && (i.acao === "ignorar" || i.texto)
      );
    // Mesmo cliente duas vezes: fica o primeiro trecho.
    const vistos = new Set<number>();
    return {
      itens: itens.filter((i: { n: number }) => (vistos.has(i.n) ? false : (vistos.add(i.n), true))),
      ambiguo: !!j.ambiguo,
    };
  } catch {
    return { itens: [], ambiguo: true };
  }
}

async function rotear(llm: LLMProvider, texto: string, abertas: Consulta[]): Promise<Roteamento> {
  const lista = abertas
    .map((c, i) => `${i + 1}. nome=${c.nome || "sem nome"} | numero=${numeroBonito(c.cliente)} | duvida=${corta(c.pergunta, 300)}`)
    .join("\n");
  try {
    const r = await llm.generateMessage(`DÚVIDAS EM ABERTO:\n${lista}\n\nMENSAGEM DO DONO:\n${texto}`, [], undefined, {
      systemPromptOverride: SYSTEM_ROTEADOR,
      flow: "consulta-dono-roteador",
      effort: "low",
    });
    return lerRoteamento(r.message || "", abertas.length);
  } catch (err) {
    logger.warn({ err }, "consulta: roteador falhou");
    return { itens: [], ambiguo: true };
  }
}

async function redigirResposta(llm: LLMProvider, c: Consulta, respostaDono: string): Promise<string> {
  const pedido =
    `DÚVIDA DO CLIENTE:\n${c.pergunta}\n\n` +
    `CONVERSA ATÉ AQUI:\n${c.contexto}\n\n` +
    `RESPOSTA DA COORDENAÇÃO:\n${respostaDono}`;
  try {
    const r = await llm.generateMessage(pedido, [], undefined, {
      systemPromptOverride: SYSTEM_RESPOSTA,
      flow: "consulta-dono",
      effort: "low",
    });
    const texto = (r.message || "").trim().replace(/^["“]|["”]$/g, "");
    if (texto) return texto;
  } catch (err) {
    logger.warn({ err }, "consulta: LLM falhou — mando a resposta do dono como está");
  }
  return respostaDono.trim();
}

/** Manda a resposta do dono pro cliente, volta o bot e devolve a confirmação. */
async function responderCliente(
  deps: { wa: WhatsAppClient; repo: StateRepository; llm: LLMProvider },
  c: Consulta,
  respostaDono: string
): Promise<string> {
  const { wa, repo, llm } = deps;
  const mensagem = await redigirResposta(llm, c, respostaDono);
  try {
    await wa.sendMessage(c.cliente, mensagem);
  } catch (err) {
    logger.warn({ err, cliente: c.cliente }, "consulta: envio ao cliente falhou");
    return `⚠️ ${rotulo(c)}: não consegui enviar. Provavelmente faz mais de 24h que o cliente escreveu. Responda pelo CRM com um modelo.`;
  }
  await repo.appendMessage(c.cliente, "assistant", mensagem, undefined, "Coordenação (via WhatsApp)").catch(() => 0);
  await marcarRespondida(c.cliente);

  // Respondido pelo dono → o bot VOLTA ao automático (pedido do dono,
  // 19/12/2026): o cliente quase sempre pergunta mais alguma coisa ("Quanto
  // está o Militar?") e ficava sem resposta com o bot pausado. O marcador
  // zera a contagem de respostas da sessão (countSessionBotMessages), senão a
  // próxima pergunta batia no limite e voltava pro time na hora. E libera uma
  // nova pendência se o bot precisar passar a conversa de novo.
  let retomou = true;
  try {
    await repo.resumeBot(c.cliente);
    await repo.appendMessage(c.cliente, "tool", MARCADOR_RETOMADA);
    await apagar(P_CLIENTE + c.cliente);
  } catch (err) {
    retomou = false;
    logger.warn({ err, cliente: c.cliente }, "consulta: não consegui voltar o bot ao automático");
  }
  return (
    `✅ Enviado para ${rotulo(c)}:\n\n${mensagem}\n\n` +
    (retomou ? "🤖 Bot de volta ao automático para esse cliente." : "⚠️ Não consegui voltar o bot ao automático: segue com o time.")
  );
}

// Saudação/pedido de lista: vai direto pra lista, sem gastar o roteador.
const SO_SAUDACAO =
  /^\s*(oi+|ol[áa]|bom dia|boa tarde|boa noite|ok|okay|teste|e a[íi]|tudo bem|pendentes?|lista|atualiza(r|[çc][ãa]o)?)[\s.!?,]*$/i;
const IGNORAR_CITANDO =/^\s*(ignorar|ignora|ignore|deixa|deixa com o time|pular|pula)\b/i;

/**
 * Mensagem que chegou DO dono: abre o atendimento por 1h, entende a quem ela
 * responde (citação ou nome) e responde; sem destinatário claro, manda a
 * lista de pendências. Nunca manda pra cliente sem saber quem é.
 */
export async function tratarMensagemDoDono(
  deps: { wa: WhatsAppClient; repo: StateRepository; llm: LLMProvider },
  p: { dono: string; texto: string; citadaWamid?: string }
): Promise<void> {
  // 24/12/2026: o "oi" do dono não teve resposta nenhuma e não havia como saber
  // por quê. Qualquer erro aqui agora volta pro dono e fica registrado.
  try {
    await tratarMensagemDoDonoSemProtecao(deps, p);
  } catch (err) {
    const erro = mensagemDeErro(err);
    logger.error({ err }, "consulta: erro ao tratar mensagem do dono");
    await registrarErroDono(`Mensagem do dono: ${erro}`);
    await deps.wa
      .sendMessage(p.dono, `⚠️ Recebi sua mensagem, mas deu um erro ao montar as pendências: ${erro}\n\nTente de novo em 1 minuto.`)
      .catch(() => {});
  }
}

async function tratarMensagemDoDonoSemProtecao(
  deps: { wa: WhatsAppClient; repo: StateRepository; llm: LLMProvider },
  p: { dono: string; texto: string; citadaWamid?: string }
): Promise<void> {
  const { wa, llm } = deps;
  const avisar = (t: string) =>
    wa.sendMessage(p.dono, t).catch(async (err) => {
      logger.warn({ err }, "consulta: resposta ao dono falhou");
      await registrarErroDono(`Envio ao dono falhou: ${mensagemDeErro(err)}`);
    });

  const agora = Date.now();
  const ate = agora + SESSAO_DONO_MS;
  await gravar(KEY_VISTO, String(agora));
  await gravar(KEY_SESSAO, String(ate));

  // Citou a mensagem de uma dúvida: responde direto a ela.
  if (p.citadaWamid) {
    const id = await ler(P_MSG + p.citadaWamid);
    // Avisos antigos eram gravados pelo próprio wamid.
    const bruto = (id && (await ler(P_CONSULTA + id))) || (await ler(P_CONSULTA + p.citadaWamid));
    const c = bruto ? (JSON.parse(bruto) as Consulta) : null;
    if (c) {
      if (IGNORAR_CITANDO.test(p.texto)) {
        await marcarRespondida(c.cliente);
        await avisar(`👍 ${rotulo(c)} fica com o time.`);
      } else {
        await avisar(await responderCliente(deps, c, p.texto));
      }
      return;
    }
  }

  const abertas = await Promise.all(
    // Pendência criada antes do nome do perfil ser conhecido: busca agora.
    (await listarAbertas()).map(async ({ c }) => (c.nome ? c : { ...c, nome: await ler(P_PERFIL + c.cliente) }))
  );
  if (!abertas.length) {
    await avisar(`✅ Nenhuma pendência agora. Atendimento aberto até ${hora(ate)}: dúvida nova chega aqui na hora.`);
    return;
  }

  const visiveis = abertas.slice(0, LISTA_MAX);
  if (SO_SAUDACAO.test(p.texto)) {
    await avisar(textoDaLista(abertas, ate));
    return;
  }
  const rota = await rotear(llm, p.texto, visiveis);
  if (!rota.itens.length) {
    if (rota.ambiguo) {
      await avisar("Não consegui saber para quem é essa resposta, então não mandei nada. Comece com o nome, ex.: *Rodrigo: …*");
    }
    await avisar(textoDaLista(abertas, ate));
    return;
  }

  for (const item of rota.itens) {
    const c = visiveis[item.n - 1];
    if (item.acao === "ignorar") {
      await marcarRespondida(c.cliente);
      await avisar(`👍 ${rotulo(c)} fica com o time.`);
    } else {
      await avisar(await responderCliente(deps, c, item.texto));
    }
  }
  const faltam = (await listarAbertas()).length;
  if (faltam) await avisar(`Faltam ${faltam} pendência${faltam > 1 ? "s" : ""}. Mande qualquer mensagem para ver a lista.`);
}

/**
 * Registro (role "tool") que reinicia a sessão do bot depois que o dono
 * respondeu. Contém "atendimento automático" de propósito: é o mesmo marco que
 * o countSessionBotMessages usa pro ack do "reiniciar".
 */
export const MARCADOR_RETOMADA = "Atendimento automático retomado após resposta da coordenação pelo WhatsApp";

// Rodar os testes numa máquina com o .env de produção fazia os testes do
// orquestrador gravarem consultas falsas ("u1") no bot_state de verdade. Em
// teste só roda quem pede (owner-consult-flow.test.ts, com o banco simulado).
function emTesteSemPermissao(): boolean {
  return !!process.env.VITEST && !process.env.CONSULTA_DONO_EM_TESTE;
}
