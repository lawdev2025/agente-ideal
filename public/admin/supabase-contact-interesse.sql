-- =====================================================================
-- INTERESSE ACUMULADO por contato (Interessados em Matrícula / em Eixo).
--
--   interesse_matricula → já falou de Seletiva ou de Matrícula alguma vez
--   interesse_eixo      → já falou do Eixo (pré-vestibular) alguma vez
--
-- Mora fora de `tag` porque `tag` é sobrescrita a cada mensagem: quem
-- perguntou do Eixo e depois mandou "qual o valor?" virava "matricula" e
-- sumia da Tag Eixo (33 de 157 em 26/11/2026). Estas colunas só ligam,
-- nunca desligam.
--
-- Quem escreve:
--   - StateRepository.setContactTag → na hora, a cada mensagem com sinal
--   - scripts/interesse-backfill.ts → retroativo, relendo o histórico
--
-- Rode UMA VEZ no SQL Editor do Supabase. É idempotente.
-- =====================================================================

ALTER TABLE contacts ADD COLUMN IF NOT EXISTS interesse_matricula BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS interesse_eixo      BOOLEAN NOT NULL DEFAULT false;

-- Já liga quem tem a tag hoje (o script completa com o histórico).
UPDATE contacts SET interesse_matricula = true
 WHERE NOT interesse_matricula AND (tag IN ('seletiva', 'matricula') OR seletiva_status IS NOT NULL);
UPDATE contacts SET interesse_eixo = true
 WHERE NOT interesse_eixo AND tag = 'eixo';

CREATE INDEX IF NOT EXISTS idx_contacts_interesse_matricula ON contacts(interesse_matricula) WHERE interesse_matricula;
CREATE INDEX IF NOT EXISTS idx_contacts_interesse_eixo      ON contacts(interesse_eixo)      WHERE interesse_eixo;

-- Faz o PostgREST enxergar as colunas novas sem esperar o cache expirar.
NOTIFY pgrst, 'reload schema';
