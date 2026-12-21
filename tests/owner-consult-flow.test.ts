import { describe, it, expect, vi, beforeEach } from "vitest";

// bot_state em memória: só o que owner-consult.ts usa.
const store = new Map<string, string>();
function tabela() {
  let filtro: { op: "eq" | "like"; v: string } | null = null;
  const linhas = () =>
    [...store.entries()]
      .filter(([k]) => !filtro || (filtro.op === "eq" ? k === filtro.v : k.startsWith(filtro.v.replace(/%$/, ""))))
      .map(([key, value]) => ({ key, value }));
  const q: any = {
    select: () => q,
    eq: (_c: string, v: string) => ((filtro = { op: "eq", v }), q),
    like: (_c: string, v: string) => ((filtro = { op: "like", v }), q),
    maybeSingle: async () => ({ data: linhas()[0] ?? null }),
    then: (res: any) => res({ data: linhas() }),
    upsert: async (row: { key: string; value: string }) => (store.set(row.key, row.value), { error: null }),
    delete: () => ({ eq: async (_c: string, v: string) => (store.delete(v), { error: null }) }),
  };
  return q;
}
vi.mock("../src/db/supabase-client", () => ({
  isSupabaseEnabled: () => true,
  getSupabase: () => ({ from: () => tabela() }),
}));

process.env.CONSULTA_DONO_EM_TESTE = "1";
import { consultarDono, tratarMensagemDoDono, SESSAO_DONO_MS } from "../src/handoff/owner-consult";

// Números fictícios: o repositório é público.
const DONO = "5591900000000";
const RODRIGO = "5591911111111";
const ANA = "5591922222222";
let enviados: { to: string; text: string }[];
let n = 0;
const wa: any = {
  sendMessage: async (to: string, text: string) => {
    enviados.push({ to, text });
    return { messageId: `wamid.${++n}` };
  },
};
const resumeBot = vi.fn(async () => {});
const repo: any = { appendMessage: async () => 1, resumeBot };

// Haiku simulado: o roteador acha o cliente pelo nome; o redator devolve fixo.
const llm: any = {
  generateMessage: async (prompt: string, _h: unknown, _t: unknown, opts: { flow: string }) => {
    if (opts.flow === "consulta-dono-roteador") {
      const dono = prompt.split("MENSAGEM DO DONO:\n")[1];
      const linhas = prompt.split("DÚVIDAS EM ABERTO:\n")[1].split("\n\n")[0].split("\n");
      const itens = linhas
        .map((l, i) => ({ n: i + 1, nome: /nome=([^|]+)/.exec(l)![1].trim() }))
        .filter((x) => dono.toLowerCase().includes(x.nome.toLowerCase()))
        .map((x) => ({ n: x.n, acao: /ignorar/i.test(dono) ? "ignorar" : "responder", texto: dono }));
      const pareceResposta = !/atualiz|solicita|pendente/i.test(dono);
      return { message: JSON.stringify({ itens, ambiguo: !itens.length && pareceResposta }) };
    }
    return { message: "Sim, pode trazer na segunda. 😊" };
  },
};
const deps = { wa, repo, llm };
const history = (txt: string) => [{ role: "user", content: txt }];

beforeEach(() => {
  store.clear();
  store.set("consultor_wa_id", DONO);
  store.set(`perfil:${RODRIGO}`, "Rodrigo");
  store.set(`perfil:${ANA}`, "Ana");
  enviados = [];
  resumeBot.mockClear();
});

describe("consulta ao dono", () => {
  it("atendimento fechado: nada vai pro dono; o 'oi' traz a lista de pendências", async () => {
    await consultarDono(wa, { cliente: RODRIGO, motivo: "Pediu atendente", history: history("Transferência do IFPA") });
    await consultarDono(wa, { cliente: ANA, motivo: "Pediu atendente", history: history("Histórico escolar") });
    expect(enviados).toHaveLength(0);

    await tratarMensagemDoDono(deps, { dono: DONO, texto: "Oi" });
    expect(enviados).toHaveLength(1);
    expect(enviados[0].to).toBe(DONO);
    expect(enviados[0].text).toContain("📋 *Pendências* (2)");
    expect(enviados[0].text).toContain("*Rodrigo*");
    expect(enviados[0].text).toContain("*Ana*");
  });

  it("'oi' abre o atendimento por 1h: dúvida nova chega na hora", async () => {
    await tratarMensagemDoDono(deps, { dono: DONO, texto: "oi" });
    expect(Number(store.get("consultor_sessao_ate"))).toBeGreaterThan(Date.now() + SESSAO_DONO_MS - 5000);
    enviados = [];

    await consultarDono(wa, { cliente: RODRIGO, motivo: "Pediu atendente", history: history("Transferência do IFPA") });
    expect(enviados).toHaveLength(1);
    expect(enviados[0].text).toContain("❓ *Dúvida nova* · *Rodrigo*");
  });

  it("responder pelo nome manda só pra aquele cliente e volta o bot dele", async () => {
    await consultarDono(wa, { cliente: RODRIGO, motivo: "Pediu atendente", history: history("Transferência do IFPA") });
    await consultarDono(wa, { cliente: ANA, motivo: "Pediu atendente", history: history("Histórico escolar") });

    await tratarMensagemDoDono(deps, { dono: DONO, texto: "Rodrigo: pode trazer os documentos na segunda" });
    const praClientes = enviados.filter((e) => e.to !== DONO);
    expect(praClientes).toEqual([{ to: RODRIGO, text: "Sim, pode trazer na segunda. 😊" }]);
    expect(resumeBot).toHaveBeenCalledWith(RODRIGO);
    expect(enviados.some((e) => e.to === DONO && e.text.includes("✅ Enviado para *Rodrigo*"))).toBe(true);
    expect(enviados.some((e) => e.to === DONO && e.text.includes("Faltam 1 pendência"))).toBe(true);
  });

  it("pedido de lista/atualização nunca vai pra cliente", async () => {
    await consultarDono(wa, { cliente: RODRIGO, motivo: "Pediu atendente", history: history("Transferência do IFPA") });
    await tratarMensagemDoDono(deps, { dono: DONO, texto: "Mande as ultimas solicitações de atendimento" });
    expect(enviados.every((e) => e.to === DONO)).toBe(true);
    expect(enviados.at(-1)!.text).toContain("📋 *Pendências* (1)");
  });

  it("resposta sem destinatário claro: avisa e não manda nada pra cliente", async () => {
    await consultarDono(wa, { cliente: RODRIGO, motivo: "Pediu atendente", history: history("Transferência do IFPA") });
    await tratarMensagemDoDono(deps, { dono: DONO, texto: "pode vir amanhã às 9h" });
    expect(enviados.every((e) => e.to === DONO)).toBe(true);
    expect(enviados[0].text).toContain("Não consegui saber para quem");
  });

  it("'ignorar Rodrigo' tira da lista sem mandar nada pra ele", async () => {
    await consultarDono(wa, { cliente: RODRIGO, motivo: "Pediu atendente", history: history("Transferência do IFPA") });
    await tratarMensagemDoDono(deps, { dono: DONO, texto: "ignorar Rodrigo" });
    expect(enviados.every((e) => e.to === DONO)).toBe(true);
    expect(resumeBot).not.toHaveBeenCalled();
    enviados = [];
    await tratarMensagemDoDono(deps, { dono: DONO, texto: "oi" });
    expect(enviados[0].text).toContain("Nenhuma pendência");
  });

  it("citar a mensagem da dúvida responde direto a ela", async () => {
    await tratarMensagemDoDono(deps, { dono: DONO, texto: "oi" });
    await consultarDono(wa, { cliente: ANA, motivo: "Pediu atendente", history: history("Histórico escolar") });
    const wamid = `wamid.${n}`;
    enviados = [];
    await tratarMensagemDoDono(deps, { dono: DONO, texto: "diz que sim", citadaWamid: wamid });
    expect(enviados[0]).toEqual({ to: ANA, text: "Sim, pode trazer na segunda. 😊" });
  });
});
