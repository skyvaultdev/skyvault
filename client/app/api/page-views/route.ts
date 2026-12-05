import { NextResponse } from "next/server";
import { getDB } from "@/lib/database/db";
import { readJsonBody } from "@/lib/api/readJsonBody";

export async function POST(req: Request) {
    try {
        const db = getDB();
        const bodyResult = await readJsonBody(req, { allowEmpty: true });
        if (!bodyResult.ok) return bodyResult.response;
        var { path } = bodyResult.body as { path?: string };

        await db.query(
            "INSERT INTO page_views (path, created_at) VALUES ($1, NOW())",
            [path || "/"]
        );

        return NextResponse.json({ success: true });
    } catch (err) {
        console.error("PAGE_VIEWS_ERROR:", err);
        return NextResponse.json({ error: "PAGE_VIEWS_ERROR" }, { status: 500 });

    }
}