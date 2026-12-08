// Courier catalog (Direct / Via / By Sea service options) queries.
//
// `couriers` is a GLOBAL table (see migration 0042_couriers + 0050) — no
// branch_id, no RLS. Rows are split by shipment_type (domestic |
// international) so shared category names (Direct / Via) don't leak across
// the two booking forms.

import type { Sql } from "../../db/pool.js";
import { publicId } from "../../lib/ids.js";
import type { CreateCourierInput, UpdateCourierInput } from "./schema.js";

type Run = <T>(fn: (sql: Sql) => Promise<T>) => Promise<T>;

export class CourierError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export type CourierCategory = "Direct" | "Via" | "By Sea";
export type CourierLevel = "Standard" | "Express" | "Freight";
export type CourierShipmentType = "domestic" | "international";

export interface Courier {
  publicId: string;
  shipmentType: CourierShipmentType;
  category: CourierCategory;
  name: string;
  level: CourierLevel;
  minDays: number;
  maxDays: number;
  isActive: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

function mapRow(r: Record<string, unknown>): Courier {
  return {
    publicId: r.public_id as string,
    shipmentType: r.shipment_type as CourierShipmentType,
    category: r.category as CourierCategory,
    name: r.name as string,
    level: r.level as CourierLevel,
    minDays: r.min_days as number,
    maxDays: r.max_days as number,
    isActive: r.is_active as boolean,
    sortOrder: r.sort_order as number,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

const SELECT_COLS = `public_id, shipment_type, category, name, level, min_days, max_days, is_active, sort_order, created_at, updated_at`;

export async function listCouriers(
  run: Run,
  opts: { activeOnly?: boolean; shipmentType?: CourierShipmentType } = {},
): Promise<Courier[]> {
  return run(async (sql) => {
    const conds: string[] = [];
    const params: unknown[] = [];
    if (opts.activeOnly) conds.push("is_active = true");
    if (opts.shipmentType === "domestic" || opts.shipmentType === "international") {
      params.push(opts.shipmentType);
      conds.push(`shipment_type = $${params.length}`);
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const { rows } = await sql.query(
      `SELECT ${SELECT_COLS} FROM couriers ${where}
       ORDER BY shipment_type, category, sort_order, name`,
      params,
    );
    return rows.map(mapRow);
  });
}

export async function getCourier(run: Run, courierPublicId: string): Promise<Courier> {
  return run(async (sql) => {
    const { rows } = await sql.query(`SELECT ${SELECT_COLS} FROM couriers WHERE public_id = $1`, [
      courierPublicId,
    ]);
    if (!rows[0]) throw new CourierError(404, "Courier not found");
    return mapRow(rows[0]);
  });
}

export async function createCourier(run: Run, input: CreateCourierInput): Promise<Courier> {
  return run(async (sql) => {
    try {
      const { rows } = await sql.query(
        `INSERT INTO couriers (public_id, shipment_type, category, name, level, min_days, max_days, is_active, sort_order)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         RETURNING ${SELECT_COLS}`,
        [
          publicId(),
          input.shipmentType,
          input.category,
          input.name,
          input.level,
          input.minDays,
          input.maxDays,
          input.isActive ?? true,
          input.sortOrder ?? 0,
        ],
      );
      return mapRow(rows[0]!);
    } catch (err) {
      if (typeof err === "object" && err && (err as { code?: string }).code === "23505") {
        throw new CourierError(409, "A courier with that name already exists in this category");
      }
      if (typeof err === "object" && err && (err as { code?: string }).code === "23514") {
        throw new CourierError(400, "Domestic couriers cannot use the By Sea category");
      }
      throw err;
    }
  });
}

export async function updateCourier(
  run: Run,
  courierPublicId: string,
  input: UpdateCourierInput,
): Promise<Courier> {
  return run(async (sql) => {
    // When only one of shipmentType/category is patched, validate the combo
    // against the existing row so "domestic + By Sea" can't sneak in.
    if (input.shipmentType !== undefined || input.category !== undefined) {
      const { rows: cur } = await sql.query<{ shipment_type: string; category: string }>(
        "SELECT shipment_type, category FROM couriers WHERE public_id = $1",
        [courierPublicId],
      );
      if (!cur[0]) throw new CourierError(404, "Courier not found");
      const nextType = input.shipmentType ?? cur[0].shipment_type;
      const nextCat = input.category ?? cur[0].category;
      if (nextType === "domestic" && nextCat === "By Sea") {
        throw new CourierError(400, "Domestic couriers cannot use the By Sea category");
      }
    }

    const sets: string[] = [];
    const values: unknown[] = [];
    let i = 1;

    const fieldMap: Record<string, unknown> = {
      shipment_type: input.shipmentType,
      category: input.category,
      name: input.name,
      level: input.level,
      min_days: input.minDays,
      max_days: input.maxDays,
      is_active: input.isActive,
      sort_order: input.sortOrder,
    };
    for (const [col, val] of Object.entries(fieldMap)) {
      if (val !== undefined) {
        sets.push(`${col} = $${i++}`);
        values.push(val);
      }
    }
    if (sets.length === 0) {
      const { rows } = await sql.query(`SELECT ${SELECT_COLS} FROM couriers WHERE public_id = $1`, [
        courierPublicId,
      ]);
      if (!rows[0]) throw new CourierError(404, "Courier not found");
      return mapRow(rows[0]);
    }

    values.push(courierPublicId);
    try {
      const { rows } = await sql.query(
        `UPDATE couriers SET ${sets.join(", ")} WHERE public_id = $${i} RETURNING ${SELECT_COLS}`,
        values,
      );
      if (!rows[0]) throw new CourierError(404, "Courier not found");
      return mapRow(rows[0]);
    } catch (err) {
      if (err instanceof CourierError) throw err;
      if (typeof err === "object" && err && (err as { code?: string }).code === "23505") {
        throw new CourierError(409, "A courier with that name already exists in this category");
      }
      if (typeof err === "object" && err && (err as { code?: string }).code === "23514") {
        throw new CourierError(400, "Domestic couriers cannot use the By Sea category");
      }
      throw err;
    }
  });
}

export async function deleteCourier(run: Run, courierPublicId: string): Promise<void> {
  await run(async (sql) => {
    const { rowCount } = await sql.query("DELETE FROM couriers WHERE public_id = $1", [courierPublicId]);
    if (!rowCount) throw new CourierError(404, "Courier not found");
  });
}
