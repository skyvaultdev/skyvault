"use client";

import { useCallback, useEffect, useState } from "react";

type AdminNotification = {
  id: number;
  type: string;
  title: string;
  body: string | null;
  data: Record<string, unknown> | null;
  read_at: string | null;
  created_at: string;
};

const TYPE_LABELS: Record<string, string> = {
  new_paid_order: "Pedido pago",
  overselling_refunded: "Cancelado por falta de estoque",
  overselling_refund_failed: "Reembolso automático falhou",
  shipping_token_invalid: "Token do Melhor Envio recusado",
  shipping_provider_unavailable: "Melhor Envio indisponível",
  shipping_token_expiring: "Token do Melhor Envio expirando",
};

export default function AdminNotificationsPanel() {
  const [items, setItems] = useState<AdminNotification[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [marking, setMarking] = useState(false);
  const pageSize = 20;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  const load = useCallback(async (targetPage: number) => {
    setLoading(true);
    try {
      const res = await fetch(`/api/admin/notifications?page=${targetPage}`, { cache: "no-store" });
      const json = await res.json();
      if (res.ok && json.data) {
        setItems(json.data.items ?? []);
        setTotal(json.data.total ?? 0);
        setPage(json.data.page ?? targetPage);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(1);
  }, [load]);

  async function markAllRead() {
    setMarking(true);
    try {
      await fetch("/api/admin/notifications/mark-all-read", { method: "POST" });
      await load(page);
    } finally {
      setMarking(false);
    }
  }

  const hasUnread = items.some((n) => !n.read_at);

  return (
    <section className="settingsPanel">
      <div className="tabHeader">
        <h3>Notificações</h3>
        <p className="helperText">
          Avisos operacionais da loja: pedido novo pago, falha no reembolso automático de estoque esgotado, problema
          com o token do Melhor Envio. Complementa o email — nunca depende só dele.
        </p>
      </div>

      {hasUnread && (
        <button className="btnSecondary" onClick={markAllRead} disabled={marking}>
          {marking ? "Marcando..." : "Marcar tudo como lido"}
        </button>
      )}

      {loading && <p className="loadingMsg">Carregando notificações...</p>}
      {!loading && items.length === 0 && <p className="emptyMsg">Nenhuma notificação ainda.</p>}

      <div className="stockMovList">
        {items.map((n) => (
          <div key={n.id} className="stockMovRow" style={{ opacity: n.read_at ? 0.6 : 1 }}>
            <div className="stockMovInfo">
              <span className="stockMovProductName">{n.title}</span>
              <span className="stockMovMeta">
                <span className="stockMovReasonBadge">{TYPE_LABELS[n.type] ?? n.type}</span>
                <span className="stockMovStaff">{new Date(n.created_at).toLocaleString("pt-BR")}</span>
              </span>
              {n.body && <span className="stockMovNote">{n.body}</span>}
            </div>
          </div>
        ))}
      </div>

      {!loading && total > pageSize && (
        <div className="ordersPagination">
          <button className="btnSecondary" disabled={page <= 1} onClick={() => load(page - 1)}>← Anterior</button>
          <span className="ordersPaginationInfo">Página {page} de {totalPages} · {total} notificação(ões)</span>
          <button className="btnSecondary" disabled={page >= totalPages} onClick={() => load(page + 1)}>Próxima →</button>
        </div>
      )}
    </section>
  );
}
