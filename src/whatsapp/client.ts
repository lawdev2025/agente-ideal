import axios, { AxiosInstance } from "axios";
import { logger } from "../logger";
import { config } from "../config";
import { acompanharErroDeEnvio } from "../monitor/whatsapp-health";

/**
 * Brasil tem 13 digitos pra celular (55 + AA + 9 + 8 digitos) mas o wa_id
 * que a Meta entrega no webhook vem em formato legado de 12 digitos
 * (55 + AA + 8 digitos, sem o 9 que ANATEL adicionou). Quando vamos ENVIAR
 * de volta, a API exige o numero completo com o 9.
 *
 * Detecta: 12 digitos, comeca com 55. Insere '9' na posicao 4.
 * Outros paises ou numeros ja com 13 digitos passam intactos.
 */
function normalizeBrazilMobile(wa: string): string {
  const digits = wa.replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("55")) {
    return digits.slice(0, 4) + "9" + digits.slice(4);
  }
  return digits;
}

/**
 * "Responder" do WhatsApp: com context.message_id (wamid da mensagem citada) a
 * mensagem chega pro cliente como resposta àquela, com a citação em cima.
 */
function withReply<T extends object>(payload: T, replyTo?: string): T {
  return replyTo ? { ...payload, context: { message_id: replyTo } } : payload;
}

export interface WhatsAppMessage {
  messaging_product: string;
  recipient_type: string;
  to: string;
  type: string;
  text?: {
    body: string;
  };
  // Na Cloud API a legenda vai DENTRO do objeto de mídia — caption no topo do
  // payload é silenciosamente ignorada (a imagem chega sem texto nenhum).
  image?: {
    link: string;
    caption?: string;
  };
  document?: {
    link: string;
    filename?: string;
  };
}

export class WhatsAppClient {
  private client: AxiosInstance;
  private phoneNumberId: string;
  private businessAccountId: string;

  constructor(
    accessToken: string,
    phoneNumberId: string,
    businessAccountId: string
  ) {
    this.phoneNumberId = phoneNumberId;
    this.businessAccountId = businessAccountId;

    // WhatsApp Cloud API: graph.facebook.com (NAO instagram), endpoint
    // por phoneNumberId (NAO businessAccountId), versao v22 ou mais recente.
    this.client = axios.create({
      baseURL: `https://graph.facebook.com/v22.0/${phoneNumberId}`,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
    });
  }

  async sendMessage(to: string, text: string, replyTo?: string): Promise<{ messageId: string }> {
    const dryRun = config.whatsapp.dryRun;

    if (dryRun) {
      logger.info(
        {
          to,
          messageLength: text.length,
          dryRun: true,
        },
        "WhatsApp message (DRY_RUN - not actually sent)"
      );
      return {
        messageId: "dry-run-" + Date.now(),
      };
    }

    try {
      const payload: WhatsAppMessage = {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: normalizeBrazilMobile(to),
        type: "text",
        text: {
          body: text,
        },
      };

      const response = await this.client.post(`/messages`, withReply(payload, replyTo));

      logger.info(
        {
          to,
          messageLength: text.length,
          messageId: response.data.messages?.[0]?.id,
        },
        "WhatsApp message sent"
      );

      return {
        messageId: response.data.messages?.[0]?.id || "unknown",
      };
    } catch (error) {
      logger.error({ error, to }, "Error sending WhatsApp message");
      // Recusa imediata por problema da CONTA (token vencido etc.) = alarme.
      await acompanharErroDeEnvio(error);
      throw error;
    }
  }

  /**
   * Mensagem de TEMPLATE (modelo aprovado pela Meta). É o único jeito de falar
   * com quem está fora da janela de 24h — e a única mensagem PAGA: uma
   * cobrança por destinatário entregue. Usada só pelas campanhas do /admin.
   *
   * `variaveis` preenche os {{1}}, {{2}}… do corpo, na ordem. Template sem
   * variável manda lista vazia.
   *
   * `imagemUrl` é obrigatória para modelo com cabeçalho de imagem: a imagem
   * aprovada pela Meta serve só de exemplo, cada envio precisa mandar a URL
   * de novo. Ela tem que ser pública (o servidor da Meta é quem baixa) — no
   * nosso caso é o bucket whatsapp-media do Supabase. Mandar sem a imagem
   * num modelo desses faz a Meta recusar a mensagem inteira.
   */
  async sendTemplate(
    to: string,
    template: string,
    idioma: string,
    variaveis: string[] = [],
    imagemUrl?: string | null
  ): Promise<{ messageId: string }> {
    if (config.whatsapp.dryRun) {
      logger.info({ to, template, dryRun: true }, "WhatsApp template (DRY_RUN - not actually sent)");
      return { messageId: "dry-run-" + Date.now() };
    }

    const components: any[] = [];
    if (imagemUrl) {
      components.push({
        type: "header",
        parameters: [{ type: "image", image: { link: imagemUrl } }],
      });
    }
    if (variaveis.length) {
      components.push({ type: "body", parameters: variaveis.map((v) => ({ type: "text", text: v })) });
    }

    try {
      const response = await this.client.post(`/messages`, {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: normalizeBrazilMobile(to),
        type: "template",
        template: {
          name: template,
          language: { code: idioma },
          ...(components.length ? { components } : {}),
        },
      });
      const messageId = response.data.messages?.[0]?.id || "unknown";
      logger.info({ to, template, messageId }, "WhatsApp template sent");
      return { messageId };
    } catch (error: any) {
      // A Meta explica a recusa no corpo (sem cartão, template não aprovado,
      // número inválido). Repassamos a mensagem pra campanha registrar o motivo.
      const detalhe = error?.response?.data?.error?.message || error?.message || "erro desconhecido";
      logger.error({ to, template, detalhe }, "Erro ao enviar template");
      await acompanharErroDeEnvio(error);
      throw new Error(detalhe);
    }
  }

  async sendImage(
    to: string,
    imageUrl: string,
    caption?: string,
    replyTo?: string
  ): Promise<{ messageId: string }> {
    // Mesmo contrato do sendMessage: em DRY_RUN não toca a API da Meta.
    if (config.whatsapp.dryRun) {
      logger.info({ to, imageUrl, dryRun: true }, "WhatsApp image (DRY_RUN - not actually sent)");
      return { messageId: "dry-run-" + Date.now() };
    }

    try {
      const payload: WhatsAppMessage = {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        // Sem normalizar, o celular brasileiro de 12 dígitos (sem o 9) vira
        // destinatário inválido e a imagem simplesmente não chega.
        to: normalizeBrazilMobile(to),
        type: "image",
        image: {
          link: imageUrl,
          ...(caption ? { caption } : {}),
        },
      };

      const response = await this.client.post(`/messages`, withReply(payload, replyTo));

      logger.info({ to, imageUrl }, "WhatsApp image sent");

      return {
        messageId: response.data.messages?.[0]?.id || "unknown",
      };
    } catch (error) {
      logger.error({ error, to }, "Error sending WhatsApp image");
      throw error;
    }
  }

  async sendDocument(
    to: string,
    documentUrl: string,
    filename?: string,
    replyTo?: string
  ): Promise<{ messageId: string }> {
    if (config.whatsapp.dryRun) {
      logger.info({ to, documentUrl, dryRun: true }, "WhatsApp document (DRY_RUN - not actually sent)");
      return { messageId: "dry-run-" + Date.now() };
    }

    try {
      const payload: WhatsAppMessage = {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: normalizeBrazilMobile(to),
        type: "document",
        document: {
          link: documentUrl,
          ...(filename ? { filename } : {}),
        },
      };

      const response = await this.client.post(`/messages`, withReply(payload, replyTo));

      logger.info({ to, documentUrl }, "WhatsApp document sent");

      return {
        messageId: response.data.messages?.[0]?.id || "unknown",
      };
    } catch (error) {
      logger.error({ error, to }, "Error sending WhatsApp document");
      throw error;
    }
  }

  async sendVideo(
    to: string,
    videoUrl: string,
    caption?: string,
    replyTo?: string
  ): Promise<{ messageId: string }> {
    try {
      const payload: any = {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: normalizeBrazilMobile(to),
        type: "video",
        video: { link: videoUrl, ...(caption ? { caption } : {}) },
      };
      const response = await this.client.post(`/messages`, withReply(payload, replyTo));
      logger.info({ to, videoUrl }, "WhatsApp video sent");
      return { messageId: response.data.messages?.[0]?.id || "unknown" };
    } catch (error) {
      logger.error({ error, to }, "Error sending WhatsApp video");
      throw error;
    }
  }

  async sendAudio(
    to: string,
    audioUrl: string,
    replyTo?: string
  ): Promise<{ messageId: string }> {
    try {
      const payload: any = {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: normalizeBrazilMobile(to),
        type: "audio",
        audio: { link: audioUrl },
      };
      const response = await this.client.post(`/messages`, withReply(payload, replyTo));
      logger.info({ to, audioUrl }, "WhatsApp audio sent");
      return { messageId: response.data.messages?.[0]?.id || "unknown" };
    } catch (error) {
      logger.error({ error, to }, "Error sending WhatsApp audio");
      throw error;
    }
  }

  async markAsRead(messageId: string): Promise<void> {
    try {
      await this.client.post(`/messages`, {
        messaging_product: "whatsapp",
        status: "read",
        message_id: messageId,
      });

      logger.info({ messageId }, "Message marked as read");
    } catch (error) {
      logger.error({ error, messageId }, "Error marking message as read");
      throw error;
    }
  }
}
