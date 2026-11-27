/**
 * Liga contacts.interesse_matricula / interesse_eixo relendo TODO o histórico.
 *
 * POR QUE EXISTE: a tag guarda só o último assunto. Este script soma tudo o
 * que o cliente já quis: qualquer mensagem dele que o classificador marque
 * seletiva/matricula/eixo, mais quem tem status na Seletiva (planilhas) e quem
 * recebeu o bloco fixo do Eixo. Só liga, nunca desliga, então pode rodar de novo.
 * Daqui pra frente quem liga é o StateRepository.setContactTag, na hora.
 *
 * Rode:  npx tsx scripts/interesse-backfill.ts [--dry-run]
 * Pré-requisito: public/admin/supabase-contact-interesse.sql rodado no Supabase.
 *
 * Imprime só o resumo — nenhuma mensagem, nenhum telefone.
 */
import { getSupabase } from "../src/db/supabase-client";
import { classifyContactTag, interesseDaTag, type InteresseColuna } from "../src/kb/contact-tags";
import { eixoJaApresentado } from "../src/kb/eixo-seletiva";

const PAGE = 1000;
const CHUNK = 300;
const fmt = (n: number) => n.toLocaleString("pt-BR");

async function pageAll<T>(build: (de: number, ate: number) => any): Promise<T[]> {
  const out: T[] = [];
  for (let de = 0; ; de += PAGE) {
    const { data, error } = await build(de, de + PAGE - 1);
    if (error) throw error;
    out.push(...((data || []) as T[]));
    if (!data || data.length < PAGE) return out;
  }
}

type Contato = {
  wa_id: string;
  tag: string | null;
  seletiva_status: string | null;
  interesse_matricula: boolean | null;
  interesse_eixo: boolean | null;
};

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const sb = getSupabase();

  const msgs = await pageAll<{ wa_id: string; role: string; content: string }>((de, ate) =>
    sb.from("messages").select("wa_id, role, content").in("role", ["user", "assistant"]).order("id").range(de, ate)
  );
  const contatos = await pageAll<Contato>((de, ate) =>
    sb.from("contacts")
      .select("wa_id, tag, seletiva_status, interesse_matricula, interesse_eixo")
      .order("wa_id")
      .range(de, ate)
  );

  const alvo: Record<InteresseColuna, Set<string>> = {
    interesse_matricula: new Set(),
    interesse_eixo: new Set(),
  };
  for (const m of msgs) {
    if (m.role === "user") {
      const col = interesseDaTag(classifyContactTag(m.content || ""));
      if (col) alvo[col].add(m.wa_id);
    } else if (eixoJaApresentado(m.content || "")) {
      alvo.interesse_eixo.add(m.wa_id);
    }
  }
  for (const c of contatos) {
    const col = interesseDaTag(c.tag);
    if (col) alvo[col].add(c.wa_id);
    if (c.seletiva_status) alvo.interesse_matricula.add(c.wa_id);
  }

  console.log(`\n✅ Interesse acumulado${dryRun ? " (DRY-RUN: nada gravado)" : ""}`);
  console.log(`   Mensagens lidas: ${fmt(msgs.length)} · contatos: ${fmt(contatos.length)}`);
  for (const col of Object.keys(alvo) as InteresseColuna[]) {
    const jaLigado = new Set(contatos.filter((c) => c[col]).map((c) => c.wa_id));
    const existe = new Set(contatos.map((c) => c.wa_id));
    const ligar = [...alvo[col]].filter((w) => existe.has(w) && !jaLigado.has(w));
    if (!dryRun) {
      for (let i = 0; i < ligar.length; i += CHUNK) {
        const { error } = await sb.from("contacts").update({ [col]: true }).in("wa_id", ligar.slice(i, i + CHUNK));
        if (error) throw error;
      }
    }
    console.log(`   ${col}: já ligados ${fmt(jaLigado.size)} · ${dryRun ? "a ligar" : "ligados agora"} ${fmt(ligar.length)} · total ${fmt(jaLigado.size + ligar.length)}`);
  }
}

main().catch((e) => {
  console.error("❌ Erro:", e?.message || e);
  process.exit(1);
});
