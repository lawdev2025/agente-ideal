import { tokenSet } from "../learning/normalize";

/**
 * ALERTA DE CLIENTE INSATISFEITO (CRM).
 *
 * Em vez de mostrar a nota de satisfação de todo mundo, o CRM só destaca a
 * conversa que está dando problema: uma faixa embaixo da mensagem ("Cliente
 * irritado há 12 min · repetiu a pergunta 3× sem resposta útil") com o botão
 * "Assumir conversa", que desliga o bot e abre o chat.
 *
 * Tudo aqui é puro (sem banco/rede) pra ser testado caso a caso. Quem grava é
 * o orquestrador; quem desenha é public/app/app.js (alertHtml).
 */

// Uma mensagem sozinha já abre alerta se a nota dela for até isto
// ("que absurdo, já perguntei 3 vezes" lê ~0,9).
export const ALERTA_LEITURA_GRAVE = 1.5;
// Mesma pergunta repetida N vezes (contando a atual). Sozinha NÃO abre mais
// alerta (19/12/2026: resposta automática de outro WhatsApp — "não estamos
// disponíveis no momento" — chega igual várias vezes e virava "repetiu a
// pergunta 3×"). Só conta junto com irritação/frustração na mensagem.
export const ALERTA_REPETICOES = 3;
// O alerta fecha sozinho quando o cliente volta a falar num tom neutro: nota
// da mensagem de pelo menos isto e emoção que não é de insatisfação.
export const ALERTA_RECUPERADO = 2.5;

// Só estas emoções são INSATISFAÇÃO. Ansioso (com pressa, aflito com prazo) e
// confuso (não entendeu) são normais em quem pergunta da Seletiva — abriam
// alerta em conversa tranquila (15/10/2026: 60 alertas abertos, a maioria
// falsa; um "oi, quero saber do resultado" virou "Cliente ansioso").
const EMOCOES_INSATISFEITO = new Set(["irritado", "frustrado"]);

const TITULO_POR_EMOCAO: Record<string, string> = {
  irritado: "Cliente irritado",
  frustrado: "Cliente frustrado",
};

// Texto fixo por motivo escolhido pelo Jev (MOTIVO_CRITERIA em jev-router.ts).
export const MOTIVO_TEXTO: Record<string, string> = {
  sem_resposta_util: "a resposta do bot não resolveu a dúvida",
  quer_valor: "quer o valor da mensalidade e não recebeu",
  ninguem_responde: "reclama que ninguém responde",
  resultado_seletiva: "problema com o resultado da Seletiva",
  quer_pessoa: "quer falar com uma pessoa, não com o robô",
  atendimento_ruim: "reclama do atendimento",
};

export interface AlertaInput {
  /** Nota desta mensagem (0-5), lida pelo Jev. */
  leitura: number;
  /** Média do contato já com esta leitura (nextSatisfaction). */
  media: number;
  emocao: string | null;
  motivo: string | null;
  /** Quantas vezes o cliente fez esta mesma pergunta, contando a atual. */
  repeticoes: number;
  /** Bot pausado = já tem humano na conversa: alerta não faz sentido. */
  botPausado: boolean;
  /** Já existe alerta aberto pra este contato? */
  alertaAberto: boolean;
  /** Texto da mensagem atual: resposta automática e frase curta neutra não alertam. */
  texto?: string;
}

// Resposta automática de OUTRO WhatsApp (empresa fora do horário, ausência).
// Não é o cliente falando: nem alerta, nem merece resposta do bot.
const RESPOSTA_AUTOMATICA = new RegExp(
  [
    "n[ãa]o estamos dispon[íi]veis",
    "fora do (nosso )?hor[áa]rio( de atendimento)?",
    "no momento n[ãa]o (estamos|podemos|posso|consigo)",
    "(responderemos|retornaremos|retornarei|responderei|entraremos em contato)( (a|à) (sua )?mensagem)? (assim que|o mais breve|em breve|logo)",
    "(agradecemos|obrigad[oa]) (por entrar em contato|pelo (seu )?contato|(a|à|pela) sua mensagem)",
    "(esta|essa) [ée] uma (mensagem|resposta) autom[áa]tica",
    "mensagem autom[áa]tica",
    "nosso hor[áa]rio de atendimento [ée]",
  ].join("|"),
  "i"
);

export function ehRespostaAutomatica(text: string): boolean {
  return RESPOSTA_AUTOMATICA.test(text || "");
}

// Frase curta ("Obrigada!", "Batista Campos", "ok") só alerta se ela MESMA
// tiver sinal de problema: o Jev lê a conversa inteira e pinta de frustrada uma
// resposta neutra que veio depois de um trecho tenso.
const PALAVRAS_CURTA = 4;
const SINAL_DE_PROBLEMA =
  /desist|absurd|p[ée]ssim|horr[íi]vel|ningu[ée]m (me )?(responde|atende)|n[ãa]o (me )?(respondem|atendem|atende)|demora|cansad|rid[íi]cul|vergonha|reclam|procon|descaso|falta de respeito|palha[çc]ada|\?{2,}|!{2,}/i;

function fraseCurtaNeutra(text: string | undefined): boolean {
  if (text == null) return false;
  const palavras = text.trim().split(/\s+/).filter(Boolean).length;
  return palavras < PALAVRAS_CURTA && !SINAL_DE_PROBLEMA.test(text);
}

export type AlertaAcao =
  | { acao: "abrir" | "atualizar"; titulo: string; motivo: string }
  | { acao: "encerrar" }
  | { acao: "nada" };

export function avaliarAlerta(i: AlertaInput): AlertaAcao {
  if (i.botPausado) return i.alertaAberto ? { acao: "encerrar" } : { acao: "nada" };

  // Alerta é pra o que é URGENTE (pedido do dono, 19/12/2026): cliente de fato
  // irritado/frustrado NESTA mensagem, e de forma grave — ou insistindo na
  // mesma pergunta já irritado. Nota baixa sozinha, média ruim sustentada,
  // repetição educada, resposta automática e frase curta neutra não abrem.
  const insatisfeito = i.emocao != null && EMOCOES_INSATISFEITO.has(i.emocao);
  const ruido = ehRespostaAutomatica(i.texto ?? "") || fraseCurtaNeutra(i.texto);
  const problema =
    !ruido &&
    insatisfeito &&
    (i.leitura <= ALERTA_LEITURA_GRAVE || i.repeticoes >= ALERTA_REPETICOES);

  if (problema) {
    return {
      acao: i.alertaAberto ? "atualizar" : "abrir",
      titulo: tituloAlerta(i),
      motivo: motivoAlerta(i),
    };
  }
  if (i.alertaAberto && !insatisfeito && i.leitura >= ALERTA_RECUPERADO) {
    return { acao: "encerrar" };
  }
  return { acao: "nada" };
}

function tituloAlerta(i: AlertaInput): string {
  if (i.emocao && TITULO_POR_EMOCAO[i.emocao]) return TITULO_POR_EMOCAO[i.emocao];
  return "Cliente sem resposta";
}

function motivoAlerta(i: AlertaInput): string {
  // Só fala de repetição quando foi ELA que abriu o alerta.
  if (i.repeticoes >= ALERTA_REPETICOES) return `repetiu a pergunta ${i.repeticoes}× sem resposta útil`;
  return (i.motivo && MOTIVO_TEXTO[i.motivo]) || "insatisfeito com o atendimento";
}

// Mensagens anteriores do cliente comparadas com a atual.
const REPETICAO_JANELA = 10;
// Palavras que voltam em toda conversa sem ser a mesma pergunta: unidade,
// Seletiva, filho, saudação. Com elas "Batista Campos" dito 2× (o bot perguntou
// a unidade 2×) e "inscrição do dia 20/10" em duas frases diferentes contavam
// como repetição. Números também saem (datas, horários).
const REPETICAO_RUIDO = new Set([
  "batista", "campos", "augusto", "montenegro", "cidade", "nova", "ananindeua", "unidade",
  "ideal", "colegio", "grupo", "seletiva", "seletivas", "filha", "filho", "dia",
  "bom", "boa", "tarde", "noite", "ola", "oi", "obrigado", "obrigada",
]);
// Duas perguntas são "a mesma" quando compartilham pelo menos 2 palavras-chave
// e isso cobre metade da menor. Sobreposição pela MENOR (e não Jaccard) porque
// a repetição costuma vir mais longa e reformulada: "qual o valor da
// mensalidade?", "mas quanto é a mensalidade? preciso do valor" e "já é a
// terceira vez que pergunto o valor da mensalidade" são a mesma pergunta
// (com 60% a do meio escapava: 2 de 4 palavras).
const REPETICAO_MIN_COMUNS = 2;
const REPETICAO_COBERTURA = 0.5;

/**
 * Quantas vezes o cliente fez esta pergunta, contando a atual (1 = primeira).
 * Usa as palavras-chave do cache aprendido (sem stopwords, sem acento).
 */
export function contarRepeticoes(
  history: Array<{ role: string; content: string }>,
  userMessage: string
): number {
  const atual = palavrasDaPergunta(userMessage);
  if (atual.size < REPETICAO_MIN_COMUNS) return 1;
  const anteriores = history.filter((m) => m.role === "user").slice(-REPETICAO_JANELA);
  let n = 1;
  for (const m of anteriores) {
    const t = palavrasDaPergunta(m.content);
    let comuns = 0;
    for (const w of t) if (atual.has(w)) comuns++;
    const menor = Math.min(t.size, atual.size);
    if (comuns >= REPETICAO_MIN_COMUNS && menor > 0 && comuns / menor >= REPETICAO_COBERTURA) n++;
  }
  return n;
}

function palavrasDaPergunta(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of tokenSet(text)) if (!/\d/.test(w) && !REPETICAO_RUIDO.has(w)) out.add(w);
  return out;
}
