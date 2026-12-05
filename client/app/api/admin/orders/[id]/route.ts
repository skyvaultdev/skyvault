"use server";

import { getDB, withTransaction } from "@/lib/database/db";
import { fail, ok } from "@/lib/api/response";
import { requirePermission } from "@/lib/auth/guard";
import { getMailTransporter } from "@/lib/mail/transporter";
import { loadStoreBranding, buildBrandedEmailHtml, emailParagraph, emailItemsList, trackingCodeBox } from "@/lib/mail/emailTemplate";
import { ensureStockMovementsTable } from "@/lib/stock/stockMovements";
import { restockOrderPhysicalItems, isShipmentShipped } from "@/lib/stock/restockOrder";
import { resolveDeliveredContent } from "@/lib/orders/resolveDeliveredContent";
import { ensureOrderAttentionColumn } from "@/lib/orders/deliverySnapshot";
import { cancelResellerCommissionsForOrder } from "@/lib/resellers/creditCommissions";
import { createNotification } from "@/lib/notifications/createNotification";
import { ensureNotificationsTable } from "@/lib/notifications/ensureNotificationsTable";
import { confirmOrderPayment } from "@/lib/payments/confirmOrderPayment";
import { sendPostPaymentEmails } from "@/lib/payments/sendPostPaymentEmails";
import { refundMercadoPagoPayment } from "@/lib/payments/mercadoPagoProvider";
import { orderRefundIdempotencyKey } from "@/lib/payments/refundIdempotency";
import { logDeliveryFailure } from "@/lib/payments/deliveryFailures";
import { ensureTeamTables, logTeamAction } from "@/lib/team/team";
import { readJsonBody } from "@/lib/api/readJsonBody";
import { reportMailFailure } from "@/lib/mail/reportMailFailure";

type Params = { params: Promise<{ id: string }> };

const SHIPMENT_STATUSES = ["preparing", "posted", "in_transit", "delivered", "returned", "cancelled"];

export async function GET(_req: Request, { params }: Params) {
  try {
    const { denied } = await requirePermission("orders.read");
    if (denied) return denied;

    const { id } = await params;
    const orderId = Number(id);
    if (!orderId) return fail("INVALID_ORDER_ID", 400);

    const db = getDB();
    await ensureOrderAttentionColumn();
    const orderRes = await db.query(
      `SELECT o.*, u.email AS customer_email
       FROM orders o
       LEFT JOIN users u ON u.id = o.user_id
       WHERE o.id = $1`,
      [orderId]
    );
    if (orderRes.rows.length === 0) return fail("ORDER_NOT_FOUND", 404);
    const order = orderRes.rows[0];

    // Itens enriquecidos: imagem, categoria e peso — pra dar pro staff uma
    // visão real do que foi vendido, não só nome/quantidade/preço.
    const [itemsRes, addressRes, txRes, shipmentRes] = await Promise.all([
      db.query(
        `SELECT
           oi.*,
           p.slug AS product_slug,
           cat.name AS category_name,
           (SELECT url FROM product_images pi WHERE pi.product_id = oi.product_id ORDER BY position ASC LIMIT 1) AS image_url,
           COALESCE(v.weight_grams, p.weight_grams) AS weight_grams,
           COALESCE(v.length_cm, p.length_cm) AS length_cm,
           COALESCE(v.width_cm, p.width_cm) AS width_cm,
           COALESCE(v.height_cm, p.height_cm) AS height_cm
         FROM order_items oi
         LEFT JOIN products p ON p.id = oi.product_id
         LEFT JOIN categories cat ON cat.id = p.category_id
         LEFT JOIN product_variations v ON v.id = oi.variation_id
         WHERE oi.order_id = $1
         ORDER BY oi.id ASC`,
        [orderId]
      ),
      order.shipping_address_id
        ? db.query(`SELECT * FROM shipping_addresses WHERE id = $1`, [order.shipping_address_id])
        : Promise.resolve({ rows: [] }),
      db.query(`SELECT * FROM payment_transactions WHERE order_id = $1 ORDER BY created_at DESC`, [orderId]),
      db.query(
        `SELECT s.*, c.name AS carrier_name FROM shipments s LEFT JOIN carriers c ON c.id = s.carrier_id WHERE s.order_id = $1`,
        [orderId]
      ),
    ]);

    const shipment = shipmentRes.rows[0] ?? null;
    const eventsRes = shipment
      ? await db.query(`SELECT * FROM shipment_events WHERE shipment_id = $1 ORDER BY created_at ASC`, [shipment.id])
      : { rows: [] };

    // Mesma resolução de "o que foi entregue de fato" usada na tela do
    // cliente (app/api/checkout/order/[id]/route.ts) — staff precisa ver o
    // conteúdo real vendido em cada pedido, não só nome/quantidade/preço.
    const items = [];
    for (const item of itemsRes.rows) {
      const { deliveredContent, deliveredFileSize, deliveredExpiresAt } = await resolveDeliveredContent(db, orderId, item);
      items.push({ ...item, deliveredContent, deliveredFileSize, deliveredExpiresAt });
    }

    return ok({
      ...order,
      items,
      shippingAddress: addressRes.rows[0] ?? null,
      paymentTransactions: txRes.rows,
      shipment,
      shipmentEvents: eventsRes.rows,
    });
  } catch (error) {
    console.error("Erro ao buscar pedido:", error);
    return fail("ORDER_FETCH_ERROR", 500);
  }
}

// Sem integração real de postagem (não compramos etiqueta pela API do
// Melhor Envio, só cotamos) — não existe um código de rastreio de verdade
// pra puxar automaticamente. Já existiu um gerador de código falso aqui
// (mesmo formato dos Correios, mas inventado) — removido: mostrava uma
// aparência de rastreável pro cliente sem ser. "Postado" agora exige o
// código real que o staff comprou por fora, direto no site da
// transportadora.
const TRACKING_CODE_PATTERN = /^[A-Za-z0-9]{6,30}$/;

function money(value: number | string) {
  return `R$ ${Number(value).toLocaleString("pt-BR", { minimumFractionDigits: 2 })}`;
}

type NotificationEvent =
  | "paid" | "delivered" | "refunded" | "order_cancelled"
  | "shipment_posted" | "shipment_in_transit" | "shipment_delivered"
  | "shipment_returned" | "shipment_cancelled";

type OrderEmailContext = {
  id: number;
  order_number: string | null;
  total: number | string;
  customer_email: string | null;
  user_id: number | null;
  tracking_code: string | null;
  items: Array<{ name: string; quantity: number }>;
  reason?: string | null;
};

// Um único vocabulário de evento pra email — evita a ambiguidade de antes,
// onde o conteúdo do email era escolhido a partir de orders.status
// (pending_payment/paid/delivered/cancelled/refunded) mas o texto também
// tentava cobrir "preparing"/"shipped", que NUNCA são valores reais de
// orders.status (são de shipments.status) — esses emails nunca disparavam.
// Cada caso agora também mostra os itens do pedido (não só o número) e, se
// o staff informou um motivo, ele aparece no corpo do email.
function getStatusEmailContent(
  event: NotificationEvent,
  order: OrderEmailContext,
  primaryColor: string,
  secondaryColor: string
): { subject: string; headerSubtitle: string; title: string; bodyHtml: string } | null {
  const items = emailItemsList(order.items);
  const reasonBlock = order.reason
    ? emailParagraph(`Motivo informado pela loja: <strong style="color:#fff;">${order.reason}</strong>`, true)
    : "";
  const orderRef = order.order_number || `#${order.id}`;

  switch (event) {
    case "paid":
      return {
        subject: `Pagamento confirmado — pedido ${orderRef}`,
        headerSubtitle: "Confirmação de pagamento",
        title: "Recebemos seu pagamento",
        bodyHtml:
          emailParagraph(`O pagamento do seu pedido <strong style="color:#fff;">${orderRef}</strong> foi confirmado.`) +
          items +
          emailParagraph(`Total: <strong style="color:#fff;">${money(order.total)}</strong>. Já estamos preparando tudo.`, true),
      };
    case "shipment_posted":
      return {
        subject: `Pedido ${orderRef} enviado`,
        headerSubtitle: "Atualização do envio",
        title: "Seu pedido saiu para envio",
        bodyHtml:
          emailParagraph(`Seu pedido <strong style="color:#fff;">${orderRef}</strong> já está a caminho.`) +
          items +
          (order.tracking_code ? trackingCodeBox(order.tracking_code, primaryColor, secondaryColor) : "") +
          emailParagraph(`Acompanhe o rastreio na área "Meus pedidos".`, true),
      };
    case "shipment_in_transit":
      return {
        subject: `Pedido ${orderRef} em trânsito`,
        headerSubtitle: "Atualização do envio",
        title: "Seu pedido está a caminho",
        bodyHtml:
          emailParagraph(`Seu pedido <strong style="color:#fff;">${orderRef}</strong> está em trânsito.`) +
          items +
          (order.tracking_code ? trackingCodeBox(order.tracking_code, primaryColor, secondaryColor) : ""),
      };
    case "shipment_delivered":
    case "delivered":
      return {
        subject: `Pedido ${orderRef} entregue`,
        headerSubtitle: "Atualização do pedido",
        title: "Pedido entregue",
        bodyHtml:
          emailParagraph(`Seu pedido <strong style="color:#fff;">${orderRef}</strong> foi entregue. Esperamos que aproveite!`) +
          items,
      };
    case "shipment_returned":
      return {
        subject: `Pedido ${orderRef} devolvido ao remetente`,
        headerSubtitle: "Atualização do envio",
        title: "Pedido devolvido",
        bodyHtml:
          emailParagraph(`Seu pedido <strong style="color:#fff;">${orderRef}</strong> foi devolvido ao remetente pela transportadora.`) +
          items +
          reasonBlock +
          emailParagraph("Entramos em contato em breve para resolver — se preferir, abra um ticket de suporte no pedido.", true),
      };
    case "shipment_cancelled":
    case "order_cancelled":
      return {
        subject: `Pedido ${orderRef} cancelado`,
        headerSubtitle: "Atualização do pedido",
        title: "Pedido cancelado",
        bodyHtml:
          emailParagraph(`Seu pedido <strong style="color:#fff;">${orderRef}</strong> foi cancelado.`) +
          items +
          reasonBlock +
          emailParagraph("Se você não esperava por isso, responda este email ou abra um ticket de suporte no pedido.", true),
      };
    case "refunded":
      return {
        subject: `Reembolso confirmado — pedido ${orderRef}`,
        headerSubtitle: "Atualização do pedido",
        title: "Reembolso confirmado",
        bodyHtml:
          emailParagraph(`O reembolso do pedido <strong style="color:#fff;">${orderRef}</strong> (${money(order.total)}) foi confirmado.`) +
          items +
          reasonBlock,
      };
    default:
      return null;
  }
}

// Notificação in-app é independente do email (não depende de branding nem
// de SMTP configurado) — complementa, nunca bloqueia o email nem é
// bloqueada por ele. Usa o mesmo texto já escolhido por evento
// (getStatusEmailContent) pra não duplicar o vocabulário de mensagens.
async function createOrderNotification(order: OrderEmailContext, event: NotificationEvent) {
  if (!order.user_id) return;
  const content = getStatusEmailContent(event, order, "", "");
  if (!content) return;
  try {
    const db = getDB();
    // Nome dos produtos no corpo, não só o número do pedido — o cliente
    // não sabe o que comprou só olhando um ID; o pedido continua
    // identificável pelo número no título.
    const productNames = order.items.map((item) => item.name).join(", ");
    await createNotification(db, {
      userId: order.user_id,
      type: "order_update",
      title: content.title,
      body: productNames ? `${productNames} — ${content.headerSubtitle}` : content.headerSubtitle,
      data: { orderId: order.id },
    });
  } catch (error) {
    console.error(`Erro ao criar notificação de pedido (${event}) para pedido ${order.order_number || `#${order.id}`}:`, error);
  }
}

async function sendOrderStatusEmail(order: OrderEmailContext, event: NotificationEvent): Promise<boolean> {
  await createOrderNotification(order, event);
  if (!order.customer_email) return false;

  const branding = await loadStoreBranding();
  if (!branding) {
    console.error("Não foi possível enviar email de status: store_settings não encontrado.");
    return false;
  }

  const content = getStatusEmailContent(event, order, branding.primaryColor, branding.secondaryColor);
  if (!content) return false;

  const html = buildBrandedEmailHtml({
    branding,
    headerSubtitle: content.headerSubtitle,
    title: content.title,
    bodyHtml: content.bodyHtml,
  });

  try {
    await getMailTransporter().sendMail({
      from: process.env.EMAIL_USER,
      to: order.customer_email,
      subject: content.subject,
      attachments: branding.logoAttachment ? [branding.logoAttachment] : [],
      html,
    });
    return true;
  } catch (error) {
    console.error(`Erro ao enviar email de status (${event}) para pedido ${order.order_number || `#${order.id}`}:`, error);
    reportMailFailure(error, { stage: "sendOrderStatusEmail", orderId: order.id, event });
    return false;
  }
}

async function fetchOrderEmailItems(db: ReturnType<typeof getDB>, orderId: number) {
  const res = await db.query(
    `SELECT product_name, variation_name, quantity FROM order_items WHERE order_id = $1 ORDER BY id ASC`,
    [orderId]
  );
  return res.rows.map((row) => ({
    name: row.variation_name ? `${row.product_name} — ${row.variation_name}` : row.product_name,
    quantity: row.quantity,
  }));
}

const SHIPMENT_NOTIFICATION_EVENT: Record<string, NotificationEvent | null> = {
  preparing: null, // já é o estado inicial ao pagar — não é uma "mudança" pro cliente
  posted: "shipment_posted",
  in_transit: "shipment_in_transit",
  delivered: "shipment_delivered",
  returned: "shipment_returned",
  cancelled: "shipment_cancelled",
};

export async function PATCH(req: Request, { params }: Params) {
  try {
    const { session, denied } = await requirePermission("orders.manage");
    if (denied) return denied;
    const staffEmail = session?.email ?? null;

    const { id } = await params;
    const orderId = Number(id);
    if (!orderId) return fail("INVALID_ORDER_ID", 400);

    const bodyResult = await readJsonBody(req);
    if (!bodyResult.ok) return bodyResult.response;
    const body = bodyResult.body;
    const db = getDB();
    await ensureStockMovementsTable();
    await ensureNotificationsTable();
    await ensureTeamTables();
    const notifyEmail = body.notifyEmail !== false;
    const reason = body.reason ? String(body.reason).trim().slice(0, 500) || null : null;

    // Ação 0: equipe deu ciência do alerta de estoque insuficiente.
    if (body.action === "clear_attention") {
      await ensureOrderAttentionColumn();
      await db.query(`UPDATE orders SET attention_note = NULL WHERE id = $1`, [orderId]);
      return ok({ updated: true });
    }

    // Ação 1: atualizar o envio (transportadora/rastreio/etapa) de um
    // pedido físico. Único ponto que grava shipment_events e sincroniza
    // orders.status — antes disso o front mandava o status a cada save
    // (mudando ou não), o que criava uma entrada nova na timeline toda vez.
    if (body.action === "update_shipment") {
      const newStatus = String(body.shipmentStatus ?? "");
      if (!SHIPMENT_STATUSES.includes(newStatus)) return fail("INVALID_SHIPMENT_STATUS", 400);

      const orderRes = await db.query(
        `SELECT o.status, o.total, o.order_number, o.user_id, u.email AS customer_email FROM orders o LEFT JOIN users u ON u.id = o.user_id WHERE o.id = $1`,
        [orderId]
      );
      if (orderRes.rows.length === 0) return fail("ORDER_NOT_FOUND", 404);
      const orderRow = orderRes.rows[0];
      if (orderRow.status === "cancelled") return fail("ORDER_CANCELLED", 409);

      // Cancelar um envio que já saiu restocaria item que não está na
      // prateleira — só "devolvido" (mercadoria voltou) restoca.
      const curShip = await db.query(`SELECT status, tracking_code FROM shipments WHERE order_id = $1`, [orderId]);
      if (newStatus === "cancelled" && ["posted", "in_transit", "delivered"].includes(curShip.rows[0]?.status)) {
        return fail("SHIPMENT_ALREADY_SENT", 409);
      }

      const eventCity = body.eventCity ? String(body.eventCity).trim() || null : null;
      const eventState = body.eventState ? String(body.eventState).trim().toUpperCase().slice(0, 2) || null : null;
      const eventDescription = body.eventDescription ? String(body.eventDescription).trim() || null : null;
      const trackingCode = body.trackingCode ? String(body.trackingCode).trim() || null : null;

      if (trackingCode && !TRACKING_CODE_PATTERN.test(trackingCode)) {
        return fail("INVALID_TRACKING_CODE_FORMAT", 400);
      }

      // "Postado" precisa de um código real — sem isso, o pedido não
      // vira rastreável e o cliente não teria como acompanhar de verdade
      // (ver comentário acima de TRACKING_CODE_PATTERN).
      if (newStatus === "posted" && !trackingCode && !curShip.rows[0]?.tracking_code) {
        return fail("TRACKING_CODE_REQUIRED", 400);
      }

      await db.query(`ALTER TABLE shipments ADD COLUMN IF NOT EXISTS tracking_generated BOOLEAN NOT NULL DEFAULT FALSE`);
      // true = código criado pela loja (não vem de transportadora) — o
      // cliente é avisado disso na tela do pedido.
      let trackingGenerated: boolean | null = null;
      if (trackingCode) trackingGenerated = false;

      const result = await withTransaction(async (client) => {
        const shipRes = await client.query(`SELECT * FROM shipments WHERE order_id = $1 FOR UPDATE`, [orderId]);
        let shipment = shipRes.rows[0];
        if (!shipment) {
          const inserted = await client.query(
            `INSERT INTO shipments (order_id, status) VALUES ($1, 'preparing') RETURNING *`,
            [orderId]
          );
          shipment = inserted.rows[0];
        }

        const statusChanged = newStatus !== shipment.status;
        const trackingChanged = trackingCode !== null && trackingCode !== shipment.tracking_code;
        const hasLocationNote = !!(eventCity || eventState || eventDescription);

        // Nada mudou de verdade — não grava evento duplicado nem reenvia email.
        if (!statusChanged && !trackingChanged && !hasLocationNote) {
          return { updated: false as const };
        }

        await client.query(
          `UPDATE shipments
           SET status = $1::shipment_status,
               tracking_code = COALESCE($2, tracking_code),
               tracking_generated = COALESCE($4, tracking_generated),
               shipped_at = CASE WHEN $1::shipment_status = 'posted' AND shipped_at IS NULL THEN NOW() ELSE shipped_at END,
               delivered_at = CASE WHEN $1::shipment_status = 'delivered' AND delivered_at IS NULL THEN NOW() ELSE delivered_at END
           WHERE id = $3`,
          [newStatus, trackingCode, shipment.id, trackingGenerated]
        );

        if (statusChanged || hasLocationNote) {
          await client.query(
            `INSERT INTO shipment_events (shipment_id, status, city, state, description) VALUES ($1, $2, $3, $4, $5)`,
            [shipment.id, newStatus, eventCity, eventState, eventDescription]
          );
        }

        let orderStatusSynced: string | null = null;
        if (statusChanged && newStatus === "delivered") {
          await client.query(`UPDATE orders SET status = 'delivered' WHERE id = $1`, [orderId]);
          orderStatusSynced = "delivered";
        } else if (statusChanged && (newStatus === "cancelled" || newStatus === "returned")) {
          await restockOrderPhysicalItems(client, orderId, { reason: "cancel_restock", staffEmail });
          await cancelResellerCommissionsForOrder(client, orderId);
          // Pedido já reembolsado continua "refunded": o envio voltou (ou
          // foi cancelado) e o estoque volta acima, mas o dinheiro já foi
          // devolvido — trocar pra "cancelled" apagaria essa informação.
          const orderStatusRes = await client.query(`SELECT status FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
          if (orderStatusRes.rows[0]?.status !== "refunded") {
            await client.query(`UPDATE orders SET status = 'cancelled' WHERE id = $1`, [orderId]);
            orderStatusSynced = "cancelled";
          }
        }

        return {
          updated: true as const,
          statusChanged,
          orderStatusSynced,
          finalTrackingCode: trackingCode ?? shipment.tracking_code,
        };
      });

      if (!result.updated) return ok({ updated: false, reason: "NO_CHANGES" });

      let emailSent = false;
      if (notifyEmail && result.statusChanged) {
        const event = SHIPMENT_NOTIFICATION_EVENT[newStatus];
        if (event) {
          const items = await fetchOrderEmailItems(db, orderId);
          // Disparado sem await — SMTP lento não pode travar a resposta
          // dessa rota (chegou a levar 2min em produção). emailSent aqui
          // vira "foi pedido pra enviar", não "confirmado entregue" —
          // igual às outras 2 ações desta rota (cancel_order/set_order_status).
          sendOrderStatusEmail(
            {
              id: orderId, order_number: orderRow.order_number, total: orderRow.total, customer_email: orderRow.customer_email,
              user_id: orderRow.user_id, tracking_code: result.finalTrackingCode, items, reason: eventDescription ?? reason,
            },
            event
          ).catch((err) => console.error(`Erro ao enviar email de status (${event}) para pedido #${orderId}:`, err));
          emailSent = true;
        }
      }

      return ok({ updated: true, orderStatusSynced: result.orderStatusSynced, trackingCode: result.finalTrackingCode, emailSent });
    }

    // Ação 2: cancelar o pedido inteiro (digital ou físico). Restoca item
    // físico automaticamente — nunca existia isso antes, cancelar só
    // mudava o texto do status e o estoque debitado no pagamento ficava
    // perdido pra sempre.
    if (body.action === "cancel_order") {
      const orderRes = await db.query(
        `SELECT o.status, o.total, o.order_number, o.user_id, u.email AS customer_email FROM orders o LEFT JOIN users u ON u.id = o.user_id WHERE o.id = $1`,
        [orderId]
      );
      if (orderRes.rows.length === 0) return fail("ORDER_NOT_FOUND", 404);
      const current = orderRes.rows[0];
      if (current.status === "cancelled") return ok({ updated: false, reason: "ALREADY_CANCELLED" });
      // Reembolso já encerrou o pedido (estoque devolvido, envio em
      // preparação cancelado) — cancelar por cima só apagaria o status
      // "refunded". Se a mercadoria voltar de um envio já postado, o
      // caminho é marcar o envio como "devolvido".
      if (current.status === "refunded") return ok({ updated: false, reason: "ALREADY_REFUNDED" });

      // Pacote já postado/em trânsito/entregue NÃO pode ser "cancelado" —
      // cancelar devolve o item físico ao estoque, mas o produto já saiu
      // (estoque fantasma). O caminho certo é marcar o envio como
      // "devolvido" quando a mercadoria voltar (isso sim restoca).
      const shipCheck = await db.query(`SELECT status FROM shipments WHERE order_id = $1`, [orderId]);
      if (["posted", "in_transit", "delivered"].includes(shipCheck.rows[0]?.status)) {
        return fail("SHIPMENT_ALREADY_SENT", 409);
      }

      await withTransaction(async (client) => {
        // pending_payment nunca debitou estoque nem foi cobrado — só fecha.
        if (current.status !== "pending_payment") {
          await restockOrderPhysicalItems(client, orderId, { reason: "cancel_restock", staffEmail });
          await cancelResellerCommissionsForOrder(client, orderId);
        }
        await client.query(`UPDATE orders SET status = 'cancelled' WHERE id = $1`, [orderId]);

        const shipRes = await client.query(`SELECT id, status FROM shipments WHERE order_id = $1`, [orderId]);
        if (shipRes.rows[0] && shipRes.rows[0].status !== "cancelled") {
          await client.query(`UPDATE shipments SET status = 'cancelled' WHERE id = $1`, [shipRes.rows[0].id]);
          await client.query(
            `INSERT INTO shipment_events (shipment_id, status, description) VALUES ($1, 'cancelled', $2)`,
            [shipRes.rows[0].id, reason ?? "Pedido cancelado pela loja"]
          );
        }
      });

      if (current.status !== "pending_payment") {
        // Só registra se havia dinheiro/estoque envolvido — cancelar um
        // pedido que nunca chegou a pagar não é uma ação sensível.
        await logTeamAction(db, staffEmail ?? "desconhecido", "order.cancel", `pedido #${orderId}`, { reason, previousStatus: current.status });
      }

      if (notifyEmail) {
        // Disparado sem await — mesmo motivo do update_shipment acima.
        sendOrderStatusEmail(
          { id: orderId, order_number: current.order_number, total: current.total, customer_email: current.customer_email, user_id: current.user_id, tracking_code: null, items: await fetchOrderEmailItems(db, orderId), reason },
          "order_cancelled"
        ).catch((err) => console.error(`Erro ao enviar email de cancelamento para pedido #${orderId}:`, err));
      }

      return ok({ updated: true, emailSent: notifyEmail });
    }

    // Ação 3: mudar orders.status direto — só pros estados que não têm
    // fluxo de envio nenhum (reembolso é processado fora, no Mercado
    // Pago; isso aqui só registra). Cancelamento sempre passa pela ação 2
    // (garante restock); "preparing"/"shipped" não existem mais como
    // valor de orders.status — isso é responsabilidade só do envio.
    if (body.action === "set_order_status") {
      const allowed = ["paid", "delivered", "refunded"];
      const newStatus = String(body.status ?? "");
      if (!allowed.includes(newStatus)) return fail("INVALID_STATUS", 400);

      const orderRes = await db.query(
        `SELECT o.status, o.total, o.order_number, o.user_id, u.email AS customer_email FROM orders o LEFT JOIN users u ON u.id = o.user_id WHERE o.id = $1`,
        [orderId]
      );
      if (orderRes.rows.length === 0) return fail("ORDER_NOT_FOUND", 404);
      const current = orderRes.rows[0];
      if (current.status === newStatus) return ok({ updated: false, reason: "NO_CHANGE" });
      if (current.status === "cancelled") return fail("ORDER_CANCELLED", 409);

      // "Marcar como pago" manual (ex: staff confirmou um PIX recebido por
      // fora) precisa passar pelo MESMO fluxo de confirmação usado por
      // webhook/pay/check-payment — senão só o texto do status muda, sem
      // baixar estoque nem entregar o conteúdo digital.
      if (newStatus === "paid" && current.status === "pending_payment") {
        let result;
        try {
          result = await confirmOrderPayment(orderId);
        } catch (confirmError) {
          await logDeliveryFailure(orderId, "admin_manual_confirm", confirmError);
          console.error(`Erro ao confirmar pagamento manualmente (pedido #${orderId}):`, confirmError);
          return fail("MANUAL_CONFIRM_FAILED", 500);
        }

        const emailSent = !result.alreadyProcessed && !!result.customerEmail;
        // Sempre chamado (ele mesmo ignora reprocessamento e cliente sem
        // email) — antes só rodava se havia email do cliente, o que pularia
        // o reembolso de overselling e o aviso ao admin. Disparado sem
        // await, mesmo padrão dos outros pontos que chamam
        // confirmOrderPayment (webhook, pay, check-payment, mock-confirm).
        sendPostPaymentEmails(result, orderId).catch((err) => console.error(`[admin.manual_confirm] pedido #${orderId}: falha nos emails pós-pagamento —`, err));

        await logTeamAction(db, staffEmail ?? "desconhecido", "order.manual_confirm_payment", `pedido #${orderId}`, { reason });

        return ok({ updated: true, orderStatus: result.order.status, emailSent });
      }

      // Reembolso real: se existe um pagamento do Mercado Pago aprovado pra
      // esse pedido, estorna de verdade antes de mudar qualquer status —
      // nunca marca como "reembolsado" sem o dinheiro ter voltado pro
      // cliente. Pedido sem pagamento do Mercado Pago (manual/mock) exige
      // confirmação explícita do staff (manualRefund === true), pra não
      // reembolsar um pagamento real por engano só trocando o texto do status.
      if (newStatus === "refunded") {
        const mpTxRes = await db.query(
          `SELECT provider_txid FROM payment_transactions
           WHERE order_id = $1 AND provider = 'mercadopago' AND status = 'paid'
           ORDER BY created_at DESC LIMIT 1`,
          [orderId]
        );
        const mpTx = mpTxRes.rows[0];

        // Chave de idempotência FIXA por pedido (a mesma do reembolso
        // automático de overselling): se o estorno der certo e a gravação
        // no banco abaixo falhar, nada foi gravado (é tudo uma transação
        // só) — a transação continua "paid", e um novo clique em
        // "reembolsar" manda a mesma chave, recebe de volta o MESMO
        // estorno e conclui a gravação. Sem isso, a nova tentativa criava
        // um estorno novo, o Mercado Pago recusava (já estornado) e o
        // pedido ficava travado em "pago".
        //
        // providerAlreadyRefunded: o staff conferiu no painel do Mercado
        // Pago que o pagamento JÁ foi estornado (o MP recusou um novo
        // estorno por isso) e quer só atualizar o pedido aqui — não chama o
        // MP de novo, não devolve dinheiro de novo. Exige manualRefund
        // também, pra não acontecer por engano.
        const confirmedAtProvider = !!mpTx && body.providerAlreadyRefunded === true && body.manualRefund === true;
        if (mpTx && !confirmedAtProvider) {
          const refundResult = await refundMercadoPagoPayment(mpTx.provider_txid, {
            idempotencyKey: orderRefundIdempotencyKey(orderId),
          });
          if (!refundResult.ok) {
            if (refundResult.alreadyRefunded) {
              return fail("REFUND_ALREADY_REFUNDED_AT_PROVIDER", 409);
            }
            return fail(`REFUND_FAILED:${refundResult.message}`, 502);
          }
        } else if (!mpTx && body.manualRefund !== true) {
          return fail("MANUAL_REFUND_CONFIRMATION_REQUIRED", 400);
        }

        // Correção 4: reembolso de pedido AINDA NÃO ENVIADO devolve o
        // estoque físico (uma vez só, na variação certa — ver
        // restockOrderPhysicalItems). Enviado (postado/em trânsito/
        // entregue) não devolve: a mercadoria saiu; se voltar, o
        // "devolvido" do envio é que devolve. Envio ainda em preparação é
        // cancelado junto, pra ninguém despachar um pedido reembolsado.
        const refundOutcome = await withTransaction(async (client) => {
          // Revalida com o pedido travado: dois cliques simultâneos passam
          // pela checagem lá de cima, chegam aqui com o MESMO estorno
          // (mesma chave) e só o primeiro grava.
          const lockedRes = await client.query(`SELECT status FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
          if (lockedRes.rows[0]?.status === "refunded") {
            return { alreadyRefunded: true as const };
          }
          if (mpTx) {
            await client.query(
              `UPDATE payment_transactions SET status = 'refunded', updated_at = NOW() WHERE order_id = $1 AND provider_txid = $2`,
              [orderId, mpTx.provider_txid]
            );
          }
          await client.query(`UPDATE orders SET status = 'refunded' WHERE id = $1`, [orderId]);
          await cancelResellerCommissionsForOrder(client, orderId);

          const shipRes = await client.query(`SELECT id, status FROM shipments WHERE order_id = $1 FOR UPDATE`, [orderId]);
          const shipment = shipRes.rows[0];
          if (isShipmentShipped(shipment?.status)) {
            return { alreadyRefunded: false as const, restocked: [] as Awaited<ReturnType<typeof restockOrderPhysicalItems>>, shipped: true };
          }

          const restocked = await restockOrderPhysicalItems(client, orderId, {
            reason: "refund_restock",
            staffEmail,
            note: reason ? `Reembolso: ${reason}` : null,
          });
          if (shipment && shipment.status === "preparing") {
            await client.query(`UPDATE shipments SET status = 'cancelled' WHERE id = $1`, [shipment.id]);
            await client.query(
              `INSERT INTO shipment_events (shipment_id, status, description) VALUES ($1, 'cancelled', 'Pedido reembolsado antes do envio')`,
              [shipment.id]
            );
          }
          return { alreadyRefunded: false as const, restocked, shipped: false };
        });

        if (refundOutcome.alreadyRefunded) {
          return ok({ updated: false, reason: "ALREADY_REFUNDED", refundedViaMercadoPago: !!mpTx });
        }

        await logTeamAction(
          db,
          staffEmail ?? "desconhecido",
          confirmedAtProvider ? "order.refund_confirmed_at_mercadopago" : mpTx ? "order.refund_mercadopago" : "order.refund_manual",
          `pedido #${orderId}`,
          { reason, total: current.total }
        );

        if (notifyEmail) {
          sendOrderStatusEmail(
            { id: orderId, order_number: current.order_number, total: current.total, customer_email: current.customer_email, user_id: current.user_id, tracking_code: null, items: await fetchOrderEmailItems(db, orderId), reason },
            "refunded"
          ).catch((err) => console.error(`Erro ao enviar email de reembolso para pedido #${orderId}:`, err));
        }

        return ok({
          updated: true,
          emailSent: notifyEmail,
          refundedViaMercadoPago: !!mpTx && !confirmedAtProvider,
          confirmedAtProvider,
          restockedItems: refundOutcome.restocked.reduce((sum, line) => sum + line.quantity, 0),
          alreadyShipped: refundOutcome.shipped,
        });
      }

      // Defesa contra regressão: "paid" só é um destino válido vindo de
      // pending_payment (branch acima, que passa por confirmOrderPayment).
      // Qualquer outro "paid" direto (ex: current já é "delivered") cairia
      // aqui e REBAIXARIA o pedido de volta — a UI nunca manda isso (o
      // botão "Marcar como pago" só aparece em pending_payment), mas a API
      // não pode depender só da UI pra não fazer isso.
      if (newStatus === "paid" && current.status !== "pending_payment") {
        return fail("INVALID_STATUS_TRANSITION", 409);
      }

      await db.query(`UPDATE orders SET status = $1 WHERE id = $2`, [newStatus, orderId]);

      if (notifyEmail) {
        // Disparado sem await — mesmo motivo das outras ações desta rota.
        sendOrderStatusEmail(
          { id: orderId, order_number: current.order_number, total: current.total, customer_email: current.customer_email, user_id: current.user_id, tracking_code: null, items: await fetchOrderEmailItems(db, orderId), reason },
          newStatus as NotificationEvent
        ).catch((err) => console.error(`Erro ao enviar email de status (${newStatus}) para pedido #${orderId}:`, err));
      }

      return ok({ updated: true, emailSent: notifyEmail });
    }

    return fail("INVALID_ACTION", 400);
  } catch (error) {
    console.error("Erro ao atualizar pedido:", error);
    return fail("ORDER_UPDATE_ERROR", 500);
  }
}
