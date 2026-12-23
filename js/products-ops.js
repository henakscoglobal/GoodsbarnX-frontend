/* ==========================================================================
   GoodsbarnX — Distributor Product Operations Console
   V1.0.0 · Identity / catalogue / commercial / lifecycle operations

   Safety boundaries:
   - products remains the only catalogue source of truth.
   - stock_quantity and stock_available are displayed independently.
   - this module never writes either stock field.
   - writes are enabled only when auth.uid() maps directly to
     distributor_profiles.id, matching the known FK and owner RLS predicate.
   - no invented inventory, delivery, media, trust, or performance metrics.
   ========================================================================== */
(function () {
  "use strict";

  const VERSION = "GBX-PRODUCT-OPS-1.0.0";
  const TABLE = "products";
  const PROFILE_TABLE = "distributor_profiles";
  const EDITABLE_FIELDS = [
    "name", "brand", "manufacturer", "sku", "barcode",
    "category", "subcategory", "country_of_origin",
    "description", "specifications", "certifications", "warranty",
    "expiry_date", "moq", "unit", "price", "currency",
    "minimum_order_value", "negotiable", "bulk_discount", "trade_terms",
    "lead_time", "warehouse_location", "pickup_available",
    "delivery_available", "delivery_notes", "return_policy"
  ];

  const state = {
    rows: [],
    selectedId: null,
    distributorId: null,
    distributorName: "",
    busy: false,
    search: "",
    lifecycle: "active",
    category: "all",
    sort: "updated",
    lastLoadedAt: null
  };

  const $ = (id) => document.getElementById(id);
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
  const text = (value, fallback = "—") => {
    const v = String(value ?? "").trim();
    return v || fallback;
  };
  const num = (value) => value === null || value === undefined || value === "" ? null : Number(value);
  const money = (value, currency = "NGN") => {
    if (value === null || value === undefined || value === "") return "Not set";
    const n = Number(value);
    if (!Number.isFinite(n)) return "Invalid value";
    try {
      return new Intl.NumberFormat("en-NG", {
        style: "currency", currency: currency || "NGN",
        maximumFractionDigits: 2
      }).format(n);
    } catch (_) {
      return `${currency || "NGN"} ${n.toLocaleString("en-NG")}`;
    }
  };
  const date = (value) => {
    if (!value) return "Not recorded";
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? "Invalid date" :
      d.toLocaleDateString("en-NG", { day: "2-digit", month: "short", year: "numeric" });
  };
  const setStatus = (message, kind = "info") => {
    const node = $("products-ops-status");
    if (!node) return;
    node.textContent = message;
    node.dataset.kind = kind;
  };
  const safeError = (error) => {
    const message = error?.message || String(error || "Unknown error");
    return message.length > 260 ? message.slice(0, 257) + "…" : message;
  };

  function stockFieldsDiverge(row) {
    const qMissing = row.stock_quantity === null || row.stock_quantity === undefined || row.stock_quantity === "";
    const aMissing = row.stock_available === null || row.stock_available === undefined || row.stock_available === "";
    if (qMissing !== aMissing) return true;
    if (qMissing && aMissing) return false;
    const q = Number(row.stock_quantity);
    const a = Number(row.stock_available);
    return !Number.isFinite(q) || !Number.isFinite(a) || q !== a;
  }

  function derive(row) {
    const issues = [];
    if (stockFieldsDiverge(row)) issues.push("STOCK FIELDS DIVERGE");
    if (!String(row.sku || "").trim()) issues.push("SKU MISSING");
    if (!String(row.category || "").trim()) issues.push("CATEGORY MISSING");
    if (!String(row.description || "").trim()) issues.push("DESCRIPTION MISSING");
    if (row.price === null || row.price === undefined || row.price === "") issues.push("PRICE NOT SET");
    if (row.moq === null || row.moq === undefined || row.moq === "") issues.push("MOQ NOT SET");
    if (row.status === "archived") return { label: "ARCHIVED", issues };
    if (issues.includes("STOCK FIELDS DIVERGE")) return { label: "STOCK REVIEW", issues };
    if (issues.some(x => x !== "STOCK FIELDS DIVERGE")) return { label: "INCOMPLETE", issues };
    return { label: "CORE FIELDS PRESENT", issues: [] };
  }

  function mount() {
    const screen = $("screen-products");
    const host = $("products-management-list");
    if (!screen || !host) return false;

    screen.innerHTML = `
      <section class="gbx-po" aria-label="Distributor product operations">
        <header class="gbx-po-head">
          <div>
            <div class="gbx-po-kicker">DISTRIBUTOR OPERATIONS / CATALOGUE CONTROL</div>
            <h1>Product Operations</h1>
            <p class="gbx-po-sub">Control product identity, trade configuration and lifecycle. Stock movement remains governed by the existing procurement and depletion operations.</p>
          </div>
          <div class="gbx-po-head-actions">
            <button type="button" class="gbx-po-btn gbx-po-btn-quiet" id="gbx-po-refresh">↻ Refresh</button>
            <button type="button" class="gbx-po-btn gbx-po-btn-primary" id="gbx-po-create">＋ Register product</button>
          </div>
        </header>

        <div class="gbx-po-access" id="gbx-po-access" role="status">
          <span class="gbx-po-led"></span><span>Verifying distributor ownership…</span>
        </div>

        <section class="gbx-po-metrics" aria-label="Catalogue counts">
          <div class="gbx-po-metric"><span>ACTIVE RECORDS</span><strong id="gbx-po-active">—</strong><small>Database status = active</small></div>
          <div class="gbx-po-metric"><span>ARCHIVED RECORDS</span><strong id="gbx-po-archived">—</strong><small>Retained catalogue history</small></div>
          <div class="gbx-po-metric"><span>NEEDS ATTENTION</span><strong id="gbx-po-attention">—</strong><small>Derived from stored fields</small></div>
          <div class="gbx-po-metric"><span>STOCK FIELD DIVERGENCE</span><strong id="gbx-po-stock">—</strong><small>Not an availability certification</small></div>
        </section>

        <section class="gbx-po-workbench">
          <div class="gbx-po-register">
            <div class="gbx-po-register-head">
              <div><span class="gbx-po-overline">CATALOGUE REGISTER</span><h2>Products under management</h2></div>
              <span class="gbx-po-count" id="gbx-po-result-count">—</span>
            </div>
            <div class="gbx-po-controls">
              <label class="gbx-po-search"><span>⌕</span><input id="gbx-po-search" type="search" placeholder="Search name, SKU, brand…" autocomplete="off"></label>
              <select id="gbx-po-lifecycle" aria-label="Lifecycle filter">
                <option value="active">Active</option><option value="archived">Archived</option><option value="all">All records</option>
              </select>
              <select id="gbx-po-category" aria-label="Category filter"><option value="all">All categories</option></select>
              <select id="gbx-po-sort" aria-label="Sort products">
                <option value="updated">Recently updated</option><option value="name">Name A–Z</option><option value="price-high">Price high–low</option><option value="stock-low">Declared stock low–high</option>
              </select>
            </div>
            <div class="gbx-po-table-wrap">
              <table class="gbx-po-table">
                <thead><tr><th>PRODUCT / IDENTITY</th><th>TRADE</th><th>STOCK DECLARATIONS</th><th>CONTROL STATE</th><th></th></tr></thead>
                <tbody id="gbx-po-rows"><tr><td colspan="5" class="gbx-po-empty">Waiting for catalogue data…</td></tr></tbody>
              </table>
            </div>
            <div class="gbx-po-register-foot"><span id="gbx-po-load-meta">No read completed yet.</span><span>Source: public.products</span></div>
          </div>

          <aside class="gbx-po-inspector" id="gbx-po-inspector">
            <div class="gbx-po-inspector-empty">
              <span class="gbx-po-inspector-mark">⌑</span>
              <b>Product dossier</b>
              <p>Select a register row to inspect identity, commercial terms, stock declarations and lifecycle evidence.</p>
            </div>
          </aside>
        </section>
        <div class="gbx-po-status" id="products-ops-status" role="status" aria-live="polite"></div>
        <footer class="gbx-po-foot"><span>${VERSION}</span><span>Stock mutation: disabled · Media upload: not configured · No schema changes</span></footer>
      </section>`;

    $("gbx-po-refresh").addEventListener("click", load);
    $("gbx-po-create").addEventListener("click", () => openEditor(null));
    $("gbx-po-search").addEventListener("input", (e) => { state.search = e.target.value; renderRegister(); });
    $("gbx-po-lifecycle").addEventListener("change", (e) => { state.lifecycle = e.target.value; renderRegister(); });
    $("gbx-po-category").addEventListener("change", (e) => { state.category = e.target.value; renderRegister(); });
    $("gbx-po-sort").addEventListener("change", (e) => { state.sort = e.target.value; renderRegister(); });
    return true;
  }

  async function resolveOwner() {
    if (!window.sb?.auth?.getUser) throw new Error("Supabase client is not ready.");
    const auth = await sb.auth.getUser();
    if (auth.error) throw auth.error;
    const uid = auth.data?.user?.id;
    if (!uid) throw new Error("Sign in as a distributor to manage products.");

    const profile = await sb.from(PROFILE_TABLE)
      .select("id,business_name,name")
      .eq("id", uid)
      .maybeSingle();
    if (profile.error) throw profile.error;
    if (!profile.data) {
      state.distributorId = null;
      throw new Error("Ownership mapping is not verified: no distributor_profiles row has id = auth.uid(). Product writes are disabled.");
    }
    state.distributorId = profile.data.id;
    state.distributorName = profile.data.business_name || profile.data.name || "Distributor";
    return profile.data;
  }

  async function load() {
    if (state.busy) return;
    state.busy = true;
    const access = $("gbx-po-access");
    if (access) access.innerHTML = '<span class="gbx-po-led is-wait"></span><span>Verifying owner and reading catalogue…</span>';
    setStatus("Reading current catalogue records…");
    try {
      // Never carry an earlier session's owner identity into a new load attempt.
      state.distributorId = null;
      state.distributorName = "";
      const owner = await resolveOwner();
      const result = await sb.from(TABLE).select("*")
        .eq("distributor_id", owner.id)
        .order("updated_at", { ascending: false, nullsFirst: false })
        .order("created_at", { ascending: false });
      if (result.error) throw result.error;
      state.rows = result.data || [];
      state.lastLoadedAt = new Date();
      if (access) {
        access.innerHTML = `<span class="gbx-po-led is-good"></span><span>OWNER VERIFIED</span><b>${esc(state.distributorName)}</b><small>auth.uid() = distributor_profiles.id</small>`;
      }
      renderMetrics();
      renderCategoryOptions();
      renderRegister();
      renderInspector();
      const meta = $("gbx-po-load-meta");
      if (meta) meta.textContent = `Read ${state.rows.length} records · ${state.lastLoadedAt.toLocaleTimeString("en-NG")}`;
      setStatus("Catalogue synchronised with Supabase.", "success");
    } catch (error) {
      state.rows = [];
      renderMetrics(); renderRegister(); renderInspector();
      if (access) access.innerHTML = `<span class="gbx-po-led is-bad"></span><span>ACCESS / OWNERSHIP CHECK FAILED</span><small>${esc(safeError(error))}</small>`;
      setStatus(`Catalogue unavailable: ${safeError(error)}`, "error");
    } finally {
      state.busy = false;
    }
  }

  function renderMetrics() {
    const active = state.rows.filter(x => x.status === "active");
    const archived = state.rows.filter(x => x.status === "archived");
    const attention = active.filter(x => derive(x).issues.length);
    const divergent = state.rows.filter(stockFieldsDiverge);
    $("gbx-po-active").textContent = active.length;
    $("gbx-po-archived").textContent = archived.length;
    $("gbx-po-attention").textContent = attention.length;
    $("gbx-po-stock").textContent = divergent.length;
  }

  function renderCategoryOptions() {
    const select = $("gbx-po-category");
    if (!select) return;
    const selected = state.category;
    const categories = [...new Set(state.rows.map(x => String(x.category || "").trim()).filter(Boolean))].sort((a,b) => a.localeCompare(b));
    select.innerHTML = '<option value="all">All categories</option>' +
      categories.map(x => `<option value="${esc(x)}">${esc(x)}</option>`).join("");
    if ([...select.options].some(o => o.value === selected)) select.value = selected;
    else { state.category = "all"; select.value = "all"; }
  }

  function filteredRows() {
    const term = state.search.trim().toLowerCase();
    let rows = state.rows.filter(row => {
      if (state.lifecycle !== "all" && row.status !== state.lifecycle) return false;
      if (state.category !== "all" && row.category !== state.category) return false;
      if (!term) return true;
      return [row.name,row.brand,row.manufacturer,row.sku,row.barcode,row.category,row.subcategory]
        .some(v => String(v || "").toLowerCase().includes(term));
    });
    rows = rows.slice();
    if (state.sort === "name") rows.sort((a,b) => String(a.name||"").localeCompare(String(b.name||"")));
    else if (state.sort === "price-high") rows.sort((a,b) => (num(b.price) ?? -Infinity) - (num(a.price) ?? -Infinity));
    else if (state.sort === "stock-low") rows.sort((a,b) => (num(a.stock_quantity) ?? Infinity) - (num(b.stock_quantity) ?? Infinity));
    else rows.sort((a,b) => new Date(b.updated_at || b.created_at || 0) - new Date(a.updated_at || a.created_at || 0));
    return rows;
  }

  function renderRegister() {
    const body = $("gbx-po-rows");
    if (!body) return;
    const rows = filteredRows();
    $("gbx-po-result-count").textContent = `${rows.length} / ${state.rows.length}`;
    if (!rows.length) {
      body.innerHTML = `<tr><td colspan="5" class="gbx-po-empty">${state.rows.length ? "No records match these filters." : "No catalogue records were returned for this distributor."}</td></tr>`;
      return;
    }
    body.innerHTML = rows.map(row => {
      const d = derive(row);
      const selected = row.id === state.selectedId ? " is-selected" : "";
      const stockDiff = stockFieldsDiverge(row);
      return `<tr class="gbx-po-row${selected}" data-id="${esc(row.id)}" tabindex="0" role="button" aria-label="Inspect ${esc(row.name)}">
        <td><div class="gbx-po-product-name">${esc(text(row.name,"Unnamed product"))}</div><div class="gbx-po-product-meta">${esc(text(row.brand,"Brand not set"))} · <code>${esc(text(row.sku,"NO SKU"))}</code></div><div class="gbx-po-product-cat">${esc(text(row.category,"Unclassified"))}${row.subcategory ? " / " + esc(row.subcategory) : ""}</div></td>
        <td><strong>${esc(money(row.price,row.currency))}</strong><small>MOQ ${esc(text(row.moq,"Not set"))} ${esc(text(row.unit,"units"))}</small></td>
        <td><div class="gbx-po-stock-pair"><span>DECLARED <b>${esc(text(row.stock_quantity,"—"))}</b></span><span>AVAILABLE <b>${esc(text(row.stock_available,"—"))}</b></span></div>${stockDiff ? '<small class="gbx-po-warn-text">RECONCILIATION REQUIRED</small>' : '<small class="gbx-po-muted-text">Values equal · not independently verified</small>'}</td>
        <td><span class="gbx-po-state ${d.label === "CORE FIELDS PRESENT" ? "is-good" : d.label === "ARCHIVED" ? "is-archived" : "is-warn"}">${esc(d.label)}</span></td>
        <td><button class="gbx-po-open" type="button" aria-label="Open dossier">↗</button></td>
      </tr>`;
    }).join("");
    body.querySelectorAll("tr[data-id]").forEach(row => {
      const open = () => { state.selectedId = row.dataset.id; renderRegister(); renderInspector(); };
      row.addEventListener("click", open);
      row.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } });
    });
  }

  function renderInspector() {
    const host = $("gbx-po-inspector");
    if (!host) return;
    const row = state.rows.find(x => x.id === state.selectedId);
    if (!row) {
      host.innerHTML = `<div class="gbx-po-inspector-empty"><span class="gbx-po-inspector-mark">⌑</span><b>Product dossier</b><p>Select a register row to inspect identity, commercial terms, stock declarations and lifecycle evidence.</p></div>`;
      return;
    }
    const d = derive(row);
    const stockMismatch = Number(row.stock_quantity) !== Number(row.stock_available);
    host.innerHTML = `
      <div class="gbx-po-dossier-head"><div><span class="gbx-po-overline">PRODUCT DOSSIER</span><h2>${esc(text(row.name,"Unnamed product"))}</h2><p>${esc(text(row.brand,"Brand not set"))} · <code>${esc(text(row.sku,"NO SKU"))}</code></p></div><span class="gbx-po-state ${d.label === "CORE FIELDS PRESENT" ? "is-good" : d.label === "ARCHIVED" ? "is-archived" : "is-warn"}">${esc(d.label)}</span></div>
      ${stockMismatch ? `<div class="gbx-po-alert"><b>STOCK RECONCILIATION REQUIRED</b><p>These fields are consumed independently by procurement and depletion workflows. This console will not infer equivalence or modify either value.</p></div>` : ""}
      <section class="gbx-po-dossier-section"><div class="gbx-po-section-title">01 / Identity & classification</div><dl>
        <div><dt>Product</dt><dd>${esc(text(row.name))}</dd></div><div><dt>Brand / maker</dt><dd>${esc(text(row.brand))} / ${esc(text(row.manufacturer))}</dd></div>
        <div><dt>SKU / barcode</dt><dd><code>${esc(text(row.sku))}</code> / <code>${esc(text(row.barcode))}</code></dd></div>
        <div><dt>Category</dt><dd>${esc(text(row.category))} / ${esc(text(row.subcategory))}</dd></div><div><dt>Origin</dt><dd>${esc(text(row.country_of_origin))}</dd></div>
      </dl></section>
      <section class="gbx-po-dossier-section"><div class="gbx-po-section-title">02 / Stock declarations · read only</div><div class="gbx-po-stock-dossier"><div><span>stock_quantity</span><b>${esc(text(row.stock_quantity))}</b><small>Consumed by cart and depletion paths</small></div><div><span>stock_available</span><b>${esc(text(row.stock_available))}</b><small>Consumed by procurement path</small></div></div><p class="gbx-po-note">Displayed as stored. Neither field is represented as verified, reserved, sellable or allocatable by this screen.</p></section>
      <section class="gbx-po-dossier-section"><div class="gbx-po-section-title">03 / Commercial configuration</div><dl>
        <div><dt>Trade price</dt><dd>${esc(money(row.price,row.currency))}</dd></div><div><dt>Minimum order</dt><dd>${esc(text(row.moq))} ${esc(text(row.unit,"units"))}</dd></div>
        <div><dt>Minimum order value</dt><dd>${esc(money(row.minimum_order_value,row.currency))}</dd></div><div><dt>Negotiable</dt><dd>${row.negotiable ? "Yes" : "No"}</dd></div>
        <div><dt>Bulk discount</dt><dd>${row.bulk_discount ? "Declared · no tier schedule stored here" : "No"}</dd></div><div><dt>Trade terms</dt><dd>${esc(text(row.trade_terms))}</dd></div>
      </dl></section>
      <section class="gbx-po-dossier-section"><div class="gbx-po-section-title">04 / Fulfilment declarations</div><dl>
        <div><dt>Lead time</dt><dd>${esc(text(row.lead_time))}</dd></div><div><dt>Warehouse</dt><dd>${esc(text(row.warehouse_location))}</dd></div>
        <div><dt>Pickup</dt><dd>${row.pickup_available ? "Declared available" : "Not declared available"}</dd></div><div><dt>Delivery</dt><dd>${row.delivery_available ? "Declared available" : "Not declared available"}</dd></div>
        <div class="is-wide"><dt>Delivery notes</dt><dd>${esc(text(row.delivery_notes))}</dd></div><div class="is-wide"><dt>Return policy</dt><dd>${esc(text(row.return_policy))}</dd></div>
      </dl></section>
      <section class="gbx-po-dossier-section"><div class="gbx-po-section-title">05 / Technical dossier</div><dl>
        <div><dt>Warranty</dt><dd>${esc(text(row.warranty))}</dd></div><div><dt>Expiry</dt><dd>${esc(date(row.expiry_date))}</dd></div>
        <div class="is-wide"><dt>Description</dt><dd>${esc(text(row.description))}</dd></div><div class="is-wide"><dt>Specifications</dt><dd>${esc(text(row.specifications))}</dd></div>
        <div class="is-wide"><dt>Certifications</dt><dd>${esc(text(row.certifications))}</dd></div>
      </dl></section>
      <section class="gbx-po-dossier-section"><div class="gbx-po-section-title">06 / Lifecycle & provenance</div><dl>
        <div><dt>Database status</dt><dd>${esc(text(row.status))}</dd></div><div><dt>Created</dt><dd>${esc(date(row.created_at))}</dd></div>
        <div><dt>Last updated</dt><dd>${esc(date(row.updated_at))}</dd></div><div><dt>Archived</dt><dd>${esc(date(row.archived_at))}</dd></div>
        <div class="is-wide"><dt>Archive reason</dt><dd>${esc(text(row.archived_reason))}</dd></div>
        <div class="is-wide"><dt>Record ID</dt><dd><code>${esc(row.id)}</code></dd></div>
      </dl></section>
      <div class="gbx-po-dossier-actions">
        <button type="button" class="gbx-po-btn gbx-po-btn-primary" id="gbx-po-edit">Edit catalogue details</button>
        ${row.status === "active" ? '<button type="button" class="gbx-po-btn gbx-po-btn-danger" id="gbx-po-archive">Archive record</button>' : '<button type="button" class="gbx-po-btn gbx-po-btn-quiet" id="gbx-po-reactivate">Restore active status</button>'}
      </div>`;
    $("gbx-po-edit").addEventListener("click", () => openEditor(row));
    if ($("gbx-po-archive")) $("gbx-po-archive").addEventListener("click", () => archive(row));
    if ($("gbx-po-reactivate")) $("gbx-po-reactivate").addEventListener("click", () => reactivate(row));
  }

  const fields = [
    ["name","Product name","text",true],["brand","Brand","text"],["manufacturer","Manufacturer","text"],
    ["sku","SKU","text"],["barcode","Barcode","text"],["category","Category","text",true],["subcategory","Subcategory","text"],
    ["country_of_origin","Country of origin","text"],["description","Product description","textarea"],
    ["specifications","Technical specifications","textarea"],["certifications","Certifications","textarea"],
    ["warranty","Warranty","text"],["expiry_date","Expiry date","date"],
    ["moq","Minimum order quantity","number"],["unit","Selling unit","text"],
    ["price","Trade price","number"],["currency","Currency (e.g. NGN)","text"],
    ["minimum_order_value","Minimum order value","number"],["negotiable","Price negotiable","boolean"],
    ["bulk_discount","Bulk discount declared","boolean"],["trade_terms","Trade terms","textarea"],
    ["lead_time","Declared lead time","text"],["warehouse_location","Warehouse location","text"],
    ["pickup_available","Pickup declared available","boolean"],["delivery_available","Delivery declared available","boolean"],
    ["delivery_notes","Delivery notes","textarea"],["return_policy","Return policy","textarea"]
  ];

  function fieldMarkup([key,label,type,required], row) {
    const value = row ? row[key] : (type === "boolean" ? false : "");
    const req = required ? " required" : "";
    if (type === "boolean") return `<label class="gbx-po-form-toggle"><input type="checkbox" name="${key}" ${value ? "checked" : ""}><span>${esc(label)}</span></label>`;
    if (type === "textarea") return `<label class="gbx-po-form-field is-wide"><span>${esc(label)}${required ? " *" : ""}</span><textarea name="${key}" rows="3"${req}>${esc(value ?? "")}</textarea></label>`;
    return `<label class="gbx-po-form-field"><span>${esc(label)}${required ? " *" : ""}</span><input name="${key}" type="${type}" value="${esc(value ?? "")}"${type === "number" ? ' step="any" min="0"' : ""}${req}></label>`;
  }

  function openEditor(row) {
    if (!state.distributorId) return setStatus("Owner mapping is not verified. Catalogue writes are disabled.", "error");
    const overlay = document.createElement("div");
    overlay.className = "gbx-po-modal";
    overlay.id = "gbx-po-modal";
    overlay.innerHTML = `<div class="gbx-po-modal-panel" role="dialog" aria-modal="true" aria-labelledby="gbx-po-form-title">
      <div class="gbx-po-modal-head"><div><span class="gbx-po-overline">${row ? "CATALOGUE AMENDMENT" : "NEW CATALOGUE RECORD"}</span><h2 id="gbx-po-form-title">${row ? "Edit product details" : "Register product"}</h2><p>Only catalogue and trade fields are editable here. Stock fields are excluded.</p></div><button type="button" class="gbx-po-close" aria-label="Close">×</button></div>
      <form id="gbx-po-form"><div class="gbx-po-form-grid">${fields.map(f => fieldMarkup(f,row)).join("")}</div>
      <div class="gbx-po-form-guard"><b>STOCK FIELDS LOCKED</b><span>stock_quantity and stock_available are intentionally omitted from this form.</span></div>
      <div class="gbx-po-form-actions"><button type="button" class="gbx-po-btn gbx-po-btn-quiet" id="gbx-po-cancel">Cancel</button><button type="submit" class="gbx-po-btn gbx-po-btn-primary" id="gbx-po-save">${row ? "Save catalogue changes" : "Create product record"}</button></div><div class="gbx-po-form-status" id="gbx-po-form-status" aria-live="polite"></div></form>
    </div>`;
    document.body.appendChild(overlay);
    const close = () => overlay.remove();
    overlay.querySelector(".gbx-po-close").addEventListener("click", close);
    $("gbx-po-cancel").addEventListener("click", close);
    overlay.addEventListener("click", e => { if (e.target === overlay) close(); });
    $("gbx-po-form").addEventListener("submit", e => saveEditor(e,row));
    const first = overlay.querySelector('input[name="name"]');
    if (first) first.focus();
  }

  function readForm(form) {
    const payload = {};
    for (const [key,,type] of fields) {
      const node = form.elements.namedItem(key);
      if (!node) continue;
      if (type === "boolean") payload[key] = !!node.checked;
      else if (type === "number") {
        const raw = node.value.trim();
        if (raw === "") payload[key] = null;
        else {
          const n = Number(raw);
          if (!Number.isFinite(n) || n < 0) throw new Error(`${key} must be a valid non-negative number.`);
          payload[key] = n;
        }
      } else {
        payload[key] = node.value.trim() || null;
      }
    }
    if (!payload.name) throw new Error("Product name is required.");
    if (!payload.category) throw new Error("Category is required.");
    if (payload.currency) payload.currency = payload.currency.toUpperCase();
    return payload;
  }

  async function saveEditor(event,row) {
    event.preventDefault();
    const form = event.currentTarget;
    const button = $("gbx-po-save");
    const message = $("gbx-po-form-status");
    if (button.disabled) return;
    button.disabled = true;
    message.textContent = "Validating and saving…";
    try {
      const owner = await resolveOwner();
      if (owner.id !== state.distributorId) throw new Error("Distributor ownership changed. Refresh before saving.");
      const payload = readForm(form);
      // Hard whitelist: no id, distributor_id, stock, media, views or counters.
      const safePayload = {};
      EDITABLE_FIELDS.forEach(key => {
        if (Object.prototype.hasOwnProperty.call(payload,key)) safePayload[key] = payload[key];
      });
      safePayload.updated_at = new Date().toISOString();

      let result;
      if (row) {
        result = await sb.from(TABLE).update(safePayload)
          .eq("id", row.id).eq("distributor_id", state.distributorId).select("id").single();
      } else {
        result = await sb.from(TABLE).insert({
          ...safePayload,
          distributor_id: state.distributorId,
          status: "active"
        }).select("id").single();
      }
      if (result.error) throw result.error;
      if (!result.data?.id) throw new Error("Database did not confirm the saved product record.");
      message.textContent = "Save confirmed. Re-reading the database…";
      await load();
      state.selectedId = result.data.id;
      renderRegister(); renderInspector();
      $("gbx-po-modal")?.remove();
      setStatus(row ? "Catalogue changes saved and re-read successfully." : "Product registered and re-read successfully.", "success");
    } catch (error) {
      message.textContent = safeError(error);
      setStatus(`Save failed: ${safeError(error)}`, "error");
      button.disabled = false;
    }
  }

  async function archive(row) {
    if (!confirm(`Archive "${row.name}"? The record will be retained; it will not be deleted.`)) return;
    await lifecycleUpdate(row, {
      status: "archived",
      archived_at: new Date().toISOString(),
      archived_reason: "Archived by distributor from Product Operations Console",
      updated_at: new Date().toISOString()
    }, "Product archived. Record history retained.");
  }

  async function reactivate(row) {
    if (!confirm(`Restore "${row.name}" to active status?`)) return;
    await lifecycleUpdate(row, {
      status: "active",
      archived_at: null,
      archived_reason: null,
      updated_at: new Date().toISOString()
    }, "Product restored to active status.");
  }

  async function lifecycleUpdate(row,payload,successMessage) {
    if (!state.distributorId || state.busy) return;
    try {
      const owner = await resolveOwner();
      if (owner.id !== state.distributorId) throw new Error("Distributor ownership changed. Refresh before changing lifecycle.");
      const result = await sb.from(TABLE).update(payload)
        .eq("id",row.id).eq("distributor_id",state.distributorId).select("id").single();
      if (result.error) throw result.error;
      if (!result.data?.id) throw new Error("Lifecycle change was not confirmed by the database.");
      await load();
      state.selectedId = row.id;
      renderRegister(); renderInspector();
      setStatus(successMessage, "success");
    } catch (error) {
      setStatus(`Lifecycle change failed: ${safeError(error)}`, "error");
    }
  }

  window.loadProductsManagement = load;
  window.openAddProductModal = () => openEditor(null);
  window.addProduct = () => $("gbx-po-form")?.requestSubmit();

  document.addEventListener("DOMContentLoaded", () => {
    if (!mount()) return;
    // Keep existing navigation API; load only when the product screen is entered.
    const original = window.showScreen;
    if (typeof original === "function" && !window.__gbxProductOpsNavWrapped) {
      window.__gbxProductOpsNavWrapped = true;
      window.showScreen = function (name) {
        const result = original.apply(this, arguments);
        if (name === "products") setTimeout(load, 0);
        return result;
      };
    }
    if ($("screen-products")?.classList.contains("active")) load();
  });

  window.addEventListener("online", () => {
    if ($("screen-products")?.classList.contains("active")) load();
  });
})();
