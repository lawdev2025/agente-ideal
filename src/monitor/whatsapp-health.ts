import { getSupabase, isSupabaseEnabled } from "../db/supabase-client";
import { TelegramClient } from "../handoff/telegram";
import { sendPushToAll } from "../push/web-push";
import { config } from "../config";
import { logger } from "../logger";

/**
 * MONITOR DO WHATSAPP: avisa quando o número PARA de entregar mensagens.
 *
 * 24/12/2026: a conta do WhatsApp Business ficou com pagamento pendente na
 * Meta (erro 131042). A API aceitava cada envio e só depois, num status
 * assíncrono, avisava que não entregou — o bot "respondia" todo mundo e
 * ninguém recebia nada, sem alarme nenhum.
 *
 * Erro de CONTA (pagamento, bloqueio, token, restrição) derruba tudo, então o
 * aviso NÃO pode ir pelo WhatsApp: vai pelo Telegram do time e por push no
 * celular (app do CRM), no máximo 1x/hora enquanto durar. Quando uma mensagem
 * volta a ser entregue, avisa que normalizou. O estado fica em bot_state
 * (monitor_whatsapp_parado), que o painel mostra numa faixa vermelha.
 *
 * Erro de UMA mensagem (número inválido, cliente bloqueou) não é parada.
 */

const KEY_PARADO = "monitor_whatsapp_parado";
const KEY_ALERTA_EM = "monitor_whatsapp_alerta_em";
const ALERTA_INTERVALO_MS = 60 * 60_000;
const CHECAGEM_RECUPERACAO_MS = 60_000;

// Códigos da Meta que significam "a conta parou", não "esta mensagem falhou".
export const ERROS_DE_CONTA: Record<number, string> = {
  131042: "pagamento pendente na conta do WhatsApp Business (Meta)",
  131031: "conta do WhatsApp Business bloqueada pela Meta",
  368: "conta restrita por violação de política da Meta",
  131048: "envio limitado por denúncias de spam",
  131056: "limite de envio do número atingido",
  190: "token de acesso do WhatsApp vencido ou inválido",
  131005: "acesso negado à API do WhatsApp (permissão do token)",
  133010: "número do WhatsApp não está registrado na API",
  131053: "falha de mídia ao enviar",
};
// Mídia falha por mensagem, não por conta.
const SO_REGISTRA = new Set([131053]);

export interface Parada {
  desde: number;
  codigo: number;
  motivo: string;
  detalhe: string;
}

async function ler(key: string): Promise<string | null> {
  const { data } = await getSupabase().from("bot_state").select("value").eq("key", key).maybeSingle();
  return (data as { value?: string } | null)?.value ?? null;
}
async function gravar(key: string, value: string): Promise<void> {
  await getSupabase().from("bot_state").upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: "key" });
}
async function apagar(key: string): Promise<void> {
  await getSupabase().from("bot_state").delete().eq("key", key);
}

function ativo(): boolean {
  return isSupabaseEnabled() && !process.env.VITEST;
}

/** Erro de conta dentro de um status `failed` da Meta, ou null. */
export function erroDeConta(st: any): { codigo: number; motivo: string; detalhe: string } | null {
  for (const e of st?.errors || []) {
    const codigo = Number(e?.code);
    if (ERROS_DE_CONTA[codigo] && !SO_REGISTRA.has(codigo)) {
      return {
        codigo,
        motivo: ERROS_DE_CONTA[codigo],
        detalhe: String(e?.error_data?.details || e?.message || e?.title || "").slice(0, 400),
      };
    }
  }
  return null;
}

async function alertar(titulo: string, corpo: string, urgente: boolean): Promise<void> {
  if (config.telegram.botToken && config.telegram.chatId) {
    try {
      await new TelegramClient(config.telegram.botToken).sendMessage(config.telegram.chatId, `<b>${titulo}</b>\n\n${corpo}`);
    } catch (err) {
      logger.warn({ err }, "monitor: Telegram falhou");
    }
  }
  try {
    await sendPushToAll({ title: titulo, body: corpo.slice(0, 180), tag: "monitor-whatsapp", urgent: urgente });
  } catch (err) {
    logger.warn({ err }, "monitor: push falhou");
  }
}

let paradoEmCache: { parado: boolean; at: number } | null = null;

/**
 * Status de entrega da Meta (webhook `statuses`). Erro de conta abre/renova
 * o alarme; entrega bem-sucedida com alarme aberto fecha. Nunca lança.
 */
export async function acompanharStatusDoWhatsApp(st: any): Promise<void> {
  try {
    if (!ativo() || !st?.status) return;

    if (st.status === "failed") {
      const e = erroDeConta(st);
      if (!e) return;
      const anterior = await ler(KEY_PARADO);
      const parada: Parada = anterior ? { ...(JSON.parse(anterior) as Parada), ...e } : { desde: Date.now(), ...e };
      await gravar(KEY_PARADO, JSON.stringify(parada));
      paradoEmCache = { parado: true, at: Date.now() };

      const ultimo = Number((await ler(KEY_ALERTA_EM)) || 0);
      if (Date.now() - ultimo < ALERTA_INTERVALO_MS) return;
      await gravar(KEY_ALERTA_EM, String(Date.now()));
      logger.error({ codigo: e.codigo }, "monitor: WhatsApp PAROU de entregar mensagens");
      await alertar(
        "🚨 WhatsApp do colégio parou de entregar mensagens",
        `Motivo: ${e.motivo} (erro ${e.codigo}).\n\n` +
          `O bot continua recebendo, mas nenhuma resposta chega aos clientes até isso ser resolvido.\n\n` +
          (e.codigo === 131042
            ? "Como resolver: Meta Business → Faturamento (Billing) → pagar o valor pendente da conta do WhatsApp."
            : `Detalhe da Meta: ${e.detalhe}`),
        true
      );
      return;
    }

    // Só "delivered" prova que um envio NOVO funcionou: "read" pode chegar a
    // qualquer hora de uma mensagem antiga (de antes da parada) e daria um
    // falso "voltou".
    if (st.status === "delivered") {
      // Entrega acontece o tempo todo: só consulta o banco 1x/min por instância.
      if (paradoEmCache && !paradoEmCache.parado && Date.now() - paradoEmCache.at < CHECAGEM_RECUPERACAO_MS) return;
      const anterior = await ler(KEY_PARADO);
      paradoEmCache = { parado: false, at: Date.now() };
      if (!anterior) return;
      const p = JSON.parse(anterior) as Parada;
      await apagar(KEY_PARADO);
      await apagar(KEY_ALERTA_EM);
      const min = Math.round((Date.now() - p.desde) / 60_000);
      logger.info({ min }, "monitor: WhatsApp voltou a entregar");
      await alertar(
        "✅ WhatsApp do colégio voltou a entregar",
        `As mensagens voltaram a chegar aos clientes. Ficou parado por ~${min < 60 ? `${min} min` : `${Math.round(min / 60)}h`} (${p.motivo}).`,
        false
      );
    }
  } catch (err) {
    logger.warn({ err }, "monitor: falhou (ignorado)");
  }
}

/**
 * Erro SÍNCRONO no envio (a API recusou na hora, ex.: token vencido = 190).
 * Vira o mesmo alarme do status assíncrono. Nunca lança.
 */
export async function acompanharErroDeEnvio(error: unknown): Promise<void> {
  const e = (error as any)?.response?.data?.error;
  if (!e?.code) return;
  await acompanharStatusDoWhatsApp({
    status: "failed",
    errors: [{ code: e.code, message: e.message, error_data: e.error_data }],
  });
}
