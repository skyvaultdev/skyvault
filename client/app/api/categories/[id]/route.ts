"use server";

import { getDB } from "@/lib/database/db";
import { fail, ok } from "@/lib/api/response";
import { slugify } from "@/lib/utils/slugify";
import { requirePermission } from "@/lib/auth/guard";
import { readJsonBody } from "@/lib/api/readJsonBody";

type Params = { params: Promise<{ id: string }> };

export async function GET(_: Request, { params }: Params) {
  try {
    var { id } = await params;
    const db = getDB();

    var isNumeric = /^\d+$/.test(id);
    var insertId = isNumeric ? Number(id) : id;
    const category = await db.query("SELECT id, name, slug, image_url FROM categories WHERE slug = $1", 
      [insertId]
    );
    if (category.rows.length === 0) return fail("NOT_FOUND", 404);

    return ok({ ...category.rows[0]});
  } catch (error) {
    console.error(error);
    return fail("INTERNAL_ERROR", 500);
  }
}

export async function PATCH(req: Request, { params }: Params) {
  try {
    const { denied } = await requirePermission("products.write");
    if (denied) return denied;

    var { id } = await params;
    const db = getDB();
    const bodyResult = await readJsonBody(req);
    if (!bodyResult.ok) return bodyResult.response;
    var body = bodyResult.body as { name?: string; slug?: string; imageUrl?: string | null; productIds?: number[] };

    const current = await db.query("SELECT * FROM categories WHERE id = $1", [Number(id)]);
    if (current.rows.length === 0) return fail("NOT_FOUND", 404);

    var nextName = body.name?.trim() || current.rows[0].name;
    var nextSlug = slugify(body.slug || nextName);
    var nextImage = body.imageUrl ?? current.rows[0].image_url;

    const updated = await db.query(
      "UPDATE categories SET name = $1, slug = $2, image_url = $3 WHERE id = $4 RETURNING id, name, slug, image_url",
      [nextName, nextSlug, nextImage, Number(id)]
    );

    if (Array.isArray(body.productIds)) {
      await db.query("UPDATE products SET category_id = NULL WHERE category_id = $1", [Number(id)]);
      if (body.productIds.length > 0) {
        await db.query("UPDATE products SET category_id = $1 WHERE id = ANY($2::bigint[])", [Number(id), body.productIds]);
      }
    }

    return ok(updated.rows[0]);
  } catch (error) {
    console.error(error);
    return fail("INTERNAL_ERROR", 500);
  }
}

export async function PUT(req: Request, ctx: Params) {
  return PATCH(req, ctx);
}

export async function DELETE(_: Request, { params }: Params) {
  try {
    const { denied } = await requirePermission("products.write");
    if (denied) return denied;

    var { id } = await params;
    const db = getDB();
    await db.query("UPDATE products SET category_id = NULL WHERE category_id = $1", [Number(id)]);
    const deleted = await db.query("DELETE FROM categories WHERE id = $1 RETURNING id", [Number(id)]);
    if (deleted.rows.length === 0) return fail("NOT_FOUND", 404);
    return ok({ id: deleted.rows[0].id });
  } catch (error) {
    console.error(error);
    return fail("INTERNAL_ERROR", 500);
  }
}
