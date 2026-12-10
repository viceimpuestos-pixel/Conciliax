import { describe, it, expect } from 'vitest';
import { buildBankDataset, buildLedgerDataset } from '../src/core/parsing/buildDataset';
import { reconcile } from '../src/core/reconciliation/engine';
import { DEFAULT_CONFIG } from '../src/core/reconciliation/config';
import { computeKpis } from '../src/core/analytics/kpis';
import { chronologicalWithBalance, isDescendingFile } from '../src/core/analytics/balanceOrder';
import type { RawSheet } from '../src/core/types';

const sheet = (rows: unknown[][]): RawSheet => ({
  fileName: 'extracto.xlsx', sheetName: 'h', sheetNames: ['h'], headerRowIndex: 0,
  headers: ['FECHA', 'DESCRIPCION', 'DEBITO', 'CREDITO', 'SALDO'], rows, totalRows: rows.length,
});
const MAP = { date: 0, description: 1, debit: 2, credit: 3, balance: 4 };

// Saldo inicial 1.000. Cronológicamente:
//   01/09 +500 -> 1.500 | 01/09 -200 -> 1.300 | 02/09 +100 -> 1.400 | 02/09 -50 -> 1.350
const ASC = [
  ['2026-09-01', 'CONSIGNACION', 0, 500, 1500],
  ['2026-09-01', 'PAGO PROVEEDOR', 200, 0, 1300],
  ['2026-09-02', 'ABONO', 0, 100, 1400],
  ['2026-09-02', 'COMISION', 50, 0, 1350],
];
const DESC = ASC.slice().reverse();

function bankOf(rows: unknown[][]) {
  return buildBankDataset(sheet(rows), MAP);
}

function kpisOf(rows: unknown[][]) {
  const bank = bankOf(rows);
  const result = reconcile({ bank: bank.rows, ledger: [], config: DEFAULT_CONFIG });
  return computeKpis(bank.rows, [], result, { bankOpening: bank.stats.openingBalance });
}

describe('saldos con extracto en orden ascendente (regresión)', () => {
  it('deduce saldo inicial y final', () => {
    expect(bankOf(ASC).stats.openingBalance).toBe(1000);
    const k = kpisOf(ASC);
    expect(k.saldoBanco).toBe(1350);
    expect(k.saldoBancoOrigen).toBe('extracto');
  });
});

describe('saldos con extracto en orden descendente (lo más reciente arriba)', () => {
  it('detecta el sentido del archivo', () => {
    expect(isDescendingFile(bankOf(DESC).rows)).toBe(true);
    expect(isDescendingFile(bankOf(ASC).rows)).toBe(false);
  });

  it('deduce el saldo inicial desde el movimiento más antiguo', () => {
    expect(bankOf(DESC).stats.openingBalance).toBe(1000);
  });

  it('toma como saldo final el último movimiento del último día', () => {
    expect(kpisOf(DESC).saldoBanco).toBe(1350);
  });

  it('cuadra: saldo final = inicial + neto de movimientos', () => {
    const bank = bankOf(DESC);
    const neto = bank.rows.reduce((a, r) => a + r.amount, 0);
    expect(kpisOf(DESC).saldoBanco).toBe((bank.stats.openingBalance as number) + neto);
  });

  it('funciona con todos los movimientos el mismo día (sólo el saldo corrido indica el orden)', () => {
    const sameDay = [
      ['2026-09-05', 'C', 30, 0, 1270],
      ['2026-09-05', 'B', 0, 100, 1300],
      ['2026-09-05', 'A', 0, 200, 1200],
    ];
    expect(bankOf(sameDay).stats.openingBalance).toBe(1000);
    expect(kpisOf(sameDay).saldoBanco).toBe(1270);
  });

  it('la diferencia de saldo inicial usa el saldo inicial real', () => {
    const bank = bankOf(DESC);
    const result = reconcile({ bank: bank.rows, ledger: [], config: DEFAULT_CONFIG });
    const k = computeKpis(bank.rows, [], result, { ledgerOpening: 1000 });
    expect(k.diferenciaSaldoInicial).toBe(0);
  });
});

describe('auxiliar contable en orden descendente', () => {
  it('toma el saldo final del movimiento más reciente', () => {
    const aux: RawSheet = {
      fileName: 'aux.xlsx', sheetName: 'h', sheetNames: ['h'], headerRowIndex: 0,
      headers: ['FECHA', 'DESCRIPCION', 'DEBITO', 'CREDITO', 'SALDO'],
      rows: [
        ['2026-09-02', 'PAGO', 0, 50, 1350],
        ['2026-09-02', 'RECAUDO', 100, 0, 1400],
        ['2026-09-01', 'RECAUDO', 300, 0, 1300],
      ],
      totalRows: 3,
    };
    const ledger = buildLedgerDataset(aux, MAP);
    const result = reconcile({ bank: [], ledger: ledger.rows, config: DEFAULT_CONFIG });
    const k = computeKpis([], ledger.rows, result);
    expect(k.saldoContable).toBe(1350);
  });
});

describe('chronologicalWithBalance', () => {
  it('ignora filas sin saldo y conserva la posición de filas sin fecha', () => {
    const rows = [
      { rowIndex: 1, date: new Date(2026, 8, 1), amount: 10, balance: 110 },
      { rowIndex: 2, date: null, amount: 5, balance: 115 },
      { rowIndex: 3, date: new Date(2026, 8, 2), amount: 5, balance: null },
      { rowIndex: 4, date: new Date(2026, 8, 3), amount: -15, balance: 100 },
    ];
    expect(chronologicalWithBalance(rows).map((r) => r.rowIndex)).toEqual([1, 2, 4]);
  });
});
