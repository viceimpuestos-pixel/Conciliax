/**
 * Tipo de documento en el cruce DIAN ↔ auxiliar: factura, nota crédito,
 * nota débito o documento soporte.
 *
 * Las notas crédito restan: en el reporte cruzado se muestran en negativo y
 * nunca se cruzan contra una factura (ni al revés), aunque coincidan valor y
 * tercero.
 */

import type { DianTx, LedgerTx } from '../types';
import { normalizeText } from '../normalize/text';

export type DocKind = 'FACTURA' | 'NOTA_CREDITO' | 'NOTA_DEBITO' | 'DOC_SOPORTE' | 'OTRO';

export const DOC_KIND_LABEL: Record<DocKind, string> = {
  FACTURA: 'Factura',
  NOTA_CREDITO: 'Nota crédito',
  NOTA_DEBITO: 'Nota débito',
  DOC_SOPORTE: 'Documento soporte',
  OTRO: 'Otro',
};

const NC = /\bNOTA (DE )?CREDITO\b|\bNOTA CR\b|\bCREDIT NOTE\b|\bN C\b|\bNCE?\b|\bDEVOLUCION\b/;
const ND = /\bNOTA (DE )?DEBITO\b|\bNOTA DB\b|\bDEBIT NOTE\b|\bN D\b|\bNDE?\b/;
const DS = /\bDOCUMENTO SOPORTE\b|\bDOC SOPORTE\b/;
const FV = /\bFACTURA\b|\bINVOICE\b/;

/** Tipo de un documento DIAN: por la columna "Tipo de documento" y, si no, por el prefijo. */
export function dianDocKind(d: DianTx): DocKind {
  const t = normalizeText(d.documentType);
  if (t) {
    if (NC.test(t)) return 'NOTA_CREDITO';
    if (ND.test(t)) return 'NOTA_DEBITO';
    if (DS.test(t)) return 'DOC_SOPORTE';
    if (FV.test(t)) return 'FACTURA';
  }
  const p = normalizeText(d.prefix).replace(/\s/g, '');
  if (/^NC/.test(p)) return 'NOTA_CREDITO';
  if (/^ND/.test(p)) return 'NOTA_DEBITO';
  return 'FACTURA';
}

/**
 * Tipo del registro contable, sólo cuando hay una señal clara (tipo de
 * comprobante o descripción). null = no se sabe.
 */
export function ledgerDocKind(l: LedgerTx): DocKind | null {
  const t = normalizeText([l.documentType, l.description].filter(Boolean).join(' '));
  // "NC-3234-0", "NB-369547-0": comprobante interno del software contable
  // (nota contable, nota bancaria), no una nota crédito electrónica.
  const internal = /^[A-Z]{1,4}-\d+-\d+$/i.test(String(l.documentNumber ?? '').trim());
  const doc = internal ? '' : normalizeText(l.documentNumber).replace(/\s/g, '');
  if (NC.test(t) || /^NC\d/.test(doc)) return 'NOTA_CREDITO';
  if (ND.test(t) || /^ND\d/.test(doc)) return 'NOTA_DEBITO';
  if (FV.test(t)) return 'FACTURA';
  return null;
}

/** Signo con el que el documento suma en el reporte: las notas crédito restan. */
export function kindSign(k: DocKind | null): 1 | -1 {
  return k === 'NOTA_CREDITO' ? -1 : 1;
}

/** ¿Pueden cruzarse? Factura y nota crédito nunca. */
export function kindsCompatible(dian: DocKind, ledger: DocKind | null): boolean {
  if (!ledger) return true;
  const credit = (k: DocKind) => k === 'NOTA_CREDITO';
  return credit(dian) === credit(ledger);
}
