"use server";

import { cookies } from "next/headers";
import { getDB, withTransaction } from "@/lib/database/db";
import { fail, ok } from "@/lib/api/response";
import { requireCustomer } from "@/lib/auth/customer";
import { config } from "@/config/configuration";
import { getDiscountAmount, qualifiesForFreeShipping } from "@/lib/pricing/cartDiscount";
import { loadPromotionSettings } from "@/lib/pricing/promotionSettings";
import { ensureOrderNumberColumn, generateUniqueOrderNumber } from "@/lib/orders/orderNumber";
import { getShippingProvider, type PackageInfo } from "@/lib/shipping";
import { ensureResellerTables } from "@/lib/resellers/ensureResellerTables";
import { REFERRAL_COOKIE_NAME } from "@/lib/resellers/referralCookie";
import { rateLimit } from "@/lib/security/rateLimit";
import { captureException } from "@/lib/observability/sentry";
import { readJsonBody } from "@/lib/api/readJsonBody";

type ShippingChoice = {
  recipientName: string;
  cep: string;
  street: string;
  number: string;
  complement?: string;
  neighborhood: string;
  city: string;
  state: string;
  carrierId: number | null;
  carrierName: string;
  serviceName: string;
  price: number;
  etaDays: number;
};

// Lançado dentro da transação quando a re-checagem do limite "por cliente"
// do cupom (com advisory lock) falha — precisa de um tipo próprio pra o
// catch de fora distinguir isso de um erro genérico e devolver 400 em vez
// de 500 (ver confirmOrderPayment.ts e create-order mais abaixo).
class CouponUserLimitError extends Error {}

// Só monta o pedido — NÃO cobra ainda. A cobrança de verdade acontece em
// /api/checkout/pay/[orderId], depois que o cliente escolhe o método no
// Payment Brick (Pix/cartão/boleto). Separar os dois passos evita ter que
// decidir o método de pagamento antes de sequer mostrar o resumo pro
// cliente, e casa com como o Brick funciona (ele só sabe o método depois
// que o cliente interage com o formulário).
export async function POST(req: Request) {
  try {
    const { userId, denied } = await requireCustomer();
    if (denied) return denied;

    // requireCustomer() já barra request anônima, então userId é sempre um
    // número real aqui (sem precisar de fallback por IP) — mesmo padrão já
    // usado em checkout/pay e checkout/quote-shipping. Sem isso, nada
    // impedia um script criar dezenas de pedidos pending_payment em
    // sequência (mitigado parcialmente pelo cron que expira pedidos
    // velhos, mas ainda gera ruído no banco e nos relatórios de staff).
    if (!(await rateLimit(`create-order:${userId}`, 10, 60_000))) {
      return fail("TOO_MANY_REQUESTS", 429, { "Retry-After": "60" });
    }

    const db = getDB();

    const storeStatusRes = await db.query(
      `SELECT suspended, legal_name, document, contact_email FROM store_settings ORDER BY id DESC LIMIT 1`
    );
    if (storeStatusRes.rows[0]?.suspended) {
      return fail("STORE_SUSPENDED", 503);
    }

    // A loja só pode vender com os dados legais mínimos preenchidos (item
    // 8) — sem isso, não tem como identificar o responsável pela venda
    // nem o contato de atendimento publicado no rodapé/políticas.
    const legalInfo = storeStatusRes.rows[0];
    if (!legalInfo?.legal_name || !legalInfo?.document || !legalInfo?.contact_email) {
      return fail("STORE_LEGAL_INFO_MISSING", 409);
    }

    const cartRes = await db.query(
      `SELECT
         c.id AS cart_item_id, c.quantity,
         p.id AS product_id, p.name AS product_name, p.product_type, p.active,
         v.id AS variation_id, v.name AS variation_name,
         COALESCE(v.price, p.price) AS unit_price,
         COALESCE(v.stock_count, p.stock_count) AS stock_count,
         COALESCE(v.is_unlimited, p.is_unlimited) AS is_unlimited,
         COALESCE(v.weight_grams, p.weight_grams, 0) AS weight_grams,
         COALESCE(v.length_cm, p.length_cm, 16) AS length_cm,
         COALESCE(v.width_cm, p.width_cm, 12) AS width_cm,
         COALESCE(v.height_cm, p.height_cm, 4) AS height_cm
       FROM cart_items c
       JOIN products p ON p.id = c.product_id
       LEFT JOIN product_variations v ON v.id = c.variation_id
       WHERE c.user_id = $1`,
      [userId]
    );

    if (cartRes.rows.length === 0) return fail("EMPTY_CART", 400);

    for (const row of cartRes.rows) {
      if (!row.active) {
        return fail(`PRODUCT_UNAVAILABLE:${row.product_name}`, 409);
      }
      if (!row.is_unlimited && Number(row.stock_count) < row.quantity) {
        return fail(`OUT_OF_STOCK:${row.product_name}`, 409);
      }
    }

    // Lido uma vez só, funciona pra pedido físico (endereço) e digital
    // (só cupom) — antes só era lido dentro do bloco de físico, então
    // cupom nunca chegava a ser considerado num carrinho 100% digital.
    const bodyResult = await readJsonBody(req);
    if (!bodyResult.ok) return bodyResult.response;
    const body = bodyResult.body;

    // Checkbox obrigatório no checkout ("Li e aceito os Termos de Uso e a
    // Política de Privacidade da loja") — sem isso marcado, a API nem
    // tenta criar o pedido. O timestamp vira prova de consentimento por
    // pedido (orders.terms_accepted_at), mesmo princípio do aceite do
    // owner pro contrato da plataforma (store_settings.platform_terms_accepted_at).
    if (body?.termsAccepted !== true) {
      return fail("TERMS_NOT_ACCEPTED", 400);
    }

    const hasPhysical = cartRes.rows.some((row) => row.product_type === "physical");
    let shipping: ShippingChoice | null = null;

    if (hasPhysical) {
      const s = body?.shipping ?? {};
      shipping = {
        recipientName: String(s.recipientName ?? "").trim(),
        cep: String(s.cep ?? "").replace(/\D/g, ""),
        street: String(s.street ?? "").trim(),
        number: String(s.number ?? "").trim(),
        complement: String(s.complement ?? "").trim() || undefined,
        neighborhood: String(s.neighborhood ?? "").trim(),
        city: String(s.city ?? "").trim(),
        state: String(s.state ?? "").trim().toUpperCase().slice(0, 2),
        carrierId: s.carrierId != null ? Number(s.carrierId) : null,
        carrierName: String(s.carrierName ?? "").trim(),
        serviceName: String(s.serviceName ?? "").trim(),
        price: Number(s.price),
        etaDays: Number(s.etaDays) || 0,
      };

      const missingAddress =
        !shipping.recipientName || shipping.cep.length !== 8 || !shipping.street ||
        !shipping.number || !shipping.neighborhood || !shipping.city || shipping.state.length !== 2;
      if (missingAddress) return fail("MISSING_SHIPPING_ADDRESS", 400);
      if (!shipping.serviceName) return fail("MISSING_SHIPPING_QUOTE", 400);

      // O preço do frete NUNCA vem do cliente: recota aqui, com o carrinho
      // real e o CEP informado, e exige que a opção escolhida (transportadora
      // + serviço) exista na cotação nova. Antes o valor enviado pelo
      // navegador era gravado direto — dava pra pagar frete R$ 0,00 editando
      // a requisição.
      const physicalRows = cartRes.rows.filter((row) => row.product_type === "physical");
      const packages: PackageInfo[] = physicalRows.map((row) => ({
        weightGrams: Number(row.weight_grams) || 300,
        lengthCm: Number(row.length_cm),
        widthCm: Number(row.width_cm),
        heightCm: Number(row.height_cm),
        quantity: row.quantity,
      }));
      const originRes = await db.query(`SELECT origin_cep FROM store_settings ORDER BY id DESC LIMIT 1`);
      let freshQuotes;
      try {
        freshQuotes = await (await getShippingProvider()).quote({
          originCep: originRes.rows[0]?.origin_cep ?? "",
          destinationCep: shipping.cep,
          packages,
        });
      } catch (quoteError) {
        if (quoteError instanceof Error && quoteError.message === "SHIPPING_ORIGIN_NOT_CONFIGURED") {
          return fail("SHIPPING_ORIGIN_NOT_CONFIGURED", 409);
        }
        console.error("Erro ao revalidar frete:", quoteError);
        return fail("SHIPPING_QUOTE_ERROR", 502);
      }
      const chosen = freshQuotes.find(
        (q) => String(q.carrierId ?? "") === String(shipping!.carrierId ?? "") && q.serviceName === shipping!.serviceName
      );
      if (!chosen) return fail("SHIPPING_QUOTE_MISMATCH", 409);
      shipping.price = Number(chosen.price);
      shipping.etaDays = Number(chosen.etaDays) || shipping.etaDays;
      shipping.carrierName = chosen.carrierName || shipping.carrierName;
    }

    const subtotal = cartRes.rows.reduce((sum, row) => sum + Number(row.unit_price) * row.quantity, 0);
    const promotionSettings = await loadPromotionSettings();

    if (subtotal < promotionSettings.minOrderValue) {
      return fail(`MIN_ORDER_VALUE:${promotionSettings.minOrderValue}`, 400);
    }

    // Cupom é revalidado aqui inteiro, nunca a partir do que o client
    // calculou — mesmo princípio do desconto progressivo. Cupom e degrau
    // automático não se empilham: usa o que for melhor pro cliente, pra
    // não ter desconto somado sem limite nenhum.
    let coupon: { id: number; code: string; percentOff: number } | null = null;
    let couponPerUserLimit = 0;
    const couponCode = String(body?.couponCode ?? "").trim().toUpperCase();
    if (couponCode) {
      const couponRes = await db.query(
        `SELECT id, code, percent_off, min_order_value, per_user_limit FROM coupons
         WHERE code = $1 AND active = true AND (expires_at IS NULL OR expires_at > NOW())
           AND (usage_limit = 0 OR used_count < usage_limit)`,
        [couponCode]
      );
      const row = couponRes.rows[0];
      if (!row) return fail("INVALID_COUPON", 400);
      if (row.min_order_value && subtotal < Number(row.min_order_value)) {
        return fail(`COUPON_MIN_ORDER_VALUE:${row.min_order_value}`, 400);
      }

      // Limite por cliente, além do limite global (já filtrado acima) —
      // conta só pedidos que chegaram a pagar de verdade (used_count
      // também só incrementa na confirmação de pagamento, nunca aqui).
      // Esse check aqui é só uma saída rápida (fora de transação, pode
      // sofrer corrida entre duas requisições simultâneas) — a checagem
      // que realmente fecha a corrida acontece de novo dentro da
      // transação, com advisory lock, logo abaixo.
      couponPerUserLimit = Number(row.per_user_limit ?? 0);
      if (couponPerUserLimit > 0) {
        const usedByUserRes = await db.query(
          `SELECT COUNT(*) AS n FROM orders
           WHERE coupon_id = $1 AND user_id = $2 AND status NOT IN ('pending_payment', 'cancelled', 'expired')`,
          [row.id, userId]
        );
        if (Number(usedByUserRes.rows[0]?.n ?? 0) >= couponPerUserLimit) {
          return fail("COUPON_USER_LIMIT_REACHED", 400);
        }
      }

      coupon = { id: row.id, code: row.code, percentOff: Number(row.percent_off) };
    }

    const tierDiscount = getDiscountAmount(subtotal, promotionSettings.discountTiers);
    const couponDiscount = coupon ? Math.round(subtotal * (coupon.percentOff / 100) * 100) / 100 : 0;
    const usingCoupon = coupon !== null && couponDiscount > tierDiscount;
    const discount = usingCoupon ? couponDiscount : tierDiscount;
    const appliedCouponId = usingCoupon ? coupon!.id : null;

    const rawShippingFee = shipping ? shipping.price : 0;
    const shippingFee = shipping && qualifiesForFreeShipping(subtotal, promotionSettings) ? 0 : rawShippingFee;
    const total = Math.round((subtotal - discount + shippingFee) * 100) / 100;

    await ensureOrderNumberColumn();
    await ensureResellerTables();

    // Atribuição por último clique: se o cliente tem o cookie de referral
    // (setado na página do produto ao visitar um link ?ref=CODE), amarra
    // o pedido a esse revendedor — só se o código existir e o revendedor
    // estiver aprovado. Comissão em si só é calculada depois, quando o
    // pagamento confirma (ver confirmOrderPayment.ts).
    let resellerId: number | null = null;
    const referralCode = (await cookies()).get(REFERRAL_COOKIE_NAME)?.value;
    if (referralCode) {
      const resellerRes = await db.query(
        `SELECT id FROM resellers WHERE referral_code = $1 AND status = 'approved'`,
        [referralCode]
      );
      resellerId = resellerRes.rows[0]?.id ?? null;
    }

    const { orderId, orderNumber: newOrderNumber } = await withTransaction(async (client) => {
      const orderNumber = await generateUniqueOrderNumber(client);

      // Fecha a corrida do limite "por cliente": pg_advisory_xact_lock
      // serializa duas criações concorrentes do MESMO usuário+cupom (a
      // segunda espera a primeira COMMITAR antes de contar) — sem isso,
      // duas requisições simultâneas contam 0 pedidos qualificados cada
      // uma (nenhum dos dois pedidos existe ainda nesse instante) e as
      // duas passam, driblando um cupom "1 por cliente". O lock é
      // liberado sozinho no fim da transação (xact = scoped à transação).
      if (appliedCouponId && couponPerUserLimit > 0) {
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`coupon-user:${userId}:${appliedCouponId}`]);
        const recheck = await client.query(
          `SELECT COUNT(*) AS n FROM orders
           WHERE coupon_id = $1 AND user_id = $2 AND status NOT IN ('pending_payment', 'cancelled', 'expired')`,
          [appliedCouponId, userId]
        );
        if (Number(recheck.rows[0]?.n ?? 0) >= couponPerUserLimit) {
          throw new CouponUserLimitError();
        }
      }

      let shippingAddressId: number | null = null;

      if (shipping) {
        const addressRes = await client.query(
          `INSERT INTO shipping_addresses
             (user_id, recipient_name, cep, street, number, complement, neighborhood, city, state)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           RETURNING id`,
          [
            userId, shipping.recipientName, shipping.cep, shipping.street, shipping.number,
            shipping.complement ?? null, shipping.neighborhood, shipping.city, shipping.state,
          ]
        );
        shippingAddressId = addressRes.rows[0].id;
      }

      const orderRes = await client.query(
        `INSERT INTO orders (user_id, status, total, subtotal, discount, shipping_fee, shipping_address_id, coupon_id, order_number, reseller_id, terms_accepted_at)
         VALUES ($1, 'pending_payment', $2, $3, $4, $5, $6, $7, $8, $9, NOW())
         RETURNING id`,
        [userId, total, subtotal, discount, shippingFee, shippingAddressId, appliedCouponId, orderNumber, resellerId]
      );
      const newOrderId = orderRes.rows[0].id;

      for (const row of cartRes.rows) {
        await client.query(
          `INSERT INTO order_items
             (order_id, product_id, variation_id, product_name, variation_name, quantity, unit_price, product_type)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            newOrderId, row.product_id, row.variation_id, row.product_name,
            row.variation_name, row.quantity, row.unit_price, row.product_type,
          ]
        );
      }

      if (shipping) {
        await client.query(
          `INSERT INTO shipping_quotes (order_id, carrier_id, service_name, price, eta_days, selected)
           VALUES ($1, $2, $3, $4, $5, true)`,
          [newOrderId, shipping.carrierId, `${shipping.carrierName} — ${shipping.serviceName}`, shipping.price, shipping.etaDays]
        );
      }

      // used_count NÃO incrementa aqui — só em confirmOrderPayment, quando
      // o pedido realmente é pago (ver lib/payments/confirmOrderPayment.ts).
      // Um pedido criado e nunca pago não pode consumir vaga de cupom.

      await client.query(`DELETE FROM cart_items WHERE user_id = $1`, [userId]);

      return { orderId: newOrderId, orderNumber };
    });

    return ok(
      {
        orderId, orderNumber: newOrderNumber, total,
        appliedCoupon: usingCoupon ? coupon!.code : null,
        mercadoPagoPublicKey: config.payments.mercadoPago.publicKey ?? null,
      },
      201
    );
  } catch (error) {
    if (error instanceof CouponUserLimitError) {
      return fail("COUPON_USER_LIMIT_REACHED", 400);
    }
    console.error("Erro ao criar pedido:", error);
    captureException(error, { stage: "create_order" });
    return fail("CHECKOUT_INTERNAL_ERROR", 500);
  }
}
