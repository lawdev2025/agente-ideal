import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import {
  matriculaOnlineAtiva,
  ehInteresseMatricula,
  MATRICULA_ONLINE_REPLY,
  MATRICULA_ONLINE_VALOR_REPLY,
  MATRICULA_ONLINE_URL,
} from "../src/kb/matricula-online";
import { MessageOrchestrator } from "../src/worker/orchestrator";

beforeAll(() => {
  process.env.MATRICULA_ONLINE_EM_TESTE = "1";
});
afterAll(() => {
  delete process.env.MATRICULA_ONLINE_EM_TESTE;
});
afterEach(() => {
  vi.useRealTimers();
});

const em = (iso: string) => Date.parse(iso);

describe("matriculaOnlineAtiva", () => {
  it("vale de 24 a 27/12 e de 31/12 a 03/01, horário de Belém", () => {
    expect(matriculaOnlineAtiva(em("2026-12-24T00:00:00-03:00"))).toBe(true);
    expect(matriculaOnlineAtiva(em("2026-12-27T23:59:00-03:00"))).toBe(true);
    expect(matriculaOnlineAtiva(em("2026-12-31T08:00:00-03:00"))).toBe(true);
    expect(matriculaOnlineAtiva(em("2027-01-03T23:59:00-03:00"))).toBe(true);
  });
  it("fora dos períodos não vale (inclusive 28 a 30/12)", () => {
    expect(matriculaOnlineAtiva(em("2026-12-23T23:59:00-03:00"))).toBe(false);
    expect(matriculaOnlineAtiva(em("2026-12-28T00:00:00-03:00"))).toBe(false);
    expect(matriculaOnlineAtiva(em("2026-12-30T12:00:00-03:00"))).toBe(false);
    expect(matriculaOnlineAtiva(em("2027-01-04T00:00:00-03:00"))).toBe(false);
  });
});

describe("ehInteresseMatricula", () => {
  it("pega quem quer matricular", () => {
    for (const t of ["Quero fazer a matrícula do meu filho", "tem vaga pro 6º ano?", "como matriculo?", "quero colocar minha filha aí"]) {
      expect(ehInteresseMatricula(t)).toBe(true);
    }
  });
  it("não pega rematrícula nem conversa sem relação", () => {
    expect(ehInteresseMatricula("como faço a rematrícula?")).toBe(false);
    expect(ehInteresseMatricula("bom dia, qual o horário da secretaria?")).toBe(false);
  });
});

function montar() {
  const stateRepo: any = {
    getHistory: vi.fn(async () => []),
    appendMessage: vi.fn(async () => 1),
    pauseBot: vi.fn(async () => {}),
    resumeBot: vi.fn(async () => {}),
    isBotPaused: vi.fn(async () => false),
    getOrCreateContact: vi.fn(async () => ({
      wa_id: "u1", name: null, phone: null, bot_paused: false, paused_reason: null, paused_at: null, last_seen_at: null,
    })),
    setName: vi.fn(async () => {}),
    updateLastSeen: vi.fn(async () => {}),
    setContactUnitTag: vi.fn(async () => {}),
    setContactTag: vi.fn(async () => {}),
  };
  const whatsapp: any = { sendMessage: vi.fn(async () => ({ messageId: "m1" })) };
  const llm: any = { generateMessage: vi.fn(async () => ({ message: "ok", toolCalls: [] })) };
  const escalation: any = { escalateToGroup: vi.fn(async () => ({ messageId: "e1" })) };
  const orq = new MessageOrchestrator(llm, stateRepo, whatsapp, escalation);
  return { orq, whatsapp };
}

describe("bot na matrícula online", () => {
  it("dentro do período: interesse em matrícula recebe a mensagem com o link", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T10:00:00-03:00"));
    const { orq, whatsapp } = montar();
    await orq.processMessage("u1", "Quero matricular meu filho no 6º ano", "u1");
    expect(whatsapp.sendMessage).toHaveBeenCalledWith("u1", MATRICULA_ONLINE_REPLY);
    expect(MATRICULA_ONLINE_REPLY).toContain(MATRICULA_ONLINE_URL);
  });

  it("dentro do período: pergunta de valor recebe link + 'coordenação te responde'", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-02T15:00:00-03:00"));
    const { orq, whatsapp } = montar();
    await orq.processMessage("u1", "Qual o valor da mensalidade do 1º ano?", "u1");
    expect(whatsapp.sendMessage).toHaveBeenCalledWith("u1", MATRICULA_ONLINE_VALOR_REPLY);
  });

  it("fora do período: volta a resposta de sempre (sem o link online)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-29T10:00:00-03:00"));
    const { orq, whatsapp } = montar();
    await orq.processMessage("u1", "Qual o valor da mensalidade do 1º ano?", "u1");
    const enviados = whatsapp.sendMessage.mock.calls.map((c: any[]) => c[1]).join("\n");
    expect(enviados).not.toContain(MATRICULA_ONLINE_URL);
  });
});
