/**
 * Extracto PDF de Bancolombia (cuenta corriente) que no conciliaba:
 * - el período viene como "DESDE: 2026/10/31 HASTA: 2026/11/30" (año primero),
 * - el saldo en cero se imprime ".00",
 * - hay cargos "SERVICIO PAGOS A TERCEROS" y "SERVICIO E-MAILS ENVIADOS" que el
 *   auxiliar lleva dentro del asiento mensual de gastos bancarios.
 */
import { describe, it, expect } from 'vitest';
import { parseStatementLines } from '../src/core/parsing/pdfStatement';
import { reconcile } from '../src/core/reconciliation/engine';
import { DEFAULT_CONFIG } from '../src/core/reconciliation/config';
import type { BankTx, LedgerTx } from '../src/core/types';

const LINES = [
  ['ESTADO DE CUENTA'],
  ['DESDE:', '2026/10/31', 'HASTA:', '2026/11/30'],
  ['CUENTA CORRIENTE'],
  ['NÚMERO', '23718462288'],
  ['www.bancolombia.com/comercios'],
  ['SALDO ANTERIOR', '$', '1,000.00', 'SALDO', 'PROMEDIO', '$', '1,840,081'],
  ['SALDO ACTUAL', '$', '499,500.00', 'RETEFUENTE', '$', '.00'],
  ['FECHA', 'DESCRIPCIÓN', 'SUCURSAL', 'DCTO.', 'VALOR', 'SALDO'],
  ['1/11', 'COBRO TARIFA', 'PLAN', 'SVN', '-575.99', '424.01'],
  ['11/11', 'COBRO IVA PAGOS', 'AUTOMATICOS', '-424.01', '.00'],
  ['13/11', 'COMISION RECAUDO', 'CAJA', '-500.00', '-500.00'],
  ['19/11', 'TRANSFERENCIA', 'CTA', 'SUC', 'VIRTUAL', '500,000.00', '499,500.00'],
];

describe('extracto PDF Bancolombia con período año/mes/día', () => {
  const st = parseStatementLines(LINES)!;

  it('lo lee con el lector por filas', () => {
    expect(st).not.toBeNull();
    expect(st.bank).toBe('Bancolombia');
    expect(st.accountNumber).toBe('23718462288');
    expect(st.rejected).toBe(0);
  });

  it('no pierde los movimientos que dejan el saldo en cero o en sobregiro', () => {
    expect(st.rows.map((r) => r.date)).toEqual(['2026-11-01', '2026-11-11', '2026-11-13', '2026-11-19']);
    expect(st.rows[1]).toMatchObject({ debit: 424.01, balance: 0 });
    expect(st.rows[2]).toMatchObject({ debit: 500, balance: -500 });
    expect(st.rows[3]).toMatchObject({ credit: 500000, balance: 499500 });
  });

  it('cuadra: saldo anterior + movimientos = saldo actual', () => {
    const neto = st.rows.reduce((a, r) => a + r.credit - r.debit, 0);
    expect(Math.round(((st.openingBalance as number) + neto) * 100) / 100).toBe(st.closingBalance);
  });
});

describe('gastos bancarios agrupados con cargos SERVICIO PAGOS / E-MAILS', () => {
  const d = (day: number) => new Date(2026, 10, day, 12);
  let n = 0;
  const B = (day: number, description: string, amount: number): BankTx => ({
    id: 'B' + ++n, rowIndex: n, date: d(day), valueDate: null, description, reference: '', document: '',
    transactionNumber: '', debit: -amount, credit: 0, amount, balance: null, thirdPartyId: '', thirdPartyName: '', raw: {},
  });

  it('los cruza contra el asiento mensual de gastos bancarios', () => {
    const bank = [
      B(3, 'SERVICIO PAGO A OTROS BANCOS', -4413.57),
      B(5, 'SERVICIO PAGOS A TERCEROS', -3990),
      B(30, 'SERVICIO E-MAILS ENVIADOS', -80640),
      B(30, 'IVA COMISION E-MAILS', -15321.6),
      B(30, 'IMPTO GOBIERNO 4X1000', -323.01),
    ];
    const total = bank.reduce((a, b) => a + b.amount, 0);
    const ledger: LedgerTx[] = [{
      id: 'C1', rowIndex: 1, date: d(30), accountCode: '11100503', accountName: '', thirdPartyId: '', thirdPartyIdRaw: '',
      thirdPartyName: '', documentType: '', documentNumber: '', invoiceNumber: '', description: 'GASTOS BANCARIOS BGT',
      debit: 0, credit: -total, amount: Math.round(total * 100) / 100, balance: null, raw: {},
    } as LedgerTx];
    const r = reconcile({ bank, ledger, config: DEFAULT_CONFIG });
    for (const b of bank) expect(r.bankStatus.get(b.id)).toBe('CONCILIADO');
    expect(r.ledgerStatus.get('C1')).toBe('CONCILIADO');
  });
});
