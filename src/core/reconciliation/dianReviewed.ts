/**
 * Marca "Revisado": el usuario ya verificó un pendiente (se registró en otro
 * mes, no va al gasto…) y no quiere seguir viéndolo entre los pendientes por
 * conciliar. No cambia el cruce del motor: sólo el estado que se muestra.
 */

import type { DianMatchStatus, DianReconciliationResult, DianTx, LedgerTx } from '../types';
import { dianNoteKey, ledgerNoteKey, type DianReviewed } from './dianNotes';

/** Estados que ya están resueltos: no hay nada que marcar como revisado. */
const SETTLED = new Set<DianMatchStatus>(['CONCILIADO', 'NO_VALIDO', 'ANULADO_NC', 'IGNORADO']);

export const canReview = (status: DianMatchStatus) => !SETTLED.has(status);

/** Lo que falta por conciliar (un tercero sin documentos DIAN no cuenta como pendiente). */
export const isPending = (status: DianMatchStatus) => canReview(status) && status !== 'REVISADO' && status !== 'FUERA_DE_ALCANCE';

/** El mismo resultado, con los pendientes revisados en estado REVISADO. */
export function applyReviewed(
  dian: DianTx[],
  ledger: LedgerTx[],
  result: DianReconciliationResult,
  reviewed: DianReviewed,
): DianReconciliationResult {
  const mark = <T extends { id: string }>(rows: T[], statuses: Map<string, DianMatchStatus>, keyOf: (row: T) => string) => {
    const next = new Map(statuses);
    for (const row of rows) {
      if (canReview(statuses.get(row.id) ?? 'NO_CONCILIADO') && reviewed[keyOf(row)]) next.set(row.id, 'REVISADO');
    }
    return next;
  };
  return {
    ...result,
    dianStatus: mark(dian, result.dianStatus, dianNoteKey),
    ledgerStatus: mark(ledger, result.ledgerStatus, ledgerNoteKey),
  };
}

/**
 * Llaves que se marcan juntas: la factura y los registros contables con los que
 * cruzó (p. ej. con diferencia de valor) son el mismo pendiente.
 */
export function reviewKeys(
  target: { dian: DianTx } | { ledger: LedgerTx },
  dian: DianTx[],
  ledger: LedgerTx[],
  result: DianReconciliationResult,
): string[] {
  const dianId = 'dian' in target
    ? target.dian.id
    : result.byLedger.get(target.ledger.id)?.dianId ?? result.ledgerCoverage?.get(target.ledger.id);
  const own = 'dian' in target ? dianNoteKey(target.dian) : ledgerNoteKey(target.ledger);
  if (!dianId) return [own];
  return [
    ...new Set([
      own,
      ...dian.filter((d) => d.id === dianId).map(dianNoteKey),
      ...ledger
        .filter((l) => result.byLedger.get(l.id)?.dianId === dianId || result.ledgerCoverage?.get(l.id) === dianId)
        .map(ledgerNoteKey),
    ]),
  ];
}
