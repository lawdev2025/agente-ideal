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
import { consultarDono, tratarMensagemDoDono } from "../src/handoff/owner-consult";

const DONO = "5591900000000";
let enviados: { to: string; text: string }[];
let n = 0;
const wa: any = {
  sendMessage: async (to: string, text: string) => {
    enviados.push({ to, text });
    return { messageId: `wamid.${++n}` };
  },
};
const repo: any = { appendMessage: async () => 1, resumeBot: async () => {} };
const llm: any = { generateMessage: async () => ({ message: "Sim, pode trazer na segunda. 😊" }) };
const deps = { wa, repo, llm };
const history = [{ role: "user", content: "Posso trazer os documentos na segunda?" }];

beforeEach(() => {
  store.clear();
  store.set("consultor_wa_id", DONO);
  enviados = [];
});

describe("consulta ao dono", () => {
  it("janela do dono fechada: aviso fica pendente e sai na próxima mensagem dele", async () => {
    await consultarDono(wa, { cliente: "5591911111111", motivo: "Pediu atendente", history });
    expect(enviados).toHaveLength(0);

    await tratarMensagemDoDono(deps, { dono: DONO, texto: "Oi" });
    expect(enviados).toHaveLength(1);
    expect(enviados[0].to).toBe(DONO);
    expect(enviados[0].text).toContain("Posso trazer os documentos na segunda?");
  });

  it("mensagem SEM citar nunca vai pro cliente", async () => {
    store.set("consultor_visto_em", String(Date.now()));
    await consultarDono(wa, { cliente: "5591922222222", motivo: "Pediu atendente", history });
    enviados = [];

    await tratarMensagemDoDono(deps, { dono: DONO, texto: "Mande as ultimas solicitações de atendimento" });
    expect(enviados.every((e) => e.to === DONO)).toBe(true);
  });

  it("'pendentes' reenvia as dúvidas em aberto", async () => {
    store.set("consultor_visto_em", String(Date.now()));
    await consultarDono(wa, { cliente: "5591933333333", motivo: "Pediu atendente", history });
    enviados = [];

    await tratarMensagemDoDono(deps, { dono: DONO, texto: "pendentes" });
    expect(enviados).toHaveLength(1);
    expect(enviados[0].text).toContain("+5591933333333");
  });

  it("citando a dúvida: manda pro cliente, volta o bot e confirma pro dono", async () => {
    store.set("consultor_visto_em", String(Date.now()));
    const resumeBot = vi.fn(async () => {});
    await consultarDono(wa, { cliente: "5591944444444", motivo: "Pediu atendente", history });
    const wamid = `wamid.${n}`;
    enviados = [];

    await tratarMensagemDoDono({ ...deps, repo: { ...repo, resumeBot } }, { dono: DONO, texto: "diz que sim", citadaWamid: wamid });
    expect(enviados[0]).toEqual({ to: "5591944444444", text: "Sim, pode trazer na segunda. 😊" });
    expect(enviados[1].to).toBe(DONO);
    expect(enviados[1].text).toContain("✅ Enviado");
    expect(resumeBot).toHaveBeenCalledWith("5591944444444");
  });
});
