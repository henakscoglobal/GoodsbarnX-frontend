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

  let pools = [];
  let orders = [];
  let activeOrder = null;
  let busy = false;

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
      b.disabled = value;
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
          <div class="gbx-proc-overline"><span class="gbx-proc-pulse"></span> GOODS BARNX / OPERATIONS</div>
          <div class="gbx-proc-hero-row">
            <div><h1>Procurement<br><em>Control Room.</em></h1>
              <p>From collective demand to accountable receipt. Every movement is tied to a purchasing principal and a receiving owner.</p></div>
            <div class="gbx-proc-hero-mark" aria-hidden="true">P<span>↗</span></div>
          </div>
          <div class="gbx-proc-hero-foot"><span>LIVE OPERATIONAL RECORDS</span><span id="proc-last-refresh">Awaiting first read</span></div>
        </header>
        <div id="proc-feedback" class="gbx-proc-feedback" hidden></div>
        <div class="gbx-proc-metrics" id="proc-metrics">
          <div class="gbx-proc-metric"><span>DEMAND POOLS</span><strong>—</strong><small>Visible to this account</small></div>
          <div class="gbx-proc-metric"><span>PURCHASE ORDERS</span><strong>—</strong><small>Participant records</small></div>
          <div class="gbx-proc-metric"><span>RECEIVING QUEUE</span><strong>—</strong><small>Assigned to this retailer</small></div>
        </div>
        <section class="gbx-proc-section">
          <div class="gbx-proc-section-head"><div><span class="gbx-proc-index">01 / DEMAND → PROCUREMENT</span><h2>Demand pools</h2><p>Designate the stock destination before execution.</p></div><button class="gbx-proc-refresh" data-proc-action onclick="window.gbxProcurementRefresh()">↻ Refresh</button></div>
          <div id="proc-pools" class="gbx-proc-pool-list"><div class="gbx-proc-loading">Reading eligible demand pools…</div></div>
        </section>
        <section class="gbx-proc-section">
          <div class="gbx-proc-section-head"><div><span class="gbx-proc-index">02 / PURCHASE ORDER LEDGER</span><h2>Orders in motion</h2><p>Issued orders, receiving responsibility and operational status.</p></div></div>
          <div id="proc-orders" class="gbx-proc-order-list"><div class="gbx-proc-loading">Reading purchase orders…</div></div>
        </section>
        <section class="gbx-proc-section gbx-proc-receiving">
          <div class="gbx-proc-section-head"><div><span class="gbx-proc-index">03 / INVENTORY INTAKE</span><h2>Receiving desk</h2><p>Record accepted and rejected quantities against the original PO.</p></div></div>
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
    return data || [];
  }

  async function fetchPoolProducts(client, rows) {
    const ids = [...new Set(rows.map(r => r.product_id).filter(Boolean))];
    if (!ids.length) return {};
    const {data,error} = await client.from("products").select("id,name,brand,base_units_per_carton").in("id",ids);
    if (error) return {};
    return Object.fromEntries((data || []).map(p => [p.id,p]));
  }

  async function fetchRetailers(client) {
    // Use retailer IDs already represented by actual shelf inventory; no synthetic directory.
    const {data,error} = await client.from("retailer_inventory").select("retailer_id").eq("is_active",true).limit(500);
    if (error) throw new Error("Retailer directory: " + error.message);
    return [...new Set((data || []).map(r => r.retailer_id).filter(Boolean))];
  }

  async function fetchProfiles(client, ids) {
    if (!ids.length) return {};
    // Only fields used for identifying an eligible receiving account.
    const {data,error} = await client.from("profiles").select("id,business_name,full_name,role").in("id",ids);
    if (error) return {};
    return Object.fromEntries((data || []).map(p => [p.id,p]));
  }

  function poolCard(pool, product, profiles) {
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
      action = `<div class="gbx-proc-designate"><label for="proc-owner-${esc(pool.id)}">Receiving retailer</label><div class="gbx-proc-inline"><select id="proc-owner-${esc(pool.id)}"><option value="">Choose retailer account</option></select><button data-proc-action onclick="window.gbxProcurementDesignate('${esc(pool.id)}')">Assign</button></div></div>`;
      if (pool.receiving_owner_id && !pool.receiving_owner_accepted_at) action += `<button class="gbx-proc-action secondary" disabled>Awaiting retailer acceptance</button>`;
      if (pool.receiving_owner_accepted_at) action += `<button class="gbx-proc-action" data-proc-action onclick="window.gbxProcurementExecute('${esc(pool.id)}')">Execute procurement ↗</button>`;
    } else if (isReceiver && !pool.receiving_owner_accepted_at && eligible) {
      action = `<button class="gbx-proc-action" data-proc-action onclick="window.gbxProcurementAccept('${esc(pool.id)}')">Accept receiving responsibility ↗</button>`;
    } else if (isDistributor) {
      action = `<div class="gbx-proc-note">Distributor visibility · execution remains with the purchasing principal.</div>`;
    }
    return `<article class="gbx-proc-pool">
      <div class="gbx-proc-pool-top"><span class="gbx-proc-index">POOL / ${shortId(pool.id)}</span>${badge(pool.status)}</div>
      <h3>${esc(p.name || "Product record")}</h3><div class="gbx-proc-product-meta">${esc(p.brand || "GoodsbarnX demand pool")} · ${esc(pool.location || "Location not specified")}</div>
      <div class="gbx-proc-pool-stats"><div><small>DEMAND CAPTURED</small><b>${Number(pool.current_qty || 0).toLocaleString("en-NG")}</b></div><div><small>TARGET</small><b>${Number(pool.target_qty || 0).toLocaleString("en-NG")}</b></div><div><small>UNIT PRICE</small><b>${money(pool.unit_price)}</b></div></div>
      <div class="gbx-proc-progress"><span style="width:${progress.toFixed(1)}%"></span></div>
      <div class="gbx-proc-owner"><span>RECEIVING OWNER</span><b>${esc(receiverLabel)}</b><small>${pool.receiving_owner_accepted_at ? "Responsibility accepted" : pool.receiving_owner_id ? "Acceptance pending" : "Destination not yet assigned"}</small></div>
      ${action}
    </article>`;
  }

  function orderCard(order) {
    const mineAsReceiver = order.receiving_owner_id === uid();
    const canReceive = mineAsReceiver && ["CONFIRMED","PARTIALLY_RECEIVED"].includes(String(order.status || "").toUpperCase());
    return `<article class="gbx-proc-order">
      <div class="gbx-proc-order-main"><span class="gbx-proc-index">${esc(order.po_reference || "PURCHASE ORDER")} / ${shortId(order.id)}</span><h3>${esc(order.po_reference || "Purchase order")}</h3><small>Created ${date(order.created_at)} · Destination ${shortId(order.receiving_owner_id)}</small></div>
      <div class="gbx-proc-order-side">${badge(order.status)}<strong>${money(order.total_amount)}</strong>${canReceive ? `<button class="gbx-proc-action" data-proc-action onclick="window.gbxProcurementOpenReceipt('${esc(order.id)}')">Open receiving desk ↗</button>` : ""}</div>
    </article>`;
  }

  async function refresh() {
    ensureScreen();
    const client = db();
    if (!client || !uid()) {
      $("proc-pools").innerHTML = `<div class="gbx-proc-empty">Sign in to view procurement records.</div>`;
      return;
    }
    clearNotify();
    $("proc-pools").innerHTML = `<div class="gbx-proc-loading">Synchronising demand pools…</div>`;
    $("proc-orders").innerHTML = `<div class="gbx-proc-loading">Reading purchase-order ledger…</div>`;
    try {
      const [poolRows, orderRows] = await Promise.all([fetchPools(client), fetchOrders(client)]);
      pools = poolRows;
      orders = orderRows;
      const productMap = await fetchPoolProducts(client, pools);
      const retailerIds = await fetchRetailers(client).catch(() => []);
      const profileIds = [...new Set([...retailerIds, ...pools.map(p=>p.receiving_owner_id), ...orders.map(o=>o.receiving_owner_id)].filter(Boolean))];
      const profiles = await fetchProfiles(client, profileIds);
      const poolIds = new Set(pools.map(p=>p.id));
      const visiblePools = pools.filter(p => p.principal_id === uid() || p.distributor_id === uid() || p.receiving_owner_id === uid());
      const visibleOrders = orders.filter(o => o.principal_id === uid() || o.distributor_id === uid() || o.receiving_owner_id === uid());
      $("proc-pools").innerHTML = visiblePools.length ? visiblePools.map(p=>poolCard(p,productMap[p.product_id],profiles)).join("") : `<div class="gbx-proc-empty">No demand pools are visible to this account yet. Pools appear here when your account is a purchasing principal, distributor, or designated receiving owner.</div>`;
      $("proc-orders").innerHTML = visibleOrders.length ? visibleOrders.map(orderCard).join("") : `<div class="gbx-proc-empty">No participant purchase orders found.</div>`;
      $("proc-metrics").innerHTML = `
        <div class="gbx-proc-metric"><span>DEMAND POOLS</span><strong>${visiblePools.length}</strong><small>Participant-visible records</small></div>
        <div class="gbx-proc-metric"><span>PURCHASE ORDERS</span><strong>${visibleOrders.length}</strong><small>Participant-visible records</small></div>
        <div class="gbx-proc-metric"><span>RECEIVING QUEUE</span><strong>${visibleOrders.filter(o=>o.receiving_owner_id===uid() && ["CONFIRMED","PARTIALLY_RECEIVED"].includes(String(o.status||"").toUpperCase())).length}</strong><small>Assigned to this account</small></div>`;
      // Populate only real retailer accounts returned from the inventory directory.
      document.querySelectorAll(".gbx-proc-designate select").forEach(sel => {
        const selectedPool = pools.find(p => p.id === sel.id.replace("proc-owner-",""));
        retailerIds.forEach(id => {
          const profile = profiles[id];
          if (!profile || String(profile.role || "").toLowerCase() !== "retailer") return;
          const opt = document.createElement("option");
          opt.value = id;
          opt.textContent = `${profile.business_name || profile.full_name || "Retailer"} · ${shortId(id)}`;
          if (selectedPool?.receiving_owner_id === id) opt.selected = true;
          sel.appendChild(opt);
        });
      });
      $("proc-last-refresh").textContent = "Updated " + new Date().toLocaleTimeString("en-NG",{hour:"2-digit",minute:"2-digit"});
      window.__gbxProcurement = {pools,orders};
    } catch (error) {
      $("proc-pools").innerHTML = `<div class="gbx-proc-empty error">${esc(error.message)}</div>`;
      $("proc-orders").innerHTML = `<div class="gbx-proc-empty">Purchase-order data could not be loaded.</div>`;
      notify(error.message, "error");
    }
  }

  async function rpc(name, args, successMessage) {
    if (busy) return;
    const client = db();
    if (!client) return notify("Database connection is unavailable.", "error");
    setBusy(true);
    clearNotify();
    try {
      const {data,error} = await client.rpc(name,args);
      if (error) throw error;
      notify(successMessage || "Server confirmed the operation.", "success");
      await refresh();
      return data;
    } catch (error) {
      notify(error.message || "The operation was rejected by the server.", "error");
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function designate(poolId) {
    const owner = $("proc-owner-" + poolId)?.value;
    if (!owner) return notify("Choose a retailer account before assigning the receiving owner.", "error");
    return rpc("dm_designate_receiving_owner",{p_pool_id:poolId,p_receiving_owner_id:owner},"Receiving owner designation submitted and confirmed.");
  }

  async function accept(poolId) {
    return rpc("dm_accept_receiving_owner",{p_pool_id:poolId},"Receiving responsibility accepted.");
  }

  async function execute(poolId) {
    const pool = pools.find(p=>p.id===poolId);
    if (!pool || !pool.receiving_owner_accepted_at) return notify("Procurement cannot execute until the designated retailer has accepted responsibility.", "error");
    if (!confirm("Execute procurement for this qualified demand pool? Distributor stock will be decremented and a purchase order will be created.")) return;
    const result = await rpc("dm_execute_procurement",{p_pool_id:poolId},"Procurement executed. Purchase order created from the server response.");
    if (result) {
      const ref = result.po_reference || result.purchase_order?.po_reference || result.po_id || result.purchase_order_id;
      if (ref) notify("Procurement executed · " + String(ref), "success");
    }
  }

  async function openReceipt(orderId) {
    const client = db();
    const order = orders.find(o=>o.id===orderId);
    if (!order || order.receiving_owner_id !== uid()) return notify("This purchase order is not assigned to your account.", "error");
    activeOrder = order;
    const host = $("proc-receiving");
    host.innerHTML = `<div class="gbx-proc-loading">Loading original purchase-order lines…</div>`;
    const {data,error} = await client.from("purchase_order_items")
      .select("id,po_id,product_id,product_name,packaging_label,cartons_ordered,units_per_carton,total_units,price_per_carton,line_total")
      .eq("po_id",orderId).order("product_name",{ascending:true});
    if (error) {
      host.innerHTML = `<div class="gbx-proc-empty error">${esc(error.message)}</div>`;
      return;
    }
    if (!data?.length) {
      host.innerHTML = `<div class="gbx-proc-empty error">This purchase order has no readable line items. Receipt posting is unavailable.</div>`;
      return;
    }
    host.innerHTML = `<div class="gbx-proc-receipt-head"><div><span class="gbx-proc-index">INBOUND / ${esc(order.po_reference || shortId(order.id))}</span><h3>Receipt inspection</h3><p>Enter quantities physically received. Accepted units enter retailer inventory; rejected units are recorded but not credited.</p></div>${badge(order.status)}</div>
      <form id="proc-receipt-form" onsubmit="return window.gbxProcurementPostReceipt(event)">
        <div class="gbx-proc-line-head"><span>PRODUCT / ORDERED</span><span>CARTONS</span><span>ACCEPTED</span><span>REJECTED</span></div>
        ${data.map((line,i)=>`<div class="gbx-proc-receipt-line" data-po-item="${esc(line.id)}">
          <div class="gbx-proc-line-product"><b>${esc(line.product_name || "Product")}</b><small>${esc(line.packaging_label || "Pack")} · ${Number(line.cartons_ordered||0)} cartons · ${Number(line.total_units||0).toLocaleString("en-NG")} units ordered</small></div>
          <label><span>Cartons received</span><input type="number" min="0" step="1" inputmode="numeric" value="0" name="cartons-${i}" required></label>
          <label><span>Accepted units</span><input type="number" min="0" step="1" inputmode="numeric" value="0" name="accepted-${i}" required></label>
          <label><span>Rejected units</span><input type="number" min="0" step="1" inputmode="numeric" value="0" name="rejected-${i}" required></label>
        </div>`).join("")}
        <div class="gbx-proc-receipt-note">The server validates remaining quantities, receipt ownership, PO status and inventory offer availability. This form does not edit shelf stock directly.</div>
        <button class="gbx-proc-action wide" type="submit" data-proc-action>Post verified receipt ↗</button>
      </form>`;
  }

  async function postReceipt(event) {
    event.preventDefault();
    if (!activeOrder || activeOrder.receiving_owner_id !== uid()) return notify("Receiving authority could not be verified.", "error");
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
      if (accepted + rejected > 0) items.push({
        po_item_id: row.dataset.poItem,
        cartons_received: cartons,
        units_received: accepted,
        units_rejected: rejected
      });
    }
    if (!items.length) return notify("Enter at least one accepted or rejected quantity.", "error");
    const result = await rpc("record_procurement_receipt",{p_po_id:activeOrder.id,p_items:items},"Receipt posted. Accepted stock and the movement ledger were processed by the server.");
    if (result) {
      $("proc-receiving").innerHTML = `<div class="gbx-proc-confirm"><span>✓</span><div><b>Receipt submitted</b><p>The server has returned a successful receipt response. Refresh the purchase-order ledger to confirm its resulting status.</p></div></div>`;
      activeOrder = null;
    }
  }

  window.gbxOpenProcurement = openScreen;
  window.gbxProcurementRefresh = refresh;
  window.gbxProcurementDesignate = designate;
  window.gbxProcurementAccept = accept;
  window.gbxProcurementExecute = execute;
  window.gbxProcurementOpenReceipt = openReceipt;
  window.gbxProcurementPostReceipt = postReceipt;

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
