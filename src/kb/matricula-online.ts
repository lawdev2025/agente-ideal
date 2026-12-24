/**
 * MATRÍCULA ONLINE DE FIM DE ANO (pedido do dono, 24/12/2026).
 *
 * Nos dois períodos abaixo a matrícula é feita pelo painel online. Quem
 * demonstrar interesse em matricular recebe a mensagem especial com o link; quem
 * perguntar VALOR recebe o link + "a coordenação te responde por aqui", e a
 * dúvida vai na hora pro WhatsApp do dono (consulta ao dono, modo urgente).
 *
 * Fora dos períodos nada disto existe: o bot volta sozinho às respostas de
 * sempre (valores presenciais etc.), sem precisar de deploy.
 */

export const MATRICULA_ONLINE_URL = "https://grupoideal.com.br/matriculasonline/";

// Belém é UTC-3 o ano todo (sem horário de verão): datas fixas em -03:00.
export const PERIODOS_MATRICULA_ONLINE: ReadonlyArray<{ inicio: number; fim: number }> = [
  { inicio: Date.parse("2026-12-24T00:00:00-03:00"), fim: Date.parse("2026-12-28T00:00:00-03:00") },
  { inicio: Date.parse("2026-12-31T00:00:00-03:00"), fim: Date.parse("2027-01-04T00:00:00-03:00") },
];

export function matriculaOnlineAtiva(agora: number = Date.now()): boolean {
  // Os testes antigos do orquestrador rodam no relógio de verdade: sem isto,
  // rodar a suíte dentro do período mudaria a resposta de valores de todos.
  if (process.env.VITEST && !process.env.MATRICULA_ONLINE_EM_TESTE) return false;
  return PERIODOS_MATRICULA_ONLINE.some((p) => agora >= p.inicio && agora < p.fim);
}

// Quer matricular (aluno novo). Rematrícula é de quem já é aluno: fica fora.
const INTERESSE =
  /(?<!re)matr[íi]cul|\bvagas?\b|quero\s+(colocar|matricular|inscrever)|inscri[çc][ãa]o\s+(pra|para|do|da|no|na)\s+\d|estudar\s+(a[íi]|no\s+ideal|com\s+voc[êe]s)/i;

export function ehInteresseMatricula(texto: string): boolean {
  const t = texto || "";
  return INTERESSE.test(t) && !/rematr[íi]cul/i.test(t);
}

export const MATRICULA_ONLINE_REPLY =
  "🎓 *Matrículas 2027 do Colégio Ideal — agora também online!*\n\n" +
  "Neste fim de ano você pode fazer a matrícula *sem sair de casa*, pelo nosso sistema de matrícula online:\n\n" +
  `👉 ${MATRICULA_ONLINE_URL}\n\n` +
  "É só acessar o link e seguir o passo a passo. Se tiver qualquer dúvida no caminho, é só me chamar aqui. 😊";

export const MATRICULA_ONLINE_VALOR_REPLY =
  "Sobre os valores, já avisei a nossa *coordenação*, que vai te responder por aqui mesmo. 😊\n\n" +
  "E se quiser já adiantar, neste fim de ano a matrícula pode ser feita *100% online*:\n\n" +
  `👉 ${MATRICULA_ONLINE_URL}`;

// Segunda pergunta de valor na mesma conversa: não repete o bloco inteiro.
export const MATRICULA_ONLINE_VALOR_DE_NOVO_REPLY =
  "Já passei sua pergunta sobre valores para a coordenação, e ela te responde por aqui. 🙏";

export const MATRICULA_ONLINE_LEMBRETE_REPLY =
  `É por aqui que você faz a matrícula online: 👉 ${MATRICULA_ONLINE_URL}\n\nQualquer dúvida, me chama. 😊`;
