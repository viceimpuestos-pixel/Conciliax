/**
 * Orden cronológico de movimientos con saldo corrido.
 *
 * Muchos bancos entregan el extracto con lo más reciente arriba (orden
 * descendente) y con varios movimientos el mismo día. Ordenar sólo por fecha y
 * luego por número de fila deja, en un extracto descendente, el movimiento
 * equivocado como "primero" o "último" de cada día, y con eso el saldo inicial
 * y el saldo final salen mal.
 *
 * Aquí se detecta el sentido del archivo con la continuidad del saldo corrido
 * (saldo anterior + valor = saldo de la fila) y, si no es concluyente, con las
 * fechas de la primera y la última fila. Luego se ordena por fecha respetando,
 * dentro de cada día, el sentido detectado.
 */

import { round2 } from '../normalize/money';

export interface BalanceRow {
  rowIndex: number;
  date: Date | null;
  amount: number;
  balance: number | null;
}

const TOL = 0.01;

function chains(prev: BalanceRow, next: BalanceRow): boolean {
  return Math.abs((prev.balance as number) + next.amount - (next.balance as number)) < TOL;
}

/** true si el archivo viene con lo más reciente arriba. */
export function isDescendingFile<T extends BalanceRow>(fileOrdered: T[]): boolean {
  let asc = 0;
  let desc = 0;
  for (let i = 1; i < fileOrdered.length; i++) {
    const a = fileOrdered[i - 1];
    const b = fileOrdered[i];
    if (chains(a, b)) asc++;
    if (chains(b, a)) desc++;
  }
  if (asc !== desc) return desc > asc;

  const dated = fileOrdered.filter((r) => r.date);
  if (dated.length >= 2) {
    return (dated[0].date as Date).getTime() > (dated[dated.length - 1].date as Date).getTime();
  }
  return false;
}

/**
 * Filas con saldo válido, en orden cronológico (de la más antigua a la más
 * reciente). Las filas sin fecha conservan su posición relativa.
 */
export function chronologicalWithBalance<T extends BalanceRow>(rows: T[]): T[] {
  const fileOrdered = rows
    .filter((r) => r.balance !== null && Number.isFinite(r.balance))
    .slice()
    .sort((a, b) => a.rowIndex - b.rowIndex);
  const seq = isDescendingFile(fileOrdered) ? fileOrdered.slice().reverse() : fileOrdered;

  // Una fila sin fecha hereda la de la fila anterior para no saltar al inicio.
  let last = Number.NEGATIVE_INFINITY;
  const keyed = seq.map((r, pos) => {
    if (r.date) last = r.date.getTime();
    return { r, t: r.date ? r.date.getTime() : last, pos };
  });
  keyed.sort((a, b) => a.t - b.t || a.pos - b.pos);
  return keyed.map((k) => k.r);
}

/** Saldo antes del primer movimiento y saldo después del último. */
export function openingAndClosing<T extends BalanceRow>(
  rows: T[],
): { opening: number | null; closing: number | null; ordered: T[] } {
  const ordered = chronologicalWithBalance(rows);
  if (!ordered.length) return { opening: null, closing: null, ordered };
  const first = ordered[0];
  const lastRow = ordered[ordered.length - 1];
  return {
    opening: round2((first.balance as number) - first.amount),
    closing: round2(lastRow.balance as number),
    ordered,
  };
}
