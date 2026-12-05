"use client";

import { useEffect, useMemo, useState, useCallback } from "react";
import Icon from "@/components/icons/Icon";
import "./OrdersPanel.css";
import { useModal } from "@/app/(components)/modal/ModalProvider";
import { downloadFile } from "@/lib/files/downloadFile";

// Mesma regra de app/lib/orders/orderNumber.ts (displayOrderNumber), mas
// reimplementada aqui pra não puxar lib/database/db (pg) pro bundle do
// client — aquele módulo é server-only.
function displayOrderNumber(order: { order_number?: string | null; id: number }) {
  return order.order_number || `LEGADO-${order.id}`;
}

type OrderRow = {
  attention_note?: string | null;
  first_product_name?: string | null;
  first_product_id?: number | null;
  id: number;
  order_number: string | null;
  status: string;
  total: number;
  subtotal: number;
  shipping_fee: number;
  created_at: string;
  paid_at: string | null;
  customer_email: string | null;
  item_count: number;
  has_physical: boolean;
  thumbnail_url: string | null;
  shipment_status: string | null;
  tracking_code: string | null;
};

type PendingCart = {
  customer_email: string;
  item_count: number;
  cart_value: number;
  last_updated: string;
  items: Array<{
    productName: string;
    variationName: string | null;
    quantity: number;
    unitPrice: number;
    productType: "digital" | "physical";
  }>;
};

type OrderItemDetail = {
  id: number;
  product_name: string;
  variation_name: string | null;
  quantity: number;
  unit_price: number;
  product_type: "digital" | "physical";
  image_url: string | null;
  category_name: string | null;
  weight_grams: number | null;
  length_cm: number | null;
  width_cm: number | null;
  height_cm: number | null;
  deliveredContent: string[] | null;
  deliveredFileSize: number | null;
  deliveredExpiresAt?: (string | null)[] | null;
};

const FILE_DOWNLOAD_PREFIX = "/api/files/products/uploads/";
const IMAGE_EXT_RE = /\.(jpg|jpeg|png|webp|gif|svg)$/i;

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

type ShipmentEvent = {
  id: number;
  status: string;
  city: string | null;
  state: string | null;
  description: string | null;
  created_at: string;
};

type OrderDetail = OrderRow & {
  items: OrderItemDetail[];
  shippingAddress: any | null;
  paymentTransactions: Array<{ id: number; provider: string; method: string; status: string; provider_txid: string | null; created_at: string }>;
  shipment: { id: number; status: string; tracking_code: string | null; carrier_name: string | null } | null;
  shipmentEvents: ShipmentEvent[];
};

// orders.status só assume esses valores de verdade (mais "cancelled" via
// cancelamento) — "preparing"/"shipped" NÃO são status de pedido, são de
// envio (SHIPMENT_STEPS abaixo). Misturar os dois vocabulários era a causa
// dos emails de envio nunca dispararem antes.
const STATUS_LABELS: Record<string, string> = {
  pending_payment: "Aguardando pagamento",
  paid: "Pago",
  delivered: "Entregue",
  cancelled: "Cancelado",
  refunded: "Reembolsado",
};

const QUICK_FILTERS: Array<{ value: string; label: string }> = [
  { value: "", label: "Todos" },
  { value: "pending_payment", label: "Aguardando pagamento" },
  { value: "paid", label: "Pago" },
  { value: "delivered", label: "Entregue" },
  { value: "cancelled", label: "Cancelado" },
  { value: "refunded", label: "Reembolsado" },
];

const SHIPMENT_STEPS = [
  { value: "preparing", label: "Preparando" },
  { value: "posted", label: "Postado" },
  { value: "in_transit", label: "Em trânsito" },
  { value: "delivered", label: "Entregue" },
];
const SHIPMENT_END_STATES = [
  { value: "returned", label: "Devolvido" },
  { value: "cancelled", label: "Cancelado" },
];
const SHIPMENT_STATUS_LABELS: Record<string, string> = Object.fromEntries(
  [...SHIPMENT_STEPS, ...SHIPMENT_END_STATES].map((s) => [s.value, s.label])
);

function formatMoney(value: number) {
  return `R$ ${Number(value).toLocaleString("pt-BR", { minimumFractionDigits: 2 })}`;
}

function formatWeight(grams: number | null) {
  if (!grams) return null;
  return grams >= 1000 ? `${(grams / 1000).toFixed(2)} kg` : `${grams} g`;
}

export default function OrdersPanel({ canManage }: { canManage: boolean }) {
  const modal = useModal();
  const [view, setView] = useState<"orders" | "carts">("orders");
  const [orders, setOrders] = useState<OrderRow[]>([]);
  const [ordersTotal, setOrdersTotal] = useState(0);
  const [ordersPage, setOrdersPage] = useState(1);
  const ORDERS_PAGE_SIZE = 20;
  const [carts, setCarts] = useState<PendingCart[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("");

  const [expandedCart, setExpandedCart] = useState<string | null>(null);
  const [cancellingCart, setCancellingCart] = useState<string | null>(null);
  const [selectedOrder, setSelectedOrder] = useState<OrderDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  const [trackingCode, setTrackingCode] = useState("");
  const [shipmentStatus, setShipmentStatus] = useState("");
  const [eventCity, setEventCity] = useState("");
  const [eventState, setEventState] = useState("");
  const [eventDescription, setEventDescription] = useState("");
  const [notifyEmail, setNotifyEmail] = useState(true);

  const [savingShipment, setSavingShipment] = useState(false);
  const [savingStatus, setSavingStatus] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [feedback, setFeedback] = useState<{ type: "success" | "error"; message: string } | null>(null);
  // true depois que o Mercado Pago recusa um estorno — mostra o botão
  // "Já estornado no Mercado Pago: atualizar pedido" (não devolve dinheiro).
  const [offerProviderRefundedFix, setOfferProviderRefundedFix] = useState(false);

  const loadOrders = useCallback(async (page = 1) => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (search) params.set("q", search);
      if (statusFilter) params.set("status", statusFilter);
      params.set("page", String(page));
      params.set("pageSize", String(ORDERS_PAGE_SIZE));
      const res = await fetch(`/api/admin/orders?${params.toString()}`, { cache: "no-store" });
      const json = await res.json();
      if (res.ok && json.data && Array.isArray(json.data.items)) {
        setOrders(json.data.items);
        setOrdersTotal(json.data.total ?? 0);
        setOrdersPage(json.data.page ?? page);
      } else {
        setOrders([]);
        setOrdersTotal(0);
      }
    } finally {
      setLoading(false);
    }
  }, [search, statusFilter]);

  const loadCarts = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/admin/pending-carts", { cache: "no-store" });
      const json = await res.json();
      setCarts(res.ok && Array.isArray(json.data) ? json.data : []);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (view === "orders") void loadOrders(1);
    else void loadCarts();
  }, [view, loadOrders, loadCarts]);

  const ordersTotalPages = Math.max(1, Math.ceil(ordersTotal / ORDERS_PAGE_SIZE));

  async function cancelPendingCart(email: string) {
    if (!(await modal.confirm(`Cancelar (esvaziar) o carrinho de ${email}?`))) return;
    setCancellingCart(email);
    try {
      await fetch(`/api/admin/pending-carts?email=${encodeURIComponent(email)}`, { method: "DELETE" });
      await loadCarts();
    } finally {
      setCancellingCart(null);
    }
  }

  async function openOrder(id: number) {
    setLoadingDetail(true);
    setSelectedOrder(null);
    setFeedback(null);
    setOfferProviderRefundedFix(false);
    try {
      const res = await fetch(`/api/admin/orders/${id}`, { cache: "no-store" });
      const json = await res.json();
      if (res.ok) {
        const data: OrderDetail = json.data;
        setSelectedOrder(data);
        setTrackingCode(data.shipment?.tracking_code || "");
        setShipmentStatus(data.shipment?.status || "preparing");
        setEventCity("");
        setEventState("");
        setEventDescription("");
        setNotifyEmail(true);
        setCancelReason("");
      } else {
        setFeedback({ type: "error", message: "Não foi possível carregar este pedido." });
      }
    } catch {
      setFeedback({ type: "error", message: "Não foi possível carregar este pedido." });
    } finally {
      setLoadingDetail(false);
    }
  }

  function closeOrder() {
    setSelectedOrder(null);
    setFeedback(null);
  }

  const shipmentHasChanges = useMemo(() => {
    if (!selectedOrder?.shipment && shipmentStatus === "preparing" && !trackingCode) return false;
    return (
      shipmentStatus !== (selectedOrder?.shipment?.status || "preparing") ||
      trackingCode.trim() !== (selectedOrder?.shipment?.tracking_code || "") ||
      eventCity.trim() !== "" ||
      eventState.trim() !== "" ||
      eventDescription.trim() !== ""
    );
  }, [selectedOrder, shipmentStatus, trackingCode, eventCity, eventState, eventDescription]);

  async function saveShipment() {
    if (!selectedOrder) return;

    // "Postado" exige o código de rastreio real (comprado por fora, direto
    // na transportadora) — sem isso o pedido nunca fica rastreável de
    // verdade. A API recusa (TRACKING_CODE_REQUIRED) se isto passar batido
    // por algum outro caminho; checa aqui também pra dar feedback na hora.
    if (shipmentStatus === "posted" && !trackingCode.trim() && !selectedOrder.shipment?.tracking_code) {
      setFeedback({ type: "error", message: "Informe o código de rastreio real da transportadora antes de marcar como \"Postado\"." });
      return;
    }

    setSavingShipment(true);
    setFeedback(null);
    try {
      const res = await fetch(`/api/admin/orders/${selectedOrder.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_shipment",
          shipmentStatus,
          trackingCode: trackingCode.trim() || undefined,
          eventCity,
          eventState,
          eventDescription,
          notifyEmail,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error || "save_failed");

      await openOrder(selectedOrder.id);
      await loadOrders(ordersPage);
      setFeedback({
        type: "success",
        message: json?.data?.updated === false
          ? "Nada mudou desde o último salvamento."
          : json?.data?.emailSent
            ? "Envio atualizado. Email enviado ao cliente."
            : "Envio atualizado.",
      });
    } catch (err) {
      const code = err instanceof Error ? err.message : "";
      const message =
        code === "TRACKING_CODE_REQUIRED"
          ? "Informe o código de rastreio real da transportadora antes de marcar como \"Postado\"."
          : code === "INVALID_TRACKING_CODE_FORMAT"
            ? "Código de rastreio inválido — use só letras e números (6 a 30 caracteres)."
            : "Não foi possível salvar o envio. Tente novamente.";
      setFeedback({ type: "error", message });
    } finally {
      setSavingShipment(false);
    }
  }

  async function setOrderStatus(status: "paid" | "delivered") {
    if (!selectedOrder) return;
    setSavingStatus(true);
    setFeedback(null);
    try {
      const res = await fetch(`/api/admin/orders/${selectedOrder.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "set_order_status", status, notifyEmail, reason: cancelReason.trim() || undefined }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error("save_failed");

      await openOrder(selectedOrder.id);
      await loadOrders(ordersPage);
      setFeedback({
        type: "success",
        message: json?.data?.emailSent ? `Status atualizado. Email enviado ao cliente.` : "Status atualizado.",
      });
    } catch {
      setFeedback({ type: "error", message: "Não foi possível atualizar o status." });
    } finally {
      setSavingStatus(false);
    }
  }

  // Reembolso de verdade (via Mercado Pago) só é possível se existe um
  // pagamento aprovado daquele provider pra esse pedido — senão é só uma
  // marcação manual (pedido pago fora do Mercado Pago, ou em modo mock),
  // que a API exige confirmar explicitamente (manualRefund).
  const hasMercadoPagoPayment = !!selectedOrder?.paymentTransactions.some(
    (tx) => tx.provider === "mercadopago" && tx.status === "paid"
  );

  async function refundOrder(options?: { providerAlreadyRefunded?: boolean }) {
    if (!selectedOrder) return;
    const providerAlreadyRefunded = options?.providerAlreadyRefunded === true;
    if (providerAlreadyRefunded) {
      const confirmed = await modal.confirm(
        "Confirme no painel do Mercado Pago que este pagamento já foi estornado. Isso só atualiza o pedido aqui (status, estoque e envio) — NÃO devolve dinheiro de novo. Continuar?",
        { danger: true }
      );
      if (!confirmed) return;
    } else if (!hasMercadoPagoPayment) {
      const confirmed = await modal.confirm(
        "Esse pedido não tem um pagamento aprovado pelo Mercado Pago — o reembolso será só manual (marca o pedido como reembolsado, mas não devolve dinheiro de verdade). Confirma?",
        { danger: true }
      );
      if (!confirmed) return;
    }
    setSavingStatus(true);
    setFeedback(null);
    try {
      const res = await fetch(`/api/admin/orders/${selectedOrder.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_order_status",
          status: "refunded",
          notifyEmail,
          reason: cancelReason.trim() || undefined,
          manualRefund: providerAlreadyRefunded || !hasMercadoPagoPayment,
          providerAlreadyRefunded: providerAlreadyRefunded || undefined,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        const alreadyRefundedHint =
          "Se o pagamento já tiver sido estornado, confira no painel do Mercado Pago e, se confirmado, use \"Já estornado no Mercado Pago: atualizar pedido\" (não devolve dinheiro de novo).";
        let message = "Não foi possível reembolsar o pedido.";
        if (json?.error === "REFUND_ALREADY_REFUNDED_AT_PROVIDER") {
          message =
            "O Mercado Pago informa que este pagamento já foi estornado. Confira no painel do Mercado Pago e, se confirmado, use \"Já estornado no Mercado Pago: atualizar pedido\" para atualizar o pedido (não devolve dinheiro de novo).";
          setOfferProviderRefundedFix(true);
        } else if (typeof json?.error === "string" && json.error.startsWith("REFUND_FAILED:")) {
          message = `O Mercado Pago recusou o reembolso: ${json.error.slice("REFUND_FAILED:".length)}. ${alreadyRefundedHint}`;
          setOfferProviderRefundedFix(true);
        }
        setFeedback({ type: "error", message });
        return;
      }

      await openOrder(selectedOrder.id);
      await loadOrders(ordersPage);
      const baseMessage = json?.data?.confirmedAtProvider
        ? "Pedido atualizado como reembolsado (estorno já feito no Mercado Pago)."
        : json?.data?.refundedViaMercadoPago
        ? "Reembolso confirmado no Mercado Pago."
        : json?.data?.emailSent
          ? "Pedido marcado como reembolsado. Email enviado ao cliente."
          : "Pedido marcado como reembolsado.";
      const restockedItems = Number(json?.data?.restockedItems ?? 0);
      const stockMessage = json?.data?.alreadyShipped
        ? " O pedido já tinha sido enviado, então o estoque não foi devolvido."
        : restockedItems > 0
          ? ` ${restockedItems} ${restockedItems === 1 ? "unidade voltou" : "unidades voltaram"} ao estoque.`
          : "";
      setFeedback({ type: "success", message: baseMessage + stockMessage });
    } catch {
      setFeedback({ type: "error", message: "Não foi possível reembolsar o pedido." });
    } finally {
      setSavingStatus(false);
    }
  }

  async function cancelOrder() {
    if (!selectedOrder) return;
    if (!(await modal.confirm(`Cancelar o pedido ${displayOrderNumber(selectedOrder)}? Itens físicos voltam pro estoque automaticamente.`, { danger: true }))) return;
    setCancelling(true);
    setFeedback(null);
    try {
      const res = await fetch(`/api/admin/orders/${selectedOrder.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "cancel_order", notifyEmail, reason: cancelReason.trim() || undefined }),
      });
      const json = await res.json();
      if (!res.ok) {
        setFeedback({
          type: "error",
          message: json?.error === "SHIPMENT_ALREADY_SENT"
            ? "Esse pedido já foi postado. Não dá pra cancelar (o estoque não voltaria de verdade) — quando a mercadoria voltar, marque o envio como \"Devolvido\", que restoca sozinho."
            : "Não foi possível cancelar o pedido.",
        });
        return;
      }

      await openOrder(selectedOrder.id);
      await loadOrders(ordersPage);
      setFeedback({
        type: "success",
        message: json?.data?.emailSent ? "Pedido cancelado. Email enviado ao cliente." : "Pedido cancelado.",
      });
    } catch {
      setFeedback({ type: "error", message: "Não foi possível cancelar o pedido." });
    } finally {
      setCancelling(false);
    }
  }

  // Reembolsado também não: o reembolso já devolveu o estoque e cancelou o
  // envio em preparação (a API responde ALREADY_REFUNDED).
  const canCancelOrder =
    selectedOrder && selectedOrder.status !== "cancelled" && selectedOrder.status !== "delivered" && selectedOrder.status !== "refunded";

  return (
    <section className="settingsPanel">
      <div className="tabHeader">
        <h3>Pedidos</h3>
        <p className="helperText">Histórico de pedidos, carrinhos pendentes e rastreio de envios.</p>
      </div>

      <div className="ordersViewSwitch">
        <button className={view === "orders" ? "active" : ""} onClick={() => setView("orders")}>
          Pedidos{orders.length > 0 && view === "orders" ? ` (${orders.length})` : ""}
        </button>
        <button className={view === "carts" ? "active" : ""} onClick={() => setView("carts")}>
          Carrinhos pendentes{carts.length > 0 && view === "carts" ? ` (${carts.length})` : ""}
        </button>
      </div>

      {view === "orders" && (
        <>
          <div className="searchContainer ordersFilterRow">
            <input
              type="text"
              placeholder="Buscar por email ou # do pedido..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="searchInput"
            />
            <a href="/api/admin/orders/export" className="btnSecondary" download>
              Exportar CSV
            </a>
          </div>

          <div className="quickFilterChips">
            {QUICK_FILTERS.map((f) => (
              <button
                key={f.value}
                className={`quickFilterChip ${statusFilter === f.value ? "active" : ""}`}
                onClick={() => setStatusFilter(f.value)}
              >
                {f.label}
              </button>
            ))}
          </div>

          {loading && <p className="loadingMsg">Carregando pedidos...</p>}
          {!loading && orders.length === 0 && (
            <p className="emptyMsg">
              {search || statusFilter ? "Nenhum pedido encontrado com esses filtros." : "Nenhum pedido ainda."}
            </p>
          )}

          <div className="ordersList">
            {orders.map((order) => (
              <button key={order.id} className="orderRow" onClick={() => openOrder(order.id)}>
                <img
                  src={order.thumbnail_url || "/placeholders/product.svg"}
                  alt=""
                  className="orderRowThumb"
                />
                <span className="orderRowId">
                  {order.first_product_name
                    ? `${order.first_product_name} - ${displayOrderNumber(order)}${Number(order.item_count) > 1 ? ` (+${Number(order.item_count) - 1})` : ""}`
                    : displayOrderNumber(order)}
                </span>
                <span className="orderRowEmail">{order.customer_email ?? "—"}</span>
                <span className={`orderStatusBadge status-${order.status}`}>
                  {STATUS_LABELS[order.status] ?? order.status}
                </span>
                {order.has_physical && order.shipment_status && (
                  <span className="orderPhysicalBadge" title={SHIPMENT_STATUS_LABELS[order.shipment_status] ?? order.shipment_status}>
                    <Icon name="box" /> {SHIPMENT_STATUS_LABELS[order.shipment_status] ?? order.shipment_status}
                  </span>
                )}
                <span className="orderRowMeta">{order.item_count} item(ns)</span>
                {order.attention_note && <span className="orderAttentionTag" title={order.attention_note}><Icon name="alert" /> Estoque insuficiente</span>}
                <span className="orderRowTotal">{formatMoney(order.total)}</span>
                <span className="orderRowDate">{new Date(order.created_at).toLocaleDateString("pt-BR")}</span>
              </button>
            ))}
          </div>

          {!loading && ordersTotal > ORDERS_PAGE_SIZE && (
            <div className="ordersPagination">
              <button
                className="btnSecondary"
                disabled={ordersPage <= 1}
                onClick={() => loadOrders(ordersPage - 1)}
              >
                ← Anterior
              </button>
              <span className="ordersPaginationInfo">
                Página {ordersPage} de {ordersTotalPages} · {ordersTotal} pedido(s)
              </span>
              <button
                className="btnSecondary"
                disabled={ordersPage >= ordersTotalPages}
                onClick={() => loadOrders(ordersPage + 1)}
              >
                Próxima →
              </button>
            </div>
          )}
        </>
      )}

      {view === "carts" && (
        <>
          {loading && <p className="loadingMsg">Carregando carrinhos...</p>}
          {!loading && carts.length === 0 && <p className="emptyMsg">Nenhum carrinho ativo no momento.</p>}
          <div className="ordersList">
            {carts.map((cart) => {
              const expanded = expandedCart === cart.customer_email;
              return (
                <div key={cart.customer_email} className="cartRowWrapper">
                  <button
                    className="cartRow"
                    onClick={() => setExpandedCart(expanded ? null : cart.customer_email)}
                  >
                    <span className="cartRowToggle">{expanded ? "▾" : "▸"}</span>
                    <span className="orderRowEmail">{cart.customer_email}</span>
                    <span className="cartItemCount">{cart.item_count} item(ns)</span>
                    <span className="orderRowTotal">{formatMoney(cart.cart_value)}</span>
                    <span className="orderRowDate">
                      atualizado {new Date(cart.last_updated).toLocaleString("pt-BR")}
                    </span>
                  </button>
                  {expanded && (
                    <div className="cartItemsList">
                      {cart.items.map((item, idx) => (
                        <div key={idx} className="cartItemRow">
                          <span>
                            {item.productName}{item.variationName ? ` — ${item.variationName}` : ""} × {item.quantity}
                            {item.productType === "physical" ? <> <Icon name="box" /></> : ""}
                          </span>
                          <span>{formatMoney(Number(item.unitPrice) * item.quantity)}</span>
                        </div>
                      ))}
                      {canManage && (
                        <button
                          type="button"
                          className="btnDanger cartCancelBtn"
                          disabled={cancellingCart === cart.customer_email}
                          onClick={() => cancelPendingCart(cart.customer_email)}
                        >
                          {cancellingCart === cart.customer_email ? "Cancelando..." : "Cancelar carrinho"}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}

      {(loadingDetail || selectedOrder) && (
        <div className="modalOverlay" onClick={closeOrder}>
          <div className="modalContent orderDetailModal" onClick={(e) => e.stopPropagation()}>
            {loadingDetail && <p>Carregando pedido...</p>}
            {selectedOrder && (
              <>
                {selectedOrder.attention_note && (
                  <div className="orderAttentionBanner">
                    <strong><Icon name="alert" /> Atenção da loja</strong>
                    <span>{selectedOrder.attention_note}</span>
                    {canManage && (
                      <button
                        className="btnSecondary"
                        onClick={async () => {
                          await fetch(`/api/admin/orders/${selectedOrder.id}`, {
                            method: "PATCH",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ action: "clear_attention" }),
                          });
                          await openOrder(selectedOrder.id);
                          await loadOrders(ordersPage);
                        }}
                      >
                        Marcar como resolvido
                      </button>
                    )}
                  </div>
                )}

                <div className="orderDetailHeader">
                  <div>
                    <h4>Pedido {displayOrderNumber(selectedOrder)}</h4>
                    <p className="helperText">{selectedOrder.customer_email}</p>
                  </div>
                  <span className={`orderStatusBadge status-${selectedOrder.status}`}>
                    {STATUS_LABELS[selectedOrder.status] ?? selectedOrder.status}
                  </span>
                </div>

                <div className="orderDetailItems">
                  {selectedOrder.items.map((item) => (
                    <div key={item.id} className="orderDetailItemRich">
                      <div className="orderDetailItemRow">
                        <img
                          src={item.image_url || "/placeholders/product.svg"}
                          alt={item.product_name}
                          className="orderDetailItemThumb"
                        />
                        <div className="orderDetailItemInfo">
                          <span className="orderDetailItemName">
                            {item.product_name}{item.variation_name ? ` — ${item.variation_name}` : ""}
                          </span>
                          <span className="orderDetailItemMeta">
                            {item.category_name ?? "Sem categoria"} · {item.product_type === "physical" ? "Físico" : "Digital"}
                            {item.product_type === "physical" && formatWeight(item.weight_grams) && ` · ${formatWeight(item.weight_grams)}`}
                            {item.product_type === "physical" && item.length_cm && item.width_cm && item.height_cm &&
                              ` · ${item.length_cm}×${item.width_cm}×${item.height_cm}cm`}
                          </span>
                          <span className="orderDetailItemMeta">Qtd: {item.quantity} × {formatMoney(item.unit_price)}</span>
                        </div>
                        <span className="orderDetailItemPrice">{formatMoney(item.unit_price * item.quantity)}</span>
                      </div>

                      {item.deliveredContent && item.deliveredContent.length > 0 && (
                        <div className="orderDetailDelivered">
                          <strong className="orderDetailDeliveredLabel">O que foi entregue:</strong>
                          {item.deliveredContent.map((content, idx) => {
                            const isFile = content.startsWith(FILE_DOWNLOAD_PREFIX);
                            if (isFile) {
                              const filename = content.slice(FILE_DOWNLOAD_PREFIX.length);
                              const isImage = IMAGE_EXT_RE.test(filename);
                              return (
                                <div key={idx} className="orderDetailDeliveredFile">
                                  {isImage && (
                                    <img
                                      src={content}
                                      alt={filename}
                                      className="orderDetailDeliveredPreview"
                                      onError={(e) => { e.currentTarget.style.display = "none"; }}
                                    />
                                  )}
                                  <button
                                    type="button"
                                    className="downloadLink"
                                    onClick={() => void downloadFile(content, filename).catch(() => modal.alert("Não foi possível baixar o arquivo. Tente de novo."))}
                                  >
                                    <Icon name="download" /> {filename}{item.deliveredFileSize != null ? ` (${formatFileSize(item.deliveredFileSize)})` : ""}
                                  </button>
                                </div>
                              );
                            }
                            return (
                              <div key={idx} className="orderDetailDeliveredKeyRow">
                                <code className="orderDetailDeliveredCode">{content}</code>
                                {item.deliveredExpiresAt?.[idx] && (
                                  <small className="orderDetailDeliveredExpiry">
                                    Válida até {new Date(item.deliveredExpiresAt[idx]!).toLocaleDateString("pt-BR")}
                                  </small>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  ))}
                </div>

                <div className="orderDetailTotals">
                  <span>Subtotal: {formatMoney(selectedOrder.subtotal)}</span>
                  <span>Frete: {formatMoney(selectedOrder.shipping_fee)}</span>
                  <strong>Total: {formatMoney(selectedOrder.total)}</strong>
                </div>

                {selectedOrder.shippingAddress && (
                  <div className="orderDetailAddress">
                    <strong>Endereço de entrega</strong>
                    <p>
                      {selectedOrder.shippingAddress.recipient_name} — {selectedOrder.shippingAddress.street}, {selectedOrder.shippingAddress.number}
                      {selectedOrder.shippingAddress.complement ? ` (${selectedOrder.shippingAddress.complement})` : ""}
                      <br />
                      {selectedOrder.shippingAddress.neighborhood}, {selectedOrder.shippingAddress.city} - {selectedOrder.shippingAddress.state} · CEP {selectedOrder.shippingAddress.cep}
                    </p>
                  </div>
                )}

                {selectedOrder.paymentTransactions.length > 0 && (
                  <div className="orderDetailPayments">
                    <strong>Pagamento</strong>
                    {selectedOrder.paymentTransactions.map((tx) => (
                      <p key={tx.id}>{tx.method} — {tx.status} {tx.provider_txid ? `(${tx.provider_txid})` : ""}</p>
                    ))}
                  </div>
                )}

                {selectedOrder.has_physical && (
                  <div className="shipmentBlock">
                    <strong>Envio</strong>

                    <div className="shipmentStepper">
                      {SHIPMENT_STEPS.map((step, idx) => {
                        const currentIdx = SHIPMENT_STEPS.findIndex((s) => s.value === (selectedOrder.shipment?.status ?? "preparing"));
                        const isEndState = SHIPMENT_END_STATES.some((s) => s.value === selectedOrder.shipment?.status);
                        const done = !isEndState && currentIdx >= 0 && idx <= currentIdx;
                        return (
                          <div key={step.value} className={`shipmentStep ${done ? "done" : ""}`}>
                            <span className="shipmentStepDot" />
                            <span className="shipmentStepLabel">{step.label}</span>
                            {idx < SHIPMENT_STEPS.length - 1 && <span className="shipmentStepLine" />}
                          </div>
                        );
                      })}
                    </div>

                    {selectedOrder.shipmentEvents.length > 0 && (
                      <div className="shipmentTimelineStaff">
                        {selectedOrder.shipmentEvents.slice().reverse().map((event) => (
                          <div key={event.id} className="shipmentTimelineStaffItem">
                            <span className="shipmentTimelineDot" />
                            <div>
                              <strong>{SHIPMENT_STATUS_LABELS[event.status] ?? event.status}</strong>
                              {(event.city || event.state) && (
                                <span className="helperText"> — {[event.city, event.state].filter(Boolean).join(", ")}</span>
                              )}
                              {event.description && <p className="helperText">{event.description}</p>}
                              <p className="shipmentTimelineDate">{new Date(event.created_at).toLocaleString("pt-BR")}</p>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {canManage ? (
                      <>
                        <div className="shipmentEditRow">
                          <select value={shipmentStatus} onChange={(e) => setShipmentStatus(e.target.value)}>
                            <optgroup label="Andamento">
                              {SHIPMENT_STEPS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
                            </optgroup>
                            <optgroup label="Encerramento">
                              {SHIPMENT_END_STATES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
                            </optgroup>
                          </select>
                          <input
                            placeholder={shipmentStatus === "posted" ? "Código de rastreio real (obrigatório)" : "Código de rastreio"}
                            value={trackingCode}
                            onChange={(e) => setTrackingCode(e.target.value)}
                            className="settingsInput"
                          />
                        </div>
                        <div className="shipmentEventLocationRow">
                          <input
                            placeholder="Cidade do evento (ex: Curitiba)"
                            value={eventCity}
                            onChange={(e) => setEventCity(e.target.value)}
                            className="settingsInput"
                          />
                          <input
                            placeholder="UF"
                            value={eventState}
                            onChange={(e) => setEventState(e.target.value.toUpperCase().slice(0, 2))}
                            maxLength={2}
                            className="settingsInput shipmentEventState"
                          />
                        </div>
                        <input
                          placeholder="Observação (opcional)"
                          value={eventDescription}
                          onChange={(e) => setEventDescription(e.target.value)}
                          className="settingsInput"
                        />
                        <p className="helperText">
                          Marcar como &ldquo;Postado&rdquo; exige o código de rastreio real da transportadora (comprado por
                          fora, direto no site dela). Cada mudança de status vira uma etapa nova na timeline que o
                          cliente vê — só grava se algo realmente mudou.
                        </p>
                        <button className="btn" onClick={saveShipment} disabled={savingShipment || !shipmentHasChanges}>
                          {savingShipment ? "Salvando..." : "Salvar envio"}
                        </button>
                      </>
                    ) : (
                      <p className="helperText">
                        {selectedOrder.shipment?.tracking_code
                          ? `Rastreio: ${selectedOrder.shipment.tracking_code}`
                          : "Sem código de rastreio ainda."}
                      </p>
                    )}
                  </div>
                )}

                {canManage && (
                  <div className="statusEditorCard">
                    <strong>Ações do pedido</strong>

                    <div className="orderQuickActions">
                      {selectedOrder.status === "pending_payment" && (
                        <button className="btnSecondary" onClick={() => setOrderStatus("paid")} disabled={savingStatus}>
                          Marcar como pago
                        </button>
                      )}
                      {!selectedOrder.has_physical && selectedOrder.status === "paid" && (
                        <button className="btnSecondary" onClick={() => setOrderStatus("delivered")} disabled={savingStatus}>
                          Marcar como entregue
                        </button>
                      )}
                      {(selectedOrder.status === "paid" || selectedOrder.status === "delivered") && (
                        <button className="btnSecondary" onClick={() => refundOrder()} disabled={savingStatus}>
                          {hasMercadoPagoPayment ? "Reembolsar via Mercado Pago" : "Marcar como reembolsado (manual)"}
                        </button>
                      )}
                      {offerProviderRefundedFix && hasMercadoPagoPayment &&
                        (selectedOrder.status === "paid" || selectedOrder.status === "delivered") && (
                        <button
                          className="btnSecondary"
                          onClick={() => refundOrder({ providerAlreadyRefunded: true })}
                          disabled={savingStatus}
                        >
                          Já estornado no Mercado Pago: atualizar pedido
                        </button>
                      )}
                    </div>

                    <label className="notifyRow">
                      <input
                        type="checkbox"
                        checked={notifyEmail}
                        onChange={(e) => setNotifyEmail(e.target.checked)}
                      />
                      Notificar cliente por email quando algo mudar
                    </label>

                    <input
                      placeholder="Motivo (opcional — aparece no email de cancelamento/reembolso)"
                      value={cancelReason}
                      onChange={(e) => setCancelReason(e.target.value)}
                      className="settingsInput"
                    />

                    {feedback && (
                      <p className={`feedbackBanner ${feedback.type}`}>{feedback.message}</p>
                    )}

                    <div className="statusEditorActions">
                      {canCancelOrder && (
                        <button className="btnDanger" onClick={cancelOrder} disabled={cancelling}>
                          {cancelling ? "Cancelando..." : <><Icon name="x" /> Cancelar pedido</>}
                        </button>
                      )}
                      <button className="btnSecondary" onClick={closeOrder}>Fechar</button>
                    </div>
                  </div>
                )}

                {!canManage && (
                  <button className="btnSecondary" onClick={closeOrder}>Fechar</button>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
