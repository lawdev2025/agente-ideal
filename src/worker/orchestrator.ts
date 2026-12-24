import { LLMProvider } from "../llm/provider";
import { StateRepository, Contact } from "../state/repository";
import { executeKBTool } from "../kb/tools";
import { WhatsAppClient } from "../whatsapp/client";
import { EscalationHandler } from "../handoff/telegram";
import { logger } from "../logger";
import { config } from "../config";
import { routeIntent, RoutedIntent, detectUnit, detectNivel, mentionsSeletiva } from "./intent-router";
import { matchDirectResponse } from "../kb/direct-responses";
import { isPassaporteIdealQuestion, PASSAPORTE_IDEAL_REPLY, PASSAPORTE_IDEAL_LLM } from "../kb/passaporte-ideal";
import { unitAbbrev } from "../kb/contact-tags";
import {
  isEixoQuestion,
  eixoReply,
  eixoSeletivaAberta,
  eixoJaApresentado,
  eixoLLM,
  EIXO_VALOR_REPLY,
  EIXO_SELETIVA_ART_URL,
  EIXO_ART_CAPTION,
} from "../kb/eixo-seletiva";
import {
  isSeletivaContentQuestion,
  pickSeletivaEditais,
  SELETIVA_EDITAIS,
  SELETIVA_EDITAIS_ARQUIVO,
  SELETIVA_EDITAL_MIME,
  SELETIVA_EDITAL_ASK_SEGMENTO_REPLY,
  isSeletivaEditalSegmentoAsk,
  parseSeletivaEditalSegmento,
  SeletivaEdital,
} from "../kb/seletiva-conteudo";
import {
  isSeletivaAtrasadoQuestion,
  isSeletivaProvaDiaQuestion,
  isSeletivaProvaDiaSemNome,
  isSeletivaResultadoQuestion,
  SELETIVA_PROVA_DIA_REPLY,
  SELETIVA_PROVA_FIM_MS,
  SELETIVA_ENCERRADA_AGENDAMENTO_REPLY,
  SELETIVA_ENCERRADA_RESULTADO_REPLY,
  seletivaInfoLLM,
  seletivaResultadoReply,
  seletivaNaoRecebidoReply,
  seletivaAgendamentoReply,
  isSeletivaResultadoNaoRecebido,
  isSeletivaPosResultadoQuestion,
  isSeletivaPosResultadoContexto,
  seletivaDescontoDica,
  SELETIVA_MATRICULA_HORARIO,
  seletivaAgendadaDatas,
  proximosTestesAgendados,
  testeAgendadoDiaTexto,
  isSeletivaOutraDataPedido,
  testeOferecidoNoHistorico,
  seletivaOutraDataReply,
  isSeletivaTaxaQuestion,
  seletivaTaxaReply,
  SELETIVA_AGENDADA_HORARIOS,
  SELETIVA_AGENDADA_URL,
} from "../kb/seletiva-encerrada";
import { LearningRepository } from "../learning/repository";
import type { CacheableIntentKind } from "../learning/normalize";
import { JevClient } from "../llm/jev";
import {
  classifyWithJev,
  editalPeloNivelJev,
  JevDecision,
  JevVeredito,
  jevVeredito,
  jevPedeEdital,
  nextSatisfaction,
} from "./jev-router";
import { recordJevShadow, recordSatisfaction, recordAlerta } from "../learning/jev-shadow";
import { avaliarAlerta, contarRepeticoes, ehRespostaAutomatica } from "./jev-alert";
import { consultarDono, MARCADOR_RETOMADA } from "../handoff/owner-consult";
import {
  matriculaOnlineAtiva,
  ehInteresseMatricula,
  MATRICULA_ONLINE_REPLY,
  MATRICULA_ONLINE_VALOR_REPLY,
  MATRICULA_ONLINE_VALOR_DE_NOVO_REPLY,
  MATRICULA_ONLINE_LEMBRETE_REPLY,
} from "../kb/matricula-online";
import { loadActiveDirectResponses, DirectResponse } from "../kb/direct-responses";

export interface ConversationMessage {
  role: string;
  content: string;
}

// Os 5 intents determinísticos que o cache aprendido pode reproduzir. Espelha
// CacheableIntentKind em src/learning/normalize.ts. escalate/soft_redirect/
// ask_llm ficam de fora (sensíveis demais ou ambíguos por natureza).
type CacheableIntent = Extract<
  RoutedIntent,
  {
    kind:
      | "enrollment_info"
      | "enrollment_contact"
      | "unit_info"
      | "document_request"
      | "visit_request";
  }
>;

const CACHEABLE_INTENT_KINDS: ReadonlySet<string> = new Set([
  "enrollment_info",
  "enrollment_contact",
  "unit_info",
  "document_request",
  "visit_request",
]);

function isCacheableIntent(kind: string): boolean {
  return CACHEABLE_INTENT_KINDS.has(kind);
}

export class MessageOrchestrator {
  constructor(
    private llmProvider: LLMProvider,
    private stateRepository: StateRepository,
    private whatsappClient: WhatsAppClient,
    private escalationHandler: EscalationHandler,
    // Opcional: quando ausente (ex.: testes), o aprendizado é simplesmente
    // ignorado e o bot se comporta exatamente como antes.
    private learning?: LearningRepository,
    // Opcional: Jev (TypeSafe) em modo sombra — classifica a mensagem em
    // paralelo e grava ao lado da rota que o regex escolheu. Ausente = no-op.
    private jev?: JevClient,
    // JEV_MODE=live: o Jev veta o bloco fixo que o regex escolheu errado (ver
    // jevVeredito em jev-router.ts). false = só sombra.
    private jevLive: boolean = false
  ) {}

  async processMessage(
    conversationId: string,
    userMessage: string,
    studentId: string
  ): Promise<void> {
    // MODO SOMBRA DO JEV: `trace.route` recebe o rótulo de cada caminho que o
    // fluxo abaixo toma (mesmos ids das rotas do Jev, ver jev-router.ts). O
    // Jev roda em paralelo desde o carregamento do histórico e, no finally, a
    // decisão dele é gravada ao lado do trace — sem mudar a resposta enviada.
    // MODO LIVE: cada portão de resposta fixa pergunta ao `gate` se pode
    // responder. Veto → o portão é pulado e a cascata segue; `trace.vetoed`
    // guarda as rotas que o regex teria mandado.
    const trace = { route: "?", vetoed: [] as string[] };
    let jevPending: Promise<JevDecision | null> | null = null;
    let jevHistory: ConversationMessage[] = [];
    let jevPrevSatisfaction: number | null = null;
    let jevContact: Contact | null = null;
    try {
      logger.info(
        { conversationId, messageLength: userMessage.length },
        "Processing message"
      );

      // Carrega o contato (o webhook já garantiu que ele existe). Usamos pra
      // saber se já tem nome salvo antes de tentar capturar. Falha aqui não
      // derruba a conversa — seguimos com um registro vazio.
      let contact: Contact = {
        wa_id: studentId,
        name: null,
        phone: null,
        bot_paused: false,
        paused_reason: null,
        paused_at: null,
        last_seen_at: null,
      };
      try {
        contact = await this.stateRepository.getOrCreateContact(studentId);
      } catch (err) {
        logger.error({ err, studentId }, "getOrCreateContact falhou — seguindo sem registro");
      }

      // Cliente digitou "reiniciar" (ou variações). Despausa o bot e responde
      // com saudação curta. Esse comando funciona MESMO se o bot estiver
      // pausado — é a porta de saída do cliente. Avaliado ANTES do isBotPaused.
      if (isResumeCommand(userMessage)) {
        logger.info({ studentId, userMessage }, "Resume command detected — unpausing bot");
        try {
          await this.stateRepository.resumeBot(studentId);
        } catch (err) {
          logger.error({ err, studentId }, "Falha ao retomar bot via comando reiniciar");
        }
        const ack =
          "Pronto! Voltamos ao atendimento automático do *Grupo Ideal*. 🤖✨\n" +
          "Como posso te ajudar agora?";
        await this.stateRepository.appendMessage(conversationId, "assistant", ack);
        await this.whatsappClient.sendMessage(studentId, ack);
        return;
      }

      // Histórico carregado uma vez e reusado no fluxo todo (limite, captura de
      // nome, roteamento).
      const history = await this.stateRepository.getHistory(conversationId);
      const conversationHistory: ConversationMessage[] = history.map((msg) => ({
        role: msg.role,
        content: msg.content,
      }));
      if (this.jev) {
        jevHistory = conversationHistory;
        jevPrevSatisfaction = contact.satisfaction ?? null;
        jevContact = contact;
        jevPending = this.classifyWithJev(conversationHistory, userMessage);
      }
      const gate = async (route: string, trocas: readonly string[] = []): Promise<JevVeredito> => {
        if (!this.jevLive || !jevPending) return { acao: "seguir" };
        const v = jevVeredito(route, await jevPending, trocas);
        if (v.acao !== "seguir") {
          trace.vetoed.push(route);
          logger.info({ studentId, regex: route, jev: v }, "Jev live: bloco fixo do regex vetado");
        }
        return v;
      };
      const pode = async (route: string) => (await gate(route)).acao === "seguir";

      // TAG DE UNIDADE: gravada aqui, num ponto só, assim que a unidade é
      // conhecida — pela mensagem atual OU pelo histórico. O webhook também
      // tenta, mas só enxerga a mensagem crua: quando o cliente responde "em
      // qual unidade?" com "Augusto", ou quando a unidade só aparece alguns
      // turnos atrás, era ali que a tag se perdia e o lead ficava órfão, sem
      // chegar na atendente da unidade.
      await this.persistUnitTag(
        studentId,
        detectUnit(userMessage) ?? this.findRecentUnitFromUser(conversationHistory)
      );

      // RESPOSTA AUTOMÁTICA de outro WhatsApp ("não estamos disponíveis no
      // momento..."): não é o cliente falando. Responder só gera outra resposta
      // automática de volta — pingue-pongue que gastava o limite e abria alerta.
      if (ehRespostaAutomatica(userMessage)) {
        trace.route = "auto_resposta";
        logger.info({ studentId }, "Resposta automática de outro WhatsApp — bot não responde");
        return;
      }

      // LIMITE DE RESPOSTAS DO BOT: o bot envia no máximo MAX_BOT_RESPONSES
      // mensagens por sessão (contém o custo de token do Claude). Ao bater o
      // limite, passa pra ATENDIMENTO HUMANO (pausa o bot + avisa no Telegram) e
      // a partir daí fica em silêncio. "reiniciar" recomeça a sessão (o ack de
      // retomada vira o novo marco de contagem). Avaliado ANTES de tudo (menos
      // reiniciar) pra que ATÉ resposta fixa (preço, FAQ, visita) conte no limite.
      const botMsgsThisSession = countSessionBotMessages(history, await getCampaignBodies());
      if (botMsgsThisSession >= MAX_BOT_RESPONSES) {
        trace.route = "limite";
        if (await this.stateRepository.isBotPaused(studentId)) {
          // Handoff do limite já aconteceu → mantém silêncio (humano no controle).
          logger.info({ studentId }, "Pós-limite, já em handoff humano — silêncio");
          return;
        }
        logger.info(
          { studentId, count: botMsgsThisSession },
          "Limite de respostas do bot atingido — passando para atendimento humano"
        );
        await this.escalateToSpecialist(
          conversationId,
          studentId,
          `Limite de ${MAX_BOT_RESPONSES} respostas do bot atingido — passando para atendimento humano`
        );
        return;
      }

      // EIXO (pré-vestibular) + SELETIVAS EIXO 2027 (kb/eixo-seletiva.ts). ANTES
      // da Seletiva Ideal: "seletiva do eixo" casa mentionsSeletiva e viraria o
      // bloco da Seletiva do colégio. Sem gate do Jev: "eixo" escrito não é
      // ambíguo. Bloco fixo (arte + texto) 1x por conversa; pergunta de valor
      // depois dele → valor só na secretaria/coordenador; resto → LLM.
      {
        const eixoNoHistorico = conversationHistory.some(
          (m) => m.role === "assistant" && eixoJaApresentado(m.content)
        );
        const eixoValor =
          isPriceOrMaterialQuestion(userMessage) &&
          (isEixoQuestion(userMessage) ||
            (eixoNoHistorico && !detectUnit(userMessage) && !mentionsSeletiva(userMessage)));
        if (isEixoQuestion(userMessage) || eixoValor) {
          trace.route = eixoValor ? "eixo_valor" : "eixo";
          try {
            await this.stateRepository.setContactTag(studentId, "eixo");
          } catch (err) {
            logger.warn({ err, studentId }, "Falha ao gravar a tag eixo");
          }
          if (await this.stateRepository.isBotPaused(studentId)) return;
          const jaFoi = (c: string) => conversationHistory.some((m) => m.role === "assistant" && m.content === c);
          if (!eixoNoHistorico) {
            logger.info({ studentId }, "Eixo — arte + resposta fixa");
            const reply = eixoReply();
            if (eixoSeletivaAberta())
              await this.sendAndRecordArt(conversationId, studentId, EIXO_SELETIVA_ART_URL, EIXO_ART_CAPTION);
            await this.stateRepository.appendMessage(conversationId, "assistant", reply);
            await this.whatsappClient.sendMessage(studentId, reply);
            await this.recordTurnOutcome(userMessage, true);
            return;
          }
          if (eixoValor && !jaFoi(EIXO_VALOR_REPLY)) {
            logger.info({ studentId }, "Eixo — valor só na secretaria/coordenador");
            await this.stateRepository.appendMessage(conversationId, "assistant", EIXO_VALOR_REPLY);
            await this.whatsappClient.sendMessage(studentId, EIXO_VALOR_REPLY);
            await this.recordTurnOutcome(userMessage, true);
            return;
          }
          await this.runLLMFlow(conversationId, studentId, userMessage, conversationHistory);
          return;
        }
      }

      // PASSAPORTE IDEAL = taxa de pré-matrícula (kb/passaporte-ideal.ts). ANTES
      // da Seletiva: "matrícula" + campanha no histórico virava o bloco do
      // resultado. Resposta fixa 1x por conversa; depois o LLM (que tem a mesma
      // informação) responde curto.
      if (isPassaporteIdealQuestion(userMessage) && (await pode("passaporte_ideal"))) {
        trace.route = "passaporte_ideal";
        if (await this.stateRepository.isBotPaused(studentId)) return;
        if (conversationHistory.some((m) => m.role === "assistant" && m.content === PASSAPORTE_IDEAL_REPLY)) {
          await this.runLLMFlow(conversationId, studentId, userMessage, conversationHistory);
          return;
        }
        logger.info({ studentId }, "Passaporte Ideal — resposta fixa");
        await this.stateRepository.appendMessage(conversationId, "assistant", PASSAPORTE_IDEAL_REPLY);
        await this.whatsappClient.sendMessage(studentId, PASSAPORTE_IDEAL_REPLY);
        await this.recordTurnOutcome(userMessage, true);
        return;
      }

      // MATRÍCULA ONLINE DE FIM DE ANO (kb/matricula-online.ts): só nos dois
      // períodos do painel online (24-27/12 e 31/12-03/01). Interesse em
      // matricular → mensagem especial com o link. Pergunta de VALOR → link +
      // "a coordenação te responde" e a dúvida vai NA HORA pro WhatsApp do dono.
      // Antes da regra presencial de valores: com o colégio em recesso, "venha
      // à unidade" não serve. Fora dos períodos, nada disto roda.
      if (matriculaOnlineAtiva() && !mentionsSeletiva(userMessage)) {
        const perguntaValor = isPriceOrMaterialQuestion(userMessage);
        if ((perguntaValor || ehInteresseMatricula(userMessage)) && !(await this.stateRepository.isBotPaused(studentId))) {
          const jaFoi = (c: string) => conversationHistory.some((m) => m.role === "assistant" && m.content === c);
          let reply: string;
          if (perguntaValor) {
            trace.route = "matricula_online_valor";
            reply = jaFoi(MATRICULA_ONLINE_VALOR_REPLY) ? MATRICULA_ONLINE_VALOR_DE_NOVO_REPLY : MATRICULA_ONLINE_VALOR_REPLY;
          } else {
            trace.route = "matricula_online";
            reply = jaFoi(MATRICULA_ONLINE_REPLY) ? MATRICULA_ONLINE_LEMBRETE_REPLY : MATRICULA_ONLINE_REPLY;
          }
          logger.info({ studentId, route: trace.route }, "Matrícula online de fim de ano");
          await this.stateRepository.appendMessage(conversationId, "assistant", reply);
          await this.whatsappClient.sendMessage(studentId, reply);
          if (perguntaValor) {
            await consultarDono(this.whatsappClient, {
              cliente: studentId,
              motivo: "Perguntou VALORES (matrícula online de fim de ano)",
              history: conversationHistory,
              urgente: true,
            });
          }
          await this.recordTurnOutcome(userMessage, true);
          return;
        }
      }

      // SELETIVA ENCERRADA (25/09/2026): todo assunto de Seletiva vira uma de
      // duas respostas fixas (ver kb/seletiva-encerrada.ts). Vem ANTES dos
      // fluxos antigos de Seletiva, do guard de preço ("taxa da seletiva") e das
      // respostas diretas do painel, pra nenhuma resposta velha escapar. Quem
      // não pergunta de resultado ganha o status "agendada" — inclusive com o
      // bot pausado, mas aí o humano é quem responde.
      // EDITAL — resposta à pergunta de segmento ("2", "6º ano", "militar"):
      // manda o arquivo. Antes de tudo da Seletiva, porque "2" sozinho não diz
      // nada e cairia no roteador.
      if (config.seletivaEncerrada) {
        const lastBot = [...conversationHistory].reverse().find((m) => m.role === "assistant");
        const editais =
          lastBot && isSeletivaEditalSegmentoAsk(lastBot.content) ? parseSeletivaEditalSegmento(userMessage) : null;
        if (editais) {
          trace.route = "seletiva_edital";
          if (await this.stateRepository.isBotPaused(studentId)) return;
          await this.replySeletivaEdital(conversationId, studentId, userMessage, conversationHistory, editais);
          return;
        }
      }

      if (config.seletivaEncerrada) {
        let topico = detectSeletivaEncerradaTopic(userMessage, conversationHistory);
        // Live: pedido de edital que o regex não pegou ("manda as regras do
        // teste") — a única rota que o Jev puxa sozinho (ver jevPedeEdital).
        const jevLive = this.jevLive && jevPending ? await jevPending : null;
        if (!topico && jevPedeEdital(jevLive)) topico = "edital";
        // Sem teste pela frente, o edital não serve pra nada: vira "encerrado".
        if (topico === "edital" && !seletivaAgendadaDatas().length) topico = "agendamento";
        // "Não posso nessa data" logo depois da oferta: o Jev lê como
        // continuação e vetaria — a regra já exige a oferta no histórico.
        // Taxa também: o Jev lê como "preço" e vetaria pro guard de valores.
        if (topico && topico !== "outra_data" && topico !== "taxa") {
          // Live: o Jev pode trocar o tópico (agendamento → edital) ou vetar
          // a Seletiva inteira ("desconto pra servidor público?").
          const v = await gate(`seletiva_${topico}`, SELETIVA_ROTAS_JEV);
          if (v.acao === "vetar") topico = null;
          else if (v.acao === "trocar") topico = v.rota.slice("seletiva_".length) as typeof topico;
        }
        if (topico) {
          trace.route = `seletiva_${topico}`;
          // Só quem chegou tarde vira "agendada": quem pergunta do resultado ou
          // do dia da prova já está inscrito.
          if (topico === "agendamento" || topico === "outra_data" || topico === "taxa")
            await this.stateRepository.markSeletivaAgendada(studentId);
          if (await this.stateRepository.isBotPaused(studentId)) {
            logger.info({ studentId, topico }, "Seletiva encerrada — bot pausado, só marcou o status");
            return;
          }
          if (topico === "edital") {
            // Segmento pela mensagem, pelos últimos turnos do cliente ou pelo
            // Jev; sem nenhum, pergunta antes de mandar o arquivo.
            const recentUserText = conversationHistory
              .filter((m) => m.role === "user")
              .slice(-4)
              .map((m) => m.content)
              .join("\n");
            const pelaConversa = pickSeletivaEditais(userMessage) ?? pickSeletivaEditais(recentUserText);
            const peloJev = editalPeloNivelJev(jevLive);
            await this.replySeletivaEdital(
              conversationId,
              studentId,
              userMessage,
              conversationHistory,
              pelaConversa ?? (peloJev ? [peloJev] : null)
            );
            return;
          }
          const reply =
            topico === "resultado_nao_recebido"
              ? seletivaNaoRecebidoReply()
              : topico === "resultado"
              ? seletivaResultadoReply()
              : topico === "prova"
                ? SELETIVA_PROVA_DIA_REPLY
                : topico === "outra_data"
                  ? seletivaOutraDataReply(testeOferecidoNoHistorico(conversationHistory)) ?? seletivaAgendamentoReply()
                  : topico === "taxa"
                    ? seletivaTaxaReply() ?? seletivaAgendamentoReply()
                    : seletivaAgendamentoReply();
          // RAIZ DE BUG (26/09, cliente recebeu o bloco 3x seguidas): resposta
          // fixa sai UMA vez por conversa. Se ela já foi mandada, a próxima
          // dúvida ("Ela tem identidade?") vai pro LLM, que tem os mesmos dados
          // (dadosColegio) e responde curto. Não cai nos fluxos antigos.
          if (conversationHistory.some((m) => m.role === "assistant" && m.content === reply)) {
            logger.info({ studentId, topico }, "Seletiva encerrada — resposta fixa já enviada, segue pro LLM");
            await this.runLLMFlow(conversationId, studentId, userMessage, conversationHistory);
            return;
          }
          logger.info({ studentId, topico }, "Seletiva encerrada — resposta fixa");
          await this.stateRepository.appendMessage(conversationId, "assistant", reply);
          await this.whatsappClient.sendMessage(studentId, reply);
          await this.recordTurnOutcome(userMessage, true);
          return;
        }
      }

      // Dúvida de PAGAMENTO de taxas/mensalidade ou prova de SEGUNDA CHAMADA:
      // resolvido na *secretaria* da unidade (com o telefone dela). Avaliado
      // ANTES do guard de preço porque "pagamento de taxa" contém "taxa" e
      // cairia no fluxo de valores — mas aqui a intenção é PROCESSO (como/onde
      // pagar, 2ª chamada), não o valor em si.
      // Confirmação de pagamento da INSCRIÇÃO da Seletiva → leva o comprovante
      // no dia da prova (e, se ainda não pagou, o link da loja). Vem ANTES do
      // fluxo de pagamento porque "pagamento da inscrição" casa com os dois, e
      // aqui o assunto é mais específico: quem pergunta isso não precisa da
      // secretaria, já tem a resposta.
      if (isSeletivaInscricaoPaymentQuestion(userMessage) && (await pode("seletiva_pagamento_inscricao"))) {
        trace.route = "seletiva_pagamento_inscricao";
        const unit = detectUnit(userMessage) ?? this.findRecentUnitFromUser(conversationHistory);
        logger.info({ studentId, unit }, "Confirmação de inscrição da Seletiva — comprovante no dia da prova");
        const reply = buildSeletivaInscricaoStatusReply(unit);
        await this.stateRepository.appendMessage(conversationId, "assistant", reply);
        await this.whatsappClient.sendMessage(studentId, reply);
        await this.softNotifyTeam(
          conversationId,
          studentId,
          `Cliente perguntou sobre PAGAMENTO/CONFIRMAÇÃO da inscrição da Seletiva${unit ? ` (${unit})` : ""}. Mensagem: "${userMessage}"`
        );
        return;
      }

      // CONTEÚDO da prova da Seletiva ("devo estudar o 9º ou o 1º ano?", "o que
      // cai?") → está no EDITAL, na página da Seletiva abaixo dos botões de
      // inscrição. Vem ANTES do guard de preço e do roteador: a frase cita série
      // e cairia em matrícula ("Fundamental 1…"). Ver kb/seletiva-conteudo.ts.
      if (isSeletivaContentQuestion(userMessage) && (await pode("seletiva_edital"))) {
        trace.route = "seletiva_edital";
        const unit = detectUnit(userMessage) ?? this.findRecentUnitFromUser(conversationHistory);
        logger.info({ studentId, unit }, "Conteúdo da prova da Seletiva — edital");
        // Edital pela série da mensagem; sem série, pela dos últimos turnos do
        // cliente; sem nada, os dois editais da Seletiva (regular + Jr).
        const recentUserText = conversationHistory
          .filter((m) => m.role === "user")
          .slice(-4)
          .map((m) => m.content)
          .join("\n");
        const editais =
          pickSeletivaEditais(userMessage) ??
          pickSeletivaEditais(recentUserText) ??
          (["regular", "jr"] as SeletivaEdital[]);
        const reply = buildSeletivaConteudoReply(unit, editais);
        await this.stateRepository.appendMessage(conversationId, "assistant", reply);
        await this.whatsappClient.sendMessage(studentId, reply);
        await this.softNotifyTeam(
          conversationId,
          studentId,
          `Cliente perguntou o CONTEÚDO da prova da Seletiva${unit ? ` (${unit})` : ""}. Mensagem: "${userMessage}"`
        );
        return;
      }

      if (isPaymentOrSegundaChamadaQuestion(userMessage) && (await pode("pagamento"))) {
        trace.route = "pagamento";
        await this.handlePaymentRequest(
          conversationId,
          studentId,
          userMessage,
          detectUnit(userMessage) ?? this.findRecentUnit(conversationHistory)
        );
        return;
      }

      // ORDEM DO COLÉGIO (regra dura): pergunta sobre valor/mensalidade/
      // matrícula/material → SEMPRE resposta presencial fixa. Sem LLM, sem
      // escalação, sem intermediário "coordenação te chama".
      if (isPriceOrMaterialQuestion(userMessage) && (await pode("valores"))) {
        trace.route = "valores";
        logger.info({ studentId }, "Price/material question — sending presential reply");
        const reply = buildPresentialValuesReply(detectUnit(userMessage), userMessage);
        await this.stateRepository.appendMessage(conversationId, "assistant", reply);
        await this.whatsappClient.sendMessage(studentId, reply);
        return;
      }

      // Bot pausado para este contato: NÃO responde. A mensagem do cliente
      // já foi salva no histórico pelo webhook (pro atendente humano ver),
      // então aqui só registramos e saímos. O atendente humano cuida no
      // painel; quando ele clicar "Retomar Bot", o flag volta a 0.
      if (await this.stateRepository.isBotPaused(studentId)) {
        trace.route = "pausado";
        logger.info(
          { studentId },
          "Bot paused for this contact — skipping LLM response"
        );
        return;
      }

      // Captura do nome: se o contato ainda não tem nome salvo e o bot já pediu
      // ("como posso te chamar?"), esta mensagem é a resposta com o nome.
      // Salva no contato pra aparecer no painel. Best-effort — não atrapalha o
      // fluxo se não der pra extrair um nome plausível.
      if (!contact.name) {
        // RAIZ DE BUG (não reintroduzir): antes isto era `history.some(...)` no
        // histórico INTEIRO. Como a saudação inicial ("como posso te chamar?")
        // fica no histórico pra sempre, qualquer mensagem POSTERIOR era testada
        // como nome — e uma frase solta tipo "Oi, estou interessada em uma vaga"
        // virava o "nome" (o bot passava a chamar o cliente de "Estou
        // Interessada"). Só tratamos a mensagem como resposta-ao-nome quando a
        // ÚLTIMA fala do bot foi justamente o pedido do nome (turno imediato).
        const lastAssistant = [...history]
          .reverse()
          .find((m) => m.role === "assistant");
        const greetingAsked =
          !!lastAssistant && /como posso te chamar/i.test(lastAssistant.content);
        if (greetingAsked) {
          const name = extractName(userMessage);
          if (name) {
            try {
              await this.stateRepository.setName(studentId, name);
              contact.name = name;
              logger.info({ studentId, name }, "Nome do contato capturado e salvo");
            } catch (err) {
              logger.error({ err, studentId }, "Falha ao salvar nome do contato");
            }
          }
        }
      }

      // FOLLOW-UP DETERMINÍSTICO DE UNIDADE: o bot acabou de perguntar "de qual
      // unidade?" pra passar um telefone (documento, pagamento ou secretaria) e
      // o cliente respondeu com o nome da unidade. Resolvemos aqui, SEM LLM —
      // senão "Cidade Nova" sozinho cai em ask_llm e o modelo improvisa (era o
      // bug de listar todos os telefones). Fica depois do pause: convo pausada
      // segue em silêncio.
      const pendingAsk = detectPendingUnitAsk(conversationHistory);
      const followUpUnit = pendingAsk ? detectUnit(userMessage) : undefined;
      if (pendingAsk && followUpUnit && (await pode("resposta_unidade"))) {
        trace.route = "resposta_unidade";
        const reply =
          pendingAsk === "seletiva"
            ? buildSeletivaReplyWithUnit(followUpUnit)
            : pendingAsk === "rematricula"
            ? buildRematriculaFollowUpReply(followUpUnit)
            : pendingAsk === "document"
              ? buildDocumentReplyWithUnit(followUpUnit)
              : pendingAsk === "payment"
                ? buildPaymentReplyWithUnit(followUpUnit)
                : pendingAsk === "transfer"
                  ? buildTransferReplyWithUnit(followUpUnit)
                  : buildSecretariaRedirectReply(followUpUnit);
        logger.info({ studentId, pendingAsk, unit: followUpUnit }, "Follow-up de unidade resolvido deterministicamente");
        await this.stateRepository.appendMessage(conversationId, "assistant", reply);
        await this.whatsappClient.sendMessage(studentId, reply);
        await this.recordTurnOutcome(userMessage, true);
        return;
      }

      // Seletiva: perguntamos a unidade e o cliente seguiu no assunto SEM dizer
      // qual ("me manda o link", "não sei ainda"). Regra do colégio: pergunta
      // uma vez e não insiste — manda o link e ele escolhe a unidade na página.
      // Sem isto "me manda o link" caía no link de VISITA e "não sei" no LLM,
      // que repetia a pergunta. Outro assunto ("quanto custa?") segue o fluxo.
      if (pendingAsk === "seletiva" && isSeletivaUnitSkip(userMessage) && (await pode("seletiva_agendamento"))) {
        trace.route = "seletiva_agendamento";
        await this.sendSeletivaLinkSemUnidade(conversationId, studentId, userMessage);
        await this.recordTurnOutcome(userMessage, true);
        return;
      }

      // RESPOSTAS DIRETAS (school_faq): info que o dono cadastrou no painel com
      // gatilho + resposta exata. Se a mensagem bate num gatilho, devolvemos a
      // resposta VERBATIM — sem LLM, que não pode omitir nem negar. Avaliado
      // antes do roteamento pra qualquer assunto novo funcionar sem código.
      // Fica depois do guard de preço (linha ~75) e do pause: a política de
      // valores e o handoff humano continuam tendo prioridade.
      const direct = await matchDirectResponse(userMessage);
      if (direct && (await pode("faq"))) {
        trace.route = "faq";
        logger.info({ studentId }, "Direct response (school_faq) matched — sending verbatim");
        await this.stateRepository.appendMessage(conversationId, "assistant", direct);
        await this.whatsappClient.sendMessage(studentId, direct);
        return;
      }

      // Have we escalated this conversation already? If so, skip escalation
      // routing — let the LLM just keep talking naturally.
      const alreadyEscalated = history.some(
        (m) => m.role === "tool" && m.content.includes("escalate_to_specialist")
      );

      const intent: RoutedIntent = routeIntent(userMessage, false);
      logger.info({ intent: intent.kind }, "Routed intent");
      trace.route = legacyRouteLabel(intent, userMessage);

      // Live: o Jev vetou o caminho do regex → o LLM responde com o contexto.
      // Pula também o cache aprendido, que só reaprenderia o mesmo erro.
      // (humano e fora_escopo nunca são vetados — ver jevVeredito.)
      if (!(await pode(trace.route))) {
        trace.route = "llm_livre";
        await this.runLLMFlow(conversationId, studentId, userMessage, conversationHistory);
        return;
      }

      // Cliente pediu explicitamente um ATENDENTE humano: desativa o bot, avisa o
      // time e manda a mensagem de "já vou chamar um atendente" com a observação
      // do horário de atendimento (seg–sex, 8h–17h). Vem antes do escalate
      // genérico porque a mensagem ao cliente é diferente.
      if (intent.kind === "human_request") {
        await this.handleHumanRequest(conversationId, studentId);
        return;
      }

      // Deterministic path: clear escalation triggers go straight to handoff,
      // unless we already escalated in this conversation.
      if (intent.kind === "escalate" && !alreadyEscalated) {
        await this.escalateToSpecialist(conversationId, studentId, intent.reason);
        return;
      }

      // Soft redirect: tema do colégio que o bot não tem na base (bolsa,
      // desconto, documento, transporte, evento). Redireciona pra secretaria,
      // avisa o time em silêncio e NÃO pausa o bot — o cliente segue
      // conversando normalmente.
      if (intent.kind === "soft_redirect") {
        await this.softRedirectToSecretaria(
          conversationId,
          studentId,
          intent.reason,
          detectUnit(userMessage) ?? this.findRecentUnit(conversationHistory)
        );
        return;
      }

      // Seletiva Ideal 2027 → campanha própria. A unidade é OBRIGATÓRIA antes
      // do link (é ela que grava o unit_tag e direciona o lead pra atendente
      // certa), então sem unidade o bot pergunta em vez de mandar o link.
      if (intent.kind === "seletiva_request") {
        await this.handleSeletivaRequest(
          conversationId,
          studentId,
          userMessage,
          intent.unit,
          conversationHistory
        );
        return;
      }

      // Rematrícula → passo a passo do Portal do Aluno (determinístico), com o
      // telefone da secretaria da unidade no fim. Não é cacheável (fluxo
      // próprio), então tratamos aqui antes do dispatch.
      if (intent.kind === "rematricula_request") {
        await this.handleRematriculaRequest(
          conversationId,
          studentId,
          userMessage,
          intent.unit,
          conversationHistory
        );
        return;
      }

      // Transferência de escola → interesse em VIR pro Ideal. Pergunta a
      // unidade e manda link de visita + telefone da secretaria. Não é
      // cacheável (fluxo próprio), então tratamos aqui antes do dispatch.
      if (intent.kind === "transfer_request") {
        await this.handleTransferRequest(
          conversationId,
          studentId,
          intent.unit,
          conversationHistory
        );
        return;
      }

      // Intents determinísticos cacheáveis (documento, visita, matrícula,
      // contato, unidade): roteados pelo regex com confiança. APRENDEMOS esse
      // mapeamento (frase→intent vira candidata no cache) e despachamos pelo
      // caminho determinístico compartilhado. NÃO confiamos no LLM pra rotear.
      if (isCacheableIntent(intent.kind)) {
        await this.learnFromRegex(userMessage, intent.kind as CacheableIntentKind);
        await this.dispatchCacheableIntent(
          intent as CacheableIntent,
          conversationId,
          studentId,
          userMessage,
          contact,
          conversationHistory
        );
        return;
      }

      // Caso ambíguo (ask_llm). ANTES de gastar uma chamada de LLM, consultamos
      // o cache aprendido: se uma frase parecida já foi roteada com confiança e
      // promovida a 'active', reaproveitamos aquele intent determinístico. Só
      // entra fora da primeira interação (a saudação oficial tem prioridade) e
      // quando o aprendizado está disponível. Best-effort — qualquer erro cai no
      // fluxo de LLM normal.
      const isFirstInteraction = !conversationHistory.some(
        (m) => m.role === "assistant"
      );
      if (!isFirstInteraction && this.learning) {
        let cachedKind: CacheableIntentKind | null = null;
        try {
          cachedKind = await this.learning.lookup(userMessage);
        } catch (err) {
          logger.warn({ err }, "learning.lookup falhou — seguindo pro LLM");
        }
        if (cachedKind) {
          trace.route = legacyRouteLabel(this.buildIntentFromCache(cachedKind, userMessage), userMessage);
          if (!(await pode(trace.route))) cachedKind = null;
        }
        if (cachedKind) {
          logger.info(
            { intent: cachedKind, via: "learning-cache" },
            "Cache aprendido respondeu (LLM evitado)"
          );
          await this.dispatchCacheableIntent(
            this.buildIntentFromCache(cachedKind, userMessage),
            conversationId,
            studentId,
            userMessage,
            contact,
            conversationHistory
          );
          return;
        }
      }

      // Ambiguous case — let the LLM handle it (greetings, name capture,
      // free-form chat after escalation, etc.)
      trace.route = "llm_livre";
      await this.runLLMFlow(
        conversationId,
        studentId,
        userMessage,
        conversationHistory
      );
    } catch (error) {
      logger.error({ error, conversationId }, "Error processing message");
      // Erro tecnico transitorio (timeout, token expirado, rede): notifica
      // Telegram mas NAO pausa o bot — proxima msg do mesmo contato deve ser
      // tentada normalmente assim que o problema for resolvido.
      await this.escalateToSpecialist(
        conversationId,
        studentId,
        `Error processing message: ${error instanceof Error ? error.message : String(error)}`,
        { skipPause: true }
      );
    } finally {
      if (jevPending) {
        const decision = await jevPending;
        await recordJevShadow({
          waId: studentId,
          message: userMessage,
          // Com veto, a rota do regex é a primeira vetada; final é o que saiu.
          legacyRoute: trace.vetoed[0] ?? trace.route,
          finalRoute: this.jevLive ? trace.route : undefined,
          legacyUnit: detectUnit(userMessage) ?? this.findRecentUnitFromUser(jevHistory),
          legacyNivel: detectNivel(userMessage),
          decision,
        });
        // Barra de satisfação do CRM: a leitura desta mensagem entra na média
        // do contato. Vale em qualquer modo do Jev (não muda a resposta).
        if (decision?.satisfacao != null) {
          const media = nextSatisfaction(jevPrevSatisfaction, decision.satisfacao);
          await recordSatisfaction(studentId, media);
          await this.updateAlerta(studentId, userMessage, jevHistory, jevContact, decision, media);
        }
      }
    }
  }

  // ALERTA do CRM (src/worker/jev-alert.ts): abre/atualiza/encerra a faixa
  // "Cliente irritado há X min · motivo" + "Assumir conversa". O estado do bot
  // é relido aqui (e não o do início do turno) porque o próprio turno pode ter
  // pausado — pedido de atendente, limite de respostas — e aí já tem humano.
  private async updateAlerta(
    waId: string,
    userMessage: string,
    history: ConversationMessage[],
    contact: Contact | null,
    decision: JevDecision,
    media: number
  ): Promise<void> {
    try {
      const base = {
        leitura: decision.satisfacao ?? 3,
        media,
        emocao: decision.emocao,
        motivo: decision.motivo,
        repeticoes: contarRepeticoes(history, userMessage),
        alertaAberto: contact?.alert_at != null,
        texto: userMessage,
      };
      let acao = avaliarAlerta({ ...base, botPausado: false });
      if (acao.acao === "abrir" || acao.acao === "atualizar") {
        const pausado = await this.stateRepository.isBotPaused(waId);
        if (pausado) acao = avaliarAlerta({ ...base, botPausado: true });
      }
      await recordAlerta(waId, acao, contact?.name ?? null);
      // Alerta grave novo = situação crítica: o dono fica sabendo na hora.
      if (acao.acao === "abrir") {
        await consultarDono(this.whatsappClient, {
          cliente: waId,
          motivo: `${acao.titulo}: ${acao.motivo}`,
          // O webhook grava a mensagem antes do orquestrador: ela já está aqui.
          history,
        });
      }
    } catch (err) {
      logger.warn({ err }, "alerta: avaliação falhou (ignorado)");
    }
  }

  // FAQ do painel como opções do Jev. Cache curto por instância warm: evita uma
  // leitura extra do banco a cada mensagem só pra montar a pergunta.
  private faqCache: { rows: DirectResponse[]; at: number } | null = null;

  private async classifyWithJev(
    history: ConversationMessage[],
    userMessage: string
  ): Promise<JevDecision | null> {
    if (!this.jev) return null;
    try {
      if (!this.faqCache || Date.now() - this.faqCache.at > FAQ_CACHE_MS) {
        const rows = await loadActiveDirectResponses();
        this.faqCache = { rows: rows ?? [], at: Date.now() };
      }
      return await classifyWithJev(this.jev, history, userMessage, this.faqCache.rows);
    } catch (err) {
      logger.warn({ err }, "Jev: classificação falhou (ignorado)");
      return null;
    }
  }

  // Despacha os 5 intents determinísticos cacheáveis pelos handlers existentes.
  // Compartilhado entre o caminho do regex (rota confiante) e o do cache
  // aprendido (rota reconstruída a partir de uma frase parecida). O
  // comportamento é IDÊNTICO ao bloco inline anterior — só foi extraído pra não
  // duplicar a lógica nos dois pontos de entrada.
  private async dispatchCacheableIntent(
    intent: CacheableIntent,
    conversationId: string,
    studentId: string,
    userMessage: string,
    contact: Contact,
    conversationHistory: ConversationMessage[]
  ): Promise<void> {
    if (intent.kind === "document_request") {
      await this.handleDocumentRequest(conversationId, studentId, userMessage, intent.unit);
      await this.recordTurnOutcome(userMessage, true);
      return;
    }

    if (intent.kind === "visit_request") {
      await this.handleVisitRequest(conversationId, studentId, intent.unit, conversationHistory);
      await this.recordTurnOutcome(userMessage, true);
      return;
    }

    // Pedido de telefone/secretaria sem unidade: se for sobre Eixo/Pré-Enem/
    // cursinho, responde com o número do coordenador do Eixo (unidade-agnóstico).
    // Caso contrário, pergunta qual unidade.
    if (intent.kind === "enrollment_contact" && !intent.unit) {
      if (EIXO_CONTACT_PATTERN.test(userMessage)) {
        const reply = await getEixoCoordinatorContact();
        await this.stateRepository.appendMessage(conversationId, "assistant", reply);
        await this.whatsappClient.sendMessage(studentId, reply);
        await this.recordTurnOutcome(userMessage, true);
        return;
      }
      const ask =
        "Claro! Temos 3 unidades — me diz qual você prefere que eu te passe o número:\n\n" +
        "🏫 *Batista Campos*\n" +
        "🏫 *Augusto Montenegro*\n" +
        "🏫 *Cidade Nova (Ananindeua)*";
      await this.stateRepository.appendMessage(conversationId, "assistant", ask);
      await this.whatsappClient.sendMessage(studentId, ask);
      await this.recordTurnOutcome(userMessage, true);
      return;
    }

    // Pedido de telefone/secretaria COM unidade conhecida → resposta
    // DETERMINÍSTICA com o telefone do CÓDIGO (UNIT_SECRETARIA_PHONE), sem LLM
    // e sem ler o banco. RAIZ DE BUG: antes isso caía no get_enrollment_contact
    // (tabela school_contacts), então um número desatualizado no Supabase fazia
    // o bot mandar telefone errado mesmo com o código já corrigido. A fonte da
    // verdade do telefone da unidade é o código.
    if (intent.kind === "enrollment_contact" && intent.unit) {
      const reply = buildContactReplyWithUnit(intent.unit);
      await this.stateRepository.appendMessage(conversationId, "assistant", reply);
      await this.whatsappClient.sendMessage(studentId, reply);
      await this.recordTurnOutcome(userMessage, true);
      return;
    }

    // enrollment_info COM nível concreto → resposta determinística por template,
    // sem chamar o LLM (a tool já devolve texto fixo). Sinal vago segue no fluxo
    // de tool (runDeterministicToolFlow), que é a válvula pra palavra-chave que
    // disparou por engano.
    if (intent.kind === "enrollment_info" && intent.nivel) {
      await this.handleEnrollmentInfo(conversationId, studentId, userMessage, intent, contact.name, conversationHistory);
      await this.recordTurnOutcome(userMessage, true);
      return;
    }

    // "Quero saber da matrícula" sem série: resposta fixa de matrícula + visita,
    // 1x por conversa (depois o fluxo de tool/LLM responde a dúvida seguinte).
    if (intent.kind === "enrollment_info" && MATRICULA_INTERESSE.test(userMessage) && !intent.escalateAfter) {
      const reply = buildMatriculaReply(intent.unit ?? this.findRecentUnit(conversationHistory));
      if (!conversationHistory.some((m) => m.role === "assistant" && m.content === reply)) {
        await this.stateRepository.appendMessage(conversationId, "assistant", reply);
        await this.whatsappClient.sendMessage(studentId, reply);
        await this.recordTurnOutcome(userMessage, true);
        return;
      }
    }

    await this.runDeterministicToolFlow(
      conversationId,
      studentId,
      userMessage,
      intent,
      conversationHistory
    );
  }

  // Registra que o regex roteou (com confiança) essa frase pra um intent
  // cacheável → cria/atualiza a entrada como candidata. Best-effort: nunca
  // derruba o atendimento.
  private async learnFromRegex(message: string, kind: CacheableIntentKind): Promise<void> {
    if (!this.learning) return;
    try {
      await this.learning.recordObservation(message, kind);
    } catch (err) {
      logger.warn({ err }, "learning.recordObservation falhou (ignorado)");
    }
  }

  // Registra o desfecho do turno (positivo = sem deflexão/escalação). Promove
  // candidata→ativa quando os limiares batem; negativo rebaixa ativa. No-op se
  // o aprendizado não estiver disponível ou a frase nunca tiver sido observada.
  private async recordTurnOutcome(message: string, positive: boolean): Promise<void> {
    if (!this.learning) return;
    try {
      await this.learning.recordOutcome(message, positive);
    } catch (err) {
      logger.warn({ err }, "learning.recordOutcome falhou (ignorado)");
    }
  }

  // Reconstrói um RoutedIntent a partir de um acerto do cache: o cache guarda só
  // o TIPO de intent, então re-derivamos nível/unidade da própria mensagem com
  // os mesmos detectores do roteador.
  private buildIntentFromCache(kind: CacheableIntentKind, message: string): CacheableIntent {
    const unit = detectUnit(message);
    switch (kind) {
      case "enrollment_info":
        return { kind, nivel: detectNivel(message), unit };
      case "enrollment_contact":
        return { kind, unit };
      case "unit_info":
        return { kind, unit };
      case "document_request":
        return { kind, unit };
      case "visit_request":
        return { kind, unit };
    }
  }

  // Runs the deterministic path: call the chosen tool ourselves, then ask the
  // LLM (without tools, with a phrasing-only system prompt) to write a
  // natural-sounding reply using the result.
  private async runDeterministicToolFlow(
    conversationId: string,
    studentId: string,
    userMessage: string,
    intent: Extract<RoutedIntent, { kind: "enrollment_info" | "enrollment_contact" | "unit_info" }>,
    conversationHistory: ConversationMessage[]
  ): Promise<void> {
    const toolName =
      intent.kind === "enrollment_info"
        ? "get_enrollment_info"
        : intent.kind === "unit_info"
        ? "get_unit_info"
        : "get_enrollment_contact";
    let args: Record<string, unknown> = {};
    if (intent.kind === "enrollment_info") {
      if (intent.nivel) args.nivel = intent.nivel;
      if (intent.unit) args.unit = intent.unit;
    } else if (intent.kind === "unit_info" && intent.unit) {
      args = { unit: intent.unit };
    } else if (intent.kind === "enrollment_contact" && intent.unit) {
      args = { assunto: intent.unit };
    }

    let toolResult: string;
    try {
      toolResult = await executeKBTool(toolName, args);
    } catch (e) {
      logger.error({ error: e, toolName }, "Deterministic tool execution failed");
      await this.escalateToSpecialist(
        conversationId,
        studentId,
        `Tool ${toolName} failed for: ${userMessage}`
      );
      return;
    }

    if (/n[ãa]o\s+encontrado/i.test(toolResult)) {
      await this.escalateToSpecialist(
        conversationId,
        studentId,
        `Level requested not found. Mensagem: "${userMessage}"`
      );
      return;
    }

    await this.stateRepository.appendMessage(
      conversationId,
      "tool",
      `Tool ${toolName} result: ${toolResult}`
    );

    const updatedHistory = await this.stateRepository.getHistory(conversationId);
    const updatedConv: ConversationMessage[] = updatedHistory.map((m) => ({
      role: m.role,
      content: m.content,
    }));

    const escalateAfter =
      intent.kind === "enrollment_info" ? intent.escalateAfter : undefined;
    const phrasingPrompt = buildPhrasingSystemPrompt(escalateAfter);

    let reply = "";
    try {
      const r = await this.llmProvider.generateMessage(userMessage, updatedConv, [], {
        systemPromptOverride: phrasingPrompt,
        flow: escalateAfter ? "phrasing+escalateAfter" : "phrasing",
      });
      reply = sanitizeReply(r.message?.trim() ?? "");
    } catch (e) {
      logger.error({ error: e }, "LLM phrasing call failed — using raw tool output");
    }

    if (!reply) reply = toolResult;

    // Rede de segurança: se o LLM escapou e deu uma resposta de deflexão,
    // REESCREVEMOS. Mas o texto certo depende do TEMA: pergunta de valor vira
    // a resposta presencial; qualquer outra dúvida vira o redirect pra
    // secretaria (NUNCA mandamos resposta de preço pra pergunta que não é de
    // preço). O cliente nunca vê a deflexão crua.
    const deflected = isDeflectionReply(reply);
    if (deflected) {
      reply = isPriceOrMaterialQuestion(userMessage)
        ? buildPresentialValuesReply(detectUnit(userMessage), userMessage)
        : buildSecretariaRedirectReply(detectUnit(userMessage) ?? this.findRecentUnit(conversationHistory));
      logger.warn({ tema: isPriceOrMaterialQuestion(userMessage) ? "preço" : "outro" }, "LLM produced deflection text — overriding");
    }

    await this.stateRepository.appendMessage(conversationId, "assistant", reply);
    await this.whatsappClient.sendMessage(studentId, reply);

    // After answering the primary question, SOFT-redirect the off-scope part
    // of a mixed-intent message (desconto, transporte, etc.) — avisa o time
    // em silêncio, sem pausar nem mandar handoff pro cliente.
    if (escalateAfter) {
      await this.softNotifyTeam(conversationId, studentId, escalateAfter);
    } else if (deflected) {
      // Bot tropeçou e redirecionou pra secretaria: avisa o time em silêncio.
      await this.softNotifyTeam(
        conversationId,
        studentId,
        `Bot redirecionou para secretaria. Pergunta original: "${userMessage}"`
      );
    }

    // Desfecho pro aprendizado: deflexão = negativo (rebaixa/não promove),
    // resposta limpa = positivo. É o sinal que decide se uma frase candidata
    // vira mapeamento ativo do cache.
    await this.recordTurnOutcome(userMessage, !deflected);

    void conversationHistory;
  }

  // Resposta determinística de matrícula (enrollment_info com nível concreto):
  // monta o texto por template e envia, SEM tool e SEM LLM. Se a mensagem trazia
  // um tema off-scope junto (escalateAfter), avisa o time em silêncio depois —
  // mesmo comportamento do fluxo antigo, só que sem o custo do fraseamento.
  private async handleEnrollmentInfo(
    conversationId: string,
    studentId: string,
    userMessage: string,
    intent: Extract<RoutedIntent, { kind: "enrollment_info" }>,
    name: string | null,
    conversationHistory: ConversationMessage[]
  ): Promise<void> {
    // Se a unidade não veio na mensagem atual ("Jardim I"), reaproveita a que o
    // cliente já disse antes ("Cidade Nova") — assim o bot não re-pergunta a
    // unidade que ele mesmo já sabia. Sem isto, a pessoa era obrigada a repetir.
    const unit = intent.unit ?? this.findRecentUnit(conversationHistory);
    const reply = buildEnrollmentReply({
      nivel: intent.nivel,
      unit,
      name,
      asksSchedule: SCHEDULE_KEYWORDS.test(userMessage),
      escalateAfter: intent.escalateAfter,
    });
    await this.stateRepository.appendMessage(conversationId, "assistant", reply);
    await this.whatsappClient.sendMessage(studentId, reply);
    if (intent.escalateAfter) {
      await this.softNotifyTeam(conversationId, studentId, intent.escalateAfter);
    }
  }

  // Pure-chat path for ambiguous messages (greetings, name capture, small
  // talk between tool-driven turns). We deliberately pass NO tools — the
  // intent router is responsible for every tool-triggering case, so anything
  // that reaches here should be plain conversation.
  private async runLLMFlow(
    conversationId: string,
    studentId: string,
    userMessage: string,
    conversationHistory: ConversationMessage[]
  ): Promise<void> {
    // First contact — bypass the LLM entirely and send the official formal
    // greeting. Avoids any risk of the model drifting from the script and
    // saves a token round-trip on every new conversation.
    const isFirstInteraction = !conversationHistory.some(
      (m) => m.role === "assistant"
    );
    if (isFirstInteraction) {
      const greeting =
        "Olá! Aqui é o atendimento oficial do *Grupo Ideal* 🎓✨\n" +
        "É um prazer falar com você! Estamos prontos pra te ajudar com informações sobre nossas turmas, unidades e o processo de matrícula 2027.\n\n" +
        "Pra começar, como posso te chamar? 😊";
      await this.stateRepository.appendMessage(conversationId, "assistant", greeting);
      await this.whatsappClient.sendMessage(studentId, greeting);
      return;
    }

    const chatPrompt = buildChatSystemPrompt();
    const response = await this.llmProvider.generateMessage(
      userMessage,
      conversationHistory,
      [],
      { systemPromptOverride: chatPrompt, flow: "chat" }
    );

    let reply = sanitizeReply(response.message?.trim() ?? "");
    if (!reply) {
      // Empty reply on an ambiguous-but-pure-chat message means something
      // unusual — escalate so the client gets a human, not silence.
      await this.escalateToSpecialist(
        conversationId,
        studentId,
        `LLM gave empty reply to ambiguous message: "${userMessage}"`
      );
      return;
    }

    // Rede de segurança: se o LLM produziu deflexão, sobrescreve. Pergunta de
    // valor → resposta presencial fixa; qualquer outra → redirect pra
    // secretaria (nunca resposta de preço pra pergunta que não é de preço).
    const deflected = isDeflectionReply(reply);
    if (deflected) {
      reply = isPriceOrMaterialQuestion(userMessage)
        ? buildPresentialValuesReply(detectUnit(userMessage), userMessage)
        : buildSecretariaRedirectReply(detectUnit(userMessage) ?? this.findRecentUnit(conversationHistory));
      logger.warn({ tema: isPriceOrMaterialQuestion(userMessage) ? "preço" : "outro" }, "LLM produced deflection text — overriding");
    }

    await this.stateRepository.appendMessage(conversationId, "assistant", reply);
    await this.whatsappClient.sendMessage(studentId, reply);

    // Avisa o time no Telegram em silêncio que o bot redirecionou pra
    // secretaria (não pausa, não manda handoff pro cliente).
    if (deflected) {
      await this.softNotifyTeam(
        conversationId,
        studentId,
        `Bot redirecionou para secretaria. Pergunta original: "${userMessage}"`
      );
    }
  }

  // Soft redirect: o cliente perguntou algo do colégio que o bot não tem na
  // base (bolsa, desconto, documento, transporte, evento). Não é handoff: a
  // gente aponta pra secretaria, mantém o bot ATIVO e só avisa o time em
  // silêncio. O cliente segue podendo conversar.
  private async softRedirectToSecretaria(
    conversationId: string,
    studentId: string,
    reason: string,
    unit?: string
  ): Promise<void> {
    const reply = buildSecretariaRedirectReply(unit);
    await this.stateRepository.appendMessage(conversationId, "assistant", reply);
    await this.whatsappClient.sendMessage(studentId, reply);
    await this.softNotifyTeam(conversationId, studentId, reason);
  }

  // Necessidade documental (boletim, histórico, declaração, atestado, 2ª via,
  // transferência): feito na SECRETARIA da unidade. Se o cliente já disse a
  // unidade, mandamos o telefone dela direto; senão perguntamos qual unidade
  // pra passar o número certo. Sempre avisa o time em silêncio, sem pausar.
  private async handleDocumentRequest(
    conversationId: string,
    studentId: string,
    userMessage: string,
    unit?: string
  ): Promise<void> {
    const reply = unit
      ? buildDocumentReplyWithUnit(unit)
      : DOCUMENT_ASK_UNIT_REPLY;
    await this.stateRepository.appendMessage(conversationId, "assistant", reply);
    await this.whatsappClient.sendMessage(studentId, reply);
    await this.softNotifyTeam(
      conversationId,
      studentId,
      `Necessidade documental (secretaria). Mensagem: "${userMessage}"`
    );
  }

  // Pagamento de taxas/mensalidade ou prova de SEGUNDA CHAMADA: resolvido na
  // secretaria da unidade. Se o cliente já disse a unidade, manda o telefone
  // dela direto; senão pergunta qual. Avisa o time em silêncio, sem pausar.
  private async handlePaymentRequest(
    conversationId: string,
    studentId: string,
    userMessage: string,
    unit?: string
  ): Promise<void> {
    const reply = unit
      ? buildPaymentReplyWithUnit(unit)
      : PAYMENT_ASK_UNIT_REPLY;
    await this.stateRepository.appendMessage(conversationId, "assistant", reply);
    await this.whatsappClient.sendMessage(studentId, reply);
    await this.softNotifyTeam(
      conversationId,
      studentId,
      `Dúvida de pagamento / 2ª chamada (secretaria). Mensagem: "${userMessage}"`
    );
  }

  // Pedido de visita / link de agendamento: resposta DETERMINÍSTICA com o link
  // da unidade. Se a unidade não veio na mensagem atual, procura no histórico
  // recente (cliente disse "Cidade Nova" e na mensagem seguinte só "tem link?").
  // Sem LLM e sem pausar o bot — visita é lead quente, então avisa o time.
  private async handleVisitRequest(
    conversationId: string,
    studentId: string,
    unit: string | undefined,
    conversationHistory: ConversationMessage[]
  ): Promise<void> {
    const resolvedUnit = unit ?? this.findRecentUnit(conversationHistory);
    const reply = resolvedUnit
      ? buildVisitReplyWithUnit(resolvedUnit)
      : VISIT_ASK_UNIT_REPLY;
    await this.stateRepository.appendMessage(conversationId, "assistant", reply);
    await this.whatsappClient.sendMessage(studentId, reply);
    await this.softNotifyTeam(
      conversationId,
      studentId,
      `Cliente quer agendar VISITA${resolvedUnit ? ` (${resolvedUnit})` : ""}.`
    );
  }

  // Transferência de escola: interpretada como interesse em VIR pro Ideal. Se o
  // cliente já disse a unidade (na mensagem ou no histórico), manda o link de
  // visita + telefone da secretaria daquela unidade; senão pergunta qual. Sem
  // LLM e sem pausar o bot — é lead quente, então avisa o time em silêncio.
  private async handleTransferRequest(
    conversationId: string,
    studentId: string,
    unit: string | undefined,
    conversationHistory: ConversationMessage[]
  ): Promise<void> {
    const resolvedUnit = unit ?? this.findRecentUnit(conversationHistory);
    const reply = resolvedUnit
      ? buildTransferReplyWithUnit(resolvedUnit)
      : TRANSFER_ASK_UNIT_REPLY;
    await this.stateRepository.appendMessage(conversationId, "assistant", reply);
    await this.whatsappClient.sendMessage(studentId, reply);
    await this.softNotifyTeam(
      conversationId,
      studentId,
      `Cliente quer TRANSFERÊNCIA / vir pro Ideal${resolvedUnit ? ` (${resolvedUnit})` : ""}.`
    );
  }

  // Rematrícula (aluno que já estuda aqui): o processo é 100% online, pelo
  // Portal do Aluno. Mandamos o passo a passo completo e, no fim, o telefone da
  // secretaria da unidade — se ela ainda não é conhecida, perguntamos qual (o
  // follow-up determinístico de unidade fecha o ciclo). Sem LLM e sem pausar o
  // bot; o time só é avisado em silêncio.
  private async handleRematriculaRequest(
    conversationId: string,
    studentId: string,
    userMessage: string,
    unit: string | undefined,
    conversationHistory: ConversationMessage[]
  ): Promise<void> {
    const resolvedUnit = unit ?? this.findRecentUnit(conversationHistory);

    // Arte da campanha ANTES do texto. Vai como mensagem separada (não como
    // legenda) porque o passo a passo passa dos 1024 caracteres que a Cloud API
    // aceita em caption — como legenda, a mensagem seria rejeitada inteira.
    // Best-effort: se a mídia falhar, o passo a passo é enviado do mesmo jeito.
    if (config.rematriculaArtUrl) {
      await this.sendAndRecordArt(
        conversationId,
        studentId,
        config.rematriculaArtUrl,
        "arte da campanha de rematrícula"
      );
    }

    const reply = buildRematriculaReply(resolvedUnit);
    await this.stateRepository.appendMessage(conversationId, "assistant", reply);
    await this.whatsappClient.sendMessage(studentId, reply);
    await this.softNotifyTeam(
      conversationId,
      studentId,
      `Cliente quer fazer REMATRÍCULA${resolvedUnit ? ` (${resolvedUnit})` : ""}. Mensagem: "${userMessage}"`
    );
  }

  // Seletiva Ideal 2027 (prova de bolsa). A inscrição é por unidade, e a
  // escolha da unidade é o que grava o unit_tag do contato (o webhook detecta o
  // nome da unidade na resposta do cliente) — por isso NUNCA mandamos o link
  // antes de saber a unidade: sem ela o lead fica órfão e não cai pra atendente
  // certa. Com unidade → arte + calendário + link + telefone.
  private async handleSeletivaRequest(
    conversationId: string,
    studentId: string,
    userMessage: string,
    unit: string | undefined,
    conversationHistory: ConversationMessage[]
  ): Promise<void> {
    // Só a unidade dita pelo CLIENTE vale: o menu da própria pergunta ("🏫
    // *Batista Campos*…") fazia a segunda mensagem sobre a Seletiva sair com
    // Batista Campos escolhida sozinha.
    const resolvedUnit = unit ?? this.findRecentUnitFromUser(conversationHistory);

    // Já perguntamos a unidade e o cliente voltou à Seletiva sem dizer qual →
    // não insiste: manda o link (sem repetir arte e calendário).
    if (
      !resolvedUnit &&
      conversationHistory.some((m) => m.role === "assistant" && SELETIVA_ASKED_UNIT.test(m.content))
    ) {
      await this.sendSeletivaLinkSemUnidade(conversationId, studentId, userMessage);
      return;
    }

    // Arte da campanha ANTES do texto, como na rematrícula (o texto passa dos
    // 1024 caracteres que a Cloud API aceita em caption). Best-effort: se a
    // mídia falhar, o texto vai do mesmo jeito.
    if (config.seletivaArtUrl) {
      await this.sendAndRecordArt(
        conversationId,
        studentId,
        config.seletivaArtUrl,
        "arte da Seletiva Ideal 2027"
      );
    }

    const reply = resolvedUnit
      ? buildSeletivaReplyWithUnit(resolvedUnit)
      : SELETIVA_ASK_UNIT_REPLY;
    await this.stateRepository.appendMessage(conversationId, "assistant", reply);
    await this.whatsappClient.sendMessage(studentId, reply);
    await this.softNotifyTeam(
      conversationId,
      studentId,
      `Cliente interessado na SELETIVA IDEAL 2027${resolvedUnit ? ` (${resolvedUnit})` : " (unidade ainda não informada)"}. Mensagem: "${userMessage}"`
    );
  }

  // Link da Seletiva SEM unidade: o cliente não disse qual depois de
  // perguntarmos. Avisa o time como lead de Seletiva sem unidade.
  private async sendSeletivaLinkSemUnidade(
    conversationId: string,
    studentId: string,
    userMessage: string
  ): Promise<void> {
    logger.info({ studentId }, "Seletiva sem unidade — link enviado sem insistir");
    await this.stateRepository.appendMessage(conversationId, "assistant", SELETIVA_REPLY_SEM_UNIDADE);
    await this.whatsappClient.sendMessage(studentId, SELETIVA_REPLY_SEM_UNIDADE);
    await this.softNotifyTeam(
      conversationId,
      studentId,
      `Cliente interessado na SELETIVA IDEAL 2027 não informou a unidade — link enviado. Mensagem: "${userMessage}"`
    );
  }

  // Varre o histórico do mais recente pro mais antigo e devolve a primeira
  // unidade citada — usado pra resolver "tem link?" depois que o cliente já
  // disse de qual unidade estava falando.
  private findRecentUnit(history: ConversationMessage[]): string | undefined {
    for (let i = history.length - 1; i >= 0; i--) {
      const u = detectUnit(history[i]?.content ?? "");
      if (u) return u;
    }
    return undefined;
  }

  // Envia uma arte de campanha e GRAVA no histórico. O registro é o que faz a
  // imagem aparecer no CRM (app e painel leem a tabela de mensagens e montam a
  // bolha a partir de media_type + media_url) — sem ele a arte chegava no
  // WhatsApp do cliente mas sumia do histórico.
  //
  // Best-effort nos dois sentidos: se o envio falhar, NÃO grava (seria uma
  // imagem fantasma que o cliente nunca viu) e o texto segue normalmente.
  private async sendAndRecordArt(
    conversationId: string,
    studentId: string,
    url: string,
    caption: string
  ): Promise<void> {
    try {
      await this.whatsappClient.sendImage(studentId, url);
    } catch (err) {
      logger.error({ err, studentId }, `Falha ao enviar ${caption} — seguindo com o texto`);
      return;
    }
    try {
      await this.stateRepository.appendMessage(conversationId, "assistant", `[${caption}]`, {
        media_type: "image",
        media_url: url,
        media_mime: "image/jpeg",
      });
    } catch (err) {
      logger.warn({ err, studentId }, `Arte enviada mas nao registrada no historico (${caption})`);
    }
  }

  // Mesma varredura do findRecentUnit, mas SÓ nas mensagens do cliente. A tag
  // de unidade não pode sair do texto do bot: a pergunta "em qual unidade?"
  // lista as três e começa por Batista Campos, então varrer o histórico inteiro
  // marcaria BC em qualquer contato que só viu o menu.
  // EDITAL DO TESTE AGENDADO EM ARQUIVO. Sem segmento → pergunta qual (a
  // resposta volta pelo follow-up do processMessage). Com segmento → texto +
  // o PDF de cada edital. Resposta fixa 1x por conversa: pergunta já feita
  // ou edital já mandado → o LLM responde a dúvida.
  private async replySeletivaEdital(
    conversationId: string,
    studentId: string,
    userMessage: string,
    history: ConversationMessage[],
    editais: SeletivaEdital[] | null
  ): Promise<void> {
    const jaFoi = (content: string) => history.some((m) => m.role === "assistant" && m.content === content);
    if (!editais) {
      if (jaFoi(SELETIVA_EDITAL_ASK_SEGMENTO_REPLY)) {
        await this.runLLMFlow(conversationId, studentId, userMessage, history);
        return;
      }
      logger.info({ studentId }, "Edital da Seletiva — perguntando o segmento");
      await this.stateRepository.appendMessage(conversationId, "assistant", SELETIVA_EDITAL_ASK_SEGMENTO_REPLY);
      await this.whatsappClient.sendMessage(studentId, SELETIVA_EDITAL_ASK_SEGMENTO_REPLY);
      await this.recordTurnOutcome(userMessage, true);
      return;
    }
    const pendentes = editais.filter((e) => !jaFoi(editalArquivoCaption(e)));
    if (!pendentes.length) {
      logger.info({ studentId, editais }, "Edital da Seletiva já enviado — segue pro LLM");
      await this.runLLMFlow(conversationId, studentId, userMessage, history);
      return;
    }
    logger.info({ studentId, editais: pendentes }, "Edital da Seletiva — enviando arquivo");
    const reply = buildSeletivaEditalArquivoReply(pendentes);
    await this.stateRepository.appendMessage(conversationId, "assistant", reply);
    await this.whatsappClient.sendMessage(studentId, reply);
    for (const e of pendentes) await this.sendAndRecordEdital(conversationId, studentId, e);
    await this.recordTurnOutcome(userMessage, true);
  }

  // Mesmo contrato do sendAndRecordArt: grava no histórico (o CRM monta a
  // bolha do arquivo) só se o envio deu certo. Falhou → manda o link.
  private async sendAndRecordEdital(conversationId: string, studentId: string, e: SeletivaEdital): Promise<void> {
    const arq = SELETIVA_EDITAIS_ARQUIVO[e];
    try {
      await this.whatsappClient.sendDocument(studentId, arq.url, arq.filename);
    } catch (err) {
      logger.error({ err, studentId, edital: e }, "Falha ao enviar o arquivo do edital — mandando o link");
      const link = `📄 Edital ${arq.segmento}: ${arq.url}`;
      await this.stateRepository.appendMessage(conversationId, "assistant", link);
      await this.whatsappClient.sendMessage(studentId, link);
      return;
    }
    try {
      await this.stateRepository.appendMessage(conversationId, "assistant", editalArquivoCaption(e), {
        media_type: "document",
        media_url: arq.url,
        media_mime: SELETIVA_EDITAL_MIME,
        media_filename: arq.filename,
      });
    } catch (err) {
      logger.warn({ err, studentId }, "Edital enviado mas nao registrado no historico");
    }
  }

  private findRecentUnitFromUser(history: ConversationMessage[]): string | undefined {
    for (let i = history.length - 1; i >= 0; i--) {
      const msg = history[i];
      if (msg?.role !== "user") continue;
      const u = detectUnit(msg.content ?? "");
      if (u) return u;
    }
    return undefined;
  }

  // Grava a tag de unidade (AM/BC/CN) do contato. Best-effort: a tag é um selo
  // de triagem no painel, então falha aqui nunca derruba a conversa.
  private async persistUnitTag(studentId: string, unit: string | undefined): Promise<void> {
    const tag = unitAbbrev(unit);
    if (!tag) return;
    try {
      await this.stateRepository.setContactUnitTag?.(studentId, tag);
    } catch (err) {
      logger.warn({ err, studentId, tag }, "Falha ao gravar unit_tag (nao critico)");
    }
  }

  // Aviso silencioso pro time no Telegram: registra no histórico e notifica
  // o grupo, MAS não pausa o bot nem manda "vou pedir pra coordenação" pro
  // cliente. Usado quando o bot redireciona pra secretaria sem virar handoff.
  private async softNotifyTeam(
    conversationId: string,
    studentId: string,
    reason: string
  ): Promise<void> {
    await this.escalateToSpecialist(conversationId, studentId, reason, {
      skipHandoffMessage: true,
      skipPause: true,
    });
  }

  // Cliente pediu pra falar com um atendente humano: desativa o bot (pausa),
  // avisa o time no Telegram e manda UMA mensagem dizendo que o atendente já
  // será chamado — com a observação de que o atendimento humano funciona de
  // segunda a sexta, das 8h às 17h. A mensagem é diferente do handoff genérico
  // (não fala em "coordenação"), então passa por handoffMessageOverride.
  private async handleHumanRequest(
    conversationId: string,
    studentId: string
  ): Promise<void> {
    await this.escalateToSpecialist(
      conversationId,
      studentId,
      "Cliente pediu para falar com um atendente humano",
      { handoffMessageOverride: HUMAN_HANDOFF_REPLY }
    );
  }

  private async escalateToSpecialist(
    conversationId: string,
    studentId: string,
    reason: string,
    opts: {
      skipHandoffMessage?: boolean;
      skipPause?: boolean;
      handoffMessageOverride?: string;
    } = {}
  ): Promise<void> {
    const history = await this.stateRepository.getHistory(conversationId, 5);
    const context = history.map((m) => `${m.role}: ${m.content}`).join("\n");

    // Mark the contact as awaiting human attendance — incrementa o contador
    // "Atendimentos Humanos" no painel. Pulado em erros tecnicos transitorios
    // pra nao deixar o bot mudo permanentemente por uma falha pontual.
    if (!opts.skipPause) {
      try {
        await this.stateRepository.pauseBot(studentId, reason);
      } catch (pauseError) {
        logger.error({ error: pauseError, studentId }, "Failed to mark contact as bot_paused");
      }
    }

    try {
      await this.escalationHandler.escalateToGroup(studentId, reason, context);
      logger.info({ conversationId, studentId }, "Issue escalated to specialist via Telegram");
    } catch (telegramError) {
      logger.error({ error: telegramError }, "Failed to send escalation alert to Telegram (network/credentials error)");
    }
    // Dúvida que foi pro time também vai pro WhatsApp do dono, que pode
    // responder direto (src/handoff/owner-consult.ts). Nunca lança.
    await consultarDono(this.whatsappClient, { cliente: studentId, motivo: reason, history });
    try {
      await this.stateRepository.appendMessage(
        conversationId,
        "tool",
        `Tool escalate_to_specialist result: ${reason}`
      );
      if (!opts.skipHandoffMessage) {
        const handoffMessage =
          opts.handoffMessageOverride ??
          "Vou pedir para a coordenação do Colégio Ideal te responder por aqui mesmo — em instantes alguém do nosso time entra em contato com você. 😊\n\n" +
          "*Para retornar ao atendimento automático, escreva \"reiniciar\".*";
        await this.stateRepository.appendMessage(conversationId, "assistant", handoffMessage);
        if (!config.whatsapp.dryRun) {
          await this.whatsappClient.sendMessage(studentId, handoffMessage);
        } else {
          logger.info({ studentId, dryRun: true }, "WhatsApp notification skipped (DRY_RUN mode)");
        }
      }
    } catch (dbOrWsError) {
      logger.error({ error: dbOrWsError }, "Error recording handoff message in database/WhatsApp client");
    }
  }
}

// Detects when the assistant's reply is a "deflection" to human staff — i.e.
// it didn't actually answer and is punting to coordenação/secretaria. When
// this happens we still want a real escalation to fire (Telegram + counter).
//
// RAIZ DE BUG (não reintroduzir): só pegamos o LLM FINGINDO um handoff humano
// ("vou pedir pra coordenação", "quem te confirma é a secretaria"). NÃO pegamos
// "não tenho essa informação" genérico — isso às vezes é a resposta CORRETA
// (ex: "qual meu nome?" → "não tenho acesso ao seu nome, como te chamo?"). Quando
// pegávamos isso, o bot reescrevia uma fala boa num "fale com a secretaria"
// sem sentido — a resposta estranha do print. O prompt já manda o LLM oferecer
// a secretaria pra dúvidas concretas; essas frases caem nos padrões de punt abaixo.
export function isDeflectionReply(text: string): boolean {
  const t = (text || "").toLowerCase();
  const patterns = [
    /coordena[çc][ãa]o\s+(te|vai|j[áa])/,
    /quem\s+te\s+(confirma|passa|responde)/,
    /vou\s+(pedir|chamar|avisar)\s+(pra|para|a|o)/,
    /j[áa]\s+vou\s+(pedir|chamar|avisar)/,
    /entre\s+em\s+contato\s+com\s+(a|o)\s+(coordena|secretaria|secret)/,
    /pe[çc]o\s+(que|para)\s+(a|o)\s+(coordena|secretaria)/,
    /vou\s+(direcionar|encaminhar|repassar)/,
  ];
  return patterns.some((p) => p.test(t));
}

// Detecta se o cliente está pedindo pra retomar o atendimento automatizado.
// Aceita variações comuns. Case-insensitive, ignora pontuação/acentos.
function isResumeCommand(text: string): boolean {
  const normalized = (text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "") // remove acentos
    .replace(/[^a-z0-9\s]/g, " ")    // remove pontuação
    .replace(/\s+/g, " ")
    .trim();
  const triggers = [
    "reiniciar",
    "reinicia",
    "reset",
    "resetar",
    "restart",
    "reiniciar atendimento",
    "reiniciar conversa",
    "reiniciar bot",
    "voltar ao bot",
    "voltar pro bot",
    "voltar para o bot",
    "voltar bot",
    "voltar para o atendimento automatico",
    "voltar ao atendimento automatico",
    "voltar atendimento",
    "atendimento automatico",
    "modo automatico",
    "ativar bot",
    "chamar bot",
  ];
  // Match exato OR começa com o gatilho seguido de espaço/pontuação
  return triggers.some(
    (t) => normalized === t || normalized.startsWith(t + " ")
  );
}

// Extrai um nome plausível da resposta do cliente à pergunta "como posso te
// chamar?". Aceita "João", "meu nome é João", "me chamo Maria Silva", "sou a
// Ana", "pode me chamar de Zé". Devolve null pra saudações/perguntas/não-nomes
// (ex: "oi", "bom dia", "quero saber o valor"). Exportada pra teste.
export function extractName(raw: string): string | null {
  if (!raw) return null;
  let t = raw.trim();
  // Remove saudação inicial ("oi,", "olá!", "opa") antes do nome.
  t = t.replace(/^(ol[áa]|oi+|opa|e[ai]+|hey|salve)[\s,!.]+/i, "").trim();
  // Remove prefixos comuns de apresentação.
  t = t
    .replace(
      /^(meu\s+nome\s+(?:é|e|eh)\s+|me\s+chamo\s+|pode\s+me\s+chamar\s+de\s+|me\s+chama\s+de\s+|sou\s+(?:o|a)\s+|sou\s+|aqui\s+(?:é|e|eh)\s+(?:o\s+|a\s+)?|nome[:\s]+|é\s+(?:o\s+|a\s+)?|e\s+(?:o\s+|a\s+)?)/i,
      ""
    )
    .trim();
  // Pega de 1 a 3 palavras alfabéticas (acentos, hífen, apóstrofo).
  const m = t.match(/^[\p{L}][\p{L}'’-]*(?:\s+[\p{L}][\p{L}'’-]*){0,2}/u);
  if (!m) return null;
  let name = m[0].trim();
  const firstWord = name
    .split(/\s+/)[0]
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");
  // Palavras que NÃO são nome — se a fala começa com uma delas, não captura.
  const STOP = new Set([
    "sim", "nao", "ok", "obrigado", "obrigada", "valeu", "quero", "queria",
    "preciso", "gostaria", "quanto", "qual", "quais", "tem", "voce", "voces",
    "bom", "boa", "dia", "tarde", "noite", "tudo", "bem", "como", "onde",
    "quando", "porque", "pode", "poderia", "info", "informacao", "informacoes",
    "valor", "valores", "mensalidade", "matricula", "material", "ajuda",
    "ajudar", "nada", "talvez", "ainda", "sei", "entao", "blz", "beleza",
    "certo", "claro", "aham", "uniforme", "horario", "telefone", "numero",
    "oi", "ola", "opa", "ei", "eai", "hey", "salve", "oie", "oii",
    // Verbos/aberturas comuns de quem ainda NÃO disse o nome (frases soltas que
    // chegavam turnos depois da saudação e vazavam pro campo de nome).
    "estou", "esto", "to", "ta", "tava", "vim", "vou", "vendo", "procurando",
    "buscando", "interessado", "interessada", "interesse", "falar", "atendente",
    "atendimento", "humano", "pessoa", "alguem", "duvida", "duvidas", "sobre",
    "vaga", "vagas", "curso", "cursos", "escola", "colegio", "agendar", "visita",
  ]);
  if (STOP.has(firstWord)) return null;
  if (name.replace(/[^\p{L}]/gu, "").length < 2) return null;
  if (name.length > 40) return null;
  // Title-case leve (primeira letra de cada palavra).
  name = name
    .split(/\s+/)
    .map((w) => w.charAt(0).toLocaleUpperCase("pt-BR") + w.slice(1).toLocaleLowerCase("pt-BR"))
    .join(" ");
  return name;
}

// Links de agendamento de visita presencial — um por unidade.
// Chaves casam com os rótulos de UNIT_NAME_PATTERNS no intent-router.
const VISIT_LINKS: Record<string, string> = {
  "Batista Campos":
    "https://grupoideal.com.br?quillbooking_calendar=agendamento-ideal-batista-campos&event=visita-ideal-batista-campos",
  "Augusto Montenegro":
    "https://grupoideal.com.br?quillbooking_calendar=agendamento-ideal-augusto-montenegro&event=visita-ideal-augusto-montenegro",
  "Cidade Nova":
    "https://grupoideal.com.br?quillbooking_calendar=agendamento-ideal-cidade-nova&event=visita-ideal-cidade-nova",
};

// Resposta determinística de visita quando a unidade é conhecida: manda o link
// direto. Sem LLM — garante que o link SEMPRE aparece.
function buildVisitReplyWithUnit(unit: string): string {
  const link = VISIT_LINKS[unit] ?? VISIT_LINKS["Batista Campos"];
  return (
    `Que ótimo que você quer conhecer a gente! 🎉\n\n` +
    `Pra agendar sua visita à unidade *${unit}*, é só clicar no link e escolher o melhor horário:\n` +
    `👉 ${link}\n\n` +
    `Qualquer dúvida, é só chamar aqui! 😊`
  );
}

// Resposta de TRANSFERÊNCIA com a unidade conhecida: transferência é
// interpretada como interesse em VIR pro Ideal, então mandamos o link de visita
// daquela unidade + o telefone da secretaria (pra dúvidas de documentos/vaga).
function buildTransferReplyWithUnit(unit: string): string {
  const link = VISIT_LINKS[unit] ?? VISIT_LINKS["Batista Campos"];
  const phone = secretariaContato(unit);
  return (
    `Que ótimo que você quer vir pro *Colégio Ideal*! 🎉 A transferência é bem tranquila.\n\n` +
    `Na unidade *${unit}*, agende uma visita que a gente te explica tudo:\n` +
    `👉 ${link}\n\n` +
    `📞 E pra dúvidas de documentos/vaga, fale com a secretaria: *${phone}*`
  );
}

// Resposta de TRANSFERÊNCIA sem unidade definida: pergunta qual unidade. A
// primeira frase é a MARCA que detectPendingUnitAsk usa pra reconhecer que o
// bot está esperando a unidade (aí "Cidade Nova" sozinho resolve sem LLM).
const TRANSFER_ASK_UNIT_REPLY =
  "Que ótimo que você quer fazer a transferência pro *Colégio Ideal*! 🎉\n\n" +
  "Pra te passar o link de visita e o contato certinho, me diz de qual unidade você quer:\n" +
  "🏫 *Batista Campos*\n" +
  "🏫 *Augusto Montenegro*\n" +
  "🏫 *Cidade Nova (Ananindeua)*";

// Resposta de visita sem unidade definida: lista os 3 links pra escolher.
const VISIT_ASK_UNIT_REPLY =
  "Que ótimo que você quer conhecer a gente! 🎉\n\n" +
  "Temos 3 unidades — é só clicar no link da que você prefere pra agendar a visita:\n" +
  `🏫 *Batista Campos*: ${VISIT_LINKS["Batista Campos"]}\n` +
  `🏫 *Augusto Montenegro*: ${VISIT_LINKS["Augusto Montenegro"]}\n` +
  `🏫 *Cidade Nova (Ananindeua)*: ${VISIT_LINKS["Cidade Nova"]}`;

// Número do coordenador do Eixo/Pré-Enem — único para todas as unidades.
const EIXO_CONTACT_PATTERN =
  /\b(eixo|pr[ée][-\s]?vestibular|pr[ée][-\s]?enem|cursinho|terceir[ãa]o)\b/i;

async function getEixoCoordinatorContact(): Promise<string> {
  // Tenta buscar no Supabase; cai no número fixo se não achar.
  try {
    const { isSupabaseEnabled, getSupabase } = await import("../db/supabase-client");
    if (isSupabaseEnabled()) {
      const supabase = getSupabase();
      const { data } = await supabase
        .from("school_contacts")
        .select("name, role_title, phone_number")
        .ilike("role_title", "%eixo%")
        .limit(1)
        .single();
      if (data) {
        return `Para dúvidas sobre o *Eixo (Pré-Vestibular/Cursinho)*, fala diretamente com o coordenador — o número é o mesmo pra todas as unidades:\n\n📞 ${data.phone_number}`;
      }
    }
  } catch {
    // fallback abaixo
  }
  return (
    "Para dúvidas sobre o *Eixo (Pré-Vestibular/Cursinho)*, fala diretamente com o coordenador — o número é o mesmo pra todas as unidades:\n\n" +
    "📞 *(91) 99334-4387*"
  );
}

// TURMAS MILITARES. Quem pergunta do Ensino Médio Militar quase sempre pergunta
// junto com valores ("qual a diferença?", "como funciona a rotina?"), e aí a
// pergunta inteira era engolida pelo guard de preço — o cliente saía sem saber
// o que é a turma. Dizemos O QUE É (foco em concurso militar) e mandamos o
// resto pra secretaria: rotina, disciplinas e regras variam e o bot não chuta.
const MILITAR_SIGNAL =
  /(militar|militares|espcex|efomm|ciaba|\bita\b|\bime\b)/i;

const MILITAR_EXPLICACAO =
  "🎖️ O nosso *Ensino Médio Militar* é uma turma focada em *concursos militares* — " +
  "*ITA*, *IME*, *EFOMM*, *CIABA* e *EsPCEx*.\n\n";

const SECRETARIA_HORARIO =
  "\n\nPra qualquer outra dúvida, fala com a *secretaria*: atendimento de " +
  "*segunda a sexta, das 8h às 17h*. 😊";

// Resposta canônica para qualquer pergunta de valor. Centralizada aqui pra
// nunca divergir entre paths (top-level, sanitizer, fallback).
// Quando a unidade é conhecida exibe o link de visita daquela unidade;
// quando não é, mostra os três para o cliente escolher.
// `userMessage` é opcional só pra não quebrar chamadas antigas: quando vem e
// fala de turma militar, a explicação entra antes do recado de valores.
function buildPresentialValuesReply(unit?: string, userMessage?: string): string {
  const militar = !!userMessage && MILITAR_SIGNAL.test(userMessage);
  const antes = militar ? MILITAR_EXPLICACAO : "";
  const depois = militar ? SECRETARIA_HORARIO : "";
  const intro =
    "Os valores de *mensalidade*, *matrícula* e *material didático* nós informamos *somente presencialmente* — " +
    "assim o nosso time consegue te apresentar as melhores condições com calma. 🤝\n\n";

  if (unit && VISIT_LINKS[unit]) {
    return (
      antes +
      intro +
      `Que tal agendar uma visita à unidade *${unit}*? É só clicar no link:\n` +
      `👉 ${VISIT_LINKS[unit]}` +
      valoresSeletivaFecho() +
      depois
    );
  }

  return (
    antes +
    intro +
    "Quer agendar uma visita? Escolha a unidade mais próxima:\n" +
    `🏫 *Batista Campos*: ${VISIT_LINKS["Batista Campos"]}\n` +
    `🏫 *Augusto Montenegro*: ${VISIT_LINKS["Augusto Montenegro"]}\n` +
    `🏫 *Cidade Nova (Ananindeua)*: ${VISIT_LINKS["Cidade Nova"]}` +
    valoresSeletivaFecho() +
    depois
  );
}

// Sinais de pergunta sobre HORÁRIO/turno dentro de uma intenção de matrícula.
// O horário é igual nas 3 unidades, então respondemos direto (sem pedir unidade).
const SCHEDULE_KEYWORDS = /\b(hor[áa]rio|turno|matutino|vespertino|integral)\b/i;

// Resposta DETERMINÍSTICA para enrollment_info quando já temos um nível concreto
// (médio, fundamental, etc.). Substitui a chamada de fraseamento ao Haiku: a tool
// get_enrollment_info já devolve texto fixo (política presencial), então frasear
// com LLM era token gasto à toa. Interpola o nome do cliente quando disponível.
// NÃO é usada para sinais vagos ("aula", "curso" sem série) — esses seguem no
// fluxo LLM, que serve de válvula pra palavras-chave que disparam por engano.
function buildEnrollmentReply(opts: {
  nivel?: string;
  unit?: string;
  name?: string | null;
  asksSchedule: boolean;
  escalateAfter?: string;
}): string {
  const { nivel, unit, name, asksSchedule, escalateAfter } = opts;
  const hi = name ? `Oi ${name}! ` : "";
  const nivelTxt = nivel ? ` no *${nivel}*` : "";

  let reply: string;

  if (asksSchedule) {
    // Horário/turno é igual nas 3 unidades — resposta direta, sem pedir unidade.
    reply =
      `${hi}As aulas começam às *07:30*, com 30 minutos de tolerância — ` +
      `igual nas 3 unidades. 😊\nQuer agendar uma visita pra conhecer a estrutura?`;
  } else if (unit) {
    // Temos a unidade → entrega completa: política presencial + link + telefone.
    reply =
      `${hi}Que bom seu interesse${nivelTxt} na unidade *${unit}*! 🎓\n` +
      `Os valores de mensalidade, matrícula e material são informados ` +
      `*presencialmente* — assim o nosso time te apresenta as melhores condições. 🤝\n\n` +
      `👉 Agende uma visita: ${VISIT_LINKS[unit] ?? VISIT_LINKS["Batista Campos"]}\n` +
      `📞 Ou fale com a secretaria: *${secretariaContato(unit)}*`;
  } else {
    // Sem unidade → pergunta qual (o cliente escolhe pra receber link + telefone).
    reply =
      `${hi}Que bom seu interesse${nivelTxt}! 🎓 Temos 3 unidades — me diz qual ` +
      `fica melhor pra você que eu já te passo a visita e o contato certinho:\n` +
      `🏫 *Batista Campos*\n🏫 *Augusto Montenegro*\n🏫 *Cidade Nova (Ananindeua)*`;
  }

  if (escalateAfter) {
    // Intenção mista (ex.: "tem médio E desconto pra irmão?"): respondemos a
    // matrícula acima e apontamos o tema extra pra secretaria, sem handoff.
    const tema = escalateAfter.replace(/^Pergunta sobre\s*/i, "").split(".")[0].trim();
    reply +=
      `\n\nSobre ${tema}, quem confirma certinho é a *secretaria* — ` +
      `quer que eu te passe o telefone? 😊`;
  }

  // Toda resposta de matrícula termina puxando a Seletiva (desconto de até 50%)
  // — exceto a de horário, que é uma dúvida pontual de quem já é da casa e não
  // combina com oferta de campanha.
  if (!asksSchedule) reply += seletivaCrossSell();

  return reply;
}

// Resposta canônica para temas do colégio que o bot não tem na base (bolsa,
// desconto, documento, transporte, evento) OU quando o LLM tropeçou numa
// dúvida concreta que não é de preço. Aponta pra secretaria e mantém a
// conversa viva — NUNCA é uma resposta de valor. SEM unidade conhecida:
// pergunta DIRETO qual unidade (nunca um sim/não inútil "quer o telefone?").
const SECRETARIA_REDIRECT_REPLY =
  "Essa informação específica quem confirma certinho é a nossa *secretaria* 😊\n\n" +
  "De qual unidade você é? Aí te passo o telefone certinho:\n" +
  "🏫 *Batista Campos*\n" +
  "🏫 *Augusto Montenegro*\n" +
  "🏫 *Cidade Nova (Ananindeua)*";

// Redirect pra secretaria ciente da unidade: se já sabemos a unidade (citada na
// mensagem ou no histórico), passamos o telefone DAQUELA secretaria direto, sem
// perguntar nada. Senão, caímos na pergunta canônica acima.
function buildSecretariaRedirectReply(unit?: string): string {
  if (!unit) return SECRETARIA_REDIRECT_REPLY;
  const phone = secretariaContato(unit);
  return (
    "Essa informação específica quem confirma certinho é a nossa *secretaria* 😊\n\n" +
    `Na *${unit}* é só falar com a secretaria pelo *${phone}* que o nosso time te orienta certinho. 😊`
  );
}

// Qual fluxo de "pergunta de unidade" o bot deixou pendente na ÚLTIMA mensagem.
// Usado pelo follow-up determinístico: se a última fala do bot foi pedir a
// unidade pra passar um telefone, um nome de unidade sozinho na resposta vira a
// resposta certa (sem LLM). Olha SÓ a última mensagem do assistant — se não for
// uma dessas perguntas, devolve null e o fluxo normal de roteamento segue.
type PendingUnitAsk =
  | "document"
  | "payment"
  | "secretaria"
  | "transfer"
  | "rematricula"
  | "seletiva"
  | null;
function detectPendingUnitAsk(history: ConversationMessage[]): PendingUnitAsk {
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role !== "assistant") continue;
    const t = history[i].content;
    // Frase-marca exclusiva da pergunta de unidade da Seletiva. É o turno que
    // fecha o fluxo: a unidade escolhida vira unit_tag e libera o link.
    if (/qual unidade voc[êe] quer fazer a \*?Seletiva/i.test(t)) return "seletiva";
    // Frase-marca exclusiva do passo a passo da rematrícula. Vem antes do check
    // genérico de secretaria porque a pergunta de unidade é a mesma.
    if (/aba \*?Rematr[íi]cula/i.test(t)) return "rematricula";
    if (/Boletim, hist[óo]rico escolar/i.test(t)) return "document";
    if (/Pagamento de taxas/i.test(t)) return "payment";
    // Frase-marca exclusiva do TRANSFER_ASK_UNIT_REPLY.
    if (/fazer a transfer[êe]ncia pro \*?Col[ée]gio Ideal/i.test(t)) return "transfer";
    if (/De qual unidade voc[êe] [ée]\?|me diz qual voc[êe] prefere que eu te passe o n[úu]mero/i.test(t))
      return "secretaria";
    return null;
  }
  return null;
}

// Telefone da secretaria de cada unidade. As chaves casam EXATAMENTE com os
// rótulos que o intent-router devolve em `unit` (UNIT_NAME_PATTERNS).
const UNIT_SECRETARIA_PHONE: Record<string, string> = {
  "Batista Campos": "(91) 3323-5000",
  "Augusto Montenegro": "(91) 3120-3188",
  "Cidade Nova": "(91) 3346-0011",
};

// O horário anda GRUDADO no telefone, em toda mensagem que manda ligar. Sem
// isso o cliente liga no sábado, não é atendido e acha que o número está errado
// — foi exatamente o que aconteceu. Use secretariaContato() em vez de ler o
// UNIT_SECRETARIA_PHONE direto quando o texto vai pro cliente.
const SECRETARIA_HORARIO_CURTO = "seg–sex, 8h às 17h";

function secretariaContato(unit?: string): string {
  const phone = UNIT_SECRETARIA_PHONE[unit ?? ""] ?? "(91) 3323-5000";
  return `${phone} · ${SECRETARIA_HORARIO_CURTO}`;
}

// Resposta de CONTATO quando a unidade é conhecida: passa o telefone fixo
// daquela secretaria direto do CÓDIGO (fonte da verdade), sem LLM e sem banco.
function buildContactReplyWithUnit(unit: string): string {
  const phone = secretariaContato(unit);
  return (
    `O telefone da secretaria da unidade *${unit}* é *${phone}*. 📞\n` +
    `É só ligar que o nosso time te atende certinho! 😊`
  );
}

// Resposta documental quando a unidade já é conhecida: aponta a secretaria e
// passa o telefone DAQUELA unidade.
function buildDocumentReplyWithUnit(unit: string): string {
  const phone = secretariaContato(unit);
  return (
    "Boletim, histórico escolar, declarações e qualquer outro documento são " +
    "emitidos direto na *secretaria* da unidade. 📄\n\n" +
    `Na *${unit}* é só falar com a secretaria pelo *${phone}* que o nosso time te orienta certinho. 😊`
  );
}

// SELETIVA IDEAL 2027 — prova de bolsa. Datas e link oficiais; montados aqui
// (não no LLM) pra data e URL nunca serem "melhoradas" pelo modelo.
const SELETIVA_LANDING_URL = "https://grupoideal.com.br/seletivas2027/";

// Taxa da Seletiva: quem ainda não pagou compra na loja online. O pedido pede
// só o nome do aluno. Link com a variante certa do produto — sem ela a loja cai
// na página genérica.
const SELETIVA_TAXA_URL =
  "https://loja.grupoideal.com.br/products/taxa-seletivas-2027?variant=49205106868443";

const SELETIVA_CALENDARIO =
  "🏆 *SELETIVA IDEAL 2027* — nossa prova de bolsas, com descontos de *até 50%*!\n\n" +
  "📝 Inscrições abertas até *25/09*\n" +
  "📚 Aulas experimentais *gratuitas*, do *6º ano em diante*: *21/09* e *23/09*, " +
  "das *14h às 17h* (sem inscrição à parte — quem se inscreveu na Seletiva já pode ir)\n" +
  "👦 Do *2º ao 5º ano* não tem aula experimental: só a prova, no dia *26/09*\n" +
  "📍 Aulas e prova acontecem na *unidade em que a inscrição foi feita*\n" +
  "🗓️ Prova: *sábado, 26/09*, a partir das *13:30*";

// Com a unidade definida → manda o link da landing e o telefone da secretaria.
// A landing pede a unidade de novo; já sabendo qual é, orientamos a seleção pra
// o cliente não errar (e o unit_tag dele já foi gravado pelo webhook).
function buildSeletivaReplyWithUnit(unit: string): string {
  const phone = secretariaContato(unit);
  return (
    SELETIVA_CALENDARIO +
    "\n\n" +
    `Perfeito, unidade *${unit}*! 🎯 A inscrição é rapidinha, por aqui:\n` +
    `👉 ${SELETIVA_LANDING_URL}\n` +
    `É só selecionar a unidade *${unit}* na página e preencher os dados.\n\n` +
    `Qualquer dúvida, fala com a secretaria da *${unit}* pelo *${phone}*. 😊`
  );
}

// Sem unidade → apresenta a campanha e PERGUNTA a unidade. O link fica pro
// próximo turno de propósito: a escolha da unidade é o que grava o unit_tag e
// direciona o lead pra atendente daquela unidade.
const SELETIVA_ASK_UNIT_REPLY =
  SELETIVA_CALENDARIO +
  "\n\n" +
  "Pra eu te mandar o link de inscrição certinho, em qual unidade você quer fazer a *Seletiva*?\n" +
  "🏫 *Batista Campos*\n" +
  "🏫 *Augusto Montenegro*\n" +
  "🏫 *Cidade Nova (Ananindeua)*";

// Frase-marca da pergunta de unidade da Seletiva (SELETIVA_ASK_UNIT_REPLY e o
// fecho da resposta de conteúdo). A mesma do detectPendingUnitAsk.
const SELETIVA_ASKED_UNIT = /qual unidade voc[êe] quer fazer a \*?Seletiva/i;

// Cliente não disse a unidade depois de perguntarmos → não insistimos: link e
// orientação pra escolher a unidade na própria página. NÃO pode conter a
// frase-marca acima, senão a próxima mensagem cairia de novo neste fluxo.
const SELETIVA_REPLY_SEM_UNIDADE =
  "Claro! 😊 A inscrição na *Seletiva Ideal 2027* é rapidinha, por aqui:\n" +
  `👉 ${SELETIVA_LANDING_URL}\n` +
  "Na página você escolhe a *unidade* onde quer fazer a prova e preenche os dados.\n\n" +
  "Qualquer dúvida, é só me chamar!";

// Resposta SEM unidade à pergunta "em qual unidade?" que ainda é sobre a
// inscrição: pede o link, cita seletiva/inscrição, adia a escolha ("não sei",
// "qualquer uma") ou é curta ("sim", "quero"). Agradecimento/despedida não
// entra (não reenviamos link pra "obrigado"), nem pergunta de outro assunto.
const SELETIVA_CONTINUA =
  /(\blink\b|\bsite\b|p[áa]gina|selet[a-zçãáéíóú]*|inscri|inscrev|\bmand[ae]\b|\benvi[ae]\b|n[ãa]o\s+sei|qualquer|tanto\s+faz|\bdepois\b|decid)/i;
const AGRADECE_OU_DESPEDE =
  /(obrigad|valeu|\btchau\b|at[ée]\s+(logo|mais)|boa\s+noite|bom\s+dia|boa\s+tarde)/i;

export function isSeletivaUnitSkip(text: string): boolean {
  const t = (text || "").trim();
  if (!t || AGRADECE_OU_DESPEDE.test(t)) return false;
  if (SELETIVA_CONTINUA.test(t)) return true;
  return t.split(/\s+/).length <= 3 && !t.includes("?");
}

// Convite de fim de mensagem: toda resposta de MATRÍCULA termina oferecendo a
// Seletiva (é o gancho de desconto que puxa o lead pra campanha). Frase curta e
// sem o link — quem responder "quero" cai no fluxo de seletiva, que pergunta a
// unidade e só então manda o link.
const SELETIVA_CROSS_SELL =
  "\n\n🏆 Ah! Quer saber sobre a *Seletiva Ideal 2027*? " +
  "É a nossa prova de bolsas, com descontos de *até 50%* — é só me dizer que eu te explico. 😉";

// Seletiva encerrada → sem convite (não há mais inscrição pra oferecer).
function seletivaCrossSell(): string {
  return config.seletivaEncerrada ? "" : SELETIVA_CROSS_SELL;
}

// Fecho da resposta de VALOR. Seletiva encerrada: o desconto só aparece pra
// quem pergunta de valor (dono, 07/10) — matrícula/visita não leva Seletiva.
function valoresSeletivaFecho(): string {
  return config.seletivaEncerrada ? `\n\n${seletivaDescontoDica()}` : SELETIVA_CROSS_SELL;
}

// "Quero saber da matrícula" sem série nem valor: matrícula de verdade —
// presencial nas unidades + visita. Nada de Seletiva (print do dono, 07/10:
// o bot respondia matrícula com o bloco do resultado).
const MATRICULA_INTERESSE = /matr[íi]cul/i;

function buildMatriculaReply(unit?: string): string {
  const intro =
    "Que bom que você quer fazer parte do *Colégio Ideal*! 🎓\n\n" +
    `As *matrículas para 2027* são feitas *presencialmente* nas nossas unidades, *${SELETIVA_MATRICULA_HORARIO}*. ` +
    "Lá o nosso time te apresenta tudo com calma: turmas, valores e documentos. 🤝\n\n";
  if (unit && VISIT_LINKS[unit]) {
    return (
      intro +
      `Quer conhecer a unidade *${unit}* antes? Agende uma visita:\n👉 ${VISIT_LINKS[unit]}\n\n` +
      `📞 Ou fale com a secretaria: *${secretariaContato(unit)}*`
    );
  }
  return (
    intro +
    "Quer conhecer a escola antes? Agende uma visita na unidade mais próxima:\n" +
    `🏫 *Batista Campos*: ${VISIT_LINKS["Batista Campos"]}\n` +
    `🏫 *Augusto Montenegro*: ${VISIT_LINKS["Augusto Montenegro"]}\n` +
    `🏫 *Cidade Nova (Ananindeua)*: ${VISIT_LINKS["Cidade Nova"]}`
  );
}

// SELETIVA ENCERRADA: a mensagem é sobre a Seletiva? "resultado" quando o
// cliente quer saber do resultado; "prova" (só até a prova de 26/09 acabar)
// pra dúvida de logística de quem já se inscreveu — portão, documento, local,
// taxa paga, conteúdo; "agendamento" pra quem chegou tarde e pra qualquer
// outra dúvida. Pega também:
//   - resposta à pergunta de unidade antiga ("Batista", "manda o link"), de
//     conversa que começou antes de fechar;
//   - "e o resultado?" sem citar a Seletiva, quando ela apareceu nos últimos
//     turnos.
export function detectSeletivaEncerradaTopic(
  userMessage: string,
  history: ConversationMessage[],
  now: number = Date.now()
): "resultado" | "resultado_nao_recebido" | "prova" | "edital" | "agendamento" | "outra_data" | "taxa" | null {
  // O bot acabou de oferecer uma data de teste e o cliente diz que não pode /
  // pede outra → oferece SÓ a seguinte (dono, 20/10/2026).
  if (isSeletivaOutraDataPedido(userMessage) && testeOferecidoNoHistorico(history)) return "outra_data";
  // "Precisa pagar taxa?" → o teste agendado não tem taxa (dono, 26/10/2026).
  // Antes do guard de preço, que responderia "valores só presencialmente".
  // "A prova tem taxa?" / "o teste agendado é pago?" contam como citar a Seletiva.
  // Só depois da prova de 26/09: antes, a taxa era a da inscrição (paga).
  const posProva = now >= SELETIVA_PROVA_FIM_MS;
  const citaTeste = mentionsSeletiva(userMessage) || /\b(teste|prova)\b/i.test(userMessage);
  if (posProva && citaTeste && isSeletivaTaxaQuestion(userMessage)) return "taxa";
  if (
    posProva &&
    isSeletivaTaxaQuestion(userMessage, true) &&
    history.slice(-6).some((m) => mentionsSeletiva(m.content) || m.content.includes(SELETIVA_AGENDADA_URL))
  )
    return "taxa";
  const conteudo = isSeletivaContentQuestion(userMessage);
  // Pediu o EDITAL ("edital", "o que cai") → link do edital, não o bloco do dia.
  const edital = conteudo || /\bedita(l|is)\b/i.test(userMessage);
  const citaSeletiva =
    mentionsSeletiva(userMessage) || conteudo || isSeletivaInscricaoPaymentQuestion(userMessage);
  // "Perdi a inscrição, ainda dá pra ter desconto?" é de quem chegou tarde.
  const atrasado = isSeletivaAtrasadoQuestion(userMessage) && !/(resultad|e-?mail)/i.test(userMessage);
  const resultado =
    (isSeletivaResultadoQuestion(userMessage) ||
      (now >= SELETIVA_PROVA_FIM_MS && isSeletivaPosResultadoQuestion(userMessage))) &&
    !atrasado;
  const qualResultado = () =>
    isSeletivaResultadoNaoRecebido(userMessage) ? "resultado_nao_recebido" as const : "resultado" as const;
  if (citaSeletiva) {
    if (resultado) return qualResultado();
    if (atrasado) return "agendamento";
    if (edital) return "edital";
    if (now < SELETIVA_PROVA_FIM_MS && isSeletivaProvaDiaQuestion(userMessage)) return "prova";
    return "agendamento";
  }

  // Contexto: a Seletiva apareceu nos últimos turnos — a mensagem da campanha
  // ("A Seletiva Ideal 2027 é amanhã!") fica gravada como fala do bot. Dia de
  // prova (26/09): pais perguntam "o que é preciso levar?" sem dizer
  // "seletiva", e sem isto caía no LLM, que mandava ligar pra secretaria.
  const seletivaNoContexto = history.slice(-12).some((m) => mentionsSeletiva(m.content));
  // Pelo contexto, "matrícula"/"mensalidade" sozinhas NÃO puxam o resultado:
  // é pai querendo matricular (ver isSeletivaPosResultadoContexto).
  const resultadoPeloContexto =
    (isSeletivaResultadoQuestion(userMessage) ||
      (now >= SELETIVA_PROVA_FIM_MS && isSeletivaPosResultadoContexto(userMessage))) &&
    !atrasado;
  if (resultadoPeloContexto && seletivaNoContexto) return qualResultado();
  if (edital && seletivaNoContexto) return "edital";
  if (now < SELETIVA_PROVA_FIM_MS && isSeletivaProvaDiaSemNome(userMessage, seletivaNoContexto)) return "prova";

  if (
    detectPendingUnitAsk(history) === "seletiva" &&
    (detectUnit(userMessage) !== undefined || isSeletivaUnitSkip(userMessage))
  )
    return "agendamento";
  return null;
}

// Passo a passo OFICIAL da rematrícula (Portal do Aluno / TOTVS). Texto único,
// reusado com e sem unidade — os links são dados oficiais do colégio e não podem
// ser reescritos pelo LLM, por isso a resposta é montada aqui.
const REMATRICULA_PORTAL_URL =
  "https://grupoeducacional136937.rm.cloudtotvs.com.br/FrameHTML/Web/App/Edu/PortalEducacional/login/";
const MEU_ARCO_URL = "https://isaac.com.br/meu-isaac-arco";

const REMATRICULA_PASSOS =
  "Que bom que você vai continuar com a gente! 🎓\n" +
  "A *rematrícula* é feita online, pelo Portal do Aluno. É rapidinho:\n\n" +
  `*1.* Acesse o portal do aluno: ${REMATRICULA_PORTAL_URL}\n` +
  "*2.* Faça o login com o *CPF* (login) e a *data de nascimento* (senha) do responsável financeiro. " +
  "⚠️ Digite *só números*, sem pontos, traços ou barras.\n" +
  "*3.* Clique na aba *Rematrícula*.\n" +
  "*4.* Siga as instruções da página, conferindo as informações.\n" +
  "*5.* Leia e assine o *contrato digital*.\n" +
  "*6.* Depois da assinatura, o boleto da taxa de matrícula é enviado para o e-mail cadastrado no sistema em até *10 minutos*. " +
  `O mesmo boleto também pode ser emitido na plataforma *Meu Arco*: ${MEU_ARCO_URL}`;

// Rematrícula com a unidade conhecida → fecha com o telefone da secretaria dela.
// Sem unidade → pergunta qual (o follow-up determinístico devolve o telefone).
function buildRematriculaReply(unit?: string): string {
  if (unit) {
    const phone = secretariaContato(unit);
    return (
      REMATRICULA_PASSOS +
      "\n\n" +
      `Qualquer dúvida no processo, é só falar com a secretaria da *${unit}* pelo *${phone}* que o nosso time te orienta certinho. 😊`
    );
  }
  return (
    REMATRICULA_PASSOS +
    "\n\n" +
    "Se precisar de ajuda, me diz de qual unidade você é que eu te passo o telefone certinho:\n" +
    "🏫 *Batista Campos*\n" +
    "🏫 *Augusto Montenegro*\n" +
    "🏫 *Cidade Nova (Ananindeua)*"
  );
}

// Follow-up da rematrícula: o cliente respondeu só o nome da unidade depois do
// passo a passo. Não repetimos os 6 passos (já estão logo acima na conversa) —
// só entregamos o telefone da secretaria daquela unidade.
function buildRematriculaFollowUpReply(unit: string): string {
  const phone = secretariaContato(unit);
  return (
    `Perfeito! Qualquer dúvida na *rematrícula*, é só falar com a secretaria da *${unit}* ` +
    `pelo *${phone}* que o nosso time te orienta certinho. 📞😊`
  );
}

// Resposta documental sem unidade definida: explica a regra e pergunta de qual
// unidade o cliente precisa pra passar o número certo.
const DOCUMENT_ASK_UNIT_REPLY =
  "Boletim, histórico escolar, declarações e qualquer outro documento são " +
  "emitidos direto na *secretaria* da unidade. 📄\n\n" +
  "De qual unidade você precisa? Aí te passo o telefone certinho:\n" +
  "🏫 *Batista Campos*\n" +
  "🏫 *Augusto Montenegro*\n" +
  "🏫 *Cidade Nova (Ananindeua)*";

// Mensagem enviada quando o cliente pede um ATENDENTE humano: confirma que o
// atendente já vai ser chamado e avisa o horário de atendimento (seg–sex,
// 8h–17h), pra quem manda mensagem fora desse horário não ficar no vácuo. O bot
// é desativado (pausado) nesse mesmo fluxo — "reiniciar" reativa.
const HUMAN_HANDOFF_REPLY =
  "Perfeito! 😊 Já estou chamando um *atendente* do Colégio Ideal pra falar com você por aqui mesmo.\n\n" +
  "⏰ *Importante:* nosso atendimento humano funciona de *segunda a sexta, das 8h às 17h*. " +
  "Se você enviar a mensagem fora desse horário, assim que abrirmos alguém do nosso time te responde por aqui. 🙏\n\n" +
  "*Se quiser voltar ao atendimento automático, é só escrever \"reiniciar\".*";

// Máximo de mensagens que o bot envia por sessão antes de passar pra atendimento
// humano. Contém o custo de token do Claude — ordem do colégio.
const MAX_BOT_RESPONSES = 7;

// Tópicos da Seletiva encerrada que o portão sabe responder: no modo live o
// Jev pode trocar um pelo outro (ex.: agendamento → edital).
const SELETIVA_ROTAS_JEV = [
  "seletiva_resultado",
  "seletiva_resultado_nao_recebido",
  "seletiva_prova",
  "seletiva_edital",
  "seletiva_agendamento",
] as const;

// Validade do cache da school_faq usada pra montar as opções do Jev.
const FAQ_CACHE_MS = 5 * 60 * 1000;

/**
 * Rótulo do caminho que o roteador por regex escolheu, no MESMO vocabulário
 * das rotas do Jev (jev-router.ts) — é o legacy_route do modo sombra.
 */
export function legacyRouteLabel(intent: RoutedIntent, userMessage: string): string {
  switch (intent.kind) {
    case "human_request":
      return "humano";
    case "escalate":
      return "fora_escopo";
    case "soft_redirect":
      return /bolsa|desconto/i.test(intent.reason)
        ? "bolsa_desconto"
        : /alimenta|transporte/i.test(intent.reason)
          ? "transporte_alimentacao"
          : "evento_calendario";
    case "seletiva_request":
      return "seletiva_agendamento";
    case "rematricula_request":
      return "rematricula";
    case "transfer_request":
      return "transferencia";
    case "document_request":
      return "documento";
    case "visit_request":
      return "visita";
    case "enrollment_contact":
      return "contato";
    case "unit_info":
      return "unidade_info";
    case "enrollment_info":
      return !intent.nivel && MATRICULA_INTERESSE.test(userMessage) ? "matricula" : "nivel_info";
    case "ask_llm":
      return "llm_livre";
  }
}

// Conta quantas mensagens o bot já enviou NA SESSÃO ATUAL. A sessão recomeça na
// saudação oficial ("...atendimento oficial...") ou no ack de "reiniciar"
// ("...atendimento automático..."), então "reiniciar" zera o limite naturalmente.
//
// RAIZ DE BUG (não reintroduzir): o disparo em massa grava o texto do modelo no
// histórico como "assistant" (pra aparecer no CRM). Contadas aqui, 7 campanhas
// já estouravam o limite antes de qualquer conversa, e a PRIMEIRA resposta do
// cliente ("Já garanti semana passada!") ia direto pra coordenação — 33 de 33
// pausas por limite em 18-19/12/2026 foram isso. Campanha não é resposta do bot.
export function countSessionBotMessages(
  history: Array<{ role: string; content: string }>,
  campaignBodies: ReadonlySet<string> = new Set()
): number {
  let start = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role === "assistant" && /atendimento\s+(oficial|autom[áa]tico)/i.test(m.content)) {
      start = i;
      break;
    }
    // Dono respondeu pelo WhatsApp e o bot voltou ao automático
    // (owner-consult.ts): sessão nova a partir daqui.
    if (m.role === "tool" && m.content === MARCADOR_RETOMADA) {
      start = i;
      break;
    }
  }
  let count = 0;
  for (let i = start; i < history.length; i++) {
    const m = history[i];
    if (m.role === "assistant" && !campaignBodies.has(m.content)) count++;
  }
  return count;
}

// Textos das campanhas (campanhas.corpo), pra countSessionBotMessages separar
// disparo em massa de resposta do bot. Bate pelo texto, e não por uma marca na
// mensagem, porque o histórico antigo não tem marca nenhuma. Cache de 5 min;
// sem banco ou com erro, volta o último conjunto (ou vazio = regra antiga).
let campaignBodiesCache: { bodies: Set<string>; at: number } | null = null;
async function getCampaignBodies(): Promise<ReadonlySet<string>> {
  if (campaignBodiesCache && Date.now() - campaignBodiesCache.at < CAMPAIGN_BODIES_CACHE_MS) {
    return campaignBodiesCache.bodies;
  }
  try {
    const { isSupabaseEnabled, getSupabase } = await import("../db/supabase-client");
    if (!isSupabaseEnabled()) return new Set();
    const { data, error } = await getSupabase().from("campanhas").select("corpo").not("corpo", "is", null);
    if (error) throw error;
    const bodies = new Set<string>(((data || []) as { corpo: string }[]).map((r) => r.corpo).filter(Boolean));
    campaignBodiesCache = { bodies, at: Date.now() };
    return bodies;
  } catch (error) {
    logger.warn({ error }, "Não consegui ler os textos das campanhas — limite conta tudo");
    return campaignBodiesCache?.bodies ?? new Set();
  }
}
const CAMPAIGN_BODIES_CACHE_MS = 5 * 60 * 1000;

// Detecta dúvida de PAGAMENTO (taxa/mensalidade/boleto) ou de prova de SEGUNDA
// CHAMADA — tudo resolvido na secretaria da unidade. Diferente de
// isPriceOrMaterialQuestion (que é sobre o VALOR): aqui é o PROCESSO de pagar.
// Avaliado ANTES do guard de preço porque "pagamento de taxa" contém "taxa".
export function isPaymentOrSegundaChamadaQuestion(text: string): boolean {
  const t = (text || "").toLowerCase();
  return /(?<!\p{L})(pagamento|pagamentos|boleto|boletos|fatura|faturas|vencimento|venceu|atrasad[ao]|inadimpl|segunda\s+chamada|2[ªa]\s*chamada|forma\s+de\s+pagamento|como\s+(eu\s+)?pago|onde\s+(eu\s+)?pago|como\s+(eu\s+)?fa[çc]o\s+(o\s+)?pagamento)(?!\p{L})/u.test(t);
}

// ── PAGAMENTO DA INSCRIÇÃO DA SELETIVA ──────────────────────────────────────
// Auto-serviço: não há status pra consultar. Inscrito é só levar o comprovante
// no dia da prova, na unidade da inscrição; quem ainda não pagou a taxa compra
// na loja online (SELETIVA_TAXA_URL), com o nome do aluno no pedido.
//
// CUIDADO AO MEXER: três assuntos disputam a palavra "pagamento" —
//   1. VALOR de mensalidade/material  → isPriceOrMaterialQuestion (presencial)
//   2. PAGAR mensalidade/boleto/taxa  → isPaymentOrSegundaChamadaQuestion (secretaria)
//   3. inscrição da Seletiva          → aqui
// Por isso este detector exige DOIS sinais ao mesmo tempo (inscrição/seletiva +
// pagamento-feito/confirmação) e recusa quem cita mensalidade/matrícula/boleto.
// "pagamento" sozinho continua pertencendo ao caso 2.
const SELETIVA_INSCRICAO_SIGNAL =
  /(inscri[çc][ãa]o|inscricao|inscri[çc][õo]es|me\s+inscrevi|inscrevi|selet[a-zçãáéíóú]*|prova\s+de\s+bolsa|concurso\s+de\s+bolsas?)/i;

// "e-?mail" entra aqui porque quem reclama que não recebeu confirmação está
// perguntando a mesma coisa por outro caminho: o e-mail só sai depois que a
// taxa é paga (e do 2º ao 5º ano não existe taxa nem e-mail).
const PAGOU_OU_CONFIRMA_SIGNAL =
  /(paguei|pagamento|pagou|\bpix\b|efetuei|realizei|transferi|comprovante|confirmar|confirma[çc][ãa]o|confirmad[ao]|deu\s+certo|est[áa]\s+tudo\s+certo|status|receberam|recebeu|caiu|e-?mail)/i;

// Quem cita estes assuntos NÃO é inscrição de Seletiva: volta pro fluxo da
// secretaria, que é onde mensalidade/boleto/2ª chamada se resolvem.
const NAO_E_INSCRICAO_SELETIVA =
  /(mensalidade|matr[íi]cula|boleto|fatura|segunda\s+chamada|2[ªa]\s*chamada)/i;

export function isSeletivaInscricaoPaymentQuestion(text: string): boolean {
  const t = text || "";
  if (NAO_E_INSCRICAO_SELETIVA.test(t)) return false;
  return SELETIVA_INSCRICAO_SIGNAL.test(t) && PAGOU_OU_CONFIRMA_SIGNAL.test(t);
}

// Nada de conferir status: quem já se inscreveu só leva o comprovante no dia da
// prova, na unidade em que se inscreveu. Quem ainda não pagou a taxa compra na
// loja online, pondo o nome do ALUNO no pedido.
// Com a unidade conhecida nomeamos a unidade e fechamos com o telefone dela.
// Sem unidade, NÃO listamos os três números (padrão marcado como bug neste
// arquivo): oferecemos passar o telefone se o cliente disser qual é.
function buildSeletivaInscricaoStatusReply(unit?: string): string {
  const ondeProva = unit ? `na *${unit}*` : "na *unidade em que se inscreveu*";
  const fecho = unit
    ? `Qualquer dúvida, a secretaria da *${unit}* atende no ` +
      `*${secretariaContato(unit)}*. 😊`
    : "Se quiser confirmar alguma coisa antes, me diz de qual unidade é a inscrição " +
      "que eu te passo o telefone da secretaria. 😊";
  return (
    "Com a inscrição feita, é só *apresentar o comprovante no dia da prova*, " +
    `${ondeProva}. ✅\n\n` +
    "📧 O e-mail de confirmação chega *depois que a taxa é paga* no site. Se ainda " +
    "não tiver pago, é por aqui:\n" +
    `👉 ${SELETIVA_TAXA_URL}\n` +
    "É só colocar o *nome do aluno* no pedido. 📝\n\n" +
    "👦 *Do 2º ao 5º ano não tem taxa* — nesse caso não vem e-mail nenhum e não " +
    "precisa pagar nada: é só vir fazer a prova. 😉\n\n" +
    fecho
  );
}

// Conteúdo da prova → EDITAL. Diz a regra do próprio edital (item 4.1: a prova
// cobre a série ANTERIOR à que o aluno vai cursar em 2027), manda o PDF da faixa
// de série e a página (o edital fica logo abaixo dos botões de inscrição). Não
// resume o Anexo I: ele é a fonte oficial. Vai mesmo sem unidade — a pergunta é
// sobre conteúdo — e, sem unidade, fecha perguntando qual com a MESMA
// frase-marca do SELETIVA_ASK_UNIT_REPLY, pra "Batista" cair no follow-up.
function buildSeletivaConteudoReply(unit: string | undefined, editais: SeletivaEdital[]): string {
  const soMilitar = editais.length === 1 && editais[0] === "militar";
  const soJr = editais.length === 1 && editais[0] === "jr";
  // O edital Militar não traz a regra da série anterior: só apontamos o edital.
  const abertura = soMilitar
    ? "📚 O *conteúdo da prova* das turmas militares da *Seletiva Ideal 2027* está no *edital*:\n"
    : "📚 Na *Seletiva Ideal 2027*, a prova cobre o conteúdo da *série anterior* à que o aluno vai cursar em 2027 — " +
      (soJr
        ? "por exemplo, quem vai para o *3º ano* estuda o conteúdo do *2º ano*."
        : "por exemplo, quem vai para o *1º ano do Ensino Médio* estuda o conteúdo do *9º ano*.") +
      "\n\nA lista completa está no *Anexo I* do edital — é só procurar a série que o aluno vai cursar em 2027:\n";
  const links = editais
    .map((e) => `📄 Edital ${SELETIVA_EDITAIS[e].label}: ${SELETIVA_EDITAIS[e].url}`)
    .join("\n");
  const pagina = editais.length > 1
    ? "Os editais também ficam na página da Seletiva, logo *abaixo dos botões de inscrição*:\n"
    : "O edital também fica na página da Seletiva, logo *abaixo dos botões de inscrição*:\n";
  const fecho = unit
    ? `Qualquer dúvida, fala com a secretaria da *${unit}* pelo ` +
      `*${secretariaContato(unit)}*. 😊`
    : "E pra eu te orientar na inscrição: em qual unidade você quer fazer a *Seletiva*?\n" +
      "🏫 *Batista Campos*\n" +
      "🏫 *Augusto Montenegro*\n" +
      "🏫 *Cidade Nova (Ananindeua)*";
  return abertura + links + "\n\n" + pagina + `👉 ${SELETIVA_LANDING_URL}\n\n` + fecho;
}

// Registro do arquivo no histórico — também é a marca de "já mandei este".
function editalArquivoCaption(e: SeletivaEdital): string {
  return `[Edital ${SELETIVA_EDITAIS_ARQUIVO[e].segmento}]`;
}

// Texto que acompanha o(s) arquivo(s) do edital do teste agendado. Com teste
// aberto, fecha com a data e o link da inscrição (mesma fonte da resposta de
// agendamento, então a data vira sozinha).
export function buildSeletivaEditalArquivoReply(editais: SeletivaEdital[], now: number = Date.now()): string {
  const segmentos = editais.map((e) => `*${SELETIVA_EDITAIS_ARQUIVO[e].segmento}*`).join(" e ");
  // O edital Militar não traz a regra da série anterior (ver buildSeletivaConteudoReply).
  const anexo = editais.every((e) => e === "militar")
    ? ""
    : "\n\n📚 O conteúdo de cada série está no *Anexo I*: a prova cobre o conteúdo da *série anterior* à que o aluno vai cursar em 2027.";
  const [prox] = proximosTestesAgendados(now);
  const teste = prox
    ? `\n\n📝 Próximo teste agendado: ${testeAgendadoDiaTexto(prox)}, ${SELETIVA_AGENDADA_HORARIOS}. Inscrição: ${SELETIVA_AGENDADA_URL}`
    : "";
  return (
    `Aqui ${editais.length > 1 ? "estão os editais" : "está o edital"} do *teste agendado* da *Seletiva Ideal 2027* — ${segmentos} 👇` +
    anexo +
    teste +
    "\n\nFicou alguma dúvida? É só me perguntar por aqui 😊"
  );
}

// Resposta de pagamento/2ª chamada com a unidade conhecida → telefone dela.
function buildPaymentReplyWithUnit(unit: string): string {
  const phone = secretariaContato(unit);
  return (
    "Pagamento de taxas, mensalidade e prova de *segunda chamada* é resolvido " +
    "direto na *secretaria* da unidade. 💳\n\n" +
    `Na *${unit}*, é só falar com a secretaria pelo *${phone}* que o nosso time te orienta certinho. 😊`
  );
}

// Resposta de pagamento/2ª chamada sem unidade → pergunta qual.
const PAYMENT_ASK_UNIT_REPLY =
  "Pagamento de taxas, mensalidade e prova de *segunda chamada* é resolvido " +
  "direto na *secretaria* da unidade. 💳\n\n" +
  "De qual unidade você precisa? Aí te passo o telefone certinho:\n" +
  "🏫 *Batista Campos*\n" +
  "🏫 *Augusto Montenegro*\n" +
  "🏫 *Cidade Nova (Ananindeua)*";

// Detecta se a mensagem é sobre o VALOR de mensalidade/matrícula/material.
// Quando é, devolvemos a resposta fixa "valores só presencialmente" e nunca
// chamamos LLM nem escalamos — ordem do colégio.
//
// RAIZ DE BUG (não reintroduzir): a palavra "matrícula" SOZINHA NÃO entra aqui.
// "matrícula" tanto é a TAXA (preço) quanto o ATO de se matricular ("como faço
// a matrícula?", "quais documentos pra matrícula?"). Casá-la crua fazia toda
// pergunta de PROCESSO cair no boilerplate de valores — a resposta estranha do
// cliente. Só conta como preço quando há um sinal de custo explícito (valor,
// taxa, preço, quanto custa/é, etc.), que já cobre "valor/taxa da matrícula".
export function isPriceOrMaterialQuestion(text: string): boolean {
  const t = (text || "").toLowerCase();
  // Lookarounds com \p{L} (em vez de \b) porque \b não fecha depois de vogal
  // acentuada — "quanto é" quebraria com \b. As bordas garantem palavra inteira.
  return /(?<!\p{L})(valor|valores|mensalidade|mensalidades|pre[çc]o|pre[çc]os|custo|custa|custam|quanto\s+(custa|fica|sai|paga|[ée]|s[ãa]o)|anuidade|semestralidade|taxa|material\s+did[áa]tico|material\s+escolar|kit\s+escolar)(?!\p{L})/u.test(t);
}

// Identidade e dados oficiais compactos, compartilhados pelos prompts de frase
// e chat. Antes esses blocos eram repetidos (palavreado diferente) nos dois
// fluxos — o conteúdo ia inteiro em CADA chamada LLM. Centralizar aqui (e
// reusar VISIT_LINKS / UNIT_SECRETARIA_PHONE, já definidos acima) corta tokens
// por chamada e impede que telefones/links/endereços divirjam entre fluxos.
const IDENTIDADE_ATENDIMENTO =
  "Você é o atendimento oficial do Colégio Ideal (sem nome próprio — fale em nome do colégio, use 'nós'/'aqui no Colégio Ideal').";

// Função, não constante: a parte da Seletiva muda com a data (seletivaInfoLLM)
// e uma instância da Vercel pode viver de um dia pro outro.
const dadosColegio = () => [
  "DADOS OFICIAIS (use VERBATIM — nunca invente outros):",
  PASSAPORTE_IDEAL_LLM,
  `• Telefones fixos (NUNCA ofereça WhatsApp — o cliente já está no WhatsApp): Batista Campos ${UNIT_SECRETARIA_PHONE["Batista Campos"]} · Augusto Montenegro ${UNIT_SECRETARIA_PHONE["Augusto Montenegro"]} · Cidade Nova/Ananindeua ${UNIT_SECRETARIA_PHONE["Cidade Nova"]}.`,
  `• Secretaria atende ${SECRETARIA_HORARIO_CURTO}. SEMPRE diga o horário junto do telefone, na mesma frase — quem liga fora disso não é atendido e acha que o número está errado.`,
  "• Endereços (dê a rua completa quando perguntarem): Batista Campos — Rua dos Mundurucus, 1412, Batista Campos, Belém-PA · Augusto Montenegro — Rodovia Augusto Montenegro, 130, Parque Verde, Belém-PA · Cidade Nova — Conjunto Cidade Nova II, Av. SN-3, nº 3277 (esq. WE-21), Coqueiro, Ananindeua-PA.",
  `• Links de visita: Batista Campos → ${VISIT_LINKS["Batista Campos"]} · Augusto Montenegro → ${VISIT_LINKS["Augusto Montenegro"]} · Cidade Nova → ${VISIT_LINKS["Cidade Nova"]}.`,
  "• 3 unidades, todas do Maternal ao Pré-Enem: Maternal, Jardim, Fund 1 (1º-5º), Fund 2 (6º-9º), Médio, Pré-Enem (Eixo). Sistema Poliedro. Material/uniforme comprados na escola/malharia. Aulas 07:30 (30 min de tolerância), iguais nas 3 unidades.",
  // Eixo (pré-vestibular): explicação + Seletivas Eixo 2027 (some após 28/11).
  ...eixoLLM().split("\n"),
  // A Seletiva PRECISA estar aqui: sem ela, a regra de "dado concreto fora dos
  // dados acima → a secretaria confirma" fazia o modelo empurrar a campanha pra
  // secretaria (bug real em produção, print do cliente).
  ...(config.seletivaEncerrada
    ? [
        ...seletivaInfoLLM().split("\n"),
      ]
    : [
        `• Taxa da Seletiva: paga na loja online ${SELETIVA_TAXA_URL} (pondo o NOME DO ALUNO no pedido). O e-mail de confirmação só chega DEPOIS do pagamento. Do 2º ao 5º ano NÃO há taxa: não pagam nada, não recebem e-mail e é só comparecer no dia da prova.`,
        `• SELETIVA IDEAL 2027 (prova de bolsa, descontos de ATÉ 50%): inscrições até 25/09 · aulas experimentais gratuitas SÓ DO 6º ANO EM DIANTE, 21/09 e 23/09 das 14h às 17h, SEM inscrição à parte (quem se inscreveu na Seletiva já pode ir) · do 2º ao 5º ano NÃO tem aula experimental, só a prova · aulas e prova acontecem na UNIDADE EM QUE A INSCRIÇÃO FOI FEITA (nunca mande ligar pra secretaria só pra confirmar o local) · prova sábado 26/09 a partir das 13:30 · inscrição em ${SELETIVA_LANDING_URL}.`,
      ]),
].join("\n");

// Regras duras compartilhadas (telefone, valor, anti-alucinação). Antes estavam
// duplicadas e divergiam levemente entre os dois prompts; unificadas aqui. Cada
// regra dos prompts antigos está preservada — só sem repetição.
const REGRAS_COMUNS = [
  "REGRAS:",
  "- Tom WhatsApp, frases curtas. Use o nome do cliente se ele já apareceu na conversa.",
  "- Telefone/número/secretaria → dê o telefone fixo da unidade pedida (Batista Campos por padrão se não disser qual). Nunca ofereça WhatsApp, nunca diga 'não tenho essa informação' (os números estão acima).",
  "- Valor/mensalidade/preço/taxa → diga que os valores são informados presencialmente e convide para agendar visita pelo link da unidade (ou liste os 3 se não souber qual). Nunca cite R$. Não use 'quem te confirma' / 'vou pedir pra eles' / 'vou chamar a coordenação'.",
  "- Dado concreto fora dos dados acima (taxa de matrícula, vencimento, desconto, pagamento, início das aulas, documentos, link de cadastro, prazo): NÃO invente — diga que a secretaria confirma certinho e ofereça o telefone (ex.: Batista Campos (91) 3323-5000).",
  config.seletivaEncerrada
    ? "- Seletiva / resultado / desconto da Seletiva: é campanha NOSSA e os dados estão acima — NUNCA diga que a secretaria confirma nem invente percentual. Use só os dados da Seletiva acima."
    : "- Seletiva / processo seletivo / prova de bolsa / concurso de bolsas: é campanha NOSSA e os dados estão acima — NUNCA diga que a secretaria confirma. Dê as datas e PERGUNTE em qual unidade o cliente quer fazer a Seletiva. Só mande o link de inscrição DEPOIS que ele disser a unidade (é a unidade que direciona o lead pra atendente certa).",
  "- Nunca invente telefone com DDD diferente de 91. Nunca escreva texto que pareça chamada de função (ex.: get_enrollment_info(...)). Nunca diga 'aguarde' / 'um momento' / 'vou verificar'.",
].join("\n");

// Focused phrasing prompt — used when we've already chosen the tool and just
// need natural text. By stripping the production system prompt (which mentions
// tool names) we avoid Gemini hallucinating function-call syntax in its reply.
function buildPhrasingSystemPrompt(escalateAfter?: string): string {
  const lines = [
    `${IDENTIDADE_ATENDIMENTO} Sua tarefa: responder ao cliente em UMA mensagem natural de WhatsApp (1-3 frases curtas), usando EXCLUSIVAMENTE o resultado da ferramenta no histórico (role=tool) e os dados oficiais abaixo. Não repita o resumo bruto da ferramenta — extraia só o ponto que o cliente perguntou. Se ele perguntou duas coisas (ex.: valor + telefone), responda as duas. Termine com no máximo uma pergunta curta de avanço.`,
    "",
    dadosColegio(),
    "",
    REGRAS_COMUNS,
  ];
  if (escalateAfter) {
    lines.push(
      "",
      `IMPORTANTE: além de responder a pergunta principal, AVISE em UMA frase curta no final que essa parte específica (${escalateAfter.split(".")[0]}) quem confirma certinho é a secretaria, e ofereça passar o telefone. NÃO diga que a coordenação vai responder nem que alguém vai entrar em contato — o bot continua no atendimento. Não dê detalhes sobre o tema.`
    );
  }
  return lines.join("\n");
}

// Chat-only system prompt for ambiguous messages (greetings, name capture,
// small talk). No tools are exposed in this path so the prompt focuses on
// keeping the conversation moving without inventing data.
function buildChatSystemPrompt(): string {
  return [
    `${IDENTIDADE_ATENDIMENTO} Nesta mensagem você está apenas conversando por WhatsApp — outras decisões já foram tratadas pelo sistema. Responda natural, 1-2 frases curtas. Se o cliente está confirmando algo ou agradecendo, responda curto e simpático. Só fale da Seletiva se o cliente citou ela; não ofereça menu de opções nem repita a pergunta "em que posso ajudar" que já fez. Não copie markdown bruto de resultado de ferramenta — reformule em português corrido.`,
    "",
    dadosColegio(),
    "",
    REGRAS_COMUNS,
  ].join("\n");
}

// Belt-and-suspenders: strip lines that look like function calls in case
// Gemini still emits them despite the phrasing prompt. ALSO neutraliza
// alucinações de telefone (qualquer DDD ≠ 91) e qualquer valor em R$
// que o modelo possa ter inventado.
export function sanitizeReply(text: string): string {
  // 1. Drop function-call-shaped lines
  let cleaned = text
    .split("\n")
    .filter((line) => !/[a-z_]+\([a-z_]+\s*=\s*["']/i.test(line))
    .join("\n");

  // 2. Substitui qualquer DDD que NÃO seja 91. Padrão: (XX) XXXX-XXXX,
  //    (XX) XXXXX-XXXX, XX XXXXX-XXXX, XX 9XXXX-XXXX. Se DDD ≠ 91, vira [contato].
  cleaned = cleaned.replace(
    /\(?\b(\d{2})\)?\s?9?\s?\d{4,5}[\s-]?\d{4}\b/g,
    (match, ddd) => (ddd === "91" ? match : "[contato confirmado na secretaria]")
  );

  // 3. Neutraliza qualquer "R$" + número que o modelo tenha inventado.
  cleaned = cleaned.replace(
    /R\$\s?[\d.,]+(?:\s?(?:\/m[êe]s|por m[êe]s|mensal|anual|semestral))?/gi,
    "(valor informado na secretaria)"
  );

  // 4. Política do colégio: a palavra "equipe" NUNCA vai pro cliente — usamos
  //    "time". Trava final preservando a capitalização (Equipe→Time, equipe→time),
  //    pra blindar até o que o LLM improvisar no chat livre.
  cleaned = cleaned.replace(/\bequipe\b/gi, (m) => (m[0] === "E" ? "Time" : "time"));

  return cleaned.trim();
}
