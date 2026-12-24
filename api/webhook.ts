import type { VercelRequest, VercelResponse } from "@vercel/node";
import { config as appConfig } from "../src/config";
import { logger } from "../src/logger";
import { validateMetaSignature } from "../src/webhook/signature";
import { StateRepository } from "../src/state/repository";
import { shouldProcessMessage } from "../src/state/dedupe";
import { buildProfileNameMap } from "../src/webhook/contacts";
import { classifyContactTag, unitAbbrev } from "../src/kb/contact-tags";
import { detectUnit, detectNivel } from "../src/worker/intent-router";
import { ClaudeProvider } from "../src/llm/claude";
import { GeminiProvider } from "../src/llm/gemini";
import { WhatsAppClient } from "../src/whatsapp/client";
import { EscalationHandler } from "../src/handoff/telegram";
import { MessageOrchestrator } from "../src/worker/orchestrator";
import { LearningRepository } from "../src/learning/repository";
import { JevClient } from "../src/llm/jev";
import { sendPushToAll } from "../src/push/web-push";
import { downloadWaMediaToStorage } from "../src/whatsapp/media";
import {
  ehDono,
  tratarMensagemDoDono,
  registrarNomePerfil,
  registrarStatusDeEnvio,
  lembrarJanelaDono,
} from "../src/handoff/owner-consult";
import { acompanharStatusDoWhatsApp } from "../src/monitor/whatsapp-health";

// Vercel exige `export const config` no top-level pra disable bodyParser
// (precisamos do raw body pra validar a assinatura HMAC do webhook Meta).
export const config = {
  api: {
    bodyParser: false,
  },
};

// Singletons por warm function (recriados em cold start, mas duram entre
// invocacoes da mesma instancia warm — economiza ~200ms por chamada).
const stateRepo = new StateRepository();
const llmProvider =
  appConfig.llmProvider === "claude"
    ? new ClaudeProvider(appConfig.claude.apiKey, appConfig.claude.model, appConfig.claude.effort)
    : new GeminiProvider(appConfig.gemini.apiKey, appConfig.gemini.model);
const whatsappClient = new WhatsAppClient(
  appConfig.whatsapp.accessToken,
  appConfig.whatsapp.phoneNumberId,
  appConfig.whatsapp.businessAccountId
);
const escalationHandler = new EscalationHandler(
  appConfig.telegram.botToken,
  appConfig.telegram.chatId
);
const learningRepo = new LearningRepository();
// Jev só existe com chave e JEV_MODE != off (ver src/config/env.ts).
const jevClient =
  appConfig.jev.mode !== "off"
    ? new JevClient({
        apiKey: appConfig.jev.apiKey,
        model: appConfig.jev.model,
        timeoutMs: appConfig.jev.timeoutMs,
      })
    : undefined;
const orchestrator = new MessageOrchestrator(
  llmProvider,
  stateRepo,
  whatsappClient,
  escalationHandler,
  learningRepo,
  jevClient,
  appConfig.jev.mode === "live"
);

async function readRawBody(req: VercelRequest): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req as any) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Carimba no contato tudo que dá pra deduzir de UMA mensagem do cliente:
 * intenção (tag), unidade (unit_tag), segmento (segment_tag) e o reset do
 * follow-up. Estava duplicado no caminho novo e no legado do webhook.
 *
 * Nada aqui é a temperatura: ela depende do SILÊNCIO, não da mensagem, e
 * quem calcula é o job /api/jobs/temperature. O que a mensagem faz é zerar o
 * ciclo de empurrões — o cliente voltou a falar, então o contador recomeça.
 */
// Resposta de descadastro a uma campanha. Curta e explicita: "sair"/"parar"
// soltos numa frase longa nao contam (o cliente pode estar falando de outra
// coisa, tipo "vou sair mais cedo").
const OPTOUT_MARKETING = /^\s*(sair|parar|pare|stop|cancelar|descadastrar|remover|nao quero mais|não quero mais)[\s.!]*$/i;

async function applyContactSignals(senderId: string, text: string): Promise<void> {
  if (OPTOUT_MARKETING.test(text || "")) {
    await stateRepo.setOptoutMarketing(senderId);
  }
  const tag = classifyContactTag(text);
  if (tag) await stateRepo.setContactTag(senderId, tag);
  // Seletiva mora fora da tag (a tag é sobrescrita a cada mensagem). O repo só
  // grava com o status vazio, então o "inscrito" da planilha nunca desce.
  if (tag === "seletiva") await stateRepo.markSeletivaPendente(senderId);
  const unitTag = unitAbbrev(detectUnit(text));
  if (unitTag) await stateRepo.setContactUnitTag(senderId, unitTag);
  // Segmento reaproveita o detectNivel do roteador — o mesmo que já decide a
  // resposta de matrícula, militar incluso. Sem isso o painel só conseguia
  // deduzir segmento relendo as mensagens na hora do render.
  const segment = detectNivel(text);
  if (segment) await stateRepo.setContactSegmentTag(senderId, segment);
  await stateRepo.resetFollowup(senderId);
}

// CRM IDEAL: depois de processar a mensagem, se o bot acabou ficando PAUSADO
// (handoff humano ou contato ja em atendimento manual), avisa o celular do
// atendente via Web Push. Bot ativo respondendo sozinho nao gera push. Nunca
// lanca — push e best-effort e nao pode derrubar o webhook.
async function notifyIncoming(
  senderId: string,
  text: string,
  name?: string
): Promise<void> {
  try {
    const paused = await stateRepo.isBotPaused(senderId);
    const who = name || senderId;
    await sendPushToAll({
      title: paused
        ? `🔴 ${who} precisa de atendimento`
        : `Nova mensagem de ${who}`,
      body: text.length > 120 ? text.slice(0, 117) + "..." : text,
      wa_id: senderId,
      tag: `crm-ideal-${senderId}`,
      // Bot pausado = conversa no ponto de atendimento humano → heads-up.
      urgent: paused,
    });
  } catch (pushErr) {
    logger.warn({ pushErr, senderId }, "Falha ao enviar push (ignorado)");
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // GET: verificacao do webhook pela Meta
  if (req.method === "GET") {
    const mode = (req.query["hub.mode"] || req.query.mode) as string;
    const token = (req.query["hub.verify_token"] || req.query.token) as string;
    const challenge = (req.query["hub.challenge"] || req.query.challenge) as string;
    if (mode === "subscribe" && token === appConfig.webhook.verifyToken) {
      logger.info("Webhook verified");
      res.status(200).send(challenge);
      return;
    }
    res.status(403).send("Forbidden");
    return;
  }

  if (req.method !== "POST") {
    res.status(405).send("Method not allowed");
    return;
  }

  // POST: validar assinatura
  try {
    const signature = (req.headers["x-hub-signature-256"] as string) || "";
    if (!signature) {
      logger.warn("Missing signature header");
      res.status(400).send("Missing signature");
      return;
    }
    const rawBody = await readRawBody(req);
    const isValid = validateMetaSignature(
      rawBody,
      signature.replace("sha256=", ""),
      appConfig.webhook.secret
    );
    if (!isValid) {
      logger.warn("Invalid signature");
      res.status(403).send("Invalid signature");
      return;
    }

    const body = JSON.parse(rawBody);

    if (body.object === "whatsapp_business_account") {
      for (const entry of body.entry || []) {
        // Formato WhatsApp Cloud API (changes/value/messages)
        for (const change of entry.changes || []) {
          const nameByWaId = buildProfileNameMap(change.value);
          // Status assíncrono de entrega: a Meta aceita o envio e só depois
          // avisa que falhou. Registrado pra falha não sumir calada.
          for (const st of change.value?.statuses || []) {
            await registrarStatusDeEnvio(st);
            // Erro de CONTA (pagamento, bloqueio, token): alarme por Telegram
            // e push, porque o WhatsApp está fora (src/monitor/whatsapp-health.ts).
            await acompanharStatusDoWhatsApp(st);
          }
          const messages = change.value?.messages || [];
          for (const msg of messages) {
            const messageId = msg.id as string;
            const senderId = msg.from as string;
            const tsSec = Number(msg.timestamp);

            const guard = await shouldProcessMessage(tsSec, messageId);
            if (!guard.ok) {
              logger.warn({ messageId, senderId, reason: guard.reason }, "Mensagem descartada");
              continue;
            }

            // Grava o wamid (o painel cita essa mensagem ao responder) e, se o
            // cliente respondeu uma mensagem nossa, qual foi.
            const reply = {
              wa_message_id: messageId,
              reply_to_id: msg.context?.id ? await stateRepo.findMessageIdByWamid(msg.context.id) : undefined,
            };

            const msgType: string = msg.type;
            const isMedia = ['image', 'video', 'audio', 'document', 'sticker'].includes(msgType);

            // DONO respondendo uma dúvida de cliente (src/handoff/owner-consult.ts).
            // Desvia ANTES de tudo: o número do dono nunca é tratado como cliente.
            if (await ehDono(senderId)) {
              try {
                if (msgType === 'text' && msg.text?.body) {
                  await tratarMensagemDoDono(
                    { wa: whatsappClient, repo: stateRepo, llm: llmProvider },
                    { dono: senderId, texto: msg.text.body as string, citadaWamid: msg.context?.id }
                  );
                } else if (isMedia) {
                  await whatsappClient.sendMessage(
                    senderId,
                    "Por enquanto só consigo encaminhar resposta em *texto*. Responda a mensagem da dúvida escrevendo. 🙏"
                  );
                }
              } catch (donoErr) {
                logger.error({ error: donoErr, messageId }, "Erro ao tratar mensagem do dono");
              }
              continue;
            }

            // Nome do perfil do WhatsApp: o dono responde as pendências pelo nome.
            await registrarNomePerfil(senderId, nameByWaId[senderId]);

            if (msgType === 'text' && msg.text?.body) {
              const text = msg.text.body as string;
              logger.info({ messageId, senderId }, "Received text message");
              try {
                await stateRepo.getOrCreateContact(senderId, nameByWaId[senderId]);
                await stateRepo.updateLastSeen(senderId);
                await stateRepo.appendMessage(senderId, "user", text, undefined, undefined, reply);
                await applyContactSignals(senderId, text);
                await orchestrator.processMessage(senderId, text, senderId);
                await notifyIncoming(senderId, text, nameByWaId[senderId]);
                // Cliente escrevendo o dia todo = relógio pra lembrar o dono
                // antes da janela de 24h dele fechar (não há cron de minuto).
                await lembrarJanelaDono(whatsappClient);
              } catch (procErr) {
                logger.error({ error: procErr, messageId }, "Erro ao processar msg de texto");
              }
            } else if (isMedia) {
              const mediaInfo = msg[msgType] as any;
              const mimeType: string = mediaInfo?.mime_type ?? 'application/octet-stream';
              const caption: string = mediaInfo?.caption ?? '';
              const filename: string = mediaInfo?.filename ?? '';
              const mediaId: string = mediaInfo?.id ?? '';

              // Placeholder exibido se o download falhar
              const typeLabel: Record<string, string> = {
                image: '[imagem]', video: '[vídeo]', audio: '[áudio]',
                document: `[documento${filename ? ': ' + filename : ''}]`, sticker: '[sticker]',
              };
              const content = caption || typeLabel[msgType] || `[${msgType}]`;

              logger.info({ messageId, senderId, msgType }, "Received media message");
              try {
                await stateRepo.getOrCreateContact(senderId, nameByWaId[senderId]);
                await stateRepo.updateLastSeen(senderId);

                // Best-effort: baixa e armazena no Supabase Storage
                let mediaUrl: string | null = null;
                if (mediaId) {
                  mediaUrl = await downloadWaMediaToStorage(mediaId, mimeType);
                }

                await stateRepo.appendMessage(senderId, "user", content, {
                  media_type: msgType,
                  media_url: mediaUrl ?? undefined,
                  media_mime: mimeType,
                  media_filename: filename || undefined,
                }, undefined, reply);

                await notifyIncoming(senderId, content, nameByWaId[senderId]);
              } catch (procErr) {
                logger.error({ error: procErr, messageId }, "Erro ao processar msg de mídia");
              }
            }
            // outros tipos (reaction, location, contacts, etc.) são silenciosamente ignorados
          }
        }
        // Compat com formato antigo (Messenger-style entry.messaging)
        for (const msg of entry.messaging || []) {
          if (!msg.message?.text) continue;
          const messageId = msg.message.mid as string;
          const senderId = msg.sender.id as string;
          const text = msg.message.text as string;
          const tsMs = Number(msg.timestamp);

          const guard = await shouldProcessMessage(tsMs, messageId);
          if (!guard.ok) {
            logger.warn(
              { messageId, senderId, reason: guard.reason },
              "Mensagem descartada"
            );
            continue;
          }

          try {
            await stateRepo.getOrCreateContact(senderId);
            await stateRepo.updateLastSeen(senderId);
            await stateRepo.appendMessage(senderId, "user", text);
            await applyContactSignals(senderId, text);
            await orchestrator.processMessage(senderId, text, senderId);
            await notifyIncoming(senderId, text);
          } catch (procErr) {
            logger.error(
              { error: procErr, messageId },
              "Erro ao processar msg"
            );
          }
        }
      }
    }

    res.status(200).json({ received: true });
  } catch (error) {
    logger.error(
      { error: error instanceof Error ? error.message : String(error) },
      "Webhook processing error"
    );
    res.status(500).send("Internal error");
  }
}
