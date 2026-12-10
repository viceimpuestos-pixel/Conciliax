import { describe, it, expect } from 'vitest';
import { buildBankDataset, buildLedgerDataset, buildDianDataset } from '../src/core/parsing/buildDataset';
import { parseMoney, moneySuffix } from '../src/core/normalize/money';
import type { ColumnMapping, RawSheet } from '../src/core/types';

const sheet = (headers: string[], rows: unknown[][]): RawSheet => ({
  fileName: 'x.xlsx', sheetName: 'h', sheetNames: ['h'], headerRowIndex: 0, headers, rows, totalRows: rows.length,
});

const map = (m: Partial<Record<string, number>>): ColumnMapping => ({
  date: -1, description: -1, debit: -1, credit: -1, amount: -1, balance: -1, ...m,
} as ColumnMapping);

describe('parseMoney con sufijo DB / CR', () => {
  it('DB al final es débito (negativo)', () => {
    expect(parseMoney('1.234.567,89 DB')).toBe(-1234567.89);
    expect(parseMoney('$ 50.000 db')).toBe(-50000);
    expect(parseMoney('50.000DB')).toBe(-50000);
    expect(parseMoney('50.000 DÉBITO')).toBe(-50000);
  });
  it('CR al final sigue siendo positivo', () => {
    expect(parseMoney('1.234.567,89 CR')).toBe(1234567.89);
    expect(parseMoney('50.000CR')).toBe(50000);
  });
  it('moneySuffix detecta la naturaleza', () => {
    expect(moneySuffix('1.000 DB')).toBe('DB');
    expect(moneySuffix('1.000 CR')).toBe('CR');
    expect(moneySuffix('1.000')).toBeNull();
    expect(moneySuffix(1000)).toBeNull();
  });
});

describe('extracto: fila SALDO ANTERIOR', () => {
  const headers = ['FECHA', 'DESCRIPCION', 'VALOR', 'SALDO'];
  const m = map({ date: 0, description: 1, amount: 2, balance: 3 });

  for (const dropTotals of [true, false]) {
    it(`se toma como saldo y no como movimiento (dropTotals=${dropTotals})`, () => {
      const ds = buildBankDataset(
        sheet(headers, [
          ['01/03/2026', 'SALDO ANTERIOR', '1.000.000', '1.000.000'],
          ['05/03/2026', 'CONSIGNACION', '200.000', '1.200.000'],
          ['06/03/2026', 'RETIRO', '-50.000', '1.150.000'],
        ]),
        m,
        { dropTotals },
      );
      expect(ds.rows).toHaveLength(2);
      expect(ds.rows.map((r) => r.description)).toEqual(['CONSIGNACION', 'RETIRO']);
      expect(ds.stats.openingBalance).toBe(1000000);
    });
  }
});

describe('auxiliar: fila SALDO ANTERIOR', () => {
  it('no se importa como movimiento', () => {
    const ds = buildLedgerDataset(
      sheet(['FECHA', 'DETALLE', 'DEBITO', 'CREDITO', 'SALDO'], [
        [null, 'SALDO ANTERIOR', '500.000', null, '500.000'],
        ['05/03/2026', 'RECAUDO', '100.000', null, '600.000'],
      ]),
      map({ date: 0, description: 1, debit: 2, credit: 3, balance: 4 }),
      { dropTotals: false },
    );
    expect(ds.rows).toHaveLength(1);
    expect(ds.rows[0].description).toBe('RECAUDO');
    expect(ds.stats.openingBalance).toBe(500000);
  });
});

describe('filas que empiezan por TOTAL / SUMA / SUBTOTAL', () => {
  const headers = ['FECHA', 'DESCRIPCION', 'DEBITO', 'CREDITO'];
  const m = map({ date: 0, description: 1, debit: 2, credit: 3 });

  it('conserva movimientos reales con fecha', () => {
    const ds = buildBankDataset(
      sheet(headers, [
        ['05/03/2026', 'TOTAL PAGO PSE PROVEEDOR', '300.000', null],
        ['06/03/2026', 'SUMA ASEGURADA POLIZA', '80.000', null],
        ['07/03/2026', 'SUBTOTAL FACTURA 123', null, '45.000'],
        ['08/03/2026', 'CONSIGNACION', null, '10.000'],
      ]),
      m,
    );
    expect(ds.rows.map((r) => r.description)).toEqual([
      'TOTAL PAGO PSE PROVEEDOR',
      'SUMA ASEGURADA POLIZA',
      'SUBTOTAL FACTURA 123',
      'CONSIGNACION',
    ]);
  });

  it('sigue descartando las filas de total sin fecha y los saldos finales', () => {
    const ds = buildBankDataset(
      sheet(headers, [
        ['05/03/2026', 'TOTAL PAGO PSE', '300.000', null],
        [null, 'TOTAL', '300.000', '0'],
        [null, 'SUBTOTAL MARZO', '300.000', '0'],
        ['31/03/2026', 'SALDO FINAL', null, '700.000'],
        ['31/03/2026', 'GRAN TOTAL', '300.000', null],
      ]),
      m,
    );
    expect(ds.rows.map((r) => r.description)).toEqual(['TOTAL PAGO PSE']);
  });

  it('en el auxiliar también conserva el movimiento fechado', () => {
    const ds = buildLedgerDataset(
      sheet(headers, [
        ['05/03/2026', 'TOTAL NOMINA MARZO', null, '2.000.000'],
        [null, 'TOTALES', '0', '2.000.000'],
      ]),
      m,
    );
    expect(ds.rows).toHaveLength(1);
    expect(ds.rows[0].credit).toBe(2000000);
  });
});

describe('columna única de valor con sufijo DB / CR', () => {
  it('extracto: DB es débito y CR es crédito', () => {
    const ds = buildBankDataset(
      sheet(['FECHA', 'DESCRIPCION', 'VALOR'], [
        ['05/03/2026', 'CHEQUE', '150.000 DB'],
        ['06/03/2026', 'ABONO', '90.000 CR'],
      ]),
      map({ date: 0, description: 1, amount: 2 }),
    );
    expect(ds.rows[0]).toMatchObject({ debit: 150000, credit: 0, amount: -150000 });
    expect(ds.rows[1]).toMatchObject({ debit: 0, credit: 90000, amount: 90000 });
  });

  it('auxiliar: DB es débito contable con cualquier convención de signo', () => {
    for (const ledgerSign of ['debito-ingreso', 'credito-ingreso'] as const) {
      const ds = buildLedgerDataset(
        sheet(['FECHA', 'DETALLE', 'VALOR', 'SALDO'], [
          ['05/03/2026', 'RECAUDO', '150.000 DB', '650.000 DB'],
          ['06/03/2026', 'PAGO', '90.000 CR', '560.000 DB'],
        ]),
        map({ date: 0, description: 1, amount: 2, balance: 3 }),
        { ledgerSign },
      );
      expect(ds.rows[0]).toMatchObject({ debit: 150000, credit: 0 });
      expect(ds.rows[1]).toMatchObject({ debit: 0, credit: 90000 });
      if (ledgerSign === 'debito-ingreso') {
        // Saldo de naturaleza débito en la cuenta de bancos = saldo positivo.
        expect(ds.rows[0].balance).toBe(650000);
        expect(ds.rows[1].balance).toBe(560000);
      }
    }
  });

  it('extracto: saldo con DB es sobregiro (negativo)', () => {
    const ds = buildBankDataset(
      sheet(['FECHA', 'DESCRIPCION', 'VALOR', 'SALDO'], [['05/03/2026', 'CHEQUE', '150.000 DB', '20.000 DB']]),
      map({ date: 0, description: 1, amount: 2, balance: 3 }),
    );
    expect(ds.rows[0].balance).toBe(-20000);
  });
});

describe('DIAN', () => {
  it('descarta SALDO INICIAL como antes y conserva TOTAL fechado', () => {
    const ds = buildDianDataset(
      sheet(['FECHA', 'NIT', 'FOLIO', 'TOTAL', 'DESC'], [
        [null, null, null, '1.000', 'SALDO INICIAL'],
        ['05/03/2026', '900123456', 'F1', '1.000', 'TOTAL SERVICIOS'],
      ]),
      { issueDate: 0, nit: 1, number: 2, amount: 3, documentType: -1, status: -1, description: 4 } as ColumnMapping,
    );
    expect(ds.rows).toHaveLength(1);
  });
});
