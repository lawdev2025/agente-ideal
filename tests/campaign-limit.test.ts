import { describe, it, expect } from "vitest";
import { countSessionBotMessages } from "../src/worker/orchestrator";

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
