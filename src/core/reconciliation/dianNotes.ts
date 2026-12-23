/**
 * Observaciones que escribe el usuario sobre los documentos del cruce DIAN
 * ("Factura rechazada", "Contabilizada después del mes"…).
 *
 * Se guardan en el navegador con una llave propia del documento, no con el id
 * de la fila (D00001…), que cambia cada vez que se descarga el reporte: así la
 * observación reaparece al volver a cargar los archivos.
 */

import type { DianTx, LedgerTx } from '../types';
import { toISODate } from '../normalize/dates';
import { normalizeRef } from '../normalize/text';
import { dianDocKind } from './dianDocKind';

/** Observaciones por llave de documento. */
export type DianNotes = Record<string, string>;

/** Conceptos sugeridos; el usuario puede escribir cualquier otro texto. */
export const DIAN_NOTE_SUGGESTIONS = [
  'Contabilizado',
  'Factura rechazada',
  'Contabilizada después del mes',
  'No está al gasto',
  'Pendiente por contabilizar',
  'Contabilizada a nombre de otro tercero',
];

const NOTES_STORAGE = 'conciliax.dian.observaciones';
const REVIEWED_STORAGE = 'conciliax.dian.revisados';

export function dianNoteKey(d: DianTx): string {
  // La nota crédito puede llevar el mismo número de la factura: el tipo las separa.
  return ['D', d.nit, dianDocKind(d), d.documentKey || d.cufe || toISODate(d.issueDate) + '/' + d.amount].join('|');
}

/** Dos líneas idénticas del mismo comprobante comparten la observación. */
export function ledgerNoteKey(l: LedgerTx): string {
  return [
    'L',
    l.thirdPartyId,
    normalizeRef(l.documentNumber),
    normalizeRef(l.invoiceNumber),
    l.accountCode,
    toISODate(l.date),
    l.debit,
    l.credit,
    normalizeRef(l.description),
  ].join('|');
}

/** null = el navegador no deja leer lo guardado (o está dañado). */
function load(storageKey: string): Record<string, string> | null {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    return null;
  }
}

/** Devuelve false si el navegador no permitió guardar. */
function save(storageKey: string, values: Record<string, string>): boolean {
  try {
    localStorage.setItem(storageKey, JSON.stringify(values));
    return true;
  } catch {
    return false;
  }
}

export const loadDianNotes = () => load(NOTES_STORAGE);
export const saveDianNotes = (notes: DianNotes) => save(NOTES_STORAGE, notes);

/** Documentos marcados como revisados: llave del documento → fecha en que se marcó. */
export type DianReviewed = Record<string, string>;
export const loadDianReviewed = () => load(REVIEWED_STORAGE);
export const saveDianReviewed = (reviewed: DianReviewed) => save(REVIEWED_STORAGE, reviewed);
