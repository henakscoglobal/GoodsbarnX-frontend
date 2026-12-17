/* ==========================================================================
   GoodsbarnX — Procurement Control Room
   Separate operational module. Server RPCs remain the authority for mutations.
   ========================================================================== */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, c => ({
    "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"
  }[c]));
  const money = (v) => "₦" + Number(v || 0).toLocaleString("en-NG", {minimumFractionDigits:2, maximumFractionDigits:2});
  const shortId = (v) => v ? String(v).slice(0, 8).toUpperCase() : "—";
  const date = (v) => v ? new Date(v).toLocaleDateString("en-NG", {day:"2-digit",month:"short",year:"numeric"}) : "—";
  const role = () => String(window.currentUser?.role || "").toLowerCase();
  const uid = () => window.currentUser?.id || null;
  const db = () => window.sb || window.supabaseClient || null;

  // A receipt request keeps the same UUID until the server result is independently
  // verified. This prevents a timeout/reload from creating a second receipt.
  const RECEIPT_PENDING_PREFIX = "gbx.procurement.receipt.pending.v1";

  function receiptPayload(items) {
    return JSON.stringify([...items].map(item => ({
      po_item_id: String(item.po_item_id).toLowerCase(),
      cartons_received: Number(item.cartons_received),
      units_received: Number(item.units_received),
      units_rejected: Number(item.units_rejected)
    })).sort((a,b) => a.po_item_id.localeCompare(b.po_item_id)));
  }

  function receiptStorageKey(poId) {
    if (!uid()) throw new Error("Receiving account identity is unavailable.");
    return [RECEIPT_PENDING_PREFIX, uid(), poId].join(":");
  }

  function readPendingReceiptRequest(poId) {
    const raw = localStorage.getItem(receiptStorageKey(poId));
    if (!raw) return null;
    let row;
    try { row = JSON.parse(raw); }
    catch (_) { throw new Error("Pending receipt identity is unreadable. Do not submit another receipt until this is reconciled."); }
    if (!row || typeof row.payload !== "string" || typeof row.requestKey !== "string") {
      throw new Error("Pending receipt identity is invalid. Do not submit another receipt until this is reconciled.");
    }
    return row;
  }

  function getOrCreateReceiptRequestKey(poId, items) {
    const payload = receiptPayload(items);
    const existing = readPendingReceiptRequest(poId);
    if (existing) {
      if (existing.payload !== payload) {
        throw new Error("A different receipt request is still pending for this purchase order. Refresh and reconcile that request before changing quantities or submitting another receipt.");
      }
      return existing.requestKey;
    }
    if (!window.crypto?.randomUUID) throw new Error("Secure UUID generation is unavailable. Receipt submission is blocked.");
    const row = {payload, requestKey:window.crypto.randomUUID(), createdAt:new Date().toISOString()};
    const key = receiptStorageKey(poId);
    localStorage.setItem(key, JSON.stringify(row));
    const persisted = readPendingReceiptRequest(poId);
    if (!persisted || persisted.payload !== payload || persisted.requestKey !== row.requestKey) {
      throw new Error("Receipt request identity could not be persisted. No submission was made.");
    }
    return row.requestKey;
  }

  function clearVerifiedReceiptRequest(poId, items, requestKey) {
    const key = receiptStorageKey(poId);
    const row = readPendingReceiptRequest(poId);
    if (!row) return;
    if (row.payload !== receiptPayload(items) || row.requestKey !== requestKey) {
      throw new Error("The stored receipt request identity changed during verification. Manual reconciliation is required.");
    }
    localStorage.removeItem(key);
  }

  let pools = [];
  let orders = [];
  let receipts = [];
  let receiptLedgerReady = false;
  let orderEvents = [];
  let orderEventsReady = false;
  let orderEventsError = "";
  let eventActors = {};
  let activeOrder = null;
  let activeOrderLines = [];
  let busy = false;
  let reconciliationRequired = false;

  function notify(message, kind) {
    const el = $("proc-feedback");
    if (!el) return;
    el.className = "gbx-proc-feedback " + (kind || "info");
    el.textContent = message;
    el.hidden = false;
  }

  function clearNotify() {
    const el = $("proc-feedback");
    if (el) { el.hidden = true; el.textContent = ""; }
  }

  function statusClass(value) {
    const s = String(value || "").toLowerCase();
    if (["received","procured","qualified","confirmed","posted","active"].includes(s)) return "good";
    if (["partially_received","partial","pending","draft"].includes(s)) return "warm";
    if (["cancelled","reversed","failed","rejected"].includes(s)) return "bad";
    return "quiet";
  }

  function badge(value) {
    const label = String(value || "UNSPECIFIED").replace(/_/g, " ");
    return `<span class="gbx-proc-badge ${statusClass(value)}">${esc(label)}</span>`;
  }

  function setBusy(value) {
    busy = value;
    document.querySelectorAll("[data-proc-action]").forEach(b => {
      b.disabled = value || (reconciliationRequired && !b.classList.contains("gbx-proc-refresh"));
      b.classList.toggle("is-busy", value);
    });
  }

  function ensureScreen() {
    if ($("screen-procurement")) return;
    const retail = $("screen-retail-dashboard");
    const screen = document.createElement("section");
    screen.className = "screen";
    screen.id = "screen-procurement";
    screen.innerHTML = `
      <div class="gbx-proc-shell">
        <header class="gbx-proc-hero">
          <div class="gbx-proc-overline"><span class="gbx-proc-pulse"></span> GOODS BARNX / OPERATIONS <span class="gbx-proc-version">PROCUREMENT SYSTEM / LIVE</span></div>
          <div class="gbx-proc-hero-row">
            <div><h1>Procurement<br><em>Control Room.</em></h1>
              <p>From collective demand to accountable receipt. Every movement is tied to a purchasing principal and a receiving owner.</p></div>
            <div class="gbx-proc-hero-mark" aria-hidden="true">P<span>↗</span></div>
          </div>
          <nav class="gbx-proc-command-nav" aria-label="Procurement workspaces">
            <a href="#proc-pools">DEMAND REGISTER</a><a href="#proc-orders">PURCHASE ORDERS</a><a href="#proc-receipts">RECEIPT LEDGER</a><a href="#proc-receiving">RECEIVING DESK</a>
          </nav>
          <div class="gbx-proc-hero-foot"><span>SERVER-AUTHORISED OPERATIONAL RECORDS</span><span id="proc-last-refresh">Awaiting first read</span></div>
        </header>
        <div id="proc-feedback" class="gbx-proc-feedback" hidden></div>
        <div class="gbx-proc-metrics" id="proc-metrics" aria-label="Live procurement counts">
          <div class="gbx-proc-metric"><span>DEMAND POOLS</span><strong>—</strong><small>Visible to this account</small></div>
          <div class="gbx-proc-metric"><span>PURCHASE ORDERS</span><strong>—</strong><small>Participant records</small></div>
          <div class="gbx-proc-metric"><span>RECEIVING QUEUE</span><strong>—</strong><small>Assigned to this retailer</small></div>
        </div>
        <section class="gbx-proc-section">
          <div class="gbx-proc-section-head"><div><span class="gbx-proc-index">01 / DEMAND → PROCUREMENT</span><h2>Demand register</h2><p>Principal authority · destination assignment · procurement readiness.</p></div><button class="gbx-proc-refresh" data-proc-action onclick="window.gbxProcurementRefresh()">↻ Refresh</button></div>
          <div id="proc-pools" class="gbx-proc-pool-list"><div class="gbx-proc-loading">Reading eligible demand pools…</div></div>
        </section>
        <section class="gbx-proc-section">
          <div class="gbx-proc-section-head"><div><span class="gbx-proc-index">02 / PURCHASE ORDER LEDGER</span><h2>Orders in motion</h2><p>Issued obligations, designated receiver and accountable status.</p></div></div>
          <div id="proc-orders" class="gbx-proc-order-list"><div class="gbx-proc-loading">Reading purchase orders…</div></div>
        </section>
        <section class="gbx-proc-section">
          <div class="gbx-proc-section-head"><div><span class="gbx-proc-index">03 / RECEIPT ACCOUNTABILITY</span><h2>Receipt evidence</h2><p>Posted and reversed quantities · inventory-credit evidence · reversal controls.</p></div></div>
          <div id="proc-receipts"><div class="gbx-proc-loading">Reading receipt ledger…</div></div>
        </section>
        <section class="gbx-proc-section gbx-proc-receiving">
          <div class="gbx-proc-section-head"><div><span class="gbx-proc-index">04 / INVENTORY INTAKE</span><h2>Receiving station</h2><p>Inspect against the original order; only accepted units enter retailer inventory.</p></div></div>
          <div id="proc-receiving"><div class="gbx-proc-empty">Select an assigned purchase order to open its receiving record.</div></div>
        </section>
        <footer class="gbx-proc-footer"><span>CONTROLLED BY SERVER-SIDE PROCUREMENT RPCs</span><span>NO DIRECT STOCK OVERRIDES</span></footer>
      </div>`;
    if (retail && retail.parentNode) retail.parentNode.insertBefore(screen, retail);
    else $("app")?.appendChild(screen);
  }

  function addEntryPoints() {
    const add = (host, id) => {
      if (!host || $(id)) return;
      const button = document.createElement("button");
      button.id = id;
      button.type = "button";
      button.className = "gbx-proc-entry";
      button.innerHTML = `<span class="gbx-proc-entry-icon">↗</span><span><b>Procurement Control Room</b><small>Demand pools · purchase orders · receiving</small></span><span class="gbx-proc-entry-arrow">→</span>`;
      button.addEventListener("click", () => window.gbxOpenProcurement());
      host.appendChild(button);
    };
    add($("screen-retail-dashboard"), "proc-entry-retail");
    add($("screen-market"), "proc-entry-market");
  }

  function openScreen() {
    ensureScreen();
    addEntryPoints();
    if (typeof window.showScreen === "function") window.showScreen("procurement");
    refresh();
  }

  async function fetchPools(client) {
    const q = client.from("demand_pools")
      .select("id,product_id,distributor_id,location,target_qty,current_qty,status,moq_units,unit_price,created_at,expires_at,principal_id,principal_committed_at,procurement_authorized_at,receiving_owner_id,receiving_owner_accepted_at")
      .order("created_at", {ascending:false}).limit(100);
    const {data,error} = await q;
    if (error) throw new Error("Demand pools: " + error.message);
    return data || [];
  }

  async function fetchOrders(client) {
    const {data,error} = await client.from("purchase_orders")
      .select("id,po_reference,pool_id,principal_id,distributor_id,receiving_owner_id,receiving_owner_accepted_at,status,total_amount,expected_delivery_at,received_at,cancelled_at,created_at")
      .order("created_at", {ascending:false}).limit(100);
    if (error) throw new Error("Purchase orders: " + error.message);

    // Receiving owners are intentionally excluded from direct PO/item RLS reads.
    // Fetch their accepted assignments through the narrowly scoped server RPC.
    let receivingOrders = [];
    if (role() === "retailer") {
      const result = await client.rpc("list_receiving_owner_purchase_orders", {p_po_id:null});
      if (result.error) {
        throw new Error("Receiving-owner purchase orders: " + result.error.message);
      }
      const rows = Array.isArray(result.data) ? result.data : result.data?.orders;
      if (!Array.isArray(rows)) {
        throw new Error("Receiving-owner RPC returned an unexpected response shape. Receiving is unavailable.");
      }
      receivingOrders = rows.map(row => ({...row, _receiving_owner_rpc:true}));
    }

    const merged = new Map();
    (data || []).forEach(row => merged.set(row.id, row));
    receivingOrders.forEach(row => merged.set(row.id, {...merged.get(row.id), ...row}));
    return [...merged.values()].sort((a,b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
  }

  async function fetchOrderEvents(client, rows) {
    const ids = [...new Set(rows.map(row => row.id).filter(Boolean))];
    if (!ids.length) return [];
    const {data,error} = await client.from("purchase_order_events")
      .select("id,po_id,event_type,actor_id,created_at")
      .in("po_id", ids)
      .order("created_at", {ascending:true})
      .order("id", {ascending:true})
      .limit(1500);
    if (error) throw new Error("Procurement event ledger: " + error.message);
    return data || [];
  }

  async function fetchReceipts(client) {
    const {data,error} = await client.rpc("list_procurement_receipts", {p_po_id:null});
    if (error) throw new Error("Receipt ledger: " + error.message);
    const rows = Array.isArray(data) ? data : data?.receipts;
    if (!Array.isArray(rows)) throw new Error("Receipt ledger returned an unexpected response shape. Receipt controls are unavailable.");
    return rows;
  }

  function receiptCard(receipt) {
    const lines = Array.isArray(receipt.items) ? receipt.items : [];
    const accepted = lines.reduce((n,x)=>n+Number(x.units_received||0),0);
    const rejected = lines.reduce((n,x)=>n+Number(x.units_rejected||0),0);
    const reversals = Array.isArray(receipt.reversals) ? receipt.reversals : [];
    const canReverse = String(receipt.status||"").toUpperCase()==="POSTED" && receipt.receiving_owner_id===uid();
    return `<article class="gbx-proc-receipt-record">
      <div class="gbx-proc-receipt-record-head"><div><span class="gbx-proc-index">${esc(receipt.receipt_reference||shortId(receipt.id))}</span><h3>${esc(receipt.po_reference||"Purchase order")}</h3><small>${date(receipt.received_at)} · Receiver ${shortId(receipt.receiving_owner_id)}</small></div>${badge(receipt.status)}</div>
      <div class="gbx-proc-receipt-totals"><span><b>${accepted.toLocaleString("en-NG")}</b><small>ACCEPTED UNITS</small></span><span><b>${rejected.toLocaleString("en-NG")}</b><small>REJECTED UNITS</small></span><span><b>${lines.length}</b><small>RECEIPT LINES</small></span></div>
      <div class="gbx-proc-receipt-items">${lines.map(x=>`<div><span>${esc(x.product_name||"Product")} · ${esc(x.packaging_label||"Pack")}</span><b>+${Number(x.units_received||0).toLocaleString("en-NG")} / −${Number(x.units_rejected||0).toLocaleString("en-NG")}</b></div>`).join("")}</div>
      ${reversals.length ? `<div class="gbx-proc-reversal-note">Reversal ledger: ${reversals.length} movement reversal record(s) · ${date(reversals[0].reversed_at)}</div>` : ""}
      ${canReverse ? `<button class="gbx-proc-action secondary" data-proc-action onclick="window.gbxProcurementReverse('${esc(receipt.id)}')">Reverse this receipt ↗</button>` : ""}
    </article>`;
  }

  async function fetchPoolProducts(client, rows) {
    const ids = [...new Set(rows.map(r => r.product_id).filter(Boolean))];
    if (!ids.length) return {map:{},error:null};
    const {data,error} = await client.from("products").select("id,name,brand,base_units_per_carton").in("id",ids);
    if (error) return {map:{},error:error.message};
    return {map:Object.fromEntries((data || []).map(p => [p.id,p])),error:null};
  }

  async function fetchRetailers(client) {
    // Use retailer IDs already represented by actual shelf inventory; no synthetic directory.
    const {data,error} = await client.from("retailer_inventory").select("retailer_id").eq("is_active",true).limit(500);
    if (error) throw new Error("Retailer directory: " + error.message);
    return [...new Set((data || []).map(r => r.retailer_id).filter(Boolean))];
  }

  async function fetchProfiles(client, ids) {
    if (!ids.length) return {map:{},error:null};
    // Only fields used for identifying an eligible receiving account.
    const {data,error} = await client.from("profiles").select("id,business_name,full_name,role").in("id",ids);
    if (error) return {map:{},error:error.message};
    return {map:Object.fromEntries((data || []).map(p => [p.id,p])),error:null};
  }

  function poolCard(pool, product, profiles, directoryReady) {
    const p = product || {};
    const receiver = profiles[pool.receiving_owner_id];
    const isPrincipal = pool.principal_id === uid();
    const isDistributor = pool.distributor_id === uid();
    const isReceiver = pool.receiving_owner_id === uid();
    const eligible = String(pool.status || "").toUpperCase() === "QUALIFIED";
    const receiverLabel = receiver ? (receiver.business_name || receiver.full_name || shortId(receiver.id)) : (pool.receiving_owner_id ? shortId(pool.receiving_owner_id) : "Not designated");
    const progress = Number(pool.target_qty) > 0 ? Math.min(100, Math.max(0, Number(pool.current_qty || 0) / Number(pool.target_qty) * 100)) : 0;
    let action = "";
    if (isPrincipal && eligible) {
      action = directoryReady
        ? `<div class="gbx-proc-designate"><label for="proc-owner-${esc(pool.id)}">Receiving retailer</label><div class="gbx-proc-inline"><select id="proc-owner-${esc(pool.id)}"><option value="">Choose retailer account</option></select><button data-proc-action onclick="window.gbxProcurementDesignate('${esc(pool.id)}')">Assign</button></div></div>`
        : `<div class="gbx-proc-note">Receiving-account directory could not be verified. Assignment is unavailable until the directory read succeeds.</div>`;
      if (pool.receiving_owner_id && !pool.receiving_owner_accepted_at) action += `<button class="gbx-proc-action secondary" disabled>Awaiting retailer acceptance</button>`;
      if (pool.receiving_owner_accepted_at) action += `<button class="gbx-proc-action" data-proc-action onclick="window.gbxProcurementExecute('${esc(pool.id)}')">Execute procurement ↗</button>`;
    } else if (isReceiver && !pool.receiving_owner_accepted_at && eligible) {
      action = `<button class="gbx-proc-action" data-proc-action onclick="window.gbxProcurementAccept('${esc(pool.id)}')">Accept receiving responsibility ↗</button>`;
    } else if (isDistributor) {
      action = `<div class="gbx-proc-note">Distributor visibility · execution remains with the purchasing principal.</div>`;
    }
    return `<article class="gbx-proc-pool">
      <div class="gbx-proc-pool-top"><span class="gbx-proc-index">POOL / ${shortId(pool.id)}</span>${badge(pool.status)}</div>
      <h3>${esc(p.name || "Product details unavailable")}</h3><div class="gbx-proc-product-meta">${esc(p.brand || (p.name ? "GoodsbarnX demand pool" : "Product lookup could not be verified"))} · ${esc(pool.location || "Location not specified")}</div>
      <div class="gbx-proc-pool-stats"><div><small>DEMAND CAPTURED</small><b>${Number(pool.current_qty || 0).toLocaleString("en-NG")}</b></div><div><small>TARGET</small><b>${Number(pool.target_qty || 0).toLocaleString("en-NG")}</b></div><div><small>UNIT PRICE</small><b>${money(pool.unit_price)}</b></div></div>
      <div class="gbx-proc-progress"><span style="width:${progress.toFixed(1)}%"></span></div>
      <div class="gbx-proc-owner"><span>RECEIVING OWNER</span><b>${esc(receiverLabel)}</b><small>${pool.receiving_owner_accepted_at ? "Responsibility accepted" : pool.receiving_owner_id ? "Acceptance pending" : "Destination not yet assigned"}</small></div>
      ${action}
    </article>`;
  }

  function eventLabel(type) {
    const known = {
      "po.created": "Purchase order issued",
      "po.partially_received": "Partial receipt posted",
      "po.received": "Purchase order fully accounted",
      "po.receipt_reversed": "Receipt reversal recorded"
    };
    return known[String(type || "").toLowerCase()] || "Procurement event";
  }

  function eventTrace(order) {
    if (!orderEventsReady) {
      return `<div class="gbx-proc-event-unavailable">EVENT TRACE UNAVAILABLE · ${esc(orderEventsError || "The event ledger could not be read.")}</div>`;
    }
    const rows = orderEvents.filter(e => e.po_id === order.id);
    if (!rows.length) return `<div class="gbx-proc-event-empty">No event rows were returned for this purchase order. This is not evidence that no activity occurred.</div>`;
    return `<ol class="gbx-proc-event-list">${rows.map((e,index) => {
      const actor = eventActors[e.actor_id];
      const actorName = actor ? (actor.business_name || actor.full_name || shortId(actor.id)) : (e.actor_id ? `Account ${shortId(e.actor_id)}` : "System / unassigned actor");
      const rawType = String(e.event_type || "unknown event");
      return `<li class="gbx-proc-event-row">
        <span class="gbx-proc-event-node" aria-hidden="true"></span>
        <div class="gbx-proc-event-content">
          <div class="gbx-proc-event-top"><b>${esc(eventLabel(rawType))}</b><time>${esc(new Date(e.created_at).toLocaleString("en-NG",{day:"2-digit",month:"short",year:"numeric",hour:"2-digit",minute:"2-digit"}))}</time></div>
          <div class="gbx-proc-event-meta"><code>${esc(rawType)}</code><span>ACTOR · ${esc(actorName)}</span><span>SEQ ${String(index+1).padStart(2,"0")}</span></div>
        </div>
      </li>`;
    }).join("")}</ol>`;
  }

  function orderCard(order) {
    const mineAsReceiver = order.receiving_owner_id === uid();
    const canReceive = mineAsReceiver && ["CONFIRMED","PARTIALLY_RECEIVED"].includes(String(order.status || "").toUpperCase());
    const eventCount = orderEventsReady ? orderEvents.filter(e=>e.po_id===order.id).length : null;
    return `<article class="gbx-proc-order gbx-proc-order-v14">
      <div class="gbx-proc-order-core">
        <div class="gbx-proc-order-main"><span class="gbx-proc-index">${esc(order.po_reference || "PURCHASE ORDER")} / ${shortId(order.id)}</span><h3>${esc(order.po_reference || "Purchase order")}</h3><small>Created ${date(order.created_at)} · Destination ${shortId(order.receiving_owner_id)}</small></div>
        <div class="gbx-proc-order-side">${badge(order.status)}<strong>${money(order.total_amount)}</strong>${canReceive ? `<button class="gbx-proc-action" data-proc-action onclick="window.gbxProcurementOpenReceipt('${esc(order.id)}')">Open receiving desk ↗</button>` : ""}</div>
      </div>
      ${mineAsReceiver && order._receiving_owner_rpc && order.principal_id !== uid() && order.distributor_id !== uid()
        ? `<div class="gbx-proc-event-unavailable">EVENT TRACE · Not exposed to receiving-owner accounts. PO and line-item visibility is verified through the receiving-owner RPC.</div>`
        : `<details class="gbx-proc-event-drawer"><summary><span>PROCUREMENT EVENT TRACE</span><b>${eventCount === null ? "READ PENDING" : `${eventCount} RECORDED`}</b><i>＋</i></summary>${eventTrace(order)}</details>`}
    </article>`;
  }

  async function refresh(options = {}) {
    ensureScreen();
    const client = db();
    if (!client || !uid()) {
      $("proc-pools").innerHTML = `<div class="gbx-proc-empty">Sign in to view procurement records.</div>`;
      return false;
    }
    clearNotify();
    $("proc-pools").innerHTML = `<div class="gbx-proc-loading">Synchronising demand pools…</div>`;
    $("proc-orders").innerHTML = `<div class="gbx-proc-loading">Reading purchase-order ledger…</div>`;
    try {
      const [poolRows, orderRows, receiptResult] = await Promise.all([
        fetchPools(client), fetchOrders(client),
        fetchReceipts(client).then(rows=>({rows,error:null})).catch(error=>({rows:[],error:error.message}))
      ]);
      const eventResult = await fetchOrderEvents(client, orderRows)
        .then(rows=>({rows,error:null}))
        .catch(error=>({rows:[],error:error.message}));
      pools = poolRows;
      orders = orderRows;
      receipts = receiptResult.rows;
      receiptLedgerReady = !receiptResult.error;
      orderEvents = eventResult.rows;
      orderEventsReady = !eventResult.error;
      orderEventsError = eventResult.error || "";
      const [productResult, retailerResult] = await Promise.all([
        fetchPoolProducts(client, pools),
        fetchRetailers(client).then(ids=>({ids,error:null})).catch(error=>({ids:[],error:error.message}))
      ]);
      const retailerIds = retailerResult.ids;
      const profileIds = [...new Set([...retailerIds, ...pools.map(p=>p.receiving_owner_id), ...orders.map(o=>o.receiving_owner_id)].filter(Boolean))];
      const profileResult = await fetchProfiles(client, profileIds);
      const profiles = profileResult.map;
      const actorIds = [...new Set(orderEvents.map(e=>e.actor_id).filter(Boolean))];
      const actorProfileResult = await fetchProfiles(client, actorIds);
      eventActors = actorProfileResult.error ? {} : actorProfileResult.map;
      const eligibleRetailerIds = retailerIds.filter(id => profiles[id] && String(profiles[id].role || "").toLowerCase() === "retailer");
      const visiblePools = pools.filter(p => p.principal_id === uid() || p.distributor_id === uid() || p.receiving_owner_id === uid());
      const visibleOrders = orders.filter(o => o.principal_id === uid() || o.distributor_id === uid() || o.receiving_owner_id === uid());
      const directoryReady = !retailerResult.error && !profileResult.error && eligibleRetailerIds.length > 0;
      $("proc-pools").innerHTML = visiblePools.length ? visiblePools.map(p=>poolCard(p,productResult.map[p.product_id],profiles,directoryReady)).join("") : `<div class="gbx-proc-empty">No demand pools are visible to this account yet. Pools appear here when your account is a purchasing principal, distributor, or designated receiving owner.</div>`;
      $("proc-orders").innerHTML = visibleOrders.length ? visibleOrders.map(orderCard).join("") : `<div class="gbx-proc-empty">No participant purchase orders found.</div>`;
      $("proc-receipts").innerHTML = receiptResult.error
        ? `<div class="gbx-proc-empty error">Receipt ledger unavailable: ${esc(receiptResult.error)}. Receipt history and reversal controls are disabled until the server read succeeds.</div>`
        : (receipts.length ? receipts.map(receiptCard).join("") : `<div class="gbx-proc-empty">No procurement receipts are visible to this account.</div>`);
      $("proc-metrics").innerHTML = `
        <div class="gbx-proc-metric"><span>DEMAND POOLS</span><strong>${visiblePools.length}</strong><small>Participant-visible records</small></div>
        <div class="gbx-proc-metric"><span>PURCHASE ORDERS</span><strong>${visibleOrders.length}</strong><small>Participant-visible records</small></div>
        <div class="gbx-proc-metric"><span>RECEIVING QUEUE</span><strong>${visibleOrders.filter(o=>o.receiving_owner_id===uid() && ["CONFIRMED","PARTIALLY_RECEIVED"].includes(String(o.status||"").toUpperCase())).length}</strong><small>Assigned to this account</small></div>`;
      // Only accounts backed by actual active retailer inventory and a readable retailer profile are selectable.
      document.querySelectorAll(".gbx-proc-designate select").forEach(sel => {
        const selectedPool = pools.find(p => p.id === sel.id.replace("proc-owner-",""));
        eligibleRetailerIds.forEach(id => {
          const profile = profiles[id];
          const opt = document.createElement("option");
          opt.value = id;
          opt.textContent = `${profile.business_name || profile.full_name || "Retailer"} · ${shortId(id)}`;
          if (selectedPool?.receiving_owner_id === id) opt.selected = true;
          sel.appendChild(opt);
        });
      });
      $("proc-last-refresh").textContent = "Updated " + new Date().toLocaleTimeString("en-NG",{hour:"2-digit",minute:"2-digit"});
      window.__gbxProcurement = {pools,orders,receipts,orderEvents,orderEventsReady};
      const limitations = [];
      if (retailerResult.error) limitations.push("Retailer directory unavailable: " + retailerResult.error + ". Receiving-owner assignment is disabled until this read succeeds.");
      if (profileResult.error) limitations.push("Account names/roles could not be verified: " + profileResult.error + ". No receiving account can be selected.");
      if (!retailerResult.error && !profileResult.error && eligibleRetailerIds.length === 0) limitations.push("No active retailer inventory account with a readable retailer profile is available to designate. Assignment remains unavailable; no synthetic recipient is offered.");
      if (productResult.error) limitations.push("Product names could not be loaded: " + productResult.error + ". Pool identity is incomplete.");
      if (receiptResult.error) limitations.push("Receipt history is unavailable: " + receiptResult.error + ". Reversal controls remain disabled.");
      if (eventResult.error) limitations.push("Procurement event trace is unavailable: " + eventResult.error + ". PO operational history is not being inferred.");
      if (actorProfileResult.error) limitations.push("Event actor names are unavailable; the trace displays account identifiers instead.");
      if (limitations.length) notify(limitations.join(" "), "error");
      if (reconciliationRequired) {
        reconciliationRequired = false;
        document.querySelectorAll("[data-proc-action]").forEach(b => { b.disabled = false; });
      }
      return true;
    } catch (error) {
      $("proc-pools").innerHTML = `<div class="gbx-proc-empty error">${esc(error.message)}</div>`;
      $("proc-orders").innerHTML = `<div class="gbx-proc-empty">Purchase-order data could not be loaded.</div>`;
      notify(error.message, "error");
      if (options.strict) throw error;
      return false;
    }
  }

  function assertRpcPayload(data, operation) {
    if (data == null) throw new Error(operation + " returned no confirmation payload. No success state will be displayed.");
    if (typeof data === "object" && !Array.isArray(data)) {
      if (data.success === false || data.ok === false || data.error) {
        throw new Error(data.message || data.error || (operation + " was rejected by the server."));
      }
      const status = String(data.status || data.result || "").toLowerCase();
      if (["error","failed","failure","rejected","denied"].includes(status)) {
        throw new Error(data.message || operation + " was rejected by the server (" + status + ").");
      }
    }
    return data;
  }

  async function rpc(name, args, successMessage, verify) {
    if (busy) return null;
    const client = db();
    if (!client) { notify("Database connection is unavailable.", "error"); return null; }
    setBusy(true);
    clearNotify();
    let mutationAccepted = false;
    try {
      const {data,error} = await client.rpc(name,args);
      if (error) throw error;
      assertRpcPayload(data, name);
      mutationAccepted = true; // Supabase returned a non-error response; do not invite a blind retry if later reads fail.
      await refresh({strict:true});
      if (typeof verify === "function") await verify(data);
      notify(successMessage || "Operation completed and its resulting state was re-read.", "success");
      return {data,mutationAccepted:true,verified:true};
    } catch (error) {
      if (mutationAccepted) {
        reconciliationRequired = true;
        notify((successMessage || name) + " was accepted by the server, but independent verification failed: " + (error.message || "unknown read/verification error") + ". Mutating controls are locked. Use Refresh to re-read the records before continuing.", "error");
        return {data:null,mutationAccepted:true,verified:false,error};
      }
      notify(error.message || "The operation was rejected by the server.", "error");
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function designate(poolId) {
    const owner = $("proc-owner-" + poolId)?.value;
    if (!owner) return notify("Choose a retailer account before assigning the receiving owner.", "error");
    return rpc("dm_designate_receiving_owner",{p_pool_id:poolId,p_receiving_owner_id:owner},"Receiving owner designation verified.",async()=>{
      const row = pools.find(p=>p.id===poolId);
      if (!row || row.receiving_owner_id !== owner) throw new Error("The refreshed demand pool does not show the selected receiving owner.");
    });
  }

  async function accept(poolId) {
    return rpc("dm_accept_receiving_owner",{p_pool_id:poolId},"Receiving responsibility verified.",async()=>{
      const row = pools.find(p=>p.id===poolId);
      if (!row || row.receiving_owner_id !== uid() || !row.receiving_owner_accepted_at) throw new Error("The refreshed pool does not show acceptance by this retailer.");
    });
  }

  async function execute(poolId) {
    const pool = pools.find(p=>p.id===poolId);
    if (!pool || !pool.receiving_owner_accepted_at) return notify("Procurement cannot execute until the designated retailer has accepted responsibility.", "error");
    if (!confirm("Execute procurement for this qualified demand pool? Distributor stock will be decremented and a purchase order will be created.")) return;
    const result = await rpc("dm_execute_procurement",{p_pool_id:poolId},"Procurement execution verified: the pool is procured and its purchase order is visible.",async(data)=>{
      const updatedPool = pools.find(p=>p.id===poolId);
      const createdOrder = orders.find(o=>o.pool_id===poolId);
      if (!updatedPool || String(updatedPool.status||"").toUpperCase() !== "PROCURED") throw new Error("The refreshed demand pool is not marked PROCURED.");
      if (!createdOrder) throw new Error("No resulting purchase order is visible for this demand pool.");
      const returnedId = data?.po_id || data?.purchase_order_id || data?.purchase_order?.id;
      if (returnedId && createdOrder.id !== returnedId) throw new Error("The visible purchase order does not match the order returned by the execution RPC.");
    });
    if (result?.mutationAccepted && !result.verified) notify("Execution was accepted, but the resulting pool/order could not be verified. Do not execute again until reconciled.","error");
  }

  async function openReceipt(orderId) {
    const client = db();
    const order = orders.find(o=>o.id===orderId);
    if (!order || order.receiving_owner_id !== uid()) return notify("This purchase order is not assigned to your account.", "error");
    if (!receiptLedgerReady) return notify("The receipt ledger is unavailable. Remaining quantities cannot be reconciled safely, so receiving is blocked until Refresh succeeds.", "error");
    activeOrder = order;
    const host = $("proc-receiving");
    host.innerHTML = `<div class="gbx-proc-loading">Loading original purchase-order lines and posted receipt history…</div>`;
    let data;
    if (order._receiving_owner_rpc) {
      // The RPC returns the assigned PO and its lines in one authorized read.
      data = Array.isArray(order.items) ? order.items : null;
      if (!data) {
        host.innerHTML = `<div class="gbx-proc-empty error">The receiving-owner RPC did not return line items. Receipt posting is unavailable.</div>`;
        return;
      }
    } else {
      const result = await client.from("purchase_order_items")
        .select("id,po_id,product_id,product_name,packaging_label,cartons_ordered,units_per_carton,total_units,price_per_carton,line_total")
        .eq("po_id",orderId).order("product_name",{ascending:true});
      if (result.error) {
        host.innerHTML = `<div class="gbx-proc-empty error">${esc(result.error.message)}</div>`;
        return;
      }
      data = result.data || [];
    }
    if (!data.length) {
      host.innerHTML = `<div class="gbx-proc-empty error">This purchase order has no readable line items. Receipt posting is unavailable.</div>`;
      return;
    }
    activeOrderLines = data;
    const postedByItem = {};
    receipts.filter(r => r.po_id === orderId && String(r.status || "").toUpperCase() === "POSTED")
      .forEach(r => (Array.isArray(r.items) ? r.items : []).forEach(item => {
        const key = item.po_item_id;
        if (!key) return;
        const slot = postedByItem[key] || (postedByItem[key] = {accepted:0,rejected:0});
        slot.accepted += Number(item.units_received || 0);
        slot.rejected += Number(item.units_rejected || 0);
      }));
    const lineStates = data.map(line => {
      const posted = postedByItem[line.id] || {accepted:0,rejected:0};
      const ordered = Number(line.total_units || 0);
      return {...line, postedAccepted:posted.accepted, postedRejected:posted.rejected,
        outstanding:Math.max(0, ordered - posted.accepted - posted.rejected)};
    });
    activeOrderLines = lineStates;
    const hasOutstanding = lineStates.some(line => line.outstanding > 0);
    host.innerHTML = `<div class="gbx-proc-receipt-head"><div><span class="gbx-proc-index">INBOUND / ${esc(order.po_reference || shortId(order.id))}</span><h3>Receipt inspection</h3><p>Only outstanding units can be recorded. Accepted units enter retailer inventory; rejected units are recorded but not credited.</p></div>${badge(order.status)}</div>
      <form id="proc-receipt-form" onsubmit="return window.gbxProcurementPostReceipt(event)">
        <div class="gbx-proc-line-head"><span>PRODUCT / ORDERED</span><span>CARTONS</span><span>ACCEPTED</span><span>REJECTED</span></div>
        ${lineStates.map((line,i)=>`<div class="gbx-proc-receipt-line ${line.outstanding===0?'is-complete':''}" data-po-item="${esc(line.id)}" data-outstanding="${line.outstanding}">
          <div class="gbx-proc-line-product"><b>${esc(line.product_name || "Product")}</b><small>${esc(line.packaging_label || "Pack")} · ${Number(line.cartons_ordered||0)} cartons ordered · ${Number(line.total_units||0).toLocaleString("en-NG")} units ordered</small><small class="gbx-proc-line-balance">Accepted ${line.postedAccepted.toLocaleString("en-NG")} · Rejected ${line.postedRejected.toLocaleString("en-NG")} · <strong>${line.outstanding.toLocaleString("en-NG")} remaining</strong></small></div>
          <label><span>Cartons received</span><input type="number" min="0" step="1" inputmode="numeric" value="0" name="cartons-${i}" ${line.outstanding===0?'disabled':''} required></label>
          <label><span>Accepted units</span><input type="number" min="0" max="${line.outstanding}" step="1" inputmode="numeric" value="0" name="accepted-${i}" ${line.outstanding===0?'disabled':''} required></label>
          <label><span>Rejected units</span><input type="number" min="0" max="${line.outstanding}" step="1" inputmode="numeric" value="0" name="rejected-${i}" ${line.outstanding===0?'disabled':''} required></label>
        </div>`).join("")}
        <div class="gbx-proc-receipt-note">Remaining quantities are calculated from the original PO less all POSTED accepted and rejected receipt lines. REVERSED receipts do not consume the balance. The server remains authoritative and revalidates every quantity. This form does not edit shelf stock directly.</div>
        ${hasOutstanding ? `<button class="gbx-proc-action wide" type="submit" data-proc-action>Post verified receipt ↗</button>` : `<div class="gbx-proc-confirm"><span>✓</span><div><b>All PO units accounted for</b><p>No outstanding units remain on this purchase order.</p></div></div>`}
      </form>`;
  }

  async function postReceipt(event) {
    event.preventDefault();
    if (!activeOrder || activeOrder.receiving_owner_id !== uid()) return notify("Receiving authority could not be verified.", "error");
    if (!receiptLedgerReady) return notify("Receipt ledger verification is unavailable. No receipt was submitted.", "error");

    const form = event.currentTarget;
    const lines = [...form.querySelectorAll("[data-po-item]")];
    const items = [];

    for (const [i,row] of lines.entries()) {
      const accepted = Number(form.elements["accepted-"+i].value);
      const rejected = Number(form.elements["rejected-"+i].value);
      const cartons = Number(form.elements["cartons-"+i].value);
      if (![accepted,rejected,cartons].every(Number.isSafeInteger) || accepted < 0 || rejected < 0 || cartons < 0) {
        return notify("Receipt quantities must be whole, non-negative integers.", "error");
      }
      const outstanding = Number(row.dataset.outstanding);
      if (!Number.isSafeInteger(outstanding) || accepted + rejected > outstanding) {
        return notify("Accepted plus rejected units exceed the reconciled outstanding quantity for " + (activeOrderLines.find(x=>x.id===row.dataset.poItem)?.product_name || "this PO line") + ". Refresh the PO ledger before retrying.", "error");
      }
      if (accepted + rejected > 0) {
        const original = activeOrderLines.find(x=>x.id===row.dataset.poItem);
        if (!original) return notify("A receipt line no longer matches the loaded purchase order. Reload the order before posting.", "error");
        items.push({po_item_id:row.dataset.poItem,cartons_received:cartons,units_received:accepted,units_rejected:rejected});
      }
    }
    if (!items.length) return notify("Enter at least one accepted or rejected quantity.", "error");

    const submittedOrderId = activeOrder.id;
    let requestKey;
    try {
      requestKey = getOrCreateReceiptRequestKey(submittedOrderId, items);
    } catch (error) {
      return notify(error.message || "Receipt request identity could not be established.", "error");
    }

    const result = await rpc("record_procurement_receipt",{
      p_po_id:submittedOrderId,
      p_items:items,
      p_request_key:requestKey
    },"Receipt posted and independently verified against the receipt ledger.",async(data)=>{
      if (!data || !data.receipt_id || !data.request_key || String(data.request_key).toLowerCase() !== requestKey.toLowerCase()) {
        throw new Error("The receipt RPC response does not identify the persisted request and receipt.");
      }
      if (data.po_id && data.po_id !== submittedOrderId) {
        throw new Error("The receipt RPC response references a different purchase order.");
      }
      const persisted = receipts.find(r=>r.id===data.receipt_id);
      if (!persisted || persisted.po_id !== submittedOrderId || String(persisted.status||"").toUpperCase() !== "POSTED") {
        throw new Error("The refreshed receipt ledger does not contain this request as a POSTED receipt.");
      }
      const actual = Array.isArray(persisted.items) ? persisted.items : [];
      const expected = [...items].sort((a,b)=>String(a.po_item_id).localeCompare(String(b.po_item_id)));
      const observed = [...actual].sort((a,b)=>String(a.po_item_id).localeCompare(String(b.po_item_id)));
      if (observed.length !== expected.length) throw new Error("Persisted receipt line count does not match the submitted request.");
      for (let i=0;i<expected.length;i++) {
        const a=expected[i], b=observed[i];
        if (String(a.po_item_id).toLowerCase() !== String(b.po_item_id).toLowerCase() ||
            Number(a.cartons_received) !== Number(b.cartons_received) ||
            Number(a.units_received) !== Number(b.units_received) ||
            Number(a.units_rejected) !== Number(b.units_rejected)) {
          throw new Error("Persisted receipt line quantities do not match the submitted request.");
        }
      }
      if (data.total_accepted != null && Number(data.total_accepted) !== items.reduce((n,x)=>n+Number(x.units_received),0)) {
        throw new Error("RPC accepted-unit total does not match the submitted receipt.");
      }
      if (data.total_rejected != null && Number(data.total_rejected) !== items.reduce((n,x)=>n+Number(x.units_rejected),0)) {
        throw new Error("RPC rejected-unit total does not match the submitted receipt.");
      }
      if (data.inventory_credited != null && Number(data.inventory_credited) !== items.reduce((n,x)=>n+Number(x.units_received),0)) {
        throw new Error("RPC inventory-credit total does not match accepted receipt units.");
      }
      const visibleOrder = orders.find(o=>o.id===submittedOrderId);
      if (visibleOrder && !["PARTIALLY_RECEIVED","RECEIVED"].includes(String(visibleOrder.status||"").toUpperCase())) {
        throw new Error("The refreshed purchase order does not show PARTIALLY_RECEIVED or RECEIVED.");
      }
      // Clear only after the exact receipt and line-level quantities are verified.
      clearVerifiedReceiptRequest(submittedOrderId, items, requestKey);
    });

    if (result?.mutationAccepted) {
      activeOrder = null;
      activeOrderLines = [];
      $("proc-receiving").innerHTML = result.verified
        ? `<div class="gbx-proc-confirm"><span>✓</span><div><b>Receipt independently verified</b><p>The server receipt identity, POSTED receipt record and every submitted line quantity match. Accepted units were credited by the server; rejected units were not credited.</p></div></div>`
        : `<div class="gbx-proc-confirm is-warning"><span>!</span><div><b>Receipt accepted · verification incomplete</b><p>The server returned without an RPC error, but the resulting receipt could not be independently verified. The original request identity remains stored. Do not change quantities or create a new request until reconciliation is complete.</p></div></div>`;
    }
  }

  async function reverseReceipt(receiptId) {
    const receipt = receipts.find(r=>r.id===receiptId);
    if (!receipt || receipt.receiving_owner_id !== uid() || String(receipt.status||"").toUpperCase() !== "POSTED") {
      return notify("Only the designated receiving owner can reverse a currently POSTED receipt.","error");
    }
    const lines = Array.isArray(receipt.items) ? receipt.items : [];
    const acceptedByProduct = {};
    lines.forEach(line=>{
      const n = Number(line.units_received||0);
      if (n > 0) acceptedByProduct[line.product_id] = (acceptedByProduct[line.product_id]||0)+n;
    });
    if (!confirm("Reverse receipt " + (receipt.receipt_reference||shortId(receipt.id)) + "? The server will debit the accepted quantities, write immutable reversal evidence and recalculate the purchase-order status. The reversal will be rejected if available stock is insufficient.")) return;
    return rpc("reverse_procurement_receipt",{p_receipt_id:receiptId},"Receipt reversal verified against the immutable reversal ledger and refreshed purchase-order state.",async()=>{
      const refreshed = receipts.find(r=>r.id===receiptId);
      if (!refreshed || String(refreshed.status||"").toUpperCase() !== "REVERSED") throw new Error("The receipt ledger does not show this receipt as REVERSED.");
      const reversalRows = Array.isArray(refreshed.reversals) ? refreshed.reversals : [];
      const reversedByProduct = {};
      reversalRows.forEach(row=>{
        if (row.product_id) reversedByProduct[row.product_id] = (reversedByProduct[row.product_id]||0)+Number(row.quantity_reversed||0);
      });
      const mismatch = Object.keys(acceptedByProduct).filter(id=>reversedByProduct[id] !== acceptedByProduct[id]);
      if (mismatch.length) throw new Error("Immutable reversal ledger does not match the accepted receipt quantities: " + mismatch.map(id=>shortId(id)+" expected "+acceptedByProduct[id]+", recorded "+(reversedByProduct[id]||0)).join("; "));
      if (refreshed.po_status) {
        const refreshedOrder = orders.find(o=>o.id===refreshed.po_id);
        if (!refreshedOrder || String(refreshedOrder.status||"").toUpperCase() !== String(refreshed.po_status).toUpperCase()) {
          throw new Error("The refreshed PO status does not match the receipt ledger's purchase-order status.");
        }
      }
    });
  }

  window.gbxOpenProcurement = openScreen;
  window.gbxProcurementRefresh = refresh;
  window.gbxProcurementDesignate = designate;
  window.gbxProcurementAccept = accept;
  window.gbxProcurementExecute = execute;
  window.gbxProcurementOpenReceipt = openReceipt;
  window.gbxProcurementPostReceipt = postReceipt;
  window.gbxProcurementReverse = reverseReceipt;

  function boot() {
    ensureScreen();
    addEntryPoints();
    window.addEventListener("load", addEntryPoints);
    document.addEventListener("click", (e) => {
      if (e.target.closest("#nav-retail") || e.target.closest("#proc-entry-retail") || e.target.closest("#proc-entry-market")) {
        setTimeout(addEntryPoints, 80);
      }
    });
  }
  boot();
})();
