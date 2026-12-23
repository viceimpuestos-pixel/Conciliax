/** Observaciones escritas por el usuario en el cruce DIAN. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RawSheet } from '../src/core/types';
import { detectMapping } from '../src/core/parsing/columnMap';
import { buildDianDataset, buildLedgerDataset } from '../src/core/parsing/buildDataset';
import { DEFAULT_DIAN_CONFIG, reconcileDian } from '../src/core/reconciliation/dianEngine';
import { dianNoteKey, ledgerNoteKey } from '../src/core/reconciliation/dianNotes';
import { buildDianCrossRows, buildDianNoteRows } from '../src/core/export/dianExcel';

const sheet = (headers: string[], rows: unknown[][]): RawSheet =>
  ({ fileName: 't.xlsx', sheetName: 'H', headers, rows, headerRowIndex: 0, totalRows: rows.length }) as RawSheet;

const DIAN_H = ['TIPO DOCUMENTO', 'NIT EMISOR', 'RAZON SOCIAL EMISOR', 'PREFIJO', 'NUMERO', 'FECHA EMISION', 'VALOR TOTAL', 'IVA', 'ESTADO'];
const AUX_H = ['FECHA', 'CUENTA', 'NIT TERCERO', 'NOMBRE TERCERO', 'DOCUMENTO', 'NUMERO FACTURA', 'DESCRIPCION', 'DEBITO', 'CREDITO'];
const F880 = ['Factura electrónica', '806011845', 'ABINTEC SAS', 'FESI', '880', '03/11/2026', 1190000, 190000, 'Validado'];
const F901 = ['Factura electrónica', '900123456', 'OTRO SAS', 'FE', '901', '05/11/2026', 500000, 0, 'Validado'];
const NC901 = ['Nota de crédito electrónica', '900123456', 'OTRO SAS', 'FE', '901', '06/11/2026', 200000, 0, 'Validado'];

const dianOf = (rows: unknown[][]) => {
  const s = sheet(DIAN_H, rows);
  return buildDianDataset(s, detectMapping(s, 'dian').mapping).rows;
};
const ledger = () => {
  const s = sheet(AUX_H, [
    ['07/11/2026', '22050505', '806011845', 'ABINTEC SAS', 'FC-1-0', 'FESI 880', 'CUENTA POR PAGAR', 0, 1190000],
    ['07/11/2026', '51359505', '806011845', 'ABINTEC SAS', 'FC-1-0', 'FESI 880', 'SERVICIOS', 1000000, 0],
  ]);
  return buildLedgerDataset(s, detectMapping(s, 'ledger').mapping, { ledgerSign: 'debito-ingreso' }).rows;
};

describe('observaciones DIAN', () => {
  it('la llave no depende de la posición de la fila en el reporte', () => {
    const a = dianOf([F880, F901]).find((d) => d.number === '901')!;
    const b = dianOf([F901, F880]).find((d) => d.number === '901')!;
    expect(a.id).not.toBe(b.id);
    expect(dianNoteKey(a)).toBe(dianNoteKey(b));
  });

  it('separa la factura y la nota crédito con el mismo número', () => {
    const [f, nc] = dianOf([F901, NC901]);
    expect(dianNoteKey(f)).not.toBe(dianNoteKey(nc));
  });

  it('salen en el Excel sin cambiar el estado del cruce', () => {
    const dian = dianOf([F880, F901]);
    const aux = ledger();
    const result = reconcileDian({ dian, ledger: aux, config: DEFAULT_DIAN_CONFIG });
    const expense = aux.find((l) => l.accountCode.startsWith('51'))!;
    const notes = { [dianNoteKey(dian[1])]: 'Factura rechazada', [ledgerNoteKey(expense)]: 'No está al gasto' };
    const row = buildDianCrossRows(dian, aux, result, notes).find((r) => r.dianDoc === 'FE 901')!;
    expect(row.observacion).toBe('No conciliado');
    expect(row.observacionManual).toBe('Factura rechazada');
    expect(buildDianNoteRows(dian, aux, result, notes).map((r) => [r.Origen, r.Observación])).toEqual([
      ['DIAN', 'Factura rechazada'],
      ['Contabilidad', 'No está al gasto'],
    ]);
  });
});

describe('guardado de observaciones', () => {
  let saved: Record<string, string>;
  beforeEach(() => {
    saved = {};
    vi.resetModules();
    vi.stubGlobal('localStorage', { getItem: (k: string) => saved[k] ?? null, setItem: (k: string, v: string) => void (saved[k] = v) });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('se conservan al volver a abrir la aplicación y se pueden borrar', async () => {
    const first = (await import('../src/state/store')).useStore;
    first.getState().setDianNote('k', '  Factura rechazada ');
    first.getState().clearDian();
    vi.resetModules();
    const second = (await import('../src/state/store')).useStore;
    expect(second.getState().dianNotes).toEqual({ k: 'Factura rechazada' });
    second.getState().setDianNote('k', ' ');
    expect(second.getState().dianNotes).toEqual({});
  });

  it('avisa si el navegador no deja guardar', async () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('x'); } });
    const { useStore } = await import('../src/state/store');
    useStore.getState().setDianNote('k', 'Factura rechazada');
    expect(useStore.getState().dianNotes.k).toBe('Factura rechazada');
    expect(useStore.getState().dianError).toMatch(/no permitió guardar/);
  });
});
