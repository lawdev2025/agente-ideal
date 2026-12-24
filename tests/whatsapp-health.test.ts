import { describe, it, expect } from "vitest";
import { erroDeConta } from "../src/monitor/whatsapp-health";

describe("erroDeConta", () => {
  it("pagamento pendente (caso real de 24/12/2026) é parada da conta", () => {
    const st = {
      status: "failed",
      errors: [{ code: 131042, title: "Business eligibility payment issue", error_data: { details: "unsettled payments" } }],
    };
    expect(erroDeConta(st)).toMatchObject({ codigo: 131042, motivo: expect.stringContaining("pagamento pendente") });
  });

  it("token vencido também é parada", () => {
    expect(erroDeConta({ status: "failed", errors: [{ code: 190, message: "Session has expired" }] })).toMatchObject({ codigo: 190 });
  });

  it("falha de UMA mensagem não é parada (número inválido, fora da janela, mídia)", () => {
    expect(erroDeConta({ status: "failed", errors: [{ code: 100, title: "Invalid parameter" }] })).toBeNull();
    expect(erroDeConta({ status: "failed", errors: [{ code: 131047, title: "Re-engagement message" }] })).toBeNull();
    expect(erroDeConta({ status: "failed", errors: [{ code: 131053, title: "Media upload error" }] })).toBeNull();
    expect(erroDeConta({ status: "failed" })).toBeNull();
  });
});
