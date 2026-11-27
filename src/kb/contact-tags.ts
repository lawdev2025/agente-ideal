/**
 * Tag de INTENÇÃO por contato.
 *
 * Classifica a mensagem do cliente em uma das 4 frentes do colégio para o
 * triângulo de atendimento mostrar um selo ao lado do nome (app + painel):
 *   - matricula    → interessado em matricular (aluno novo)
 *   - rematricula  → já é aluno, quer renovar
 *   - seletiva     → Seletiva Ideal 2027 (prova de bolsa / processo seletivo)
 *   - eixo         → Pré-Enem / Pré-Vestibular / cursinho (Eixo)
 *   - esporte      → escolinha de esporte
 *
 * Determinístico (regex sobre texto normalizado), roda no webhook a cada
 * mensagem do usuário. Retorna null quando não há sinal claro (mantém a tag
 * anterior). A ORDEM importa: "rematrícula" contém "matrícula", e seletiva/
 * eixo/esporte vêm antes de matrícula para não serem engolidos.
 */
import { isSeletivaContentQuestion } from "./seletiva-conteudo";

export type ContactTag = "matricula" | "rematricula" | "seletiva" | "eixo" | "esporte";

function norm(s: string): string {
  return (s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");
}

// Modalidade ESPORTIVA explícita. Fica separado porque ganha até da Seletiva:
// a Seletiva Ideal é prova de bolsa, não tem vôlei nem futsal — quem escreve
// "seletiva do vôlei" ou "peneira de futsal" quer a escolinha, e sem isto
// virava lead de bolsa (caso real achado no histórico).
const MODALIDADE =
  /(\bvolei|voleibol|futebol|futsal|basquete|handebol|natacao|\bjudo\b|jiu.?jitsu|karate|taekwondo|tae.?kwon|muay|\bboxe\b|capoeira|ginastica|\bballet\b|\bbale\b|\bdanca|\btenis\b|atletismo|patinacao|\bskate\b|\bsurf|peteca|\bxadrez\b)/;

export function classifyContactTag(text: string): ContactTag | null {
  const t = norm(text);
  if (!t.trim()) return null;

  if (MODALIDADE.test(t)) return "esporte";

  // "Seletiva do Eixo" é do pré-vestibular, não da Seletiva do colégio: o
  // Eixo vem ANTES do "selet" abaixo (o orquestrador também responde com o
  // bloco do Eixo nesse caso).
  if (/\beixos?\b/.test(t)) return "eixo";

  // Seletiva Ideal 2027 vem PRIMEIRO: é uma campanha própria e as frases dela
  // contêm palavras que cairiam em matrícula ("inscrição", "prova") ou em
  // rematrícula ("sou aluno e quero fazer a seletiva").
  // "bolsa" sozinho NÃO entra (nem "bolsa de estudo"): essas frases caem no
  // soft redirect de bolsa/financiamento no roteador, e a tag tem que casar com
  // o que o cliente ouviu — senão o painel marca Seletiva num lead que foi
  // mandado pra secretaria.
  // "selet" + sufixo livre tolera o erro de digitação ("seleticas") que fazia a
  // mensagem escapar da campanha. Espelha SELETIVA_KEYWORDS no intent-router.
  if (/(\bselet[a-z]*|processo seletivo|prova de bolsa|provas de bolsa|concurso de bolsa|teste de selecao|prova de selecao|aulao)/.test(t))
    return "seletiva";
  // Pergunta de conteúdo da prova ("devo estudar o 9º ou o 1º ano?") é da
  // Seletiva mesmo sem citar o nome — cita série e cairia em matrícula abaixo.
  // Recebe o texto ORIGINAL: o detector já trata os acentos.
  if (isSeletivaContentQuestion(text)) return "seletiva";

  if (/(rematricul|renovac|renova matric|ja sou aluno|sou aluno do|aluno antigo|ja estudo|ja estuda|filho ja estuda|filha ja estuda|voltar a estudar)/.test(t))
    return "rematricula";

  if (/(\beixo\b|pre.?vestibular|pre.?enem|\bvestibular\b|\bcursinho\b|terceirao|pre.?universitario|\benem\b)/.test(t))
    return "eixo";

  // Resto do vocabulário de escolinha: sem modalidade no nome, então fica
  // DEPOIS de eixo/rematrícula. "\besport" cobre esporte/esportes/esportivo/
  // esportiva/esportivos — antes só casava "esporte" e "esportiva", e
  // "planos esportivos" virava matrícula.
  if (/(escolinha|\besport|\btreino\b|modalidade|peneira)/.test(t)) return "esporte";

  // Matrícula EXPLÍCITA: o cliente fala em matricular / vaga / estudar.
  if (/(matricul|inscric|inscrev|novo aluno|nova aluna|quero estudar|quero matricular|ingressar|fazer matricula|interesse em estudar|colocar meu filho|colocar minha filha|estudar no colegio|estudar ai|tem vaga)/.test(t))
    return "matricula";

  // Matrícula IMPLÍCITA: pergunta de valor/mensalidade/série/nível/ano é
  // interesse em matricular (aluno novo querendo preço/turma). Sem isto,
  // "Qual o valor do sexto ano?" não recebia tag nenhuma. Eixo, esporte e
  // rematrícula já foram tratados acima e têm prioridade. Texto normalizado
  // (sem acento): "médio"→"medio", "série"→"serie", "preço"→"preco".
  if (/(valor|valores|mensalidade|mensalidades|preco|precos|quanto custa|quanto fica|quanto sai|anuidade|semestralidade|maternal|jardim|infantil|ideal junior|\bjr\b|fundamental|ensino medio|\bmedio\b|colegial|\bserie\b|(primeiro|segundo|terceiro|quarto|quinto|sexto|setimo|oitavo|nono)\s+ano|[1-9]\s*[ºo°]?\s*ano)/.test(t))
    return "matricula";

  return null;
}

/**
 * Coluna de INTERESSE ACUMULADO que uma tag liga (supabase-contact-interesse.sql).
 * Diferente da tag, nunca desliga: é a soma "todo mundo que já quis".
 *   seletiva + matricula → Interessados em Matrícula
 *   eixo                 → Interessados em Eixo
 */
export type InteresseColuna = "interesse_matricula" | "interesse_eixo";

export function interesseDaTag(tag: string | null | undefined): InteresseColuna | null {
  if (tag === "seletiva" || tag === "matricula") return "interesse_matricula";
  if (tag === "eixo") return "interesse_eixo";
  return null;
}

/**
 * Tag de UNIDADE de interesse a partir do nome de unidade detectado
 * (reaproveita detectUnit do intent-router). Abreviações do selo:
 *   AM = Augusto Montenegro · BC = Batista Campos · CN = Cidade Nova
 */
export type UnitTag = "AM" | "BC" | "CN";

export function unitAbbrev(unit: string | null | undefined): UnitTag | null {
  if (!unit) return null;
  const u = norm(unit);
  if (u.includes("augusto") || u.includes("montenegro")) return "AM";
  if (u.includes("batista")) return "BC";
  if (u.includes("cidade nova") || u.includes("ananindeua")) return "CN";
  return null;
}
