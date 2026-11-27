import { getSupabase } from "../db/supabase-client";
import { logger } from "../logger";
import { interesseDaTag } from "../kb/contact-tags";

export interface MediaFields {
  media_type?: string;
  media_url?: string;
  media_mime?: string;
  media_filename?: string;
}

/** Campos do "responder" (supabase-message-reply.sql). */
export interface ReplyFields {
  wa_message_id?: string;
  reply_to_id?: number;
}

export interface Message {
  id: number;
  wa_id: string;
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  created_at: number;
  media_type?: string;
  media_url?: string;
  media_mime?: string;
  media_filename?: string;
}

export interface Contact {
  wa_id: string;
  name: string | null;
  phone: string | null;
  bot_paused: boolean;
  paused_reason: string | null;
  paused_at: number | null;
  last_seen_at: number | null;
  /** Satisfação 0-5 lida pelo Jev (supabase-jev-satisfacao-temperatura.sql). */
  satisfaction?: number | null;
  /** Início do alerta de cliente insatisfeito aberto (supabase-jev-alerta.sql). */
  alert_at?: number | null;
}

/**
 * Códigos que o PostgREST devolve quando a COLUNA ainda não existe: PGRST204
 * (coluna desconhecida no payload) e 42703 (coluna desconhecida num filtro).
 * As colunas de temperatura/segmento/follow-up só passam a existir depois de
 * public/admin/supabase-contact-temperature.sql — até lá o webhook precisa
 * seguir funcionando normalmente, então esses dois erros são silenciados.
 */
const SCHEMA_MISSING = new Set(["PGRST204", "42703"]);

export class StateRepository {
  async appendMessage(
    waId: string,
    role: "user" | "assistant" | "system" | "tool",
    content: string,
    media?: MediaFields,
    agentName?: string,
    reply?: ReplyFields
  ): Promise<number> {
    const supabase = getSupabase();
    const createdAt = Date.now();
    const base = { wa_id: waId, role, content, created_at: createdAt, ...(media ?? {}), ...(agentName ? { agent_name: agentName } : {}) };
    const replyFields = Object.fromEntries(Object.entries(reply ?? {}).filter(([, v]) => v != null));
    let { data, error } = await supabase
      .from("messages")
      .insert({ ...base, ...replyFields })
      .select("id")
      .single();
    // Sem a migração do "responder", as colunas não existem: grava sem elas
    // em vez de perder a mensagem.
    if (error && Object.keys(replyFields).length && SCHEMA_MISSING.has(error.code ?? "")) {
      ({ data, error } = await supabase.from("messages").insert(base).select("id").single());
    }
    if (error || !data) {
      logger.error({ error, waId }, "Erro ao inserir mensagem no Supabase");
      throw error ?? new Error("insert em messages sem retorno");
    }
    return data.id as number;
  }

  /** messages.id da mensagem com esse wamid (cliente respondendo uma nossa). Best-effort. */
  async findMessageIdByWamid(wamid: string): Promise<number | undefined> {
    if (!wamid) return undefined;
    const { data, error } = await getSupabase()
      .from("messages")
      .select("id")
      .eq("wa_message_id", wamid)
      .limit(1)
      .maybeSingle();
    if (error) return undefined;
    return (data as any)?.id ?? undefined;
  }

  async getHistory(waId: string, limit: number = 10): Promise<Message[]> {
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from("messages")
      .select("id, wa_id, role, content, created_at")
      .eq("wa_id", waId)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(limit);
    if (error) {
      logger.error({ error, waId }, "Erro ao buscar historico no Supabase");
      throw error;
    }
    return ((data || []) as Message[]).reverse();
  }

  async getOrCreateContact(
    waId: string,
    name?: string,
    phone?: string
  ): Promise<Contact> {
    const supabase = getSupabase();
    const { data: existing } = await supabase
      .from("contacts")
      .select("*")
      .eq("wa_id", waId)
      .maybeSingle();

    if (existing) {
      // So tenta atualizar name/phone se a coluna existir no schema
      // (tabelas legadas podem nao ter esses campos — silenciamos o erro)
      if ((name && !existing.name) || (phone && !existing.phone)) {
        const patch: Record<string, unknown> = {};
        if (name && !existing.name) patch.name = name;
        if (phone && !existing.phone) patch.phone = phone;
        const { data: updated, error: updErr } = await supabase
          .from("contacts")
          .update(patch)
          .eq("wa_id", waId)
          .select()
          .single();
        if (updErr && updErr.code !== "PGRST204") {
          logger.warn({ error: updErr, waId }, "Update opcional de name/phone falhou (nao critico)");
        }
        return this.normalize(updated || existing);
      }
      return this.normalize(existing);
    }

    // Insert minimo — so wa_id e bot_paused. Outras colunas (name, phone,
    // last_seen_at) podem ou nao existir; sao atualizadas depois.
    const insertPayload: Record<string, unknown> = {
      wa_id: waId,
      bot_paused: false,
    };
    const { data: inserted, error } = await supabase
      .from("contacts")
      .insert(insertPayload)
      .select()
      .single();
    if (error) {
      logger.error({ error, waId }, "Erro ao criar contato no Supabase");
      throw error;
    }

    // Tenta atualizar name/phone separadamente (silencia se coluna nao existe)
    if (name || phone) {
      const patch: Record<string, unknown> = {};
      if (name) patch.name = name;
      if (phone) patch.phone = phone;
      const { error: updErr } = await supabase
        .from("contacts")
        .update(patch)
        .eq("wa_id", waId);
      if (updErr && updErr.code !== "PGRST204") {
        logger.warn({ error: updErr, waId }, "Update opcional de name/phone falhou");
      }
    }

    return this.normalize(inserted);
  }

  /**
   * Salva (ou atualiza) o nome do contato — aparece no painel (coluna `name`).
   * Assume que a linha já existe (getOrCreateContact roda antes no webhook).
   * No-op silencioso se a coluna não existir no schema legado.
   */
  async setName(waId: string, name: string): Promise<void> {
    const supabase = getSupabase();
    const { error } = await supabase
      .from("contacts")
      .update({ name })
      .eq("wa_id", waId);
    if (error && error.code !== "PGRST204") {
      logger.error({ error, waId }, "Erro ao salvar nome do contato");
      throw error;
    }
  }

  /**
   * Grava a tag de intenção do contato (matricula/rematricula/eixo/esporte).
   * Best-effort: silencia se a coluna `tag` ainda não existir no schema
   * (PGRST204) — basta rodar supabase-contact-tags.sql.
   */
  async setContactTag(waId: string, tag: string): Promise<void> {
    const supabase = getSupabase();
    const { error } = await supabase
      .from("contacts")
      .update({ tag })
      .eq("wa_id", waId);
    if (error && error.code !== "PGRST204") {
      logger.warn({ error, waId, tag }, "Falha ao salvar tag do contato (nao critico)");
    }
    // Interesse acumulado: a tag acima é trocada na próxima mensagem, este
    // só liga. Update separado pra a tag não falhar junto se a coluna faltar.
    const coluna = interesseDaTag(tag);
    if (coluna) {
      const { error: errInt } = await supabase
        .from("contacts")
        .update({ [coluna]: true })
        .eq("wa_id", waId)
        .eq(coluna, false);
      if (errInt && !SCHEMA_MISSING.has(errInt.code ?? "")) {
        logger.warn({ error: errInt, waId, coluna }, "Falha ao marcar interesse do contato (nao critico)");
      }
    }
  }

  /**
   * Grava a tag de UNIDADE de interesse do contato (AM/BC/CN).
   * Best-effort: silencia se a coluna `unit_tag` ainda não existir no schema
   * (PGRST204) — basta rodar supabase-contact-unit-tag.sql.
   */
  async setContactUnitTag(waId: string, unitTag: string): Promise<void> {
    const supabase = getSupabase();
    const { error } = await supabase
      .from("contacts")
      .update({ unit_tag: unitTag })
      .eq("wa_id", waId);
    if (error && error.code !== "PGRST204") {
      logger.warn({ error, waId, unitTag }, "Falha ao salvar unit_tag do contato (nao critico)");
    }
  }

  /**
   * Grava a tag de SEGMENTO (nível escolar) do contato — "Ensino Médio",
   * "Fundamental 2", "Preparatório Militar"… Vem do detectNivel() do
   * intent-router, o mesmo que já decide a resposta de matrícula.
   * Best-effort: silencia se a coluna ainda não existir (PGRST204) — basta
   * rodar supabase-contact-temperature.sql.
   */
  async setContactSegmentTag(waId: string, segment: string): Promise<void> {
    const supabase = getSupabase();
    const { error } = await supabase
      .from("contacts")
      .update({ segment_tag: segment })
      .eq("wa_id", waId);
    if (error && !SCHEMA_MISSING.has(error.code ?? "")) {
      logger.warn({ error, waId, segment }, "Falha ao salvar segment_tag (nao critico)");
    }
  }

  /**
   * Descadastro de marketing: o cliente respondeu SAIR/PARAR a uma campanha.
   * Daqui pra frente ele fica de fora de qualquer disparo (o filtro do público
   * exclui optout_marketing). Nao afeta o atendimento: o bot segue respondendo.
   * Best-effort: silencia se a coluna ainda nao existir (rode
   * public/admin/supabase-campanhas.sql).
   */
  async setOptoutMarketing(waId: string): Promise<void> {
    const supabase = getSupabase();
    const { error } = await supabase
      .from("contacts")
      .update({ optout_marketing: true })
      .eq("wa_id", waId);
    if (error && !SCHEMA_MISSING.has(error.code ?? "")) {
      logger.warn({ error, waId }, "Falha ao marcar optout de marketing (nao critico)");
    }
  }

  /**
   * Marca o contato como PENDENTE na Seletiva quando ele demonstra interesse.
   * Só escreve com o status vazio: nunca rebaixa um "inscrito" (carimbado por
   * scripts/seletiva-import.ts) nem reescreve a data de quem já era pendente.
   * Best-effort: silencia se a coluna ainda não existir (PGRST204/42703) —
   * basta rodar supabase-contact-seletiva.sql.
   */
  async markSeletivaPendente(waId: string): Promise<void> {
    const supabase = getSupabase();
    const { error } = await supabase
      .from("contacts")
      .update({ seletiva_status: "pendente", seletiva_at: Date.now() })
      .eq("wa_id", waId)
      .is("seletiva_status", null);
    if (error && !SCHEMA_MISSING.has(error.code ?? "")) {
      logger.warn({ error, waId }, "Falha ao marcar seletiva pendente (nao critico)");
    }
  }

  /**
   * Marca o contato como AGENDADA na Seletiva ("Seletivas agendadas"): chegou
   * depois do fim das inscrições e vai ser avisado quando abrir o agendamento
   * do teste. Sobe de vazio ou pendente; nunca rebaixa um "inscrito" nem
   * reescreve a data de quem já era agendada. Best-effort, como o pendente.
   */
  async markSeletivaAgendada(waId: string): Promise<void> {
    const supabase = getSupabase();
    const { error } = await supabase
      .from("contacts")
      .update({ seletiva_status: "agendada", seletiva_at: Date.now() })
      .eq("wa_id", waId)
      .or("seletiva_status.is.null,seletiva_status.eq.pendente");
    if (error && !SCHEMA_MISSING.has(error.code ?? "")) {
      logger.warn({ error, waId }, "Falha ao marcar seletiva agendada (nao critico)");
    }
  }

  /**
   * Marca qual empurrão de follow-up já foi mandado (1 ou 2) e quando.
   * Escrito pelo job /api/jobs/temperature depois do envio dar certo.
   */
  async setFollowupStage(waId: string, stage: number, at: number): Promise<void> {
    const supabase = getSupabase();
    const { error } = await supabase
      .from("contacts")
      .update({ followup_stage: stage, followup_at: at })
      .eq("wa_id", waId);
    if (error && !SCHEMA_MISSING.has(error.code ?? "")) {
      logger.warn({ error, waId, stage }, "Falha ao salvar followup_stage (nao critico)");
    }
  }

  /**
   * Zera o follow-up quando o cliente volta a falar: se ele respondeu, o
   * ciclo de empurrões recomeça do zero. Sem isto, quem respondesse depois do
   * 1º empurrão e sumisse de novo nunca receberia o 2º.
   */
  async resetFollowup(waId: string): Promise<void> {
    const supabase = getSupabase();
    const { error } = await supabase
      .from("contacts")
      .update({ followup_stage: 0, followup_at: null })
      .eq("wa_id", waId)
      // Só escreve em quem tem empurrão pra zerar — a esmagadora maioria das
      // mensagens cai no estágio 0 e não precisa de UPDATE nenhum.
      .gt("followup_stage", 0);
    if (error && !SCHEMA_MISSING.has(error.code ?? "")) {
      logger.warn({ error, waId }, "Falha ao zerar followup (nao critico)");
    }
  }

  async pauseBot(waId: string, reason: string): Promise<void> {
    const supabase = getSupabase();
    await this.getOrCreateContact(waId);
    const { error } = await supabase
      .from("contacts")
      .update({
        bot_paused: true,
        paused_reason: reason,
        paused_at: Date.now(),
      })
      .eq("wa_id", waId);
    if (error) {
      logger.error({ error, waId }, "Erro ao pausar bot no Supabase");
      throw error;
    }
  }

  async resumeBot(waId: string): Promise<void> {
    const supabase = getSupabase();
    await this.getOrCreateContact(waId);
    const { error } = await supabase
      .from("contacts")
      .update({ bot_paused: false, paused_reason: null, paused_at: null })
      .eq("wa_id", waId);
    if (error) {
      logger.error({ error, waId }, "Erro ao retomar bot no Supabase");
      throw error;
    }
  }

  async isBotPaused(waId: string): Promise<boolean> {
    const supabase = getSupabase();
    const { data } = await supabase
      .from("contacts")
      .select("bot_paused")
      .eq("wa_id", waId)
      .maybeSingle();
    return !!data?.bot_paused;
  }

  async updateLastSeen(waId: string): Promise<void> {
    const supabase = getSupabase();
    await this.getOrCreateContact(waId);
    const { error } = await supabase
      .from("contacts")
      .update({ last_seen_at: Date.now() })
      .eq("wa_id", waId);
    if (error) {
      logger.error({ error, waId }, "Erro ao atualizar last_seen no Supabase");
    }
  }

  private normalize(row: any): Contact {
    return {
      wa_id: row.wa_id,
      name: row.name ?? null,
      phone: row.phone ?? null,
      bot_paused: !!row.bot_paused,
      paused_reason: row.paused_reason ?? null,
      paused_at: row.paused_at ?? null,
      last_seen_at: row.last_seen_at ?? null,
    };
  }
}
