import { describe, it, expect } from "vitest";
import { countSessionBotMessages } from "../src/worker/orchestrator";
import { MARCADOR_RETOMADA } from "../src/handoff/owner-consult";

// Campanha em massa fica no histórico como "assistant", mas não é resposta do
// bot: não pode consumir o limite de respostas da sessão (bug de 18-19/12/2026,
// em que quem tinha recebido 7 campanhas ia direto pra coordenação).
describe("countSessionBotMessages", () => {
  const campanha = "Olá! Plantão de Matrículas neste sábado, das 08h às 16h.";
  const history = [
    ...Array.from({ length: 7 }, () => ({ role: "assistant", content: campanha })),
    { role: "user", content: "Olá. Já garanti semana passada!" },
  ];

  it("sem os textos de campanha conta tudo (regra antiga)", () => {
    expect(countSessionBotMessages(history)).toBe(7);
  });

  it("ignora as mensagens que são texto de campanha", () => {
    expect(countSessionBotMessages(history, new Set([campanha]))).toBe(0);
  });

  it("continua contando as respostas de verdade do bot", () => {
    const h = [...history, { role: "assistant", content: "Que bom! Ficamos felizes." }];
    expect(countSessionBotMessages(h, new Set([campanha]))).toBe(1);
  });

  it("a sessão recomeça quando o dono respondeu e o bot voltou ao automático", () => {
    const h = [
      ...Array.from({ length: 7 }, (_, i) => ({ role: "assistant", content: `resposta ${i}` })),
      { role: "assistant", content: "Olá! Hoje é sábado..." },
      { role: "tool", content: MARCADOR_RETOMADA },
      { role: "user", content: "Quanto está o Militar?" },
    ];
    expect(countSessionBotMessages(h)).toBe(0);
  });

  it("a sessão ainda recomeça no ack de reiniciar", () => {
    const h = [
      { role: "assistant", content: "resposta 1" },
      { role: "assistant", content: "resposta 2" },
      { role: "assistant", content: "Pronto! Voltamos ao atendimento automático." },
      { role: "assistant", content: "resposta 3" },
    ];
    expect(countSessionBotMessages(h, new Set())).toBe(2);
  });
});
