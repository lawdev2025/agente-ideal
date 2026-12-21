import { describe, it, expect } from "vitest";
import { mesmoNumero, extrairPergunta, montarContexto, textoDoAviso, textoDaLista, lerRoteamento, soDigitos } from "../src/handoff/owner-consult";
import { ehRespostaAutomatica } from "../src/worker/jev-alert";

describe("mesmoNumero", () => {
  it("compara só os dígitos", () => {
    expect(mesmoNumero("+55 (91) 98888-7777", "5591988887777")).toBe(true);
  });
  it("o WhatsApp manda celular BR sem o 9: ainda é o mesmo", () => {
    expect(mesmoNumero("5591988887777", "559188887777")).toBe(true);
  });
  it("números diferentes não batem, e vazio nunca bate", () => {
    expect(mesmoNumero("5591988887777", "5591988887770")).toBe(false);
    expect(mesmoNumero("", "")).toBe(false);
  });
  it("soDigitos limpa máscara", () => {
    expect(soDigitos("+55 91 9 8888-7777")).toBe("5591988887777");
  });
});

describe("extrairPergunta", () => {
  it("junta as mensagens do cliente desde a última fala do bot", () => {
    const h = [
      { role: "user", content: "oi" },
      { role: "assistant", content: "Olá! Como posso ajudar?" },
      { role: "user", content: "minha filha estudou aí" },
      { role: "user", content: "preciso do histórico escolar" },
    ];
    expect(extrairPergunta(h)).toBe("minha filha estudou aí\npreciso do histórico escolar");
  });
  it("ignora registro de ferramenta no fim; sem fala nova, usa a última do cliente", () => {
    const h = [
      { role: "user", content: "quero falar com alguém" },
      { role: "tool", content: "Tool escalate_to_specialist result: x" },
    ];
    expect(extrairPergunta(h)).toBe("quero falar com alguém");
    expect(extrairPergunta([{ role: "user", content: "a" }, { role: "assistant", content: "b" }])).toBe("a");
  });
});

describe("aviso ao dono", () => {
  it("mostra cliente, motivo, mensagem e como responder", () => {
    const contexto = montarContexto([
      { role: "user", content: "Qual o prazo do histórico?" },
      { role: "tool", content: "não aparece" },
    ]);
    expect(contexto).toBe("👤 Qual o prazo do histórico?");
    const t = textoDoAviso({
      cliente: "5591988887777",
      nome: "Rodrigo",
      pergunta: "Qual o prazo do histórico?",
      contexto,
      motivo: "Cliente pediu para falar com um atendente humano",
      criada: 0,
    });
    expect(t).toContain("*Rodrigo* · +55 91 98888-7777");
    expect(t).toContain("Qual o prazo do histórico?");
    expect(t).toContain("Rodrigo: sua resposta");
    expect(t).toContain("ignorar Rodrigo");
  });

  it("lista numerada com nome, número e dúvida; sem nome vira 'Sem nome'", () => {
    const base = { contexto: "", motivo: "Pediu atendente", criada: Date.now() - 5 * 60_000 };
    const t = textoDaLista(
      [
        { ...base, cliente: "5591988887777", nome: "Rodrigo", pergunta: "Transferência do IFPA" },
        { ...base, cliente: "5591911112222", pergunta: "Histórico escolar" },
      ],
      Date.now() + 60 * 60_000
    );
    expect(t).toContain("📋 *Pendências* (2)");
    expect(t).toContain("*1.* *Rodrigo* · +55 91 98888-7777");
    expect(t).toContain("*2.* *Sem nome* · +55 91 91111-2222");
    expect(t).toContain("💬 Histórico escolar");
  });
});

describe("lerRoteamento", () => {
  it("aceita o JSON do Haiku mesmo com texto em volta", () => {
    const r = lerRoteamento('ok {"itens":[{"n":1,"acao":"responder","texto":"pode vir às 9h"}],"ambiguo":false}', 2);
    expect(r).toEqual({ itens: [{ n: 1, acao: "responder", texto: "pode vir às 9h" }], ambiguo: false });
  });
  it("descarta número fora da lista, resposta vazia e repetição do mesmo cliente", () => {
    const r = lerRoteamento(
      '{"itens":[{"n":3,"acao":"responder","texto":"x"},{"n":1,"acao":"responder","texto":""},{"n":2,"acao":"ignorar"},{"n":2,"acao":"responder","texto":"y"}],"ambiguo":false}',
      2
    );
    expect(r.itens).toEqual([{ n: 2, acao: "ignorar", texto: "" }]);
  });
  it("JSON quebrado = ambíguo, nada é enviado", () => {
    expect(lerRoteamento("não sei", 2)).toEqual({ itens: [], ambiguo: true });
  });
});

describe("ehRespostaAutomatica", () => {
  it("pega ausência/fora do horário de outras empresas", () => {
    expect(ehRespostaAutomatica("Agradecemos sua mensagem. Não estamos disponíveis no momento, mas responderemos assim que possível. 😃")).toBe(true);
    expect(ehRespostaAutomatica("No momento não estamos no nosso horário de atendimento.")).toBe(true);
    expect(ehRespostaAutomatica("Esta é uma mensagem automática.")).toBe(true);
  });
  it("não pega fala normal de cliente", () => {
    for (const t of [
      "Olá. Já garanti semana passada!",
      "Qual o horário de atendimento da secretaria?",
      "Obrigada!",
      "Não tenho tempo para ir presencialmente",
      "A secretaria funciona no período da tarde?",
    ]) {
      expect(ehRespostaAutomatica(t)).toBe(false);
    }
  });
});
