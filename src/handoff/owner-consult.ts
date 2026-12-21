import { getSupabase, isSupabaseEnabled } from "../db/supabase-client";
import type { WhatsAppClient } from "../whatsapp/client";
import type { StateRepository } from "../state/repository";
import type { LLMProvider } from "../llm/provider";
import { logger } from "../logger";

/**
 * CONSULTA AO DONO PELO WHATSAPP.
 *
 * Quando o bot passa uma conversa pro time (handoff) ou abre um alerta grave,
 * manda ANTES a dúvida do cliente pro WhatsApp pessoal do dono ("o pai tal tem
 * essa dúvida"). O dono responde ARRASTANDO (respondendo) aquela mensagem; o
 * bot transforma a resposta numa mensagem cordial e manda pro cliente, com o
 * contexto da dúvida, e confirma pro dono o que foi enviado.
 *
 * Só as mensagens que chegam DO número do dono entram aqui (o webhook desvia
 * antes do orquestrador) — o dono nunca é tratado como cliente.
 *
 * Estado em bot_state (chave/valor), sem migração:
 *   consultor_wa_id              → número do dono (só dígitos, com 55)
 *   consulta:<wamid do aviso>    → JSON da consulta
 *   consultor_visto_em           → quando o dono escreveu pro bot pela última vez
 *   consulta-cliente:<wa_id>     → quando esse cliente gerou o último aviso
 *   consulta-pendente:<wa_id>    → aviso que não saiu (janela de 24h fechada)
 *
 * JANELA DE 24H: o WhatsApp só deixa o número do colégio mandar texto livre
 * pra quem falou com ele nas últimas 24h. Se o dono não escreveu nada pro bot
 * nesse período, o aviso fica pendente e sai na próxima mensagem dele.
 *
 * RAIZ DE BUG (21/12/2026, não reintroduzir): fora da janela a Meta ACEITA o
 * envio (devolve id) e só falha depois, num status assíncrono. Esperar o erro
 * do sendMessage perdia o aviso calado — 4 dúvidas sumiram numa manhã. Por isso
 * a janela é decidida ANTES, pela última mensagem do dono (consultor_visto_em).
 *
 * Resposta SEM citar a dúvida nunca vai pra cliente (21/12/2026: "Mande as
 * últimas solicitações de atendimento" virou mensagem pro Rodrigo). Sem citar,
 * a mensagem do dono é comando: "pendentes" reenvia as dúvidas em aberto.
 */

const KEY_DONO = "consultor_wa_id";
const P_CONSULTA = "consulta:";
const KEY_VISTO = "consultor_visto_em";
const P_CLIENTE = "consulta-cliente:";
const P_PENDENTE = "consulta-pendente:";

// O mesmo cliente não gera dois avisos seguidos: a conversa dele já está com o
// dono (e o handoff + o alerta do mesmo turno não viram duas mensagens).
const INTERVALO_MESMO_CLIENTE_MS = 30 * 60_000;
// Margem de 1h antes da janela de 24h da Meta fechar.
const JANELA_DONO_MS = 23 * 60 * 60_000;
// Dúvida em aberto há mais que isso não volta no "pendentes": o cliente já
// passou da própria janela de 24h e não dá mais pra responder por texto.
const ABERTA_MAX_MS = 24 * 60 * 60_000;
const DONO_CACHE_MS = 60_000;

export interface Consulta {
  cliente: string;
  pergunta: string;
  contexto: string;
  motivo: string;
  criada: number;
  respondida?: number;
}

type Msg = { role: string; content: string };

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

function corta(s: string, n: number): string {
  const t = (s || "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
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

export function textoDoAviso(c: Consulta): string {
  return (
    `❓ *Dúvida de cliente* · +${c.cliente}\n` +
    `_${corta(c.motivo, 140)}_\n\n` +
    `*Mensagem:*\n${corta(c.pergunta, 700)}\n\n` +
    `*Conversa até aqui:*\n${c.contexto}\n\n` +
    `↩️ *Responda ESTA mensagem* (arraste pro lado) com a resposta: eu ajusto o texto e mando pro cliente. ` +
    `Escreva *ignorar* para deixar com o time.`
  );
}

async function enviarAviso(wa: WhatsAppClient, dono: string, c: Consulta): Promise<void> {
  const r = await wa.sendMessage(dono, textoDoAviso(c));
  await gravar(P_CONSULTA + r.messageId, JSON.stringify(c));
}

async function janelaDoDonoAberta(): Promise<boolean> {
  const visto = Number((await ler(KEY_VISTO)) || 0);
  return Date.now() - visto < JANELA_DONO_MS;
}

/**
 * Manda a dúvida do cliente pro dono. Best-effort: nunca lança (handoff e
 * alerta seguem iguais se isto falhar).
 */
export async function consultarDono(
  wa: WhatsAppClient,
  p: { cliente: string; motivo: string; history: Msg[] }
): Promise<void> {
  try {
    if (!isSupabaseEnabled() || emTesteSemPermissao()) return;
    const dono = await getDonoWaId();
    if (!dono || mesmoNumero(dono, p.cliente)) return;

    const ultimoAviso = Number((await ler(P_CLIENTE + p.cliente)) || 0);
    if (Date.now() - ultimoAviso < INTERVALO_MESMO_CLIENTE_MS) return;

    const pergunta = extrairPergunta(p.history);
    if (!pergunta.trim()) return;
    const c: Consulta = {
      cliente: p.cliente,
      pergunta,
      contexto: montarContexto(p.history),
      motivo: p.motivo,
      criada: Date.now(),
    };
    await gravar(P_CLIENTE + p.cliente, String(Date.now()));
    if (!(await janelaDoDonoAberta())) {
      await gravar(P_PENDENTE + p.cliente, JSON.stringify(c));
      logger.info({ cliente: p.cliente }, "consulta: janela do dono fechada — aviso pendente");
      return;
    }
    try {
      await enviarAviso(wa, dono, c);
      logger.info({ cliente: p.cliente }, "consulta: dúvida enviada ao dono");
    } catch (err) {
      // Quase sempre a janela de 24h do dono fechada: guarda e manda depois.
      await gravar(P_PENDENTE + p.cliente, JSON.stringify(c));
      logger.warn({ err, cliente: p.cliente }, "consulta: aviso ao dono ficou pendente");
    }
  } catch (err) {
    logger.warn({ err }, "consulta: falhou (ignorado)");
  }
}

async function entregarPendentes(wa: WhatsAppClient, dono: string): Promise<number> {
  const { data } = await getSupabase().from("bot_state").select("key, value").like("key", P_PENDENTE + "%");
  let n = 0;
  for (const row of (data || []) as { key: string; value: string }[]) {
    try {
      await enviarAviso(wa, dono, JSON.parse(row.value) as Consulta);
      await apagar(row.key);
      n++;
    } catch (err) {
      logger.warn({ err, key: row.key }, "consulta: pendente não saiu");
    }
  }
  return n;
}

const LISTAR = /\b(pendentes?|solicita[çc][õo]es|em aberto|abertas|d[úu]vidas|lista|listar|[úu]ltimas)\b/i;
const SAUDACAO_OU_TESTE = /^\s*(oi+|ol[áa]|bom dia|boa tarde|boa noite|ok|okay|teste|tudo bem\??|e a[íi]\??)[\s.!?]*$/i;
const IGNORAR = /^\s*(ignorar|ignora|ignore|deixa|deixa com o time|pular|pula)\b/i;

/** Reenvia as dúvidas ainda sem resposta (das últimas 24h) pra o dono poder citar. */
async function reenviarAbertas(wa: WhatsAppClient, dono: string): Promise<number> {
  const { data } = await getSupabase().from("bot_state").select("key, value").like("key", P_CONSULTA + "wamid%");
  const abertas = ((data || []) as { key: string; value: string }[])
    .map((r) => ({ key: r.key, c: JSON.parse(r.value) as Consulta }))
    .filter(({ c }) => !c.respondida && Date.now() - c.criada < ABERTA_MAX_MS)
    .sort((a, b) => a.c.criada - b.c.criada);
  let n = 0;
  for (const { key, c } of abertas) {
    try {
      await enviarAviso(wa, dono, c);
      await apagar(key); // a nova mensagem substitui a antiga
      n++;
    } catch (err) {
      logger.warn({ err, key }, "consulta: reenvio falhou");
    }
  }
  return n;
}

const SYSTEM_RESPOSTA = `Você escreve, em nome do Colégio Ideal, a mensagem de WhatsApp que vai para um responsável (pai, mãe) ou interessado.
A coordenação leu a dúvida do cliente e te passou a resposta ou a instrução dela.

Regras:
- Use SOMENTE as informações da resposta da coordenação. Não invente valores, datas, horários, nomes, descontos nem promessas.
- Responda à dúvida do cliente de forma direta, cordial e curta (até 4 frases), em português do Brasil.
- Se a resposta da coordenação já for uma mensagem pronta para o cliente, mantenha o sentido e mexa o mínimo.
- Se for uma instrução ("diz que sim", "manda ele ir na unidade"), transforme em mensagem para o cliente.
- Não diga que é robô, não mencione "a coordenação me disse", não assine. Pode usar *negrito* do WhatsApp com moderação e no máximo 1 emoji.
- Devolva apenas o texto da mensagem, sem aspas e sem comentários.`;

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

/**
 * Mensagem que chegou DO dono. Citando uma dúvida: redige a resposta, manda pro
 * cliente e confirma pro dono. Sem citar: é comando ("pendentes"), nunca resposta.
 */
export async function tratarMensagemDoDono(
  deps: { wa: WhatsAppClient; repo: StateRepository; llm: LLMProvider },
  p: { dono: string; texto: string; citadaWamid?: string }
): Promise<void> {
  const { wa, repo, llm } = deps;
  const avisar = (t: string) => wa.sendMessage(p.dono, t).catch((err) => logger.warn({ err }, "consulta: resposta ao dono falhou"));

  // A mensagem do dono reabre a janela de 24h: sai o que ficou pendente.
  await gravar(KEY_VISTO, String(Date.now()));
  const entregues = await entregarPendentes(wa, p.dono);

  const wamid = p.citadaWamid || null;
  if (!wamid) {
    // Sem citar a dúvida = comando, NUNCA resposta pra cliente.
    if (LISTAR.test(p.texto)) {
      const reenviadas = await reenviarAbertas(wa, p.dono);
      if (!reenviadas && !entregues) await avisar("✅ Nenhuma dúvida de cliente em aberto agora.");
      return;
    }
    if (entregues) return;
    await avisar(
      SAUDACAO_OU_TESTE.test(p.texto)
        ? "👋 Tudo certo. Quando chegar dúvida de cliente eu te mando aqui. Para responder, *arraste a mensagem da dúvida* e escreva. " +
            "Escreva *pendentes* para eu reenviar as que estão em aberto."
        : "Não encaminhei nada: para responder um cliente, *arraste a mensagem da dúvida dele* e escreva a resposta. " +
            "Escreva *pendentes* para eu reenviar as dúvidas em aberto."
    );
    return;
  }
  const bruto = await ler(P_CONSULTA + wamid);
  const c = bruto ? (JSON.parse(bruto) as Consulta) : null;
  if (!c) {
    await avisar("Essa mensagem não é uma dúvida de cliente. Para responder, *arraste a mensagem da dúvida* (a que começa com ❓).");
    return;
  }

  if (IGNORAR.test(p.texto)) {
    await gravar(P_CONSULTA + wamid, JSON.stringify({ ...c, respondida: Date.now() }));
    await avisar(`👍 Ok, a dúvida de +${c.cliente} fica com o time.`);
    return;
  }

  const mensagem = await redigirResposta(llm, c, p.texto);
  try {
    await wa.sendMessage(c.cliente, mensagem);
  } catch (err) {
    logger.warn({ err, cliente: c.cliente }, "consulta: envio ao cliente falhou");
    await avisar(
      `⚠️ Não consegui enviar para +${c.cliente}. Provavelmente faz mais de 24h que o cliente escreveu, e o WhatsApp não deixa mandar texto livre. Responda pelo CRM com um modelo.`
    );
    return;
  }
  await repo.appendMessage(c.cliente, "assistant", mensagem, undefined, "Coordenação (via WhatsApp)").catch(() => 0);
  await gravar(P_CONSULTA + wamid, JSON.stringify({ ...c, respondida: Date.now() }));

  // Respondido pelo dono → o bot VOLTA ao automático (pedido do dono,
  // 19/12/2026): o cliente quase sempre pergunta mais alguma coisa ("Quanto
  // está o Militar?") e ficava sem resposta com o bot pausado. O marcador
  // zera a contagem de respostas da sessão (countSessionBotMessages), senão a
  // próxima pergunta batia no limite e voltava pro time na hora. E libera um
  // novo aviso pro dono se o bot precisar passar a conversa de novo.
  let retomou = true;
  try {
    await repo.resumeBot(c.cliente);
    await repo.appendMessage(c.cliente, "tool", MARCADOR_RETOMADA);
    await apagar(P_CLIENTE + c.cliente);
  } catch (err) {
    retomou = false;
    logger.warn({ err, cliente: c.cliente }, "consulta: não consegui voltar o bot ao automático");
  }
  await avisar(
    `✅ Enviado para +${c.cliente}:\n\n${mensagem}\n\n` +
      (retomou
        ? "🤖 O bot voltou ao automático para esse cliente. Se ele precisar de gente de novo, te aviso aqui."
        : "⚠️ Não consegui voltar o bot ao automático: o cliente segue com o time.")
  );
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
