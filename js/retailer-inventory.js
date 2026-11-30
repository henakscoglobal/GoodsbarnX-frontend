// ==========================================================================
// GoodsbarnX — retailer-inventory.js  (rev. 2 · bulletproof)
// Retailer dashboard for managing B2C inventory (retailer_inventory).
//
// Fixes from rev.1:
//   - Screen loader no longer relies on registerScreenLoader (which was not
//     firing for this screen ID). Nav button calls loadRetailerInventory()
//     directly via window.loadRetailerInventory.
//   - Modal is auto-injected if index.html doesn't contain it.
//   - Waits up to 3s for currentUser to be ready before loading.
//   - Console logging at every step for debuggability.
// ==========================================================================

(function () {
  "use strict";

  function riEsc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#039;");
  }
  function riMoney(v) { return "₦" + Number(v || 0).toLocaleString(); }
  function riLog(...args) { console.log("[retailer-inventory]", ...args); }

  // ------------------------------------------------------------------------
  // Ensure the modal exists in the DOM. If index.html doesn't have it, inject.
  // ------------------------------------------------------------------------
  function ensureRetailModal() {
    if (document.getElementById("add-retail-product-modal")) return true;
    riLog("modal missing from index.html — auto-injecting");
    const html =
      '<div class="sheet-overlay" id="add-retail-product-modal">' +
        '<div class="sheet">' +
          '<div class="sheet-handle"></div>' +
          '<h3>Add to Shelf</h3>' +
          '<div class="sub">Search the master catalog and set your local retail price.</div>' +
          '<div class="field">' +
            '<label>Search Master Catalog</label>' +
            '<input type="text" id="ri-search-input" placeholder="Search product name, brand…" oninput="window.riSearchMasterCatalog(this.value)" />' +
          '</div>' +
          '<div id="ri-search-results"></div>' +
          '<div id="ri-price-form" style="display:none; margin-top:20px; border-top:1px solid var(--border); padding-top:16px;">' +
            '<div id="ri-selected-product-name" style="font-weight:700; margin-bottom:12px; font-size:14px;"></div>' +
            '<input type="hidden" id="ri-selected-product-id" />' +
            '<div class="field"><label>Retail Price per unit (₦)</label><input type="number" step="0.01" id="ri-input-price" placeholder="e.g. 5000" /></div>' +
            '<div class="field"><label>Initial Stock Quantity</label><input type="number" id="ri-input-stock" value="10" /></div>' +
            '<button class="submit-btn" id="ri-save-btn" onclick="window.riAddProductToShelf()">Add to Shelf</button>' +
            '<div class="status-msg" id="ri-add-status"></div>' +
          '</div>' +
          '<button class="cancel-btn" onclick="window.closeAddRetailProductModal()">Cancel</button>' +
        '</div>' +
      '</div>';
    document.body.insertAdjacentHTML("beforeend", html);
    return true;
  }

  // ------------------------------------------------------------------------
  // Wait for currentUser to be available (handles boot timing)
  // ------------------------------------------------------------------------
  async function waitForUser(timeoutMs) {
    const start = Date.now();
    while (Date.now() - start < (timeoutMs || 3000)) {
      if (typeof currentUser !== "undefined" && currentUser && currentUser.id) return currentUser;
      await new Promise(function (r) { setTimeout(r, 100); });
    }
    return null;
  }

  // ------------------------------------------------------------------------
  // Load the retailer's shelf
  // ------------------------------------------------------------------------
  async function loadRetailerInventory() {
    riLog("loadRetailerInventory called");
    const listEl = document.getElementById("retail-inventory-list");
    if (!listEl) {
      riLog("ERROR: #retail-inventory-list not found in DOM");
      return;
    }

    const user = await waitForUser(3000);
    if (!user) {
      riLog("ERROR: currentUser not ready after 3s");
      listEl.innerHTML = '<div class="loading-text" style="color:var(--danger);">Session not ready. Please refresh.</div>';
      return;
    }
    if (user.role !== "retailer") {
      riLog("ERROR: user role is '" + user.role + "', not 'retailer'");
      listEl.innerHTML = '<div class="loading-text" style="color:var(--danger);">This dashboard is for retailer accounts only.</div>';
      return;
    }

    riLog("fetching inventory for user", user.id);
    listEl.innerHTML = '<div class="loading-text">Syncing shelf…</div>';

    let result;
    try {
      result = await sb.from("retailer_inventory")
        .select("id, product_id, unit_price, units_available, is_active, created_at")
        .eq("retailer_id", user.id)
        .order("created_at", { ascending: false });
    } catch (err) {
      riLog("query threw:", err);
      listEl.innerHTML = '<div class="loading-text" style="color:var(--danger);">Connection error.</div>';
      return;
    }

    if (result.error) {
      riLog("query error:", result.error);
      listEl.innerHTML = '<div class="loading-text" style="color:var(--danger);">Error: ' + riEsc(result.error.message) + '</div>';
      return;
    }

    const inv = result.data || [];
    riLog("received", inv.length, "inventory rows");

    if (!inv.length) {
      listEl.innerHTML = '<div class="ri-empty">Your shelf is empty. Tap "Add Product to Shelf" below to start selling.</div>';
      return;
    }

    // Fetch product details separately (avoid nested select dependency)
    const productIds = inv.map(function (i) { return i.product_id; }).filter(Boolean);
    let productMap = {};
    if (productIds.length) {
      try {
        const prodRes = await sb.from("products")
          .select("id, name, brand, image_url")
          .in("id", productIds);
        if (!prodRes.error && Array.isArray(prodRes.data)) {
          prodRes.data.forEach(function (p) { productMap[p.id] = p; });
        }
      } catch (e) { riLog("product fetch threw:", e); }
    }

    listEl.innerHTML = inv.map(function (item) {
      const p = productMap[item.product_id] || {};
      const safeId = riEsc(item.id);
      const imgStyle = p.image_url ? "background-image:url('" + riEsc(p.image_url) + "')" : "";
      const activeClass = item.is_active ? "ri-active" : "ri-inactive";
      const activeLabel = item.is_active ? "Active" : "Hidden";

      return '<div class="ri-card ' + activeClass + '">' +
        '<div class="ri-card-img" style="' + imgStyle + '"></div>' +
        '<div class="ri-card-body">' +
          '<div class="ri-card-name">' + riEsc(p.name || "Unknown Product") + '</div>' +
          '<div class="ri-card-brand">' + riEsc(p.brand || "") + '</div>' +
          '<div class="ri-card-meta">' +
            '<span class="ri-price">' + riMoney(item.unit_price) + '</span>' +
            '<span class="ri-stock">' + item.units_available + ' in stock</span>' +
          '</div>' +
        '</div>' +
        '<div class="ri-card-actions">' +
          '<span class="ri-status ' + activeClass + '">' + activeLabel + '</span>' +
          '<button class="ri-btn ri-btn-edit" onclick="window.riEditStock(\'' + safeId + '\', ' + item.units_available + ')">Edit Stock</button>' +
          '<button class="ri-btn ri-btn-toggle" onclick="window.riToggleActive(\'' + safeId + '\', ' + item.is_active + ')">' + (item.is_active ? 'Hide' : 'Show') + '</button>' +
        '</div>' +
      '</div>';
    }).join("");
    riLog("rendered", inv.length, "rows");
  }

  // ------------------------------------------------------------------------
  // Modal open/close
  // ------------------------------------------------------------------------
  function openAddRetailProductModal() {
    riLog("openAddRetailProductModal called");
    ensureRetailModal();
    const searchEl = document.getElementById("ri-search-input");
    const resultsEl = document.getElementById("ri-search-results");
    const formEl = document.getElementById("ri-price-form");
    const statusEl = document.getElementById("ri-add-status");
    const modalEl = document.getElementById("add-retail-product-modal");
    if (!modalEl) { riLog("ERROR: modal still missing after inject"); return; }
    if (searchEl) searchEl.value = "";
    if (resultsEl) resultsEl.innerHTML = "";
    if (formEl) formEl.style.display = "none";
    if (statusEl) statusEl.innerText = "";
    modalEl.classList.add("active");
  }

  function closeAddRetailProductModal() {
    const modalEl = document.getElementById("add-retail-product-modal");
    if (modalEl) modalEl.classList.remove("active");
  }

  // ------------------------------------------------------------------------
  // Search master catalog
  // ------------------------------------------------------------------------
  let __riSearchTimeout = null;
  function riSearchMasterCatalog(query) {
    clearTimeout(__riSearchTimeout);
    const resultsEl = document.getElementById("ri-search-results");
    if (!resultsEl) return;

    if (!query || query.length < 2) { resultsEl.innerHTML = ""; return; }

    __riSearchTimeout = setTimeout(async function () {
      resultsEl.innerHTML = '<div class="loading-text">Searching…</div>';
      const res = await sb.from("products")
        .select("id, name, brand, sku, image_url")
        .eq("status", "active")
        .ilike("name", "%" + query + "%")
        .limit(5);

      if (res.error || !res.data || !res.data.length) {
        resultsEl.innerHTML = '<div class="loading-text">No matching products found.</div>';
        return;
      }

      resultsEl.innerHTML = res.data.map(function (p) {
        const safeName = String(p.name || "").replace(/'/g, "\\'");
        return '<div class="ri-search-item" onclick="window.riSelectProduct(\'' + riEsc(p.id) + '\', \'' + safeName + '\')">' +
          '<div class="ri-search-name">' + riEsc(p.name) + '</div>' +
          '<div class="ri-search-brand">' + riEsc(p.brand || p.sku || "") + '</div>' +
        '</div>';
      }).join("");
    }, 300);
  }

  // ------------------------------------------------------------------------
  // Select product, save to shelf
  // ------------------------------------------------------------------------
  function riSelectProduct(id, name) {
    const searchEl = document.getElementById("ri-search-input");
    const resultsEl = document.getElementById("ri-search-results");
    const pidEl = document.getElementById("ri-selected-product-id");
    const nameEl = document.getElementById("ri-selected-product-name");
    const formEl = document.getElementById("ri-price-form");
    const priceEl = document.getElementById("ri-input-price");
    const stockEl = document.getElementById("ri-input-stock");
    if (searchEl) searchEl.value = name;
    if (resultsEl) resultsEl.innerHTML = "";
    if (pidEl) pidEl.value = id;
    if (nameEl) nameEl.innerText = "Configure: " + name;
    if (formEl) formEl.style.display = "block";
    if (priceEl) { priceEl.value = ""; priceEl.focus(); }
    if (stockEl) stockEl.value = "10";
  }

  async function riAddProductToShelf() {
    const pidEl = document.getElementById("ri-selected-product-id");
    const priceEl = document.getElementById("ri-input-price");
    const stockEl = document.getElementById("ri-input-stock");
    const statusEl = document.getElementById("ri-add-status");
    const btn = document.getElementById("ri-save-btn");
    if (!pidEl || !priceEl || !stockEl || !statusEl || !btn) return;

    const pid = pidEl.value;
    const price = parseFloat(priceEl.value);
    const stock = parseInt(stockEl.value, 10);

    if (!pid || !price || price <= 0 || isNaN(stock) || stock < 0) {
      statusEl.innerText = "Enter a valid price and stock.";
      return;
    }

    statusEl.innerText = "Saving…";
    btn.disabled = true;

    const user = await waitForUser(2000);
    if (!user) { statusEl.innerText = "Session not ready."; btn.disabled = false; return; }

    const res = await sb.from("retailer_inventory").upsert({
      retailer_id: user.id,
      product_id: pid,
      unit_price: price,
      units_available: stock,
      location: user.location || "Unknown",
      is_active: true
    }, { onConflict: "retailer_id,product_id" });

    if (res.error) {
      statusEl.innerText = "Error: " + res.error.message;
      btn.disabled = false;
      return;
    }

    statusEl.innerText = "Added successfully!";
    setTimeout(function () {
      closeAddRetailProductModal();
      loadRetailerInventory();
    }, 700);
  }

  // ------------------------------------------------------------------------
  // Edit stock / toggle active
  // ------------------------------------------------------------------------
  async function riEditStock(invId, currentStock) {
    const newStock = prompt("Enter new stock quantity:", currentStock);
    if (newStock === null) return;
    const qty = parseInt(newStock, 10);
    if (isNaN(qty) || qty < 0) { alert("Please enter a valid number."); return; }
    const res = await sb.from("retailer_inventory").update({ units_available: qty }).eq("id", invId);
    if (res.error) { alert("Failed: " + res.error.message); return; }
    loadRetailerInventory();
  }

  async function riToggleActive(invId, isCurrentlyActive) {
    const res = await sb.from("retailer_inventory").update({ is_active: !isCurrentlyActive }).eq("id", invId);
    if (res.error) { alert("Failed: " + res.error.message); return; }
    loadRetailerInventory();
  }

  // ------------------------------------------------------------------------
  // Expose on window
  // ------------------------------------------------------------------------
  window.loadRetailerInventory = loadRetailerInventory;
  window.openAddRetailProductModal = openAddRetailProductModal;
  window.closeAddRetailProductModal = closeAddRetailProductModal;
  window.riSearchMasterCatalog = riSearchMasterCatalog;
  window.riSelectProduct = riSelectProduct;
  window.riAddProductToShelf = riAddProductToShelf;
  window.riEditStock = riEditStock;
  window.riToggleActive = riToggleActive;
  window.riEnsureRetailModal = ensureRetailModal;

  // Still try to register with screen loader (harmless if it works)
  if (typeof registerScreenLoader === "function") {
    try { registerScreenLoader("retail-dashboard", loadRetailerInventory); } catch (e) {}
  }

  // If the retail screen is already visible when this file loads, boot it
  if (document.readyState === "complete" || document.readyState === "interactive") {
    var screen = document.getElementById("screen-retail-dashboard");
    if (screen && screen.classList.contains("active")) {
      setTimeout(loadRetailerInventory, 100);
    }
  }

  riLog("loaded");
})();
